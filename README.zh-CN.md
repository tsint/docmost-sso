# docmost-sso

[English](README.md) | 中文

一个面向自托管 [Docmost](https://github.com/docmost/docmost) 社区版的轻量级
OpenID Connect 登录服务。用户通过你的身份提供方（IdP）登录（已用 Google Workspace
测试；Authentik、Keycloak、Dex 等任何 OIDC 提供方都应可用，只要它下发
`email_verified: true`），然后带着一个正常的
Docmost 会话进入 Docmost，全程不需要 Docmost 密码。

它是一个独立程序：不包含任何 Docmost 代码，只通过 PostgreSQL 数据库和
`authToken` cookie 与 Docmost 交互。

> **支持范围**：已测试 Docmost **v0.96.0 ～ v0.98.1**。现在不再有 schema 白名单：
> shim 会跟随你部署的任意 Docmost 版本运行，只上报它看到的迁移版本，因此
> Docmost 的补丁版本升级不会再把用户挡在门外（见[升级 Docmost](#升级-docmost)）。

## 工作原理

```
浏览器 ─> /sso/login ─> /sso/start ─> IdP ─> /sso/callback ─> 302 /home
                                                  │
                                                  └─ SQL：查找或创建用户、
                                                     写入 user_sessions 行
```

1. `GET /sso/login` 显示一个显眼的分段切换器，在**密码登录**和 **SSO** 之间切换，
   默认密码登录。没有可内嵌的密码表单时（或 `PASSWORD_LOGIN_PATH=` 置空），
   退化成一个只有「Sign in with …」的卡片。它从不自动跳转，因此 Docmost 的登出
   （跳 `/login`）不会把用户直接又签回去。`?auto=1` 跳过页面直接进 SSO。
   `?redirect=/path`（Docmost 客户端使用的参数；`returnTo` 亦可）会贯穿整个流程。
2. `GET /sso/password`（路径可配置，见 `PASSWORD_LOGIN_PATH`）把浏览器交给
   Docmost 自己的登录路由，让用户可以用邮箱密码登录而不是走 IdP。shim 只做跳转，
   从不接触密码。`?redirect=` 同样原样转发。
3. `GET /sso/start` 发起带 PKCE 的授权码流程。`state`、`nonce`、PKCE verifier 和
   返回路径放在一个 10 分钟有效、加密、`HttpOnly` 且限定 `/sso/` 的 cookie 里。
4. `GET /sso/callback` 换取 code 并校验 ID token（issuer、audience、过期时间、
   nonce、state、PKCE），只有满足以下条件才放行：
   - `email_verified` 为 `true`；
   - 邮箱域在 `SSO_ALLOWED_DOMAINS` 中（精确匹配，不含子域），除非该值为 `*`；
   - issuer 为 Google 时，`hd`（托管域）声明必须存在且在 `SSO_ALLOWED_DOMAINS`
     中（对任意 issuer：只要带了 `hd`，就必须被允许），除非值为 `*`——此时跳过
     `hd` 检查，因此也放行消费级 Google 账号。
5. 在同一个事务里按小写邮箱查找用户，或按 Docmost 注册逻辑创建用户
   （角色 = 工作区默认角色、加入默认 "Everyone" 组以及 `SSO_DEFAULT_GROUPS`
   里列出的组、继承工作区默认页面编辑模式、写入一个不可用的随机 bcrypt
   密码）。已停用或已删除的用户会被拒绝。
   随后插入真实的 `user_sessions` 行，用 `APP_SECRET` 签发 HS256 的 Docmost
   访问 JWT（包含 `sessionId`），按 Docmost 完全一致的属性设置 `authToken`
   cookie，并重定向到 `/home` 或校验过的返回路径。因为会话是真实的，Docmost
   的登出、会话列表和吊销全部照常工作。
6. `GET /sso/healthz` 在数据库可达时返回 200，并给出它看到的最新 Docmost 迁移名；
   数据库不可达时返回 503。迁移名仅用于排错，从不参与放行判断。

每次登录结果都会输出一行 JSON 日志（邮箱、用户 id、新建或已存在、拒绝原因、
实际加入的组、客户端 IP）。Token、code 和密钥永不写入日志。

对 IdP 的请求（discovery 与换取 code）在**连接始终未建立**时（连接超时、被拒绝、
不可达、DNS）最多重试三次，因为此时 code 还没提交过，且仍在 openid-client 给
单个请求的 30 秒期限内。请求可能已经发出之后的失败不重试。仍然连不上 IdP 的
登录会记为 `idp_unreachable`，页面显示「Sign-in unavailable」，而不是校验失败。

## 打包镜像

### 使用已发布镜像

镜像发布到 GitHub Container Registry，覆盖 `linux/amd64` 和 `linux/arm64`。
当前版本是 `0.2`（`2026-12-11`，
`sha256:ebe526de927c8e49d9f344de23a64223d4421676067eb8a30d012fbf0539a141`，
含 amd64 + arm64）：

```yaml
# 放在 Docmost 的 docker compose 文件里。
services:
  docmost-sso:
    image: ghcr.io/tsint/docmost-sso:0.2
    environment:
      APP_URL: https://docs.example.com     # 与 Docmost 的值相同
      APP_SECRET: ${APP_SECRET}             # 与 Docmost 的值相同
      DATABASE_URL: postgresql://docmost:${DB_PASSWORD}@db:5432/docmost
      SESSION_TTL: 7d                       # = Docmost 的 JWT_TOKEN_EXPIRES_IN
      OIDC_ISSUER: https://auth.example.com/application/o/docmost/
      OIDC_CLIENT_ID: ${OIDC_CLIENT_ID}
      OIDC_CLIENT_SECRET: ${OIDC_CLIENT_SECRET}
      SSO_ALLOWED_DOMAINS: example.com
      SSO_PROVIDER_NAME: Authentik
    restart: unless-stopped
```

生产环境建议再钉住 digest：
`ghcr.io/tsint/docmost-sso:0.2@sha256:ebe526de927c…`。然后按下文把 `/sso/*`
路由给它。镜像以非特权 `node` 用户运行，内置健康检查。

实际存在的 tag 只有 `0.1` 和 `0.2`。`0.2.0`、`0.2`、`latest` 这类 semver tag
要由 CI 在推送 `vX.Y.Z` 时产出；在那之前请拉 `:0.2`。

### 自行构建

```sh
docker build -t docmost-sso:0.2 .
```

`Dockerfile` 是两阶段构建：构建阶段执行 `npm ci`、`tsc` 和全部单元测试，
任何一步失败都不会产出镜像。

### 推送到私有仓库

私有仓库地址只写在 `.env`，不写进 `docker-compose.yml`：

```sh
REGISTRY=harbor.example.com/library      # 换成你的仓库
TAG=0.2

docker login "$REGISTRY"
docker tag docmost-sso:0.2 "$REGISTRY/docmost-sso:$TAG"
docker push "$REGISTRY/docmost-sso:$TAG"
```

```sh
# .env
DOCMOST_SSO_IMAGE=harbor.example.com/library/docmost-sso:0.2
```

> **绝不覆盖已推送的 tag。** 每次构建都用新 tag，推送前先确认目标 tag 不存在：
>
> ```sh
> docker manifest inspect "$REGISTRY/docmost-sso:$TAG"   # 期望：no such manifest
> ```
>
> 这件事可以在仓库侧强制：在 Harbor 给该仓库启用 immutable tag 规则，
> 已存在的 tag 就无法被后续 push 覆盖。

### 内网/离线构建

`Dockerfile` 首行的 `# syntax=docker/dockerfile:1.7` 会让 BuildKit 去 Docker Hub
拉取前端镜像，内网会超时。该 Dockerfile 未使用 1.7 专有语法，去掉该行即可：

```sh
grep -v '^# syntax=docker/dockerfile' Dockerfile > /tmp/Dockerfile.nosyntax
docker build -t docmost-sso:0.2 -f /tmp/Dockerfile.nosyntax .
```

内网还需把基础镜像指向自己的代理：

```sh
docker build --build-arg NODE_IMAGE=harbor.example.com/library/node:22-alpine \
  -t docmost-sso:0.2 -f /tmp/Dockerfile.nosyntax .
```

### 多架构

```sh
docker buildx build --platform linux/amd64,linux/arm64 \
  -t "$REGISTRY/docmost-sso:$TAG" --push .
```

## 部署

### 完整栈

`deploy/` 目录下有一套可直接运行的编排，包含 nginx 网关、shim、Docmost、
PostgreSQL 和 Redis。

```sh
cd deploy
cp .env.example .env
vi .env              # 至少填 DOCMOST_SSO_IMAGE / APP_SECRET / PG_PASSWORD / OIDC_* / APP_URL
docker compose up -d
```

启动后验证：

```sh
curl -I http://<host>:3000/api/health      # 200，来自 Docmost
curl    http://<host>:3000/sso/healthz     # {"status":"ok","migration":"..."}
curl -I http://<host>:3000/login           # 302 → /sso/login（顶层导航）
curl -s http://<host>:3000/sso/login | grep -c 'class="seg"'   # 1，说明是带切换器的登录页
```

首次访问需要在浏览器里走 Docmost 的 setup 流程创建工作区和管理员。

`.env.example` 里每个变量都标注了它作用于哪一层：

| 标记 | 含义 |
| --- | --- |
| `[compose]` | 只在编排层使用 |
| `[shim]` | 传入 docmost-sso 容器 |
| `[docmost]` | 传入 Docmost 容器 |

完整部署说明见 [`deploy/README.md`](deploy/README.md)。

### 路由

把 Docmost 公开源上的 `/sso/*` 路由到这个服务。shim 必须与 Docmost **同源**，
因为 shim 设置的是 Docmost 的会话 cookie，而且密码面板要内嵌 Docmost 的
`/login`，同样依赖同源。在 IdP 里登记 `<APP_URL>/sso/callback` 作为 Redirect URI。

**shim 不要自己暴露端口。** 只有 `/sso/*` 走它，其余全部必须到达 Docmost，
否则 `/home`、`/api/*` 会全部 404。

**密码登录改变了 `/login` 的规则。** 旧建议「把 `/login` 重定向到 `/sso/login`」
会连 Docmost 渲染自己密码表单的那个页面一起吃掉，想要密码登录的人会被弹进 SSO
（如果 shim 又链回来，还会成环）。下面两种形态选一种。

*两种方式共存*（shim 把浏览器交给 Docmost 的表单）。用显式的 `?embed=1` 参数
区分顶层导航和 shim 自己的 iframe，**绝不能用请求头**——浏览器在不同场景下会把
`Sec-Fetch-Dest` 发成 `empty`、`frame` 或干脆不发，任何一种都会让 frame 里拿到
302 再嵌自己，形成无限递归：

```nginx
# 顶层导航到 /（或没带 embed=1 的 /login）走 SSO；
# shim 自己的 iframe 请求（?embed=1）放行给 Docmost。
# nginx 不允许 if{} 里带 URI 的 proxy_pass，所以放行分支用 error_page 绕，
# 与 deploy/nginx.conf 的做法一致。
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
# 其余全部交给 Docmost。
location / {
    proxy_pass http://docmost:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;          # /socket.io/ 实时协作
    proxy_set_header Connection $connection_upgrade;
}
```

`deploy/` 里的编排就是这么做的，并用 `map` 处理 WebSocket 的 `Connection` 头，
以及在转发前摘掉 `embed=1`。

*强制只走 SSO*——保留重定向，**同时**把 `PASSWORD_LOGIN_PATH=` 设为空，
否则登录页会有一个点进去就被弹回来的面板：

```nginx
location = /login {
    return 302 /sso/login$is_args$args;
}
```

若只想把密码登录留作应急（break-glass），保留上面的路由，在代理层对
`/api/auth/login`、`/api/auth/forgot-password`、`/api/auth/password-reset`、
`/api/auth/setup` 这些密码**API** 端点设限，只放行应急网络。

### 配置

| 变量 | 必填 | 含义 |
| --- | --- | --- |
| `APP_URL` | 是 | Docmost 的公开地址（与 Docmost 的值相同）。只取 origin。 |
| `APP_SECRET` | 是 | Docmost 的 `APP_SECRET`（用于签发会话 JWT），两边必须一致，≥ 32 字符。 |
| `DATABASE_URL` | 是 | Docmost 的 PostgreSQL 数据库。TLS 见下文。 |
| `SESSION_TTL` | 是 | 必须等于 Docmost 的 `JWT_TOKEN_EXPIRES_IN`，如 `7d`。必须带单位（`ms s m h d w y`）。 |
| `OIDC_ISSUER` | 是 | 如 `https://accounts.google.com`。必须与 discovery 文档里的 `issuer` 完全一致。 |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | 是 | OIDC 客户端凭据。 |
| `SSO_ALLOWED_DOMAINS` | 是 | 逗号分隔的邮箱域，如 `example.com`。单独一个 `*` 表示允许所有域（并跳过 `hd` 检查）；仅当 IdP 已决定谁可登录时（如应用绑定了群组）才用它。 |
| `SSO_DEFAULT_GROUPS` | 否 | 逗号分隔的 Docmost 组名。**新建**用户除默认 "Everyone" 组外，还会加入这些组。组名区分大小写且必须已存在；解析不出的名字会让整次登录被拒（日志给出缺失的组名）。留空＝只加默认组。已有用户不会被移动。 |
| `PORT` | 否 | 监听端口，默认 `8080`。`HOST` 默认 `0.0.0.0`。 |
| `TRUST_PROXY` | 否 | 信任哪些代理的 `X-Forwarded-For`：逗号分隔的地址、CIDR，或预设 `loopback`、`linklocal`、`uniquelocal`；也可 `true`/`false`。默认 `loopback,linklocal,uniquelocal`。只用于会话记录的 IP。 |
| `SSO_PROVIDER_NAME` | 否 | 按钮文案，默认 `Google`。 |
| `PASSWORD_LOGIN_PATH` | 否 | shim 上把浏览器交给 Docmost 密码表单的路径。必须是 `/sso/` 下的单段；默认 `/sso/password`。设为空（`PASSWORD_LOGIN_PATH=`）则只提供 SSO。 |
| `DOCMOST_LOGIN_PATH` | 否 | Docmost 自身登录路由，默认 `/login`。仅在把 Docmost 挂到别的路径时才改。 |
| `SSO_DEFAULT_RETURN_TO` | 否 | 登录后没有指定页面时的落地页。同源路径，默认 `/home`。 |
| `OIDC_ALLOW_INSECURE_ISSUER` | 否 | `true` 允许 `http://` issuer。仅测试或内网 HTTP 用。 |

Redirect URI 和 cookie 始终由 `APP_URL` 推导，绝不取自 `Host` 或
`X-Forwarded-*` 头。

### 数据库 TLS

`sslmode` 遵循 libpq 语义：

- `sslmode=disable`（或缺省）：不加密。
- `sslmode=require`：加密，但**不**校验证书。
- `sslmode=verify-ca&sslrootcert=<file>`：校验证书链，不校验主机名。
- `sslmode=verify-full&sslrootcert=<file>`：证书链和主机名都校验。

把 CA 文件只读挂载进容器，并让 `sslrootcert` 指向它。Amazon RDS 用
[global bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem)：
对着 RDS 端点名用 `verify-full`，经 CNAME 时用 `verify-ca`（该 CNAME 不在
RDS 证书上）。

### 把某人设为管理员

shim 创建用户时使用工作区默认角色（通常是 `member`）。在 Docmost 界面里提升，
或用 SQL：

```sql
UPDATE users SET role = 'admin' WHERE email = 'someone@example.com';
```

### 把新用户放进指定的群组

默认情况下，shim 创建的用户只会进入工作区的默认组（"Everyone"）。如果希望
所有通过 SSO 新建的用户自动成为某个组的成员：

```sh
SSO_DEFAULT_GROUPS=Engineering
SSO_DEFAULT_GROUPS=Engineering, Docs Team
```

行为说明：

- **只对新建用户生效。** 已有用户的组成员关系属于管理员的职责，shim 不会在
  每次登录时去改动它。
- **组名必须已存在且区分大小写。** 名字先在 Docmost 里建好（`Settings → Groups`）
  再填进配置。名字对不上时整次登录被拒绝（`reason: no_target_group`，日志里
  列出缺失的名字），绝不会把人悄悄塞进一个更小的组集合里。
- 默认组始终加入，`SSO_DEFAULT_GROUPS` 只是追加。把默认组自己写进来也无害
  （`ON CONFLICT DO NOTHING`）。
- 登录成功日志里的 `groups` 字段会列出实际加入的组。

映射只能按**名字**，因为 `(name, workspace_id)` 是唯一键，这正是管理员可见的
标识。按 IdP 声明（如 OIDC `groups` claim）做**动态**映射不在当前实现范围内。

## 升级 Docmost

shim 直接写 Docmost 的表，因此升级仍值得检查，但已不会自行锁死登录：

1. 更新 `test/integration/docker-compose.yml` 里的 Docmost 镜像（如果用
   `deploy/` 那套编排，同时改 `deploy/.env` 的 `DOCMOST_IMAGE`）。
2. 运行集成测试。阅读新迁移，关注 `users`、`groups`、`group_users`、
   `user_sessions`、`workspaces`，以及 Docmost 的注册、会话和 JWT 代码。

没有需要维护的白名单。`/sso/healthz` 会报告它看到的最新迁移名，便于确认部署实际
运行的是哪个版本；只有数据库不可达时才返回 503，绝不会因为 schema 比 shim 新
而拒绝。

这是一个刻意的取舍：旧版本把最新迁移名钉死，导致每个 Docmost 补丁版本都会让所有
登录被拒，直到配套的 shim 版本发布。v0.98.1 就是例子——它新增的四个迁移只涉及
`oauth_tokens`、`base_row_links`、`spaces` 和 `attachments`，而 shim 用到的列
完全没变。如果将来某个迁移真的改了 shim 写的列，那会在集成测试里暴露出来，
而不是变成一次静默的集体锁死。

## 开发

```sh
npm ci
npm test                  # 构建 + 单元测试
npm run test:integration  # Docker：Docmost + Postgres + Redis + shim + mock IdP
```

集成测试会启动固定版本的 Docmost 镜像，通过 Docmost 的 setup API 创建工作区，
然后借助 [mock-oauth2-server](https://github.com/navikt/mock-oauth2-server)
通过 shim 登录：已有管理员、新用户（成为默认组成员，并加入 `SSO_DEFAULT_GROUPS`
里的组）、已有用户的组不被改动、组缺失时拒绝登录、被拒的域、未验证邮箱、
重放的 callback、登出吊销会话、以及已停用用户。结束后会清理容器和卷。

## 发布

推送与 `package.json` 版本匹配的 tag `vX.Y.Z`。CI 会跑单元与集成测试，然后发布
`ghcr.io/tsint/docmost-sso:X.Y.Z`、`:X.Y` 和 `:latest`。

## 许可

[MIT](LICENSE)。docmost-sso 与 Docmost 无关，且不包含任何 Docmost 代码。
