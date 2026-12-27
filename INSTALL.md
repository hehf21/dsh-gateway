# dsh-gateway-relay 安装说明（v0.1.7）

用一台电脑的 DeepSeek Harness 喂另一台电脑的 DSH 桌面端：主机开令牌门禁的网关口，客户端把 `/api` 与 WebSocket 转发到主机；也支持 `switchable` 在同一台机器上来回切。完整用法、配置字段与排错见 `README.md`。

> npm 包名是 **`dsh-gateway-relay`**。裸名 `dsh-gateway` 在 npm 上属于另一个同名项目，认准带 `-relay` 的这个。

## 前置条件

- 目标电脑已装 DSH 桌面版：`0.3.0-rc.1`～`0.3.x` 或 `0.4.0-alpha.1`～`0.4.x`（`engines.dsh` 声明 `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0`，0.4.0-rc.1 实测）；两端尽量同一版本线，否则客户端可能白屏。
- 两台机器网络互通（推荐 WireGuard，也可同局域网）；插件自身零依赖，不需要额外 `npm install`。
- 主机端口默认 `8445`，防火墙要放行，`listenHost` 要写对方能到达的地址（默认只绑 `127.0.0.1`）。

## 方式 A：npm / 插件市场（推荐）

1. 安装：
   - 桌面版：DSH →「插件」→ 添加/发现。尚未被社区目录自动收录前，在「发现 → 管理索引源」添加 `https://raw.githubusercontent.com/hehf21/dsh-gateway/main/index.json`，刷新后点 **安装**；或直接在安装输入框填 `dsh-gateway-relay`。
   - CLI：`dsh plugin add dsh-gateway-relay`（桌面版 profile 由应用独占，桌面端走应用内安装）。
2. 写配置 `%USERPROFILE%\.dsh\dsh-gateway\config.json`（`DSH_HOME` 改了就跟它走）。主机例：

   ```json
   { "mode": "server", "listenHost": "10.0.0.2", "listenPort": 8445 }
   ```

   客户端例：

   ```json
   { "mode": "switchable", "upstream": "http://10.0.0.2:8445", "upstreamToken": "<主机令牌>" }
   ```

3. 到「插件」页把 `gateway` 行关一次再开（或重启 DSH）。装完默认是 `mode: off` 的安静状态，不写配置就不会监听也不会出现在侧栏。

## 方式 B：本地目录 / 离线 zip

1. 解压到任意文件夹，在文件夹里打开 PowerShell，按角色三选一：

   ```powershell
   # 主机（对外提供网关；ListenHost 填本机 WireGuard / 局域网地址）
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode server -ListenHost 10.0.0.2 -ListenPort 8445

   # 客户端（固定连远端）
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode client -Upstream http://10.0.0.2:8445 -UpstreamToken <主机令牌>

   # 可切换（同一台机器两种模式随时切，推荐）
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode switchable -Upstream http://10.0.0.2:8445 -UpstreamToken <主机令牌>
   ```

   脚本把运行时文件拷到 `%USERPROFILE%\.dsh\local-plugins\dsh-gateway-relay`，并写/备份 `~/.dsh/dsh-gateway/config.json`。
2. 打开 DSH 桌面版 →「插件」→ 添加插件 → 本地目录，填 `%USERPROFILE%\.dsh\local-plugins\dsh-gateway-relay`。
3. 把 `gateway` 行关一次再开（或重启 DSH）让它挂载。

## 验证

- 主机令牌：首次以 `server` 模式启动后生成在 `~/.dsh/dsh-gateway/token.txt`。
- 主机自检：`curl -H "x-dsh-gateway-token: <令牌>" http://<主机地址>:8445/_gateway/info` 返回 `{"ok":true,...,"plugin":"0.1.7"}` 即通；无令牌 / Bearer 应为 401。
- 客户端：侧栏底部出现「网关」入口，点开面板；切到「网关」后显示毫秒延迟。连不上时打开 `http://127.0.0.1:<本机端口>/_gateway/probe`（端口见 DSH 日志 `dsh-gateway: client mode` 那行）。
- 已经白屏：设环境变量 `DSH_GATEWAY_FORCE_LOCAL=1` 重启 DSH，强制按本机模式启动救回界面，再核对两端版本。

## 配置字段（速查）

| 字段 | 适用 | 说明 |
|---|---|---|
| `mode` | 全部 | `off` / `server` / `client` / `switchable`，默认 `off` |
| `listenHost` / `listenPort` | server | 监听地址与端口（默认 `127.0.0.1` / `8445`；`switchable` 的本机主机口默认 8445） |
| `token` | server | 固定主令牌；不写则首次生成并落盘 `token.txt` |
| `tls` | server | `{ "cert": "...", "key": "..." }`，不填走明文（交给 WireGuard） |
| `upstream` | client / switchable | 远端网关地址，如 `http://10.0.0.2:8445` |
| `upstreamToken` | client / switchable | 主机端令牌（主令牌或设备令牌） |
| `insecureTls` | 全部 | `true` 时接受自签证书上游 |
| `forwardAll` | client / switchable | `true` 时整站走上游（仅两端核心包同版本线时用） |

## 卸载

插件页移除 `dsh-gateway-relay`，删除插件目录（`~/.dsh/local-plugins/dsh-gateway-relay` 或 npm 安装位置）与 `~/.dsh/dsh-gateway/`（保留 `token.txt` 重装可复用同一令牌）。

## 注意

- 网关令牌等同那台电脑的完全控制凭据，只发给你自己的机器；跨不可信网络请配 `tls` 或 WireGuard/前置 HTTPS。
- 管理面是 `/_gateway/*`；写请求带跨站 `Origin` 会被 403，反代时保留 `Host` 头（README 末尾 nginx 示例已有 `proxy_set_header Host $host`）。
