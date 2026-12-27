# dsh-gateway-relay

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

### 方式一：npm / 插件市场（给其他人用）

npm 包名是 **`dsh-gateway-relay`**（裸名 `dsh-gateway` 已被另一个同名项目占用）。包的 `package.json` 与市场里的其它插件同构：`dsh.bundle.patch`、`dsh.client`、`engines.dsh` 齐全，零运行时依赖。

- 桌面版：DSH →「插件」→ 添加/发现。尚未被社区目录收录前，在「发现 → 管理索引源」加上本仓库的 `index.json`（`https://raw.githubusercontent.com/hehf21/dsh-gateway/main/index.json`），或直接把 npm 包名 `dsh-gateway-relay` 填进安装框。
- CLI：`dsh plugin add dsh-gateway-relay`（桌面版 profile 归应用管，桌面端走应用内安装）。

装完默认是 `mode: off` 安静状态。先写配置 `~/.dsh/dsh-gateway/config.json`（见下方「配置」；主机 `mode: server`，客户端 `mode: switchable`），再到插件页把 `gateway` 行关一次开一次。

### 方式二：本地目录 / 离线 zip

```powershell
# 主机（本机对外提供网关；先安装包拷到稳定目录并写 config.json）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode server -ListenHost 10.0.0.2 -ListenPort 8445

# 客户端（另一台电脑）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode switchable -Upstream http://10.0.0.2:8445 -UpstreamToken <令牌>
```

然后在 DSH 桌面版 →「插件」→ 添加插件 → 本地目录，填 `%USERPROFILE%\.dsh\local-plugins\dsh-gateway-relay`，把 `gateway` 行关一次再开（或重启 DSH）。早期 `tools/install.ps1` 会直接改 profile 并跑 pnpm，未在 0.4 复验，不再推荐。

令牌第一次启动时生成，落在 `$DSH_HOME/dsh-gateway/token.txt`（默认 `~/.dsh/dsh-gateway/token.txt`）。主机端浏览器打开 `http://<listenHost>:8445/_gateway/` 可看状态与登录。

## 配置

写在 profile 的 `cordis.patch.yml`（脚本会维护带 `# >>> dsh-gateway` 标记的那一段）：

配置来源的优先级（高→低）：环境变量（`DSH_GATEWAY_*`，见 `tools/launch.ps1`）> patch 里的 config（mode 非 `off` 时）> `~/.dsh/dsh-gateway/config.json`。桌面版的某些操作会把 profile 的 `cordis.patch.yml` 整体重写，所以运行时选择（面板保存的上游、令牌）持久化在 `config.json`，模式选择记在 `switch.json`，设备令牌在 `devices.json`，主令牌在 `token.txt`。插件没有声明 Config schema：本机 profile 里没有可解析的 schemastery，静态 import 会让 Loader 和 `node --test` 双双失败，故意不加。

| 字段 | 模式 | 说明 |
|---|---|---|
| `mode` | 都要 | `off` / `server` / `client` / `switchable`（界面里可切），默认 `off` |
| `listenHost` | server | 监听地址，默认 `127.0.0.1`；只给 WireGuard 用就填 `192.168.1.10`，要给整个内网用填 `0.0.0.0` |
| `listenPort` | server | 监听端口，默认 `18899`（`switchable` 的本机主机监听默认 `8445`） |
| `token` | server | 网关令牌；不填则自动生成并落盘 |
| `tls` | server | `{ cert, key }` 证书路径；不填走明文（交给 WireGuard 加密） |
| `upstream` | client | 远端网关地址，如 `http://192.168.1.10:18899` |
| `upstreamToken` | client | 远端网关令牌 |
| `insecureTls` | 都要 | `true` 时接受自签证书（`https` 上游） |
| `forwardAll` | client / switchable | `true` 时整站转发（index/assets/plugins/api 全走上游）。只在两端核心包同一版本线时用；本机独有插件会 404。默认 `false`，只有 `/api` 与「不在本机清单里的 bundle rev」转上游 |
| `autoReloadEpoch` | server / switchable | 默认 `true`；页面代次守望开关。`switchable` 也会注入守望脚本（`client` 模式不注入），`false` 时两种模式都不注入、回到人工强刷 |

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

转发给本机 DSH 时，插件会把 `Host` / `Origin` 归一化成回环身份，再换一枚 DSH 自己签发的 `dsh-auth-*` cookie。签名格式、authority 绑定、有效期全部由 DSH 决定，插件不复制实现——DSH 升级后不会因为 cookie 格式变了而失效。

「启动令牌」从哪来，两条路都试：

- DSH 0.2.x：`ctx.connection.authenticatedUrl()` 直接给出带令牌的回环地址；
- DSH 0.3.x：这个方法被删掉了，等价物是 `webserver/entry-url` 事件（`ctx.emit(ctx.webServer, 'webserver/entry-url', base, entries)`）给出的 `<base>/?token=<启动令牌>`，插件从 `token` 查询参数里取，再拿它请求一次根路径，从 303 响应的 `Set-Cookie` 里取 `dsh-auth-*`。

两条都拿不到时只打一行 `cannot discover the DSH launch token; forwarding without an upstream cookie` —— 0.3 刚升级时就是靠这行才能定位到「不是配置坏了，是取令牌的 API 没了」。

客户端发来的 cookie 一律丢弃，不向上游透传。

### 设备令牌、登录限流与跨站写守卫（0.1.6，2026-12-27）

- **设备令牌只在创建响应里返回一次**：`POST /_gateway/device` 回 `{ ok, device:{id,name,createdAt}, token }`，面板生成后直接把令牌显示在消息里（可选中复制）；之后的状态/设备列表仍只回公开字段，不回令牌。
- **cookie 绑定出示的那一枚令牌**：用设备令牌表单登录或走 `?gw=` 首次进入，种下的 `dsh_gw` 就是这枚设备令牌本身，不再被替换成主令牌。主机端撤销该设备后，它已登录的浏览器下一次请求立即 401；换主令牌只让主令牌客户端失效，设备令牌需逐个撤销。
- **登录限流真正生效**：表单登录同一 IP 10 分钟内失败满 5 次后返回 `429` + `Retry-After: 600`，窗口内正确令牌同样被挡（`loginBlocked` 之前只记账不拦截，已修）。
- **跨站写拒绝**：`/_gateway/*` 的写请求若带 `Origin` 且 host 与 `Host` 不一致，或 `Sec-Fetch-Site: cross-site`，直接 `403`（连请求体都不读）；curl / 服务到服务不带 Origin 不受影响。nginx 前置时务必保留 `proxy_set_header Host $host`（文末示例已有），否则同源面板的写请求会被当成跨站。

## 转发健壮性（0.1.6，2026-12-27）

- **401 自动刷新后重放请求体**：上游对带体请求回 401（cookie 过期）时，`forwardHttp` 先铸新 cookie 再重试。带 `content-length` 且 ≤ 8MB 的请求先收进内存，重试用原字节 `end(body)` 重放；chunked 或更大的上传保持流式且不重试，401 原样交回客户端——绝不把空体重试给上游（实测修复前 `POST /api/post` 重试后上游收到空体）。
- **WebSocket / upgrade 的 401 重试**：隧道先窥探上游响应头（不消费对话数据）；401 且服务端给了 `refreshCookie` 就用新 cookie 重连并重发握手一次，其它状态原样透传。
- **响应剥掉逐跳头**：`connection` / `keep-alive` / `proxy-connection` / `transfer-encoding` / `te` / `trailer` / `upgrade` 不再原样透传；客户端中途断开时销毁对应的上游请求，不在后台空跑。
- **switchable 控制面补齐**：`/_gateway/info`（下游可把 switchable 实例当上游探活，返回 `dsh`/`plugin`/`mode`）与 `/_gateway/probe`（README 排错条一直让你打开它，以前只有 client 模式有）。
- **面板保存配置改为合并写**：`POST /_gateway/config` 只改 `mode/upstream/upstreamToken/insecureTls/upstreamAuthorization`，不再整份重写 `config.json`；`forwardAll`、`listenHost`、`listenPort`、`autoReloadEpoch` 等非面板字段保留，`insecureTls` 取消勾选 / 反代认证清空时会删掉对应键。
- 0.1.5 的 PDF polyfill（Map/Set upsert + `Uint8Array` toHex/toBase64/fromHex/fromBase64）原样保留；0.1.6 起 `/_gateway/info` 多一个 `plugin` 字段报插件版本，拿它可直接确认线上热更到了哪一版。
- **0.1.7（2026-12-27）防刷新循环**：客户端开启网关后若页面代次比对持续失配，原守望脚本会每次探测到不一致就 `location.reload()`，形成无限刷新。现在：
  - 连续两次探测失配才算真换代（单次缓存过期/瞬时抖动不再触发）；
  - 同一标签页 60 秒内最多自动刷新 2 次（预算记在 `sessionStorage['dsh-gateway-epoch-reloads']`，跨 reload 生效）；
  - 预算用尽后自动刷新熔断、停止轮询，控制台打 `auto reload paused to avoid a loop`（带 page/host 两个 rev），页面保持可用；
  - `switchable` 也支持 `autoReloadEpoch: false` 一键关掉守望脚本（之前只有 server 模式认这个字段）。

## 页面代次守望（`autoReloadEpoch`，2026-12-13）

**症状**：网关页开着的时候，桌面版重启或装了插件，插件页会整片报
`bundle script plugins/??…&rev=… failed to load (2 attempts)`，再按依赖链级联出一大串
`not loaded because dependency … failed`，顶上写「本页面的插件未能完成同步；服务端的启用状态保持不变」。
点那个「重试本页面同步」没用——它重放的是页面内存里那份旧清单。

**原因**：bundle 的 `rev` 是文件 `(mtime, ctime, size)` 三元组的哈希，服务端按它严格校验，
过期一律 404。桌面每次启动、每次装卸插件都会换一代 rev；而网关的监听端口不变，
所以远端的标签页会活过重启，手里却留着上一代的清单。

**做法**：网关在 `GET /_gateway/epoch` 上报上游这一代的标识（就是外壳里 `__DSH_BOOT__.rev`），
并把一段守望脚本随 index 注入进页面；脚本拿自己这份文档的 rev 与它比对，
不一致就整页重载——等价于替你按一次 `Ctrl+Shift+R`。

```yaml
- id: gateway
  name: dsh-gateway
  config:
    mode: server
    listenHost: '10.0.0.2'
    listenPort: 8445
   autoReloadEpoch: true   # 默认 true；server 与 switchable 都注入，client 模式不注入
```

- 端点返回 `{ epoch, pid, port }`，结果缓存 8 秒；上游回 401（宿主重启过）时会丢弃旧 cookie
  重铸一次再探。
- 抽不到 `__DSH_BOOT__.rev` 时端点返回 `{ epoch: null }`，脚本什么也不做——宁可不动，
  也不拿整页内容的哈希当代次（外壳里有每次请求都变的令牌，那样会一直误判成换代）。
- 关掉守望：`autoReloadEpoch: false`（server / switchable 都认），行为回到从前（换代后要人工强刷）。
- 0.1.7 起内置熔断：连续两次失配才重载，每标签 60 秒最多 2 次；持续失配时停掉自动重载并在控制台留 `auto reload paused to avoid a loop`，不再把界面刷到不可用。客户端遇到刷新循环时，按 F12/远程调试看这条告警里的 `page`/`host` 两个 rev，或先把 `autoReloadEpoch` 设为 `false` 止血。

自测脚本：`04_开发与运维\DSH与插件\gateway-epoch-verify.mjs`（核对页面 rev 与端点上报是否一致）、
`gateway-epoch-reload-test.mjs`（把文档伪装成旧代，验证真的会整页重载）。

### 顺带修掉的炸点：`/_gateway/ping` 在 server 模式会把宿主打死

2026-12-13 排查上述同步问题时踩到的：`probeUpstream()` 里那句
`new URL('/_gateway/info', cfg.upstream)` 在 **server 模式**下 `cfg.upstream` 是 `undefined`，
`new URL(path, undefined)` 会**同步抛** `TypeError: Invalid URL`；而调用点是请求处理器里的
`void probeUpstream(cfg)`，异常没人接 → 宿主打印 `dsh: fatal load failure: TypeError: Invalid URL`
然后 `exited with 1`。表现就是「聊着聊着 DSH 自己重启」，一次 `GET /_gateway/ping` 即可触发。

已修三处：① `probeUpstream` 自己 try/catch 并把「没有上游」当正常结果返回；
② `/_gateway/ping` 在 `cfg.upstream === undefined` 时直接回 `{ok:false, error:'this host has no upstream (mode: server)'}`；
③ 三处 `handleControl(...)` 调用点全部包 try/catch（含 async 那个，避免 rejected promise 退进程）。
回归：修完连打 `ping/info/epoch/probe` 四个端点，宿主 pid 不变。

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
node --test test/proxy.test.mjs test/pill.test.mjs test/rc4-contract.test.mjs
```

覆盖：配置校验与自环守卫、令牌三通道、Host/Origin 归一化、SSE 不缓冲、控制面、客户端接管与卸载还原、WebSocket 原始透传；注入脚本行为（lib/pill.js 是唯一真源）；rc4 宿主合同（路由注册的 `auth:'required'`、`webserver/entry-url` 的 `{label,url,open}` 对象条目铸 cookie、index-inject 的 script/body 行、switchable ping 返回远端版本）。

## 排错

- **装完没反应**：宿主插件只在启动时加载，必须完全退出桌面版再开。
- **网关连不上**：先在主机上 `curl -H "x-dsh-gateway-token: <令牌>" http://192.168.1.10:<listenPort>/`；`ECONNREFUSED` 多半是 WireGuard 没起、插件没挂上（查 profile 的 bundles 清单里还有没有 `dsh-gateway`）或 `listenHost` 写错。插件对 `EADDRNOTAVAIL`（网卡晚于 DSH 起来）会每 15 秒重试。
- **客户端 502**：上游不可达，打开 `http://127.0.0.1:<本机端口>/_gateway/probe` 看探测结果。本机端口见 DSH 日志里的 `dsh-gateway: client mode` 那行。
- **界面白屏或接口 401**：两端 DSH 版本差太远（客户端静态资源来自本机磁盘，远端插件 bundle 来自远端）。把两端升到同一个小版本线。
  - 已经白屏、界面里没有可点的入口时：设环境变量 `DSH_GATEWAY_FORCE_LOCAL=1` 再重启 DSH，`readSwitchTarget()` 会无视 `switch.json` 里的 `gateway` 强制按本机启动，先把界面救回来；确认两端版本后再切回网关。
  - 两端暂时无法同版本的应急：在客户端配置里加 `forwardAll: true` 整站转发（连 index/assets/plugins 都走上游），桌面壳当远端页面的薄壳用；本机独有插件此时会 404。
- **升级到 DSH 0.3 之后网关口全 401**：`/_gateway/info` 照样回 200，但 `/api/*` 全部 `401 unauthorized`，客户端报 `desktop welcome: Web request failed`，严重时直接崩。根因是主机端铸不出 `dsh-auth-*` cookie——0.3 删了 `connection.authenticatedUrl()`，旧版插件在这里静默降级成「不带 cookie 转发」。主机上一发判据就定案：

  ```powershell
  $t = (Get-Content "$env:USERPROFILE\.dsh\dsh-gateway\token.txt" -Raw).Trim()
  Invoke-WebRequest 'http://127.0.0.1:8445/api/settings/describe' -Method POST `
    -Headers @{ 'x-dsh-gateway-token' = $t } -ContentType 'application/json' `
    -Body '{"type":"client-request","rpcId":"v","method":"settings/describe","payload":{"args":{}}}' -UseBasicParsing
  ```

  401 就是旧代码，换掉主机端的插件目录（`index.js` + `lib/`，本仓库当前版本两条令牌路径都试）。
- **换完插件文件不想重启桌面版**：在插件管理里把 `gateway` 关掉再打开（或对该行再点一次启用），宿主会重新 import `index.js`、`lib/` 和当前配置，8445 断开一两秒后自己回来（0.3.0-rc.1 / rc.4 / 0.4.0-alpha.1 实测）。重启桌面版当然也行。

## 已知限制

- 在 DSH 0.3.0-rc.1、0.3.0-rc.4、0.4.0-alpha.1 与 0.4.0-rc.1 上都验证过（`engines.dsh` 声明 `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0`；`WebServer.server` 是私有字段，靠运行时属性访问并结构扫描兜底，DSH 改名后插件会明确报 `cannot locate the local HTTP server`，不会静默半残）。0.3 / 0.4 的令牌入口都是 `webserver/entry-url` 事件的 `{label,url,open}` 条目，插件两条路径都试。0.4.0-alpha.1 实测：8445 监听、`/_gateway/info` 报 `dsh:0.4.0-alpha.1`、`/api/settings/describe` 经网关转发 200、外壳含 pill 与 epoch 注入、侧栏 `dsh-gateway` 槽位 active。0.4.0-rc.1 / 插件 0.1.7 实测（同一宿主 pid 内 disable→enable 热重载）：`/_gateway/info` 无令牌 401、`x-dsh-gateway-token` 200（`dsh:0.4.0-rc.1`,`plugin:0.1.7`）、Bearer 401；根页面 200 且注入含 `auto reload paused to avoid a loop` 熔断逻辑；`/plugins/??dsh-gateway-relay/client.js&rev=<boot 里的真 rev>` 200 且含 polyfill，错 rev 404；`POST /api/settings/describe` 经网关 200、无令牌 401。
- 设备令牌可以生成/撤销（`devices.json`），但信任模型仍是“持有任一令牌即全权”：没有按设备分级权限。要多人多设备分权，换 `ds-harness-remote` 那套账号体系更合适。
- 客户端模式下本机 DSH 仍在跑（空转），本机的插件（QQ 机器人、记忆等）也会启动；不想跑就在客户端那台机器上停用它们。

## License

MIT
