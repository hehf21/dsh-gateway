# dsh-gateway

用一台电脑的 DeepSeek Harness，喂饱另一台电脑的 DSH 桌面端。

装一次就有两种能力，**不用选角色**：

- **本机网关**：在本机开一个监听口（默认本机 WireGuard 地址 `10.x:8445`），令牌认证通过后转发给本机 DSH。面板里能看到自己的地址、令牌（可复制）和已授权设备。
- **连远端**：桌面端右下角胶囊点「网关」，`/api` 与 WebSocket 就转发到远端那台；静态资源和插件 bundle 仍来自本机磁盘，所以两端 rev 不会打架。点「本机」切回来。

不依赖第三方账号、云端中继或公网端口。默认走 WireGuard 内网，令牌再加一道门；要走公网服务器时见文末「通过公网服务器（TLS 前置）」。

## 拓扑

```text
电脑 B（同时是客户端和主机）              电脑 A（主机）
┌──────────────────────────┐             ┌──────────────────────────────┐
│ DSH 桌面端窗口            │             │ DSH 宿主 127.0.0.1:<随机端口> │
│  ├ 静态资源/插件：本机磁盘 │             │   ├ 会话 / 工作区 / 插件      │
│  ├ /api、WS：转发到远端 ──┼── WireGuard ┼──► dsh-gateway 监听口 8445    │
│  └ 自己的网关 192.168.1.11:8445│   10.0.0.x   │       └ 令牌 → 铸 dsh-auth   │
└──────────────────────────┘             └──────────────────────────────┘
```

## 入口与面板

入口在**侧栏底部**：一行很小的 `● 图标 网关 78ms`。状态点与图标一起表示当前状态：

- 灰色显示器 = 本机模式；绿色云+箭头 = 网关模式且连通；红色云+箭头 = 网关连不上。
- 延迟数字来自一次真实的 `/_gateway/info` 往返（5 秒一次）。

点它打开设置面板（也可按 `Ctrl+Shift+G`）：

- 顶部：`本机 / 网关` 切换 + 当前模式说明；
- 本机网关：可分享地址、连接数、复制令牌、设备令牌生成/撤销；
- 连远端：上游地址、令牌、反代 Authorization、接受自签证书、测试、重连、收藏多台主机；
- 面板可拖动（拖标题）、可缩放（右下角），右上角 ✕ 关闭；位置尺寸会记住。

## 安装

桌面版的 profile 由应用独占，用脚本改（会自动备份、跑 pnpm install）。：

```powershell
# 主机（本机对外提供网关）
powershell -NoProfile -ExecutionPolicy Bypass -File tools/install.ps1 -Mode server -ListenHost 192.168.1.10 -ListenPort 18899

# 客户端（另一台电脑）
powershell -NoProfile -ExecutionPolicy Bypass -File tools/install.ps1 -Mode client -Upstream http://192.168.1.10:18899 -UpstreamToken <令牌>
```

> 端口别用 8899：本机 127.0.0.1:8899 被股票守护进程（stock_daemon.py）占着。18899 是给网关留的。

装完**完全退出并重开** DeepSeek Harness（宿主插件只在启动时加载）。实测装完 loader 会热加载新条目，监听口立刻起来；但改配置或改 index.js 仍需重启。

令牌第一次启动时生成，落在 `$DSH_HOME/dsh-gateway/token.txt`（默认 `~/.dsh/dsh-gateway/token.txt`）。也可以在主机端浏览器打开 `http://192.168.1.10:18899/_gateway/` 看状态与登录。

## 配置

写在 profile 的 `cordis.patch.yml`（脚本会维护带 `# >>> dsh-gateway` 标记的那一段）：

| 字段 | 模式 | 说明 |
|---|---|---|
| `mode` | 都要 | `off` / `server` / `client` / `switchable`（界面里可切），默认 `off` |
| `listenHost` | server | 监听地址，默认 `127.0.0.1`；只给 WireGuard 用就填 `192.168.1.10`，要给整个内网用填 `0.0.0.0` |
| `listenPort` | server | 监听端口，默认 `8899` |
| `token` | server | 网关令牌；不填则自动生成并落盘 |
| `tls` | server | `{ cert, key }` 证书路径；不填走明文（交给 WireGuard 加密） |
| `upstream` | client | 远端网关地址，如 `http://192.168.1.10:8899` |
| `upstreamToken` | client | 远端网关令牌 |
| `insecureTls` | 都要 | `true` 时接受自签证书（`https` 上游） |

## 界面里切换（`mode: switchable`，推荐）

客户端那台装成 `switchable` 后，桌面端右下角会出现一个「本机 / 网关」小胶囊：

- 点「网关」：本机宿主立刻接管，页面刷新后就是远端那台 DSH；
- 点「本机」：撤掉接管，刷新回自己的 DSH；
- 选择记在 `~/.dsh/dsh-gateway/switch.json`，下次启动沿用。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install.ps1 -Mode switchable -Upstream http://192.168.1.10:18899 -UpstreamToken <令牌>
```

原理：宿主插件往 `webserver/index-inject` 推一行 `script`，桌面版把它放进 boot 载荷，所以两种模式下脚本都会执行；胶囊的请求走 `/_gateway/*`，这个前缀在客户端模式下被显式排除、始终由本机插件处理，所以从远端界面也能切回来。切换本身是运行时挂载/卸载监听器，只刷新页面，不重启进程。

## 手动切换：本机模式 / 网关模式（胶囊不灵时的退路）

不用改 YAML，也不跑 pnpm。`tools/launch.ps1` 用环境变量覆盖 profile 配置，并自动重启桌面版：

```powershell
# 本机模式（用自己的 DSH）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\launch.ps1 -Mode local

# 网关模式（界面转发到远端）；第一次带地址和令牌，之后会记住
powershell -NoProfile -ExecutionPolicy Bypass -File tools\launch.ps1 -Mode gateway -Upstream http://192.168.1.10:18899 -Token <令牌>

# 查看 profile 里的配置和上次用的地址
powershell -NoProfile -ExecutionPolicy Bypass -File tools\launch.ps1 -Mode status
```

装好后双击 `tools\本机模式.cmd` / `tools\网关模式.cmd` 就行。脚本会先关掉正在运行的桌面版（3 秒倒计时，`-Force` 跳过），再以对应模式启动。

原理：`DSH_GATEWAY_MODE`、`DSH_GATEWAY_UPSTREAM`、`DSH_GATEWAY_TOKEN`、`DSH_GATEWAY_LISTEN_HOST`、`DSH_GATEWAY_LISTEN_PORT` 优先于 profile 里的 config；桌面版把环境变量原样传给宿主子进程（`desktopNodeEnvironment` 展开 `process.env`），所以启动器设一次就够。

为什么必须重启：宿主插件在启动时读配置，进程内没有第二次机会。所以这条退路要重启；界面里的胶囊走的是运行时挂载，只刷新页面。

## 认证与身份

主机端有三种带令牌的方式：请求头 `x-dsh-gateway-token`、cookie `dsh_gw`（浏览器登录后）、首次访问的 `?gw=<令牌>`（会 303 并种 cookie）。

转发给本机 DSH 时，插件会把 `Host` / `Origin` 归一化成回环身份，并用 `ctx.connection.authenticatedUrl()` 换一枚 DSH 自己签发的 `dsh-auth-*` cookie。签名格式、authority 绑定、有效期全部由 DSH 决定，插件不复制实现——DSH 升级后不会因为 cookie 格式变了而失效。

客户端发来的 cookie 一律丢弃，不向上游透传。

## 安全边界

- 网关令牌是**完全控制凭据**：拿到它就能操作那台电脑上的 DSH（包括跑命令）。只放在 WireGuard 内网，别往公网贴。
- 默认明文 HTTP。链路加密靠 WireGuard；要直接暴露到不可信网络，请配 `tls` 或在前置 nginx 上做 TLS。
- `mode: server` 不会改本机 DSH 原来的监听（仍只绑 `127.0.0.1`），网关是独立端口。
- `mode: client` 会把本机桌面端**全部**请求转走，本机 DSH 的会话/插件界面就看不到了；要恢复就把配置改回 `off` 并重启。
- 客户端模式的上游若指向自己（同主机同端口）会直接抛错，避免转发成环。

## 通过公网服务器（TLS 前置）

不装 WireGuard 的电脑也要用时，让一台公网服务器只做 TLS 前置，DSH 和插件都不用装在服务器上：

```nginx
server {
  listen 8445 ssl;
  server_name dsh.example.com;
  ssl_certificate     /etc/letsencrypt/live/dsh.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/dsh.example.com/privkey.pem;

  location / {
    proxy_pass http://192.168.1.10:8445;   # 主机在 WireGuard 里的地址
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    proxy_buffering off;
  }
}
```

客户端（任何装了桌面的机器）打开胶囊 ⚙：

- **上游地址**填 `https://dsh.example.com:8445`；
- **令牌**填主机端面板里「复制令牌」那一串；
- 证书是自签的就勾「接受自签证书」；nginx 前面还加了 Basic 认证的话，把 `Authorization: Basic ...` 填进去；
- 点「保存并重载」，再点「网关」。

服务端默认只绑本机 WireGuard 地址（`10.x`），要让它能被 nginx 从别的网段访问，就在配置里显式写：

```yaml
- id: gateway
  name: dsh-gateway
  config:
    mode: server
    listenHost: '0.0.0.0'
    listenPort: 8445
```

注意：`proxy_buffering off` 和长 `proxy_read_timeout` 是给 SSE 与 WebSocket 用的，缺了会表现成「回答卡住不吐字」。

## 验证

```powershell
node --test test/proxy.test.mjs
```

覆盖：配置校验与自环守卫、令牌三通道、Host/Origin 归一化、SSE 不缓冲、控制面、客户端接管与卸载还原、WebSocket 原始透传。

## 排错

- **装完没反应**：宿主插件只在启动时加载，必须完全退出桌面版再开。
- **网关连不上**：先在主机上 `curl -H "x-dsh-gateway-token: <令牌>" http://192.168.1.10:8899/`；`ECONNREFUSED` 多半是 WireGuard 没起或 `listenHost` 写错。插件对 `EADDRNOTAVAIL`（网卡晚于 DSH 起来）会每 15 秒重试。
- **客户端 502**：上游不可达，打开 `http://127.0.0.1:<本机端口>/_gateway/probe` 看探测结果。本机端口见 DSH 日志里的 `dsh-gateway: client mode` 那行。
- **界面白屏或接口 401**：两端 DSH 版本差太远（客户端静态资源来自本机磁盘，远端插件 bundle 来自远端）。把两端升到同一个小版本线。

## 已知限制

- 只在 DSH 0.2.x 上验证过（`WebServer.server` 是私有字段，靠运行时属性访问；DSH 改名后插件会明确报 `cannot locate the local HTTP server`，不会静默半残）。
- 没有做设备列表/逐设备撤销，只有一枚共享令牌。要多人多设备，换 `ds-harness-remote` 那套账号体系更合适。
- 客户端模式下本机 DSH 仍在跑（空转），本机的插件（QQ 机器人、记忆等）也会启动；不想跑就在客户端那台机器上停用它们。

## License

MIT
