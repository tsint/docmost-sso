# docmost-sso

A small OpenID Connect sign-in service for self-hosted
[Docmost](https://github.com/docmost/docmost) community edition. People sign
in with your identity provider (tested with Google Workspace; any OIDC
provider such as Authentik, Keycloak or Dex should work, as long as it sends
`email_verified: true`) and land in Docmost with a
normal Docmost session. They never get a Docmost password.

It is an independent program: it contains no Docmost code and talks to
Docmost only through its PostgreSQL database and its `authToken` cookie.

**中文文档：[README.zh-CN.md](README.zh-CN.md)**

> **Status:** tested against Docmost **v0.96.0** through **v0.98.1**. There is no
> schema allow-list any more: the shim runs against whatever Docmost is deployed
> and reports the migration it finds, so a Docmost point release cannot lock
> people out (see [Upgrading Docmost](#upgrading-docmost)).

## How it works

```
browser ─> /sso/login ─> /sso/start ─> IdP ─> /sso/callback ─> 302 /home
                                                  │
                                                  └─ SQL: find-or-create user,
                                                     insert user_sessions row
```

1. `GET /sso/login` shows a prominent segmented switch between **password** and
   **SSO**, defaulting to password. Without a password form to embed (or with
   `PASSWORD_LOGIN_PATH=` empty) it is a plain "Sign in with …" card. It never
   redirects on its own, so Docmost's logout (which goes to `/login`) does not
   sign the user straight back in. `?auto=1` skips the page. `?redirect=/path`
   (the parameter Docmost's own client uses; `returnTo` also works) is carried
   through the flow.
2. `GET /sso/password` (configurable, see `PASSWORD_LOGIN_PATH`) sends the
   browser to Docmost's own sign-in route so people can use an email and
   password instead of the identity provider. The shim only redirects; the
   password never touches it. `?redirect=` is forwarded the same way.
3. `GET /sso/start` starts an authorization-code flow with PKCE. `state`,
   `nonce`, the PKCE verifier and the return path travel in a 10-minute,
   encrypted, `HttpOnly` cookie scoped to `/sso/`.
4. `GET /sso/callback` exchanges the code and validates the ID token
   (issuer, audience, expiry, nonce, state, PKCE), then admits the user only
   if:
   - `email_verified` is `true`;
   - the email's domain is in `SSO_ALLOWED_DOMAINS` (exact match, no
     subdomains), unless that is `*`;
   - when the issuer is Google, the `hd` (hosted domain) claim is present
     and in `SSO_ALLOWED_DOMAINS` (any issuer: an `hd` claim, if sent, must
     be allowed), unless that is `*`, which skips the `hd` check and so
     admits consumer Google accounts.
5. In one transaction it finds the user by lower-cased email in the
   workspace, or creates them the way Docmost's sign-up does (role = the
   workspace's default role, membership of the default "Everyone" group plus
   any groups named in `SSO_DEFAULT_GROUPS`, the workspace's default
   page-edit mode, an unusable random bcrypt password).
   Deactivated or deleted users are refused. It then inserts a real
   `user_sessions` row, signs Docmost's access JWT (HS256 with `APP_SECRET`,
   including the `sessionId`), sets the `authToken` cookie with Docmost's
   exact attributes and redirects to `/home` or the validated return path.
   Because the session is real, Docmost's logout, session list and
   revocation all work.
6. `GET /sso/healthz` returns 200 when the database is reachable, naming the
   newest Docmost migration it sees; 503 only when the database cannot be
   reached. The migration name is reported for troubleshooting and never gates
   sign-in.

Each sign-in outcome is logged as one JSON line (email, user id, created or
existing, refusal reason, the groups joined, client IP). Tokens, codes and
secrets are never logged.

Requests to the IdP (discovery and the code exchange) retry up to three times
when the connection never opens (connect timeout, refused, unreachable, DNS),
because the code has not been presented yet, within openid-client's 30 s
deadline for the request. Failures after the request may have been sent are
not retried. A sign-in that still cannot reach the IdP is
logged as `idp_unreachable` and shown as "Sign-in unavailable", not as a
failed verification.

## Packaging the image

### Published image

Images are published to GitHub Container Registry for `linux/amd64` and
`linux/arm64`. `0.2` is the current release (`2026-12-11`,
`sha256:ebe526de927c8e49d9f344de23a64223d4421676067eb8a30d012fbf0539a141`,
amd64 + arm64):

```yaml
# Next to Docmost in its docker compose file.
services:
  docmost-sso:
    image: ghcr.io/tsint/docmost-sso:0.2
    environment:
      APP_URL: https://docs.example.com     # same as Docmost's
      APP_SECRET: ${APP_SECRET}             # same as Docmost's
      DATABASE_URL: postgresql://docmost:${DB_PASSWORD}@db:5432/docmost
      SESSION_TTL: 7d                       # = Docmost's JWT_TOKEN_EXPIRES_IN
      OIDC_ISSUER: https://auth.example.com/application/o/docmost/
      OIDC_CLIENT_ID: ${OIDC_CLIENT_ID}
      OIDC_CLIENT_SECRET: ${OIDC_CLIENT_SECRET}
      SSO_ALLOWED_DOMAINS: example.com
      SSO_PROVIDER_NAME: Authentik
    restart: unless-stopped
```

For production, pin the digest too:
`ghcr.io/tsint/docmost-sso:0.2@sha256:ebe526de927c…`. Then route `/sso/*` to
it as described below. The image runs as the unprivileged `node` user and has a
built-in health check.

Only the tags that actually exist are `0.1` and `0.2`. The semver tags
(`0.2.0`, `0.2`, `latest`) are produced by CI on a `vX.Y.Z` tag; until that
release workflow runs, pull `:0.2`.

### Building it yourself

```sh
docker build -t docmost-sso:0.2 .
```

The `Dockerfile` is a two-stage build: the build stage runs `npm ci`, `tsc` and
the whole unit test suite, and any failure produces no image at all.

### Pushing to a private registry

The registry address lives only in `.env`, never in `docker-compose.yml`:

```sh
REGISTRY=harbor.example.com/library      # your registry
TAG=0.2

docker login "$REGISTRY"
docker tag docmost-sso:0.2 "$REGISTRY/docmost-sso:$TAG"
docker push "$REGISTRY/docmost-sso:$TAG"
```

```sh
# .env
DOCMOST_SSO_IMAGE=harbor.example.com/library/docmost-sso:0.2
```

> **Never overwrite a tag that has already been pushed.** Use a new tag for
> every build and confirm the target does not exist first:
>
> ```sh
> docker manifest inspect "$REGISTRY/docmost-sso:$TAG"   # expect: no such manifest
> ```
>
> A Harbor project can enforce this: enable the *immutable tag* rule on the
> repository, so an existing tag can never be overwritten by a later push.

### Building without Docker Hub

The `Dockerfile`'s first line, `# syntax=docker/dockerfile:1.7`, makes BuildKit
fetch a frontend image from Docker Hub, which times out on an intranet. The
Dockerfile uses no 1.7-only syntax, so dropping the line is enough:

```sh
grep -v '^# syntax=docker/dockerfile' Dockerfile > /tmp/Dockerfile.nosyntax
docker build -t docmost-sso:0.2 -f /tmp/Dockerfile.nosyntax .
```

An intranet build also needs the base image pointed at an internal mirror:

```sh
docker build --build-arg NODE_IMAGE=harbor.example.com/library/node:22-alpine \
  -t docmost-sso:0.2 -f /tmp/Dockerfile.nosyntax .
```

### Multi-arch

```sh
docker buildx build --platform linux/amd64,linux/arm64 \
  -t "$REGISTRY/docmost-sso:$TAG" --push .
```

## Deployment

### The complete stack

`deploy/` holds a ready-to-run stack: an nginx gateway, the shim, Docmost,
PostgreSQL and Redis.

```sh
cd deploy
cp .env.example .env
vi .env              # at least DOCMOST_SSO_IMAGE / APP_SECRET / PG_PASSWORD / OIDC_* / APP_URL
docker compose up -d
```

Verify it came up:

```sh
curl -I http://<host>:3000/api/health      # 200, from Docmost
curl    http://<host>:3000/sso/healthz     # {"status":"ok","migration":"..."}
curl -I http://<host>:3000/login           # 302 → /sso/login (top-level navigation)
curl -s http://<host>:3000/sso/login | grep -c 'class="seg"'   # 1: the page has the switch
```

The first visit needs Docmost's setup flow, in a browser, to create the
workspace and its admin.

Every variable in `.env.example` is marked with the layer it applies to:

| Marker | Meaning |
| --- | --- |
| `[compose]` | orchestration only |
| `[shim]` | passed to the docmost-sso container |
| `[docmost]` | passed to the Docmost container |

See [`deploy/README.md`](deploy/README.md) for the full deployment notes.

### Routing

Route `/sso/*` on Docmost's public origin to this service. The shim must share
Docmost's origin because the cookie it sets is Docmost's session cookie, and the
password panel embeds Docmost's `/login`, which needs same-origin. Register
`<APP_URL>/sso/callback` as the redirect URI at your IdP.

**The shim must not expose its own port.** Only `/sso/*` goes to it; everything
else has to reach Docmost, or `/home` and `/api/*` all 404.

**Password sign-in changes the `/login` rule.** The old advice — redirect
`/login` to `/sso/login` — also catches the page Docmost renders its own password
form on, so anyone who wants a password is bounced into SSO (or into a loop, if
the shim also links back). Choose one of the two shapes below.

*Let both methods work* (the shim hands the browser to Docmost's form). Distinguish
a top-level navigation from the shim's own iframe with an explicit `?embed=1`
parameter, never a request header — browsers send `Sec-Fetch-Dest` as `empty`,
`frame` or nothing depending on context, and any of those produces a redirect loop
inside the frame:

```nginx
# Top-level navigation to / (or /login without embed=1) goes to SSO;
# the shim's own iframe request (?embed=1) is passed through to Docmost.
# nginx forbids proxy_pass with a URI inside if{}, so the pass-through branch
# is reached through error_page — the same trick deploy/nginx.conf uses.
location = /login {
    error_page 418 = @docmost_login;
    if ($arg_embed != 1) { return 418; }
    proxy_pass http://docmost:3000/login$is_args$args;
}
location @docmost_login { return 302 /sso/login$is_args$args; }

location /sso/ {
    proxy_pass http://docmost-sso:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
# Everything else goes to Docmost.
location / {
    proxy_pass http://docmost:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;          # /socket.io/ realtime collab
    proxy_set_header Connection $connection_upgrade;
}
```

The stack in `deploy/` does exactly this, with a `map` for the WebSocket
`Connection` header and for stripping `embed=1` before forwarding.

*Force SSO* — keep the redirect **and** set `PASSWORD_LOGIN_PATH=` (empty), so
the shim does not advertise a link that would bounce:

```nginx
location = /login {
    return 302 /sso/login$is_args$args;
}
```

To keep password sign-in for break-glass access only, leave the routing above
alone and block Docmost's password *API* endpoints (`/api/auth/login`,
`/api/auth/forgot-password`, `/api/auth/password-reset`, `/api/auth/setup`) at
the proxy for everyone except a break-glass network.

### Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `APP_URL` | yes | Docmost's public URL (same value as Docmost's). Only the origin is used. |
| `APP_SECRET` | yes | Docmost's `APP_SECRET` (signs the session JWT), identical on both sides, ≥ 32 characters. |
| `DATABASE_URL` | yes | Docmost's PostgreSQL database. See TLS below. |
| `SESSION_TTL` | yes | Must equal Docmost's `JWT_TOKEN_EXPIRES_IN`, e.g. `7d`. A unit is required (`ms s m h d w y`). |
| `OIDC_ISSUER` | yes | e.g. `https://accounts.google.com`. Must match the discovery document's `issuer` exactly. |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | yes | The OIDC client. |
| `SSO_ALLOWED_DOMAINS` | yes | Comma-separated email domains, e.g. `example.com`. `*` on its own allows every domain (and skips the `hd` check); use it only when the IdP already decides who may sign in, e.g. an application bound to a group. |
| `SSO_DEFAULT_GROUPS` | no | Comma-separated Docmost group names. A **newly created** user joins each of them in addition to the default "Everyone" group. Names are case-sensitive and must already exist; a name that does not resolve refuses the sign-in (the log names the missing groups). Empty = default group only. Existing users are never moved. |
| `PORT` | no | Listen port, default `8080`. `HOST` defaults to `0.0.0.0`. |
| `TRUST_PROXY` | no | Proxies whose `X-Forwarded-For` is trusted: comma-separated addresses, CIDRs or the presets `loopback`, `linklocal`, `uniquelocal`; or `true`/`false`. Default `loopback,linklocal,uniquelocal`. Used only for the session's IP address. |
| `SSO_PROVIDER_NAME` | no | Button label, default `Google`. |
| `PASSWORD_LOGIN_PATH` | no | Path (on this shim) that sends the browser to Docmost's password form. Must be one segment under `/sso/`; default `/sso/password`. Set it to empty (`PASSWORD_LOGIN_PATH=`) to offer SSO only. |
| `DOCMOST_LOGIN_PATH` | no | Docmost's own sign-in route, default `/login`. Change it only if you mount Docmost under a different path. |
| `SSO_DEFAULT_RETURN_TO` | no | Where people land after signing in when they weren't heading to a specific page. A same-origin path, default `/home`. |
| `OIDC_ALLOW_INSECURE_ISSUER` | no | `true` allows an `http://` issuer. Tests or intranet HTTP only. |

Redirect URIs and cookies are always derived from `APP_URL`, never from
`Host` or `X-Forwarded-*` headers.

### Database TLS

`sslmode` follows libpq semantics:

- `sslmode=disable` (or absent): no TLS.
- `sslmode=require`: encrypted, certificate **not** verified.
- `sslmode=verify-ca&sslrootcert=<file>`: chain verified, host name not.
- `sslmode=verify-full&sslrootcert=<file>`: chain and host name verified.

Mount the CA file into the container (read-only) and point `sslrootcert`
at it. For Amazon RDS, use the
[global bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem):
`verify-full` against the RDS endpoint name, `verify-ca` through a CNAME
(whose name is not on the RDS certificate).

### Making someone an admin

The shim creates users with the workspace's default role (normally
`member`). Promote in Docmost's UI, or in SQL:

```sql
UPDATE users SET role = 'admin' WHERE email = 'someone@example.com';
```

### Putting new users into groups

By default a user the shim creates joins only the workspace's default group
("Everyone"). To put every SSO-created user into one or more further groups:

```sh
SSO_DEFAULT_GROUPS=Engineering
SSO_DEFAULT_GROUPS=Engineering, Docs Team
```

Behaviour worth knowing:

- **New users only.** An existing user's group membership is an admin's
  business; the shim never rewrites it on sign-in.
- **Names must exist and are case-sensitive.** Create the group in Docmost
  (`Settings → Groups`) first, then name it here. A name that does not resolve
  refuses the whole sign-in (`reason: no_target_group`, with the missing names
  in the log) instead of quietly dropping the person into fewer groups.
- The default group is always joined; `SSO_DEFAULT_GROUPS` is additive. Naming
  the default group as well is harmless (`ON CONFLICT DO NOTHING`).
- The success log line lists the groups actually joined in `groups`.

Mapping is by **name**, because `(name, workspace_id)` is the unique key — the
same handle an admin sees. Dynamic mapping from an IdP claim (OIDC `groups`) is
not implemented.

## Upgrading Docmost

The shim writes Docmost's tables directly, so a Docmost upgrade is still worth
checking, but it no longer breaks sign-in on its own:

1. Bump the Docmost image in `test/integration/docker-compose.yml` (and
   `DOCMOST_IMAGE` in `deploy/.env` if you use that stack).
2. Run the integration test (below). Read the new migrations for changes to
   `users`, `groups`, `group_users`, `user_sessions` and `workspaces`, and to
   Docmost's sign-up, session and JWT code.

There is no allow-list to update. `/sso/healthz` reports the newest migration it
finds so you can confirm what a deployment is actually running; it returns 503
only when the database is unreachable, never because the schema is newer than
the shim.

That is a deliberate trade-off: the shim had pinned the newest migration name,
so every Docmost point release refused all sign-ins until a matching shim
release shipped. v0.98.1 is the worked example — its four new migrations only
touch `oauth_tokens`, `base_row_links`, `spaces` and `attachments`, while the
columns the shim uses were untouched. If a future migration *does* change a
column the shim writes, that shows up in the integration test, not as a silent
lockout.

## Development

```sh
npm ci
npm test                  # build + unit tests
npm run test:integration  # Docker: Docmost + Postgres + Redis + shim + mock IdP
```

The integration test boots the pinned Docmost image, creates the workspace
through Docmost's setup API, and signs in through the shim against
[mock-oauth2-server](https://github.com/navikt/mock-oauth2-server): an
existing admin, a new user (created as a member of the default group and of the
groups in `SSO_DEFAULT_GROUPS`), an existing user whose groups are left alone, a
missing group refusing sign-in, a refused domain, an unverified email, a replayed
callback, logout revoking the session, and a deactivated user. It removes its
containers and volumes when done.

## Releasing

Push a tag `vX.Y.Z` matching `package.json`'s version. CI runs the unit and
integration tests, then publishes `ghcr.io/tsint/docmost-sso:X.Y.Z`,
`:X.Y` and `:latest`.

## Licence

[MIT](LICENSE). docmost-sso is not affiliated with Docmost and contains no
Docmost code.
