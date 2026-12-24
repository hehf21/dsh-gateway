# dsh-gateway 本地安装包

当前包版本 `0.1.3`：已适配 DSH `0.4.0-alpha.1`（同时保留 0.3.x 兼容）。在 DSH 0.4 上若已装旧版提示"此插件与当前 DSH 版本不兼容"，用本包覆盖安装插件目录，再于插件页把 `gateway` 行关一次再开（或重启 DSH）。

用一台电脑的 DeepSeek Harness，喂饱另一台电脑的桌面端：主机开令牌网关口，客户端把 `/api` 与 WebSocket 转发到主机，静态资源仍来自本机磁盘。

## 前置条件

- 目标电脑已装 DSH 桌面版，版本在 `0.3.0-rc.1` 到 `0.4.0-alpha.1` 之间（包内 `engines.dsh` 声明 `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0`），两端尽量同一版本线
- 两台机器网络互通（推荐 WireGuard，也可同局域网）
- 完整用法见 `README.md`

## 方式 A：脚本安装（推荐）

1. 解压本 zip 到任意文件夹，在文件夹里打开 PowerShell，运行（按你的角色三选一）：

```powershell
# 主机（对外提供网关；ListenHost 填本机 WireGuard 地址）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode server -ListenHost 10.0.0.2 -ListenPort 8445

# 客户端（本机桌面端连远端主机）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode client -Upstream http://10.0.0.2:8445 -UpstreamToken <主机令牌>

# 可切换（同一台机器两种模式界面切换，推荐）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode switchable -Upstream http://10.0.0.2:8445 -UpstreamToken <主机令牌>
```

脚本做两件事：把插件拷到稳定目录 `%USERPROFILE%\.dsh\local-plugins\dsh-gateway`，并写好 `~/.dsh/dsh-gateway/config.json`（已有文件会自动备份）。

2. 打开 DSH 桌面版 →「插件」页 → 添加插件 → 本地目录，填：`%USERPROFILE%\.dsh\local-plugins\dsh-gateway`
3. 把 `gateway` 行关一次再开（或重启 DSH）让它挂载。

## 方式 B：纯手动

1. 解压到稳定路径（别放临时目录或下载文件夹，删了插件就失效）。
2. DSH「插件」页添加本地目录，选择解压后的文件夹。
3. 在 `~/.dsh/dsh-gateway/config.json` 写配置并重启插件行。主机例：

```json
{ "mode": "server", "listenHost": "10.0.0.2", "listenPort": 8445 }
```

客户端例：

```json
{ "mode": "switchable", "upstream": "http://10.0.0.2:8445", "upstreamToken": "<主机令牌>" }
```

## 验证

- 主机令牌：首次以 server 模式启动后生成在 `~/.dsh/dsh-gateway/token.txt`。
- 主机自检：`curl -H "x-dsh-gateway-token: <令牌>" http://<主机地址>:8445/_gateway/info` 返回含 `"ok":true` 即通。
- 客户端：桌面端右下角胶囊切到「网关」后显示毫秒延迟；打不开时看 `http://127.0.0.1:<本机端口>/_gateway/probe` 的探测结果。

## 卸载

插件页移除 `dsh-gateway`，删除插件目录与 `~/.dsh/dsh-gateway/`（保留 `token.txt` 则重装后复用同一令牌）。

## 注意

- 令牌等同登录凭据，只发给你自己的机器，不要贴到公开渠道。
- `tools/install.ps1` 是早期自动装脚本（会改 profile 并跑 pnpm），未在 rc4 复验，不要优先用；以方式 A/B 为准。
