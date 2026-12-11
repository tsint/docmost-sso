// Configuration, read once from the environment at start-up.

import { ANY_DOMAIN } from './claims.js';
import { checkPath, DEFAULT_RETURN_TO } from './return-to.js';

/**
 * Default place for the password-login hand-off. The shim serves it, so it sits
 * under `/sso/` — the only prefix the deployment routes here.
 */
export const DEFAULT_PASSWORD_LOGIN_PATH = '/sso/password';

/** Routes the shim already serves; PASSWORD_LOGIN_PATH must not shadow them. */
const RESERVED_SHIM_PATHS: ReadonlySet<string> = new Set([
  '/sso/login',
  '/sso/start',
  '/sso/callback',
  '/sso/healthz',
]);

export interface Config {
  /** Public origin of Docmost and the shim, e.g. https://docs.example.com (no path). */
  appUrl: URL;
  /** Docmost's APP_SECRET: HS256 key for the access JWT. */
  appSecret: string;
  databaseUrl: string;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  /** Lower-cased email domains allowed to sign in. */
  allowedDomains: string[];
  /**
   * Group names a newly created user is added to, in addition to the workspace's
   * default group. Names are matched case-sensitively against `groups.name` in
   * Docmost (its UI allows any casing, and `groups_name_workspace_id_unique` is
   * case-sensitive too). Existing users are left alone: their group membership is
   * an admin's business, not the shim's.
   */
  defaultGroupNames: string[];
  /** Session/JWT/cookie lifetime in milliseconds; must equal Docmost's JWT_TOKEN_EXPIRES_IN. */
  sessionTtlMs: number;
  port: number;
  host: string;
  /**
   * Fastify trustProxy: comma-separated addresses/CIDRs/proxy-addr presets
   * whose X-Forwarded-For / -Proto entries are trusted, or true/false.
   */
  trustProxy: boolean | string;
  /** Development only: allow an http:// OIDC issuer (the integration test's mock). */
  oidcAllowInsecure: boolean;
  /** Label for the sign-in button. */
  providerName: string;
  /** Where people land after sign-in when no particular page was requested. */
  defaultReturnTo: string;
  /**
   * Same-origin path that hands the browser to Docmost's own password sign-in,
   * or null when password sign-in is not offered. Default `/sso/password`.
   */
  passwordLoginUrl: string | null;
  /**
   * The path on Docmost itself that renders its password sign-in form. Only the
   * origin matters to the shim; it redirects here. Defaults to `/login`.
   */
  docmostLoginPath: string;
}

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  // vercel/ms (used by Docmost and jsonwebtoken) defines a year as 365.25 days.
  y: 31_557_600_000,
};

/**
 * Parse a duration such as "7d", "12h" or "90d" the way the `ms` package does
 * for the short forms. Bare numbers are rejected: Docmost feeds the same value
 * to jsonwebtoken (where a number means seconds) and to `ms` (where it means
 * milliseconds), so a unit is the only unambiguous form.
 */
export function parseDuration(input: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w|y)\s*$/i.exec(input);
  if (!m) {
    throw new Error(`invalid duration "${input}" (use e.g. 7d, 12h, 30m)`);
  }
  const value = Number(m[1]) * UNIT_MS[m[2]!.toLowerCase()]!;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`invalid duration "${input}"`);
  }
  return Math.round(value);
}

// Private-network peers (the ALB inside the VPC, Docker's bridge gateway, a
// local reverse proxy). The client IP is then the right-most X-Forwarded-For
// entry that is not itself a trusted proxy, so client-supplied entries are ignored.
export const DEFAULT_TRUST_PROXY = 'loopback,linklocal,uniquelocal';

/**
 * `SSO_DEFAULT_GROUPS`: comma-separated Docmost group names a *newly created*
 * user joins, on top of the workspace's default group.
 *
 * Empty or absent means "default group only", which is the historical behaviour.
 * Names are compared exactly as written (see `Config.defaultGroupNames`), so they
 * are trimmed but not case-folded; a name containing a comma cannot be expressed,
 * which is why commas are the only separator. Docmost enforces a unique
 * (name, workspace) pair itself, so duplicates here are collapsed rather than
 * rejected: `A,A` and `A` mean the same thing to an operator.
 */
export function parseDefaultGroups(v: string | undefined): string[] {
  if (v === undefined || v.trim() === '') return [];
  const names = v
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  if (names.length === 0) return [];
  for (const name of names) {
    // Docmost's group name column is a plain varchar with no documented limit,
    // but its forms cap names well below this; reject obvious mistakes early.
    if (name.length > 100) {
      throw new Error(`SSO_DEFAULT_GROUPS: group name too long (${name.slice(0, 20)}...)`);
    }
    if (/\p{Cc}/u.test(name)) {
      throw new Error('SSO_DEFAULT_GROUPS: group name contains control characters');
    }
  }
  return [...new Set(names)];
}

function parseTrustProxy(v: string | undefined): boolean | string {
  if (v === undefined || v === '') return DEFAULT_TRUST_PROXY;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^\d+$/.test(v)) {
    // Fastify fails closed on hop counts (it cannot validate the peer).
    throw new Error('TRUST_PROXY must be addresses/CIDRs/presets or true/false, not a hop count');
  }
  return v;
}

/**
 * Where the "use a password instead" link points.
 *
 * The link is served by this shim, so it must live under `/sso/` (that is the
 * only prefix routed here). `checkPath` is deliberately not used: it refuses
 * `/sso/*` precisely because a *return target* must never bounce back into the
 * sign-in machinery, whereas this is a route the shim owns.
 *
 * `PASSWORD_LOGIN_PATH=` (empty) turns the link off entirely, which is the
 * right choice when password sign-in is blocked at the proxy on purpose.
 */
export function parsePasswordLogin(env: NodeJS.ProcessEnv, appUrl: URL): string | null {
  const raw = env.PASSWORD_LOGIN_PATH;
  if (raw === '') return null;

  const value = raw ?? DEFAULT_PASSWORD_LOGIN_PATH;
  if (!/^\/sso\/[A-Za-z0-9._~-]+$/.test(value)) {
    throw new Error(
      'PASSWORD_LOGIN_PATH must be a single path segment under /sso/, e.g. /sso/password',
    );
  }
  if (RESERVED_SHIM_PATHS.has(value)) {
    throw new Error(`PASSWORD_LOGIN_PATH must not reuse a reserved route (${value})`);
  }
  // A path that cannot be its own same-origin request is a configuration error.
  const resolved = new URL(value, appUrl);
  if (resolved.origin !== appUrl.origin) {
    throw new Error('PASSWORD_LOGIN_PATH must be a same-origin path');
  }
  return value;
}

/**
 * Docmost's own sign-in route (`APP_ROUTE.AUTH.LOGIN`, `/login`).
 *
 * Validated here rather than with `checkPath`, which refuses `/login` on
 * purpose: that rule guards *return targets*, while this is the destination we
 * deliberately send a signed-out browser to.
 */
export function parseDocmostLoginPath(env: NodeJS.ProcessEnv, appUrl: URL): string {
  const value = env.DOCMOST_LOGIN_PATH || '/login';
  if (!/^\/[A-Za-z0-9._~/-]*$/.test(value) || value.startsWith('//')) {
    throw new Error('DOCMOST_LOGIN_PATH must be a same-origin path such as /login');
  }
  if (value === '/sso' || value.startsWith('/sso/')) {
    throw new Error('DOCMOST_LOGIN_PATH must not point back into the shim');
  }
  const resolved = new URL(value, appUrl);
  if (resolved.origin !== appUrl.origin) {
    throw new Error('DOCMOST_LOGIN_PATH must be a same-origin path');
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing: string[] = [];
  const req = (name: string): string => {
    const v = env[name];
    if (!v) missing.push(name);
    return v ?? '';
  };

  const appUrlRaw = req('APP_URL');
  const appSecret = req('APP_SECRET');
  const databaseUrl = req('DATABASE_URL');
  const oidcIssuer = req('OIDC_ISSUER');
  const oidcClientId = req('OIDC_CLIENT_ID');
  const oidcClientSecret = req('OIDC_CLIENT_SECRET');
  const domainsRaw = req('SSO_ALLOWED_DOMAINS');
  const ttlRaw = req('SESSION_TTL');
  if (missing.length) {
    throw new Error(`missing required environment: ${missing.join(', ')}`);
  }

  const parsed = new URL(appUrlRaw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('APP_URL must be http(s)');
  }
  // Docmost uses only the origin of APP_URL; so do we.
  const appUrl = new URL(parsed.origin);

  if (appSecret.length < 32) {
    throw new Error('APP_SECRET must be at least 32 characters');
  }

  const allowedDomains = domainsRaw
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  if (allowedDomains.length === 0) {
    throw new Error('SSO_ALLOWED_DOMAINS must list at least one domain');
  }
  if (allowedDomains.includes(ANY_DOMAIN) && allowedDomains.length > 1) {
    throw new Error(`SSO_ALLOWED_DOMAINS: '${ANY_DOMAIN}' allows every domain and must be the only entry`);
  }

  const port = Number(env.PORT ?? '8080');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('PORT must be a valid port number');
  }

  const defaultReturnTo = env.SSO_DEFAULT_RETURN_TO || DEFAULT_RETURN_TO;
  if (checkPath(defaultReturnTo, appUrl) !== defaultReturnTo) {
    throw new Error('SSO_DEFAULT_RETURN_TO must be a same-origin path such as /s/general/p/home-abc123');
  }

  const passwordLoginUrl = parsePasswordLogin(env, appUrl);
  const docmostLoginPath = parseDocmostLoginPath(env, appUrl);

  return {
    appUrl,
    appSecret,
    databaseUrl,
    oidcIssuer,
    oidcClientId,
    oidcClientSecret,
    allowedDomains,
    defaultGroupNames: parseDefaultGroups(env.SSO_DEFAULT_GROUPS),
    sessionTtlMs: parseDuration(ttlRaw),
    port,
    host: env.HOST ?? '0.0.0.0',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    oidcAllowInsecure: env.OIDC_ALLOW_INSECURE_ISSUER === 'true',
    providerName: env.SSO_PROVIDER_NAME || 'Google',
    defaultReturnTo,
    passwordLoginUrl,
    docmostLoginPath,
  };
}
