import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jwtVerify } from 'jose';
import { loadConfig } from '../../src/config.js';
import { RefusedError, type SignInInput, type SignInResult } from '../../src/docmost.js';
import type { FlowState } from '../../src/flow-cookie.js';
import type { IdClaims } from '../../src/claims.js';
import { buildApp, type Deps } from '../../src/server.js';

const SECRET = 's'.repeat(48);

function setup(
  over: {
    claims?: IdClaims;
    signIn?: (i: SignInInput) => Promise<SignInResult>;
    dbReachable?: boolean;
    completeError?: unknown;
    passwordLoginPath?: string;
    defaultGroups?: string;
  } = {},
) {
  const config = loadConfig({
    APP_URL: 'https://docs.example.com/',
    APP_SECRET: SECRET,
    DATABASE_URL: 'postgres://x@localhost/x',
    OIDC_ISSUER: 'https://accounts.google.com',
    OIDC_CLIENT_ID: 'cid',
    OIDC_CLIENT_SECRET: 'csecret',
    SSO_ALLOWED_DOMAINS: 'example.com',
    SESSION_TTL: '7d',
    ...(over.passwordLoginPath !== undefined ? { PASSWORD_LOGIN_PATH: over.passwordLoginPath } : {}),
    ...(over.defaultGroups !== undefined ? { SSO_DEFAULT_GROUPS: over.defaultGroups } : {}),
  });
  const logs: Record<string, unknown>[] = [];
  const signIns: SignInInput[] = [];
  let lastFlow: FlowState | undefined;
  const deps: Deps = {
    config,
    oidc: {
      async begin(returnTo) {
        lastFlow = { state: 'st', nonce: 'no', codeVerifier: 'cv', returnTo };
        return { url: new URL('https://idp.example/auth?state=st'), flow: lastFlow };
      },
      async complete(url, flow) {
        assert.equal(url.origin + url.pathname, 'https://docs.example.com/sso/callback');
        assert.equal(flow.state, 'st');
        if (over.completeError !== undefined) throw over.completeError;
        return (
          over.claims ?? { iss: 'https://accounts.google.com', email: 'Bob@example.com', email_verified: true, hd: 'example.com', name: 'Bob' }
        );
      },
    },
    db: {
      async signIn(input) {
        signIns.push(input);
        if (over.signIn) return over.signIn(input);
        return {
          userId: 'u-1',
          email: input.email,
          workspaceId: 'w-1',
          sessionId: 'sess-1',
          expiresAt: new Date(Date.now() + config.sessionTtlMs),
          created: true,
          groupsJoined: ['Everyone', ...(input.joinGroupNames ?? [])],
        };
      },
      async checkSchema() {
        return over.dbReachable === false
          ? { ok: false, migration: null, error: 'database check failed (ECONNREFUSED)' }
          : { ok: true, migration: '20261129T011117-diagram-attachments' };
      },
    },
    log: (e) => logs.push(e),
  };
  return { app: buildApp(deps), logs, signIns, config };
}

function cookiesOf(res: { headers: Record<string, unknown> }): string[] {
  const h = res.headers['set-cookie'];
  return Array.isArray(h) ? h : h ? [String(h)] : [];
}

async function startFlow(app: ReturnType<typeof setup>['app'], query = '') {
  const res = await app.inject({ method: 'GET', url: `/sso/start${query}` });
  assert.equal(res.statusCode, 302);
  const flowCookie = cookiesOf(res).find((c) => c.startsWith('docmost_sso_flow='))!;
  assert.ok(flowCookie);
  assert.match(flowCookie, /HttpOnly/);
  assert.match(flowCookie, /Secure/);
  assert.match(flowCookie, /SameSite=Lax/);
  assert.match(flowCookie, /Path=\/sso\//);
  return flowCookie.split(';')[0]!;
}

test('login page shows a button and does not auto-redirect', async () => {
  // Password embed disabled -> plain card with just the provider button.
  const { app } = setup({ passwordLoginPath: '' });
  const res = await app.inject({ method: 'GET', url: '/sso/login?redirect=/s/x' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Sign in with Google/);
  assert.match(res.body, /href="\/sso\/start\?redirect=%2Fs%2Fx"/);
  assert.doesNotMatch(res.body, /<iframe/);
  const auto = await app.inject({ method: 'GET', url: '/sso/login?auto=1' });
  assert.equal(auto.statusCode, 302);
  assert.equal(auto.headers.location, '/sso/start');
});

test('callback: success sets the Docmost auth cookie and redirects to returnTo', async () => {
  const { app, logs, signIns } = setup();
  const flow = await startFlow(app, '?redirect=/s/general');
  const res = await app.inject({
    method: 'GET',
    url: '/sso/callback?code=c&state=st',
    headers: { cookie: flow, 'x-forwarded-for': '6.6.6.6, 203.0.113.9', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36' },
    remoteAddress: '10.0.0.5',
  });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/s/general');
  const auth = cookiesOf(res).find((c) => c.startsWith('authToken='))!;
  assert.ok(auth);
  const attrs = auth.split('; ').slice(1).sort();
  assert.equal(attrs.length, 5);
  assert.ok(attrs.some((a) => /^Expires=/.test(a)));
  assert.deepEqual(attrs.filter((a) => !a.startsWith('Expires=')), ['HttpOnly', 'Path=/', 'SameSite=Lax', 'Secure']);
  const token = auth.split(';')[0]!.slice('authToken='.length);
  const { payload } = await jwtVerify(token, new TextEncoder().encode(SECRET), { issuer: 'Docmost' });
  assert.equal(payload.sub, 'u-1');
  assert.equal(payload.sessionId, 'sess-1');
  assert.equal(payload.type, 'access');
  // Flow cookie cleared.
  assert.ok(cookiesOf(res).some((c) => /^docmost_sso_flow=;/.test(c)));
  assert.equal(signIns[0]!.email, 'bob@example.com');
  // Right-most untrusted hop: a client-supplied left entry (6.6.6.6) is ignored.
  assert.equal(signIns[0]!.ipAddress, '203.0.113.9');
  assert.equal(signIns[0]!.deviceName, 'Chrome on macOS');
  const line = logs.find((l) => l.event === 'signin')!;
  assert.equal(line.outcome, 'success');
  assert.ok(!JSON.stringify(logs).includes(token), 'token must not be logged');
});

test('callback: wrong domain is refused with a plain page, no session', async () => {
  const { app, signIns, logs } = setup({
    claims: { iss: 'https://accounts.google.com', email: 'eve@gmail.com', email_verified: true },
  });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 403);
  assert.match(res.body, /Only @example\.com accounts can sign in here\./);
  assert.ok(!cookiesOf(res).some((c) => c.startsWith('authToken=')));
  assert.equal(signIns.length, 0);
  assert.equal(logs.at(-1)!.reason, 'domain_not_allowed');
});

function fetchFailed(code: string): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
}

test('callback: an unreachable IdP says so, not that verification failed', async () => {
  const { app, logs } = setup({ completeError: fetchFailed('UND_ERR_CONNECT_TIMEOUT') });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 503);
  assert.match(res.body, /could not reach the sign-in service/);
  assert.doesNotMatch(res.body, /could not verify/);
  assert.ok(!cookiesOf(res).some((c) => c.startsWith('authToken=')));
  assert.equal(logs.at(-1)!.reason, 'idp_unreachable');
  assert.match(String(logs.at(-1)!.error), /\(cause UND_ERR_CONNECT_TIMEOUT\)/);
});

test("callback: openid-client's request deadline also counts as unreachable", async () => {
  const deadline = Object.assign(new Error('operation timed out'), { name: 'ClientError', code: 'OAUTH_TIMEOUT' });
  const { app, logs } = setup({ completeError: deadline });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 503);
  assert.equal(logs.at(-1)!.reason, 'idp_unreachable');
});

test('callback: a token the IdP rejects is still a verification failure', async () => {
  const { app, logs } = setup({ completeError: new Error('unexpected ID Token "nonce" claim value') });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 401);
  assert.match(res.body, /could not verify your sign-in/);
  assert.equal(logs.at(-1)!.reason, 'token_validation_failed');
});

test('callback: missing flow cookie is refused before any token exchange', async () => {
  const { app } = setup();
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st' });
  assert.equal(res.statusCode, 400);
  assert.ok(!cookiesOf(res).some((c) => c.startsWith('authToken=')));
});

test('callback: deactivated user is refused', async () => {
  const { app } = setup({ signIn: async () => { throw new RefusedError('account_disabled', 'u-9'); } });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 403);
  assert.match(res.body, /deactivated/);
  assert.ok(!cookiesOf(res).some((c) => c.startsWith('authToken=')));
});

test('callback: SSO_DEFAULT_GROUPS is handed to the database layer', async () => {
  // Contract between config, server and the DB layer: the shim must pass the
  // configured names through, and only they (no invented defaults).
  const { app, signIns } = setup({ defaultGroups: 'Engineering, Docs Team' });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 302);
  assert.deepEqual(signIns[0]!.joinGroupNames, ['Engineering', 'Docs Team']);
});

test('callback: no SSO_DEFAULT_GROUPS means default-group-only, as before', async () => {
  const { app, signIns } = setup();
  const flow = await startFlow(app);
  await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.deepEqual(signIns[0]!.joinGroupNames, []);
});

test('callback: an unresolvable group refuses sign-in and names it in the log', async () => {
  const { app, logs } = setup({
    defaultGroups: 'Engineering',
    signIn: async () => {
      throw new RefusedError('no_target_group', undefined, ['Engineering']);
    },
  });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 403);
  assert.doesNotMatch(res.body, /Engineering/, 'group names stay out of the browser');
  assert.ok(!cookiesOf(res).some((c) => c.startsWith('authToken=')));
  const line = logs.at(-1)!;
  assert.equal(line.reason, 'no_target_group');
  assert.deepEqual(line.groups, ['Engineering']);
});

test('callback: joined groups are logged on success', async () => {
  const { app, logs } = setup({ defaultGroups: 'Engineering' });
  const flow = await startFlow(app);
  await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.deepEqual(logs.at(-1)!.groups, ['Everyone', 'Engineering']);
});

test('healthz reports the migration and never gates on it', async () => {
  // A database newer than anything the shim was written against is fine: the
  // version guard is gone, so sign-in must still be attempted.
  const { app } = setup();
  const h = await app.inject({ method: 'GET', url: '/sso/healthz' });
  assert.equal(h.statusCode, 200);
  assert.equal(h.json().migration, '20261129T011117-diagram-attachments');
  const s = await app.inject({ method: 'GET', url: '/sso/start' });
  assert.equal(s.statusCode, 302);
});

test('healthz is 503 only when the database is unreachable', async () => {
  const { app } = setup({ dbReachable: false });
  const h = await app.inject({ method: 'GET', url: '/sso/healthz' });
  assert.equal(h.statusCode, 503);
  assert.match(h.json().error, /database check failed/);
  // A database outage still refuses the flow rather than starting half of it.
  const s = await app.inject({ method: 'GET', url: '/sso/start' });
  assert.equal(s.statusCode, 503);
});

test('password is the default method, SSO is one click away, and the switcher is prominent', async () => {
  const { app } = setup();
  const page = await app.inject({ method: 'GET', url: '/sso/login' });
  // Password is the default: its panel is visible, the SSO panel is hidden.
  assert.match(page.body, /id="p-password"[^>]*role="tabpanel"[^>]*aria-labelledby="m-password">/);
  assert.doesNotMatch(page.body, /id="p-password"[^>]*hidden/);
  assert.match(page.body, /id="p-sso"[^>]*hidden/);
  assert.match(page.body, /id="m-password"[^>]*aria-selected="true"/);
  assert.match(page.body, /id="m-sso"[^>]*aria-selected="false"/);
  // Prominent, centred segmented control rather than a corner link.
  assert.match(page.body, /class="seg" role="tablist"/);
  assert.match(page.body, /\.seg button \{[^}]*min-width:148px/);
  assert.match(page.body, /\.topbar \{[^}]*align-items:center/);
  assert.match(page.body, /<iframe id="pw-frame" src="\/login\?embed=1"/);
  // No height/width cap: the form fills the panel instead of being boxed.
  assert.match(page.body, /\.panel-pw iframe \{ flex:1 1 auto; width:100%; height:100%/);
  assert.doesNotMatch(page.body, /max-width:460px/);
  // Signing in must escape the frame, never render the wiki inside it.
  assert.match(page.body, /window\.location\.replace\(path \+ search\)/);
  // The SPA navigates without firing load, so the path must also be polled.
  assert.match(page.body, /setInterval\(check, 250\)/);
  assert.match(page.headers['content-security-policy'] as string, /frame-src 'self'/);
  // The page frames another document, so it must not send X-Frame-Options: DENY.
  assert.equal(page.headers['x-frame-options'], undefined);
  // It still cannot be framed by anyone else.
  assert.match(page.headers['content-security-policy'] as string, /frame-ancestors 'none'/);

  // The fallback route still hands the browser over directly.
  const res = await app.inject({ method: 'GET', url: '/sso/password?redirect=/s/general' });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/login?redirect=%2Fs%2Fgeneral');

  const plain = await app.inject({ method: 'GET', url: '/sso/password' });
  assert.equal(plain.statusCode, 302);
  assert.equal(plain.headers.location, '/login');
});

test('error pages keep the strict CSP (no frame-src relaxation)', async () => {
  const { app } = setup();
  const res = await app.inject({ method: 'GET', url: '/nope' });
  assert.equal(res.statusCode, 404);
  const csp = res.headers['content-security-policy'] as string;
  assert.doesNotMatch(csp, /frame-src/);
  assert.match(csp, /default-src 'none'/);
});

test('PASSWORD_LOGIN_PATH empty: no password tab at all', async () => {
  const { app } = setup({ passwordLoginPath: '' });
  const page = await app.inject({ method: 'GET', url: '/sso/login' });
  assert.doesNotMatch(page.body, /id="tab-password"/);
  assert.doesNotMatch(page.body, /<iframe/);
  assert.match(page.body, /Sign in with Google/);
});

test('password sign-in refuses an off-site redirect target', async () => {
  const { app } = setup();
  for (const bad of ['https://evil.example/x', '//evil.example', '/sso/login', '/login']) {
    const res = await app.inject({ method: 'GET', url: `/sso/password?redirect=${encodeURIComponent(bad)}` });
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, '/login', bad);
  }
});

test('already signed in: /sso/login redirects away instead of framing the app', async () => {
  const { app } = setup();
  const { signAccessToken } = await import('../../src/token.js');
  const token = await signAccessToken(
    { userId: 'u-1', email: 'bob@example.com', workspaceId: 'w-1', sessionId: 's1' },
    SECRET,
    60_000,
  );
  const res = await app.inject({
    method: 'GET',
    url: '/sso/login?redirect=/s/general',
    headers: { cookie: `authToken=${token}` },
  });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/s/general');
  // No sign-in page at all, so no frame that could show workspace content.
  assert.equal(res.body, '');

  // A bogus or expired token still shows the page.
  const bad = await app.inject({
    method: 'GET',
    url: '/sso/login',
    headers: { cookie: 'authToken=not-a-token' },
  });
  assert.equal(bad.statusCode, 200);

  // "Sign out" must still reach the page even with a valid cookie.
  const logout = await app.inject({
    method: 'GET',
    url: '/sso/login?logout=1',
    headers: { cookie: `authToken=${token}` },
  });
  assert.equal(logout.statusCode, 200);
  assert.match(logout.body, /signed out/);
});

test('errors never leak stack traces', async () => {
  const { app } = setup({ signIn: async () => { throw new Error('boom at /secret/path.ts:1'); } });
  const flow = await startFlow(app);
  const res = await app.inject({ method: 'GET', url: '/sso/callback?code=c&state=st', headers: { cookie: flow } });
  assert.equal(res.statusCode, 503);
  assert.ok(!res.body.includes('boom'));
});

const BASE_ENV = {
  APP_URL: 'https://docs.example.com/',
  APP_SECRET: SECRET,
  DATABASE_URL: 'postgres://x@localhost/x',
  OIDC_ISSUER: 'https://accounts.google.com',
  OIDC_CLIENT_ID: 'cid',
  OIDC_CLIENT_SECRET: 'csecret',
  SSO_ALLOWED_DOMAINS: 'example.com',
  SESSION_TTL: '7d',
};

test('SSO_DEFAULT_RETURN_TO sets the landing page and defaults to /home', () => {
  assert.equal(loadConfig(BASE_ENV).defaultReturnTo, '/home');
  assert.equal(
    loadConfig({ ...BASE_ENV, SSO_DEFAULT_RETURN_TO: '/s/general/p/home-iQE6WFhsm6' }).defaultReturnTo,
    '/s/general/p/home-iQE6WFhsm6',
  );
});

test('SSO_DEFAULT_RETURN_TO must be a same-origin path', () => {
  for (const bad of ['https://evil.example/', '//evil.example', 'home', '/sso/login']) {
    assert.throws(() => loadConfig({ ...BASE_ENV, SSO_DEFAULT_RETURN_TO: bad }), /SSO_DEFAULT_RETURN_TO/, bad);
  }
});

test("SSO_ALLOWED_DOMAINS='*' allows every domain, and only on its own", () => {
  assert.deepEqual(loadConfig({ ...BASE_ENV, SSO_ALLOWED_DOMAINS: ' * ' }).allowedDomains, ['*']);
  for (const bad of ['*,example.com', 'example.com, *']) {
    assert.throws(() => loadConfig({ ...BASE_ENV, SSO_ALLOWED_DOMAINS: bad }), /must be the only entry/, bad);
  }
});

test('PASSWORD_LOGIN_PATH defaults to /sso/password and can be turned off', () => {
  assert.equal(loadConfig(BASE_ENV).passwordLoginUrl, '/sso/password');
  assert.equal(loadConfig(BASE_ENV).docmostLoginPath, '/login');
  assert.equal(loadConfig({ ...BASE_ENV, PASSWORD_LOGIN_PATH: '/sso/pw' }).passwordLoginUrl, '/sso/pw');
  // Empty means "do not offer password sign-in at all".
  assert.equal(loadConfig({ ...BASE_ENV, PASSWORD_LOGIN_PATH: '' }).passwordLoginUrl, null);
});

test('PASSWORD_LOGIN_PATH must be a single segment under /sso/ and not a live route', () => {
  for (const bad of ['/login', '/sso/', '/sso/a/b', 'https://evil.example/sso/password', '/sso/login', '/soo/password']) {
    assert.throws(() => loadConfig({ ...BASE_ENV, PASSWORD_LOGIN_PATH: bad }), /PASSWORD_LOGIN_PATH/, bad);
  }
});

test('SSO_DEFAULT_GROUPS lists extra groups for new users, defaulting to none', () => {
  assert.deepEqual(loadConfig(BASE_ENV).defaultGroupNames, []);
  assert.deepEqual(loadConfig({ ...BASE_ENV, SSO_DEFAULT_GROUPS: '' }).defaultGroupNames, []);
  assert.deepEqual(loadConfig({ ...BASE_ENV, SSO_DEFAULT_GROUPS: '  ' }).defaultGroupNames, []);
  assert.deepEqual(
    loadConfig({ ...BASE_ENV, SSO_DEFAULT_GROUPS: 'Engineering, Docs Team' }).defaultGroupNames,
    ['Engineering', 'Docs Team'],
  );
  // Case is preserved: groups.name is matched exactly.
  assert.deepEqual(loadConfig({ ...BASE_ENV, SSO_DEFAULT_GROUPS: 'engineering' }).defaultGroupNames, [
    'engineering',
  ]);
  // Duplicates collapse; order is kept.
  assert.deepEqual(loadConfig({ ...BASE_ENV, SSO_DEFAULT_GROUPS: 'A, A,B' }).defaultGroupNames, ['A', 'B']);
});

test('SSO_DEFAULT_GROUPS rejects names that cannot be group names', () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, SSO_DEFAULT_GROUPS: 'a\u0000b' }), /control characters/);
  assert.throws(() => loadConfig({ ...BASE_ENV, SSO_DEFAULT_GROUPS: 'x'.repeat(101) }), /too long/);
});

test('DOCMOST_LOGIN_PATH must stay on our origin and out of the shim', () => {
  assert.equal(loadConfig({ ...BASE_ENV, DOCMOST_LOGIN_PATH: '/signin' }).docmostLoginPath, '/signin');
  for (const bad of ['https://evil.example/login', '//evil.example', 'login', '/sso/login', '/sso']) {
    assert.throws(() => loadConfig({ ...BASE_ENV, DOCMOST_LOGIN_PATH: bad }), /DOCMOST_LOGIN_PATH/, bad);
  }
});
