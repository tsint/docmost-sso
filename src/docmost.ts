// Everything the shim writes to or reads from Docmost's database.
//
// The behaviour mirrors Docmost v0.98.x (reimplemented, not copied):
//  - new user = SignupService.signup: users row (lower-cased email, bcrypt
//    password hash, locale = the workspace's default locale if it is a supported
//    one, else en-US, last_login_at now, the workspace's default page edit mode
//    in settings), role = workspaces.default_role
//    (WorkspaceService.addUserToWorkspace), membership of the workspace's
//    `is_default` group (GroupUserRepo.addUserToDefaultGroup), one transaction;
//  - sign-in = AuthService.login + SessionService.createSessionAndToken:
//    users.last_login_at = now, a user_sessions row (user_id, workspace_id,
//    device_name, ip_address, expires_at = now + JWT_TOKEN_EXPIRES_IN);
//  - disabled user = deactivated_at or deleted_at set (isUserDisabled);
//  - the workspace = the oldest row in `workspaces` (self-hosted DomainMiddleware).

import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { parse as parseConnectionString } from 'pg-connection-string';

/** Docmost's SUPPORTED_LOCALES (workspace.constants.ts, v0.98.0). */
const SUPPORTED_LOCALES: ReadonlySet<string> = new Set([
  'en-US', 'es-ES', 'de-DE', 'fr-FR', 'nl-NL', 'pt-BR',
  'it-IT', 'ja-JP', 'ko-KR', 'uk-UA', 'ru-RU', 'zh-CN',
]);

/** Kysely's default migration table (Docmost does not override it). */
const MIGRATION_TABLE = 'kysely_migration';

export class RefusedError extends Error {
  constructor(
    readonly reason:
      | 'account_disabled'
      | 'no_workspace'
      | 'no_default_group'
      | 'no_target_group',
    readonly userId?: string,
    /** For `no_target_group`: the names from SSO_DEFAULT_GROUPS that did not resolve. */
    readonly groupNames?: readonly string[],
  ) {
    super(reason);
  }
}

export function createPool(databaseUrl: string): pg.Pool {
  // Interpret sslmode/sslrootcert with libpq semantics (pg-connection-string's
  // libpq-compat mode): `disable`/absent = no TLS, `require` = encrypted but
  // unverified, `verify-ca` = chain verified against sslrootcert, `verify-full`
  // = chain and host name verified. Mount the CA file into the container and
  // point sslrootcert at it.
  const hasCompat = /[?&]uselibpqcompat=/i.test(databaseUrl);
  const cfg = parseConnectionString(databaseUrl, hasCompat ? {} : { useLibpqCompat: true });
  return new pg.Pool({
    ...(cfg as pg.PoolConfig),
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 10_000,
    application_name: 'docmost-sso',
  });
}

export type SchemaStatus =
  | { ok: true; migration: string | null }
  | { ok: false; migration: null; error: string };

/**
 * Report the Docmost schema the database is on.
 *
 * This deliberately does NOT gate on a list of known migration names. The shim
 * writes a small, stable set of columns; pinning the newest migration name made
 * every Docmost point release (e.g. 0.98.1, whose migrations only touch
 * `oauth_tokens`, `base_row_links`, `spaces` and `attachments`) refuse all
 * sign-ins until a new shim release shipped. The check now only reports whether
 * the database answers and which migration it is on, for logs and /sso/healthz.
 */
export async function checkSchema(pool: pg.Pool): Promise<SchemaStatus> {
  try {
    const r = await pool.query<{ name: string }>(
      `SELECT name FROM ${MIGRATION_TABLE} ORDER BY name DESC LIMIT 1`,
    );
    return { ok: true, migration: r.rows[0]?.name ?? null };
  } catch (err) {
    // Never echo driver errors to clients; they may include host names.
    return { ok: false, migration: null, error: `database check failed (${errCode(err)})` };
  }
}

function errCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' ? code : 'error';
}

export interface SignInInput {
  email: string; // already lower-cased and admitted
  name: string | undefined;
  deviceName: string | null;
  ipAddress: string | null;
  sessionTtlMs: number;
  /**
   * Extra groups a *newly created* user joins, by `groups.name` (case-sensitive).
   * The workspace's default group is always joined first and stays a hard
   * requirement; this list is additional. Existing users are never moved.
   */
  joinGroupNames?: readonly string[];
}

export interface SignInResult {
  userId: string;
  email: string;
  workspaceId: string;
  sessionId: string;
  expiresAt: Date;
  created: boolean;
  /** Names of the groups a newly created user was added to; empty when reused. */
  groupsJoined: string[];
}

/** Find or create the user and open a session, in one transaction. */
export async function signIn(pool: pg.Pool, input: SignInInput): Promise<SignInResult> {
  // Hash outside the transaction (bcrypt cost 12, as Docmost) so we don't hold
  // locks while hashing. Nobody ever learns the random secret: the password is unusable.
  const unusablePasswordHash = await bcrypt.hash(randomBytes(32).toString('base64url'), 12);
  try {
    return await signInTx(pool, input, unusablePasswordHash);
  } catch (err) {
    // Two first-time sign-ins racing: the loser hits the unique constraint
    // on (email, workspace_id). Retry once; the user now exists.
    if (errCode(err) === '23505') return signInTx(pool, input, unusablePasswordHash);
    throw err;
  }
}

async function signInTx(
  pool: pg.Pool,
  input: SignInInput,
  unusablePasswordHash: string,
): Promise<SignInResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const ws = await client.query<{ id: string; default_role: string; settings: unknown }>(
      'SELECT id, default_role, settings FROM workspaces ORDER BY created_at ASC LIMIT 1',
    );
    const workspace = ws.rows[0];
    if (!workspace) throw new RefusedError('no_workspace');

    const existing = await client.query<{
      id: string;
      email: string;
      deactivated_at: Date | null;
      deleted_at: Date | null;
    }>(
      `SELECT id, email, deactivated_at, deleted_at FROM users
        WHERE LOWER(email) = LOWER($1) AND workspace_id = $2
        LIMIT 1`,
      [input.email, workspace.id],
    );

    let userId: string;
    let email: string;
    let created = false;
    let groupsJoined: string[] = [];
    const user = existing.rows[0];
    if (user) {
      if (user.deactivated_at || user.deleted_at) {
        throw new RefusedError('account_disabled', user.id);
      }
      userId = user.id;
      email = user.email;
      await client.query(
        'UPDATE users SET last_login_at = now() WHERE id = $1 AND workspace_id = $2',
        [userId, workspace.id],
      );
    } else {
      const group = await client.query<{ id: string; name: string }>(
        'SELECT id, name FROM groups WHERE is_default = true AND workspace_id = $1 LIMIT 1',
        [workspace.id],
      );
      const defaultGroup = group.rows[0];
      if (!defaultGroup) throw new RefusedError('no_default_group');
      const groupId = defaultGroup.id;

      const pageEditMode = defaultPageEditMode(workspace.settings);
      const settings = pageEditMode ? JSON.stringify({ preferences: { pageEditMode } }) : null;
      const name = input.name || input.email.split('@')[0]!.toLowerCase();

      // Resolve every target group *before* inserting the user: a typo in
      // SSO_DEFAULT_GROUPS should fail the whole sign-in with a clear reason,
      // not silently drop the person into just the default group. Updates must
      // never leave a half-written user behind, hence the pre-flight check.
      const extraGroups = await resolveGroups(client, workspace.id, input.joinGroupNames ?? []);

      const ins = await client.query<{ id: string; email: string }>(
        `INSERT INTO users
           (name, email, password, locale, role, workspace_id, last_login_at,
            email_verified_at, settings)
         VALUES ($1, $2, $3, $7, $4, $5, now(), now(), $6::jsonb)
         RETURNING id, email`,
        [name, input.email, unusablePasswordHash, workspace.default_role, workspace.id, settings, defaultLocale(workspace.settings)],
      );
      userId = ins.rows[0]!.id;
      email = ins.rows[0]!.email;
      await client.query('INSERT INTO group_users (user_id, group_id) VALUES ($1, $2)', [
        userId,
        groupId,
      ]);
      groupsJoined = [defaultGroup.name];
      for (const g of extraGroups) {
        // ON CONFLICT DO NOTHING: the default group may also be named in
        // SSO_DEFAULT_GROUPS, and Docmost allows one row per (group, user).
        // Covering every constraint keeps this working across Docmost versions.
        const added = await client.query(
          'INSERT INTO group_users (user_id, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [userId, g.id],
        );
        if (added.rowCount) groupsJoined.push(g.name);
      }
      created = true;
    }

    const expiresAt = new Date(Date.now() + input.sessionTtlMs);
    const sess = await client.query<{ id: string }>(
      `INSERT INTO user_sessions (user_id, workspace_id, device_name, ip_address, expires_at)
       VALUES ($1, $2, $3, $4::inet, $5)
       RETURNING id`,
      [userId, workspace.id, input.deviceName, input.ipAddress, expiresAt],
    );

    await client.query('COMMIT');
    return {
      userId,
      email,
      workspaceId: workspace.id,
      sessionId: sess.rows[0]!.id,
      expiresAt,
      created,
      groupsJoined,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Look up the groups named in SSO_DEFAULT_GROUPS inside one workspace.
 *
 * Names are matched exactly (Docmost's `groups_name_workspace_id_unique` is
 * case-sensitive, and the UI lets an admin pick any casing). A missing name is a
 * configuration error, not something to paper over: the operator asked for this
 * group, and a user silently landing in fewer groups is worse than a sign-in that
 * says why it stopped. `deleted_at` is filtered because Docmost keeps soft-deleted
 * groups around, and adding someone to one would be meaningless.
 */
async function resolveGroups(
  client: pg.PoolClient,
  workspaceId: string,
  names: readonly string[],
): Promise<Array<{ id: string; name: string }>> {
  const wanted = [...new Set(names)];
  if (wanted.length === 0) return [];

  const found = await client.query<{ id: string; name: string; deleted_at: Date | null }>(
    `SELECT id, name, deleted_at FROM groups
      WHERE workspace_id = $1 AND name = ANY($2::text[])`,
    [workspaceId, wanted],
  );
  const byName = new Map(
    found.rows.filter((r) => !r.deleted_at).map((r) => [r.name, { id: r.id, name: r.name }]),
  );

  const missing = wanted.filter((n) => !byName.has(n));
  if (missing.length > 0) {
    // Never guess: the operator asked for these groups, so a sign-in that cannot
    // honour them is refused with the names in the log (not in the response).
    throw new RefusedError('no_target_group', undefined, missing);
  }
  return wanted.map((n) => byName.get(n)!);
}

function defaultPageEditMode(settings: unknown): 'read' | 'edit' | undefined {
  const mode = (settings as { defaultPageEditMode?: unknown } | null)?.defaultPageEditMode;
  return mode === 'read' || mode === 'edit' ? mode : undefined;
}

function defaultLocale(settings: unknown): string {
  const locale = (settings as { defaultLocale?: unknown } | null)?.defaultLocale;
  return typeof locale === 'string' && SUPPORTED_LOCALES.has(locale) ? locale : 'en-US';
}
