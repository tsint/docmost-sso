# docmost-sso

[English](README.md) | 中文

一个面向自托管 [Docmost](https://github.com/docmost/docmost) 社区版的轻量级
OpenID Connect 登录服务。用户通过你的身份提供方（IdP）登录，然后带着一个正常的
Docmost 会话进入 Docmost，全程不需要 Docmost 密码。

它是一个独立程序：不包含任何 Docmost 代码，只通过 PostgreSQL 数据库和
`authToken` cookie 与 Docmost 交互。

> **支持范围**：已测试 Docmost **v0.96.0 ～ v0.98.1**。现在不再有 schema 白名单：
> shim 会跟随你部署的任意 Docmost 版本运行，只上报它看到的迁移版本，因此
> Docmost 的补丁版本升级不会再把用户挡在门外。

## 工作原理

```
浏览器 ─> /sso/login ─> /sso/start ─> IdP ─> /sso/callback ─> 302 /home
                                                  │
                                                  └─ SQL：查找或创建用户、
                                                     写入 user_sessions 行
```

1. `GET /sso/login` 显示登录页，顶部有一个显眼的分段切换器，可在**密码登录**和
   **SSO** 之间切换，默认密码登录。`?auto=1` 跳过页面直接进 SSO。
   `?redirect=/path`（Docmost 客户端使用的参数；`returnTo` 亦可）会贯穿整个流程。
2. `GET /sso/password`（路径可配置）把浏览器交给 Docmost 自己的登录表单。
   shim 只做跳转，从不接触密码。
3. `GET /sso/start` 发起带 PKCE 的授权码流程。`state`、`nonce`、PKCE verifier 和
   返回路径放在一个 10 分钟有效、加密、`HttpOnly` 且限定 `/sso/` 的 cookie 里。
4. `GET /sso/callback` 换取 code 并校验 ID token（issuer、audience、过期时间、
   nonce、state、PKCE），只有满足以下条件才放行：
   - `email_verified` 为 `true`；
   - 邮箱域在 `SSO_ALLOWED_DOMAINS` 中（精确匹配，不含子域），除非该值为 `*`；
   - issuer 为 Google 时，`hd`（托管域）声明必须存在且在 `SSO_ALLOWED_DOMAINS`
     中（对任意 issuer：只要带了 `hd`，就必须被允许），除非值为 `*`。
5. 在同一个事务里按小写邮箱查找用户，或按 Docmost 注册逻辑创建用户
   （角色 = 工作区默认角色、加入默认 "Everyone" 组、继承工作区默认页面编辑模式、
   写入一个不可用的随机 bcrypt 密码）。已停用或已删除的用户会被拒绝。
   随后插入真实的 `user_sessions` 行，用 `APP_SECRET` 签发 HS256 的 Docmost
   访问 JWT（包含 `sessionId`），按 Docmost 完全一致的属性设置 `authToken`
   cookie，并重定向到 `/home` 或校验过的返回路径。
6. `GET /sso/healthz` 在数据库可达时返回 200，并给出它看到的最新 Docmost 迁移名；
   数据库不可达时返回 503。迁移名仅用于排错，从不参与放行判断。

每次登录结果都会输出一行 JSON 日志（邮箱、用户 id、新建或已存在、拒绝原因、
客户端 IP）。Token、code 和密钥永不写入日志。

## 快速开始（完整栈）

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
curl -I http://<host>:3000/login           # 302 → /sso/login（未登录顶层导航）
```

首次访问需要在浏览器里走 Docmost 的 setup 流程创建工作区和管理员。

详细配置见 [`deploy/README.md`](deploy/README.md)，其中每个环境变量都标注了作用层：

| 标记 | 含义 |
| --- | --- |
| `[compose]` | 只在编排层使用 |
| `[shim]` | 传入 docmost-sso 容器 |
| `[docmost]` | 传入 Docmost 容器 |

## 打包镜像

### 使用已发布镜像

```sh
DOCMOST_SSO_IMAGE=ghcr.io/postmaxin/docmost-sso:0.3
```

### 自行构建

```sh
docker build -t docmost-sso:0.9 .
```

`Dockerfile` 是两阶段构建：构建阶段执行 `npm ci`、`tsc` 和全部单元测试，
任何一步失败都不会产出镜像。

### 推送到私有仓库

私有仓库地址只写在 `.env`，不写进 `docker-compose.yml`：

```sh
REGISTRY=harbor.example.com/library
TAG=0.9

docker login "$REGISTRY"
docker tag docmost-sso:0.9 "$REGISTRY/docmost-sso:$TAG"
docker push "$REGISTRY/docmost-sso:$TAG"
```

```sh
# .env
DOCMOST_SSO_IMAGE=harbor.example.com/library/docmost-sso:0.9
```

> **内网/离线构建**：`Dockerfile` 首行的 `# syntax=docker/dockerfile:1.7` 会让
> BuildKit 去 Docker Hub 拉取前端镜像，内网会超时。该 Dockerfile 未使用 1.7
> 专有语法，去掉该行即可：
>
> ```sh
> grep -v '^# syntax=docker/dockerfile' Dockerfile > /tmp/Dockerfile.nosyntax
> docker build -t docmost-sso:0.9 -f /tmp/Dockerfile.nosyntax .
> ```
>
> 还需把基础镜像指向内网代理：
>
> ```sh
> docker build --build-arg NODE_IMAGE=harbor.example.com/library/node:22-alpine \
>   -t docmost-sso:0.9 -f /tmp/Dockerfile.nosyntax .
> ```

### 多架构

```sh
docker buildx build --platform linux/amd64,linux/arm64 \
  -t "$REGISTRY/docmost-sso:$TAG" --push .
```

## 配置

| 变量 | 必填 | 含义 |
| --- | --- | --- |
| `APP_URL` | 是 | Docmost 的公开地址（与 Docmost 的值相同）。只取 origin。 |
| `APP_SECRET` | 是 | Docmost 的 `APP_SECRET`（用于签发会话 JWT），两边必须一致，≥ 32 字符。 |
| `DATABASE_URL` | 是 | Docmost 的 PostgreSQL 数据库。TLS 见下文。 |
| `SESSION_TTL` | 是 | 必须等于 Docmost 的 `JWT_TOKEN_EXPIRES_IN`，如 `7d`。必须带单位。 |
| `OIDC_ISSUER` | 是 | 如 `https://accounts.google.com`。 |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | 是 | OIDC 客户端凭据。 |
| `SSO_ALLOWED_DOMAINS` | 是 | 逗号分隔的邮箱域。单独一个 `*` 表示允许所有域（并跳过 `hd` 检查）。 |
| `PORT` | 否 | 监听端口，默认 `8080`。`HOST` 默认 `0.0.0.0`。 |
| `TRUST_PROXY` | 否 | 信任哪些代理的 `X-Forwarded-For`，默认 `loopback,linklocal,uniquelocal`。 |
| `SSO_PROVIDER_NAME` | 否 | 按钮文案，默认 `Google`。 |
| `PASSWORD_LOGIN_PATH` | 否 | shim 上密码登录入口的路径，默认 `/sso/password`。设为空则只提供 SSO。 |
| `DOCMOST_LOGIN_PATH` | 否 | Docmost 自身登录路由，默认 `/login`。 |
| `SSO_DEFAULT_RETURN_TO` | 否 | 登录后的默认落地页，默认 `/home`。 |
| `OIDC_ALLOW_INSECURE_ISSUER` | 否 | `true` 允许 `http://` issuer。仅测试或内网 HTTP 用。 |

Redirect URI 和 cookie 始终由 `APP_URL` 推导，绝不取自 `Host` 或
`X-Forwarded-*` 头。

### 数据库 TLS

`sslmode` 遵循 libpq 语义：

- `sslmode=disable`（或缺省）：不加密。
- `sslmode=require`：加密，但**不**校验证书。
- `sslmode=verify-ca&sslrootcert=<file>`：校验证书链，不校验主机名。
- `sslmode=verify-full&sslrootcert=<file>`：证书链和主机名都校验。

## 部署要点

shim 必须与 Docmost **同源**，因为它设置的是 Docmost 的会话 cookie，而且密码登录
面板依赖同源才能内嵌 Docmost 的 `/login`。

**shim 不要自己暴露端口**，只经网关的 `/sso/*` 暴露。否则整个站点只剩 SSO 路由，
访问 `/home`、`/api/*` 会全部 404。

`/login` 有两种处理方式，不要混用：

- **保留密码登录**（默认）：用 `?embed=1` 区分顶层导航和 iframe 内嵌，两者共存。
- **强制只走 SSO**：`location = /login { return 302 /sso/login; }`，
  同时把 `PASSWORD_LOGIN_PATH=` 设为空。否则登录页会有一个点进去就被弹回的面板。

反过来，只要保留了密码登录，就**绝不能用无条件重定向**——那会让 iframe 加载
`/login` 被跳回 `/sso/login`，再嵌 `/login`，无限自我嵌套。

## 把某人设为管理员

shim 创建用户时使用工作区默认角色（通常是 `member`）。在 Docmost 界面里提升，
或用 SQL：

```sql
UPDATE users SET role = 'admin' WHERE email = 'someone@example.com';
```

## 升级 Docmost

shim 直接写 Docmost 的表，因此升级仍值得检查，但已不会自行锁死登录：

1. 更新 `deploy/.env` 里的 `DOCMOST_IMAGE`。
2. 运行集成测试。阅读新迁移，关注 `users`、`groups`、`group_users`、
   `user_sessions`、`workspaces`，以及 Docmost 的注册、会话和 JWT 代码。

没有需要维护的白名单。`/sso/healthz` 会报告它看到的最新迁移名，便于确认部署实际
运行的是哪个版本；只有数据库不可达时才返回 503。

这是一个刻意的取舍：旧版本把最新迁移名钉死，导致每个 Docmost 补丁版本都会让所有
登录被拒，直到配套的 shim 版本发布。v0.98.1 就是例子——它新增的四个迁移只涉及
`oauth_tokens`、`base_row_links`、`spaces` 和 `attachments`，而 shim 用到的列
完全没变。

## 开发

```sh
npm ci
npm test                  # 构建 + 单元测试
npm run test:integration  # Docker：Docmost + Postgres + Redis + shim + mock IdP
```

集成测试会启动固定版本的 Docmost 镜像，通过 Docmost 的 setup API 创建工作区，
然后借助 [mock-oauth2-server](https://github.com/navikt/mock-oauth2-server)
通过 shim 登录：已有管理员、新用户（成为默认组成员）、被拒的域、未验证邮箱、
重放的 callback、登出吊销会话、以及已停用用户。结束后会清理容器和卷。

## 发布

推送与 `package.json` 版本匹配的 tag `vX.Y.Z`。CI 会跑单元与集成测试，然后发布
`ghcr.io/postmaxin/docmost-sso:X.Y.Z`、`:X.Y` 和 `:latest`。

## 许可

[MIT](LICENSE)。docmost-sso 与 Docmost 无关，且不包含任何 Docmost 代码。
