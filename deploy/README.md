# 部署说明

一套可直接使用的 Docmost + docmost-sso 部署栈，已验证可用（Docmost 0.98.1）。

## 文件

| 文件 | 作用 |
| --- | --- |
| `docker-compose.yml` | 完整栈：gateway + docmost-sso + docmost + postgres + redis |
| `nginx.conf` | 网关：`/sso/*` 交 shim，其余交给 Docmost |
| `.env.example` | 环境变量模板，复制为 `.env` 后修改 |

所有镜像地址都通过 `.env` 变量传入，`docker-compose.yml` 里不含任何私有仓库地址。

## 拓扑

```
浏览器 --:3000--> nginx(listen 3000) --/sso/*--> docmost-sso:8080
                        \----其余---> docmost:3000  (含 /socket.io/ 的 WebSocket)
```

**shim 不直接对外暴露端口**，只经 gateway 的 `/sso/*` 访问。这是这套配置与「把
3000 端口直接映射给 shim」最关键的区别：后者会让整个站点只剩 SSO 路由，访问
`/home`、`/api/*` 全是 404。

## 一、打包镜像

shim 是独立服务，镜像需要先构建出来。仓库根目录的 `Dockerfile` 是两阶段构建，
构建阶段会跑 `npm ci`、`tsc` 和全部单元测试，任何一项失败都不会出镜像。

### 直接用公开镜像（最省事）

CI 会发布到 GitHub Container Registry，直接用即可：

```sh
# 在 .env 里
DOCMOST_SSO_IMAGE=ghcr.io/tsint/docmost-sso:0.2
```

### 自己构建

```sh
cd ..            # 回到仓库根目录（有 Dockerfile 的地方）
docker build -t docmost-sso:0.2 .
```

然后 `.env` 里写本地标签：

```sh
DOCMOST_SSO_IMAGE=docmost-sso:0.2
```

### 推送到自己的私有仓库

私有仓库地址只写在 `.env`，不写进 compose 文件：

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

> **绝不覆盖已推送的 tag。** 每次构建用新 tag，推送前先确认目标 tag 不存在：
>
> ```sh
> docker manifest inspect "$REGISTRY/docmost-sso:$TAG"   # 期望：no such manifest
> ```
>
> 这件事可以在仓库侧强制：在 Harbor 给该仓库启用 immutable tag 规则，
> 已存在的 tag 就无法被后续 push 覆盖。

> **离线/内网构建注意**：仓库 `Dockerfile` 首行有 `# syntax=docker/dockerfile:1.7`，
> BuildKit 会尝试去 Docker Hub 拉取前端镜像，内网会超时失败。这个 Dockerfile 并未
> 使用 1.7 专有语法，去掉该行即可离线构建：
>
> ```sh
> grep -v '^# syntax=docker/dockerfile' Dockerfile > /tmp/Dockerfile.nosyntax
> docker build -t docmost-sso:0.2 -f /tmp/Dockerfile.nosyntax .
> ```
>
> 内网还需要能把基础镜像指向自己的代理，例如：
>
> ```sh
> docker build --build-arg NODE_IMAGE=harbor.example.com/library/node:22-alpine \
>   -t docmost-sso:0.2 -f /tmp/Dockerfile.nosyntax .
> ```

### 多架构

amd64 与 arm64 都要发布时：

```sh
docker buildx build --platform linux/amd64,linux/arm64 \
  -t "$REGISTRY/docmost-sso:$TAG" --push .
```

## 二、部署

```sh
cd deploy
cp .env.example .env
vi .env                      # 至少填写 DOCMOST_SSO_IMAGE / APP_SECRET / PG_PASSWORD / OIDC_* / APP_URL

docker compose up -d
docker compose logs -f docmost-sso
```

`.env.example` 里每个变量都标注了它作用于哪一层：

| 标记 | 含义 |
| --- | --- |
| `[compose]` | 只在编排层使用（镜像地址、端口映射等） |
| `[shim]` | 传入 docmost-sso 容器 |
| `[docmost]` | 传入 Docmost 容器 |

启动后验证：

```sh
curl -I  http://<host>:3000/api/health      # 200，来自 Docmost
curl    http://<host>:3000/sso/healthz      # {"status":"ok","migration":"..."}
curl -I  http://<host>:3000/login           # 302 → /sso/login（顶层导航）
curl -I  'http://<host>:3000/login?embed=1' # 200，内嵌的密码表单放行
curl -s  http://<host>:3000/sso/login | grep -c 'class="seg"'   # 1，说明是带切换器的登录页
```

首次访问需要初始化工作区：浏览器打开站点，按 Docmost 的 setup 流程创建管理员。

## 三、必改的三项

**1. `APP_SECRET` 两边必须一致，且 >= 32 字符**

shim 用它与 Docmost 共同签发/校验 `authToken` JWT。不一致会表现为登录后立刻被踢回登录页。

```sh
openssl rand -hex 32
```

**2. `SESSION_TTL` 必须等于 `JWT_TOKEN_EXPIRES_IN`**

compose 里两者都取自同一个 `${SESSION_TTL}` 变量，默认 `7d`，因此改一处即可。
写成裸数字（如 `300`）会被拒绝：必须带单位 `ms s m h d w y`。

**3. IdP 的 Redirect URI**

在 IdP（GitLab、Keycloak 等）的应用里登记：

```
${APP_URL}/sso/callback
```

例如 `APP_URL=https://docs.example.com` 时登记
`https://docs.example.com/sso/callback`。该地址由 `APP_URL` 推导，**没有**环境变量
可以覆盖它（这是刻意设计，避免 Host 头注入）。

## 端口约定

`APP_URL` 里的端口必须与 `GATEWAY_PORT` 一致（默认 3000）。这个端口一旦确定就
不要再改，否则 IdP 里登记的 Redirect URI 会失效并报 `redirect_uri_mismatch`。

如果必须改端口，三处要同步：

1. `.env` 的 `GATEWAY_PORT` 与 `APP_URL`
2. IdP 里的 Redirect URI
3. 用户书签（不可避免）

nginx 容器内 **也监听 3000**，主机映射写 `"${GATEWAY_PORT}:3000"`。不要改成映射到
容器的 80——做端口转换后生成跳转地址时容易丢端口，浏览器会跳到 80 端口上的其他
服务并得到 404。

验证端口没有丢：

```sh
curl -sI http://<host>:3000/login | grep -i location
# 必须是 http://<host>:3000/sso/login，而不是 http://<host>/sso/login
```

## 未登录访问首页 → 自动进 SSO

这是本配置的核心行为。未登录访问 `/` 或 `/login` 时：

```
顶层导航（地址栏、点链接、前端 location 跳转）
    -> 302 /sso/login        ← 看到带切换器的登录页

iframe 内嵌（密码登录面板）
    -> 200 Docmost 原生登录页  ← 只在这里放行
```

判据是 `?embed=1` 这个显式 URL 参数（**不是**请求头）。早期版本用
`Sec-Fetch-Dest: iframe` 判断，但浏览器在不同场景下可能发 `empty` / `frame` /
缺失，任何一种都会让 iframe 拿到 302 跳回 `/sso/login`，在 frame 里再嵌一次，
无限递归直到浏览器显示「禁止加载」。

## 登录方式

登录页有两个可切换的方式，默认是**密码登录**：

- **Password（默认）**：内嵌 Docmost 原生的登录表单，占满窗口。密码只提交给
  Docmost，shim 从不接触。登录成功后整个页面跳出 iframe 进入应用，不会把 wiki
  渲染在小框里。
- **SSO**：走 OIDC 流程，登录成功后 shim 直接签发 Docmost 会话并跳转。

顶部的分段按钮在两个方式之间切换。

只想保留 SSO 时，把 `.env` 里的 `PASSWORD_LOGIN_PATH` 设为空：

```sh
PASSWORD_LOGIN_PATH=
```

此时登录页只剩 SSO 面板。

## 几个刻意的设计约束

**`/login` 的两种处理方式，不要混用**

本配置用 `?embed=1` 区分顶层导航和内嵌，两者共存。

如果**只想要 SSO、完全不要密码登录**，更简单的做法是：

```nginx
location = /login { return 302 /sso/login$is_args$args; }
```

但同时要把 `PASSWORD_LOGIN_PATH=` 设为空，否则登录页会出现一个点进去就被弹回来
的密码面板。反过来说，**只要保留了密码登录，就绝不能用无条件重定向**——那会让
iframe 加载 `/login` 被跳回 `/sso/login`，再嵌 `/login`，无限自我嵌套。

**深链接也会进 SSO**

`/s/general/p/xxx` 这类深链接未登录时，Docmost 前端会跳 `/login`，同样被
`/login` 的顶层导航规则导向 `/sso/login`，并带上 `?redirect=` 保留原目标。
shim 会把它一路带到登录成功后，因此用户最终仍回到原页面。

**内嵌依赖同源**

Docmost 返回 `X-Frame-Options: SAMEORIGIN`。因为 gateway 让两者共享同一个 origin，
iframe 才能加载。如果把 shim 挪到独立域名，密码登录面板会失效。

**CSP 只对登录页放宽**

shim 默认 CSP 是 `default-src 'none'`，而 `frame-src` 会回退到 `default-src`，
因此内嵌会被自己的 CSP 拦掉。只有 `/sso/login` 这一个响应放宽为
`frame-src 'self'; script-src 'unsafe-inline'`，其余页面保持严格策略。

**登录页不发送 `X-Frame-Options: DENY`**

它本身要包含 iframe，部分浏览器在父页面带 DENY 时会拒绝渲染它的子 frame，表现为
一个「禁止加载」占位符。它仍带 `frame-ancestors 'none'`，别人无法嵌入它。

**WebSocket**

Docmost 的实时协作走 `/socket.io/`，需要透传 `Upgrade`/`Connection` 头。
`nginx.conf` 已用 `map` 正确处理（注意 `map` 是 http 级指令，写在 conf.d 文件里
可以直接用，写进 `server{}` 会启动失败）。

## 升级 Docmost

改 `.env` 里的 `DOCMOST_IMAGE`，然后：

```sh
docker compose pull
docker compose up -d
```

shim 不再按迁移名拦截版本，因此 Docmost 小版本升级不会导致登录被拒。
`/sso/healthz` 会报告它看到的迁移名，可用于确认升级是否完成。

仍建议升级后跑一遍集成测试，确认 shim 依赖的表结构没有被改动：

```sh
cd .. && npm run test:integration
```

## 排错

**跳转到 `http://<host>/sso/login`（没有端口），然后出现别的服务的 404**
这是丢端口。检查 `GATEWAY_PORT` 与 `APP_URL` 是否都带端口，以及 nginx 是否
`listen 3000`。

**登录后 `/home` 返回 404，页面是 shim 的 "Not found"**
说明对外端口直接映射给了 shim，Docmost 不在链路上。检查 `docker-compose.yml`
里 `docmost-sso` 是否又被加了 `ports:`。

**登录后立刻被踢回登录页**
`APP_SECRET` 两边不一致，或 `SESSION_TTL` 与 `JWT_TOKEN_EXPIRES_IN` 不一致。

**密码面板一直转圈、空白或显示禁止图标**
检查 `/login` 是否被重定向了：

```sh
curl -I http://<host>:3000/login          # 应为 302（顶层导航才跳）
curl -I http://<host>:3000/login?embed=1  # 应为 200（内嵌要放行）
```

**协作编辑连不上（能看不能多人同时编辑）**
确认 WebSocket 握手返回 101：

```sh
curl -i -N -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  http://<host>:3000/socket.io/?EIO=4\&transport=websocket
```

注意路径是 `/socket.io/`，对着裸 `/` 发 Upgrade 会得到 502，那是正常的。
