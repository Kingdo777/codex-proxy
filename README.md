# Codex Proxy

通过办公软件查看本机 Codex 项目、阅读对话和任务进展、选择模型，并在原对话中继续工作。一个办公会话对应一个独立的选择上下文，代理用收到的 `sessionId` 回传结果。

## Windows 桌面版

下载并运行 [Windows x64 安装包](https://github.com/Kingdo777/codex-proxy/releases/latest/download/CodexProxy-Setup-x64.exe)，在开始菜单打开 **Codex Proxy**。也可以下载[免安装 ZIP](https://github.com/Kingdo777/codex-proxy/releases/latest/download/CodexProxy-Windows-x64.zip)，完整解压到可写目录，再双击 `CodexProxy.exe`。桌面版自带 Node.js，界面使用 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。

在本机安装并登录 Codex，即可在工作台查看已有项目和对话。选择 **聊天模拟器**，发送 `00` 可以先体验数字菜单。接入真实办公机器人时，请在 **设置 → 机器人接入** 保存凭据和回调地址，并在需要收发消息时保持代理运行。

在 **设置 → 应用更新** 点击 **检查更新**。有新版时点击 **下载更新**，完成后点击 **重启应用**。更新包来自本仓库的 GitHub Release，桌面版会核对 SHA-256，复用内置运行时。配置、聊天记录和消息队列保存在安装目录之外。

更新器优先使用应用进程里的代理环境变量，随后读取当前用户保存的环境变量。每一层都按 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 的顺序查找，命中 `NO_PROXY` 的地址走直连。未指定代理时，更新器使用 Windows 系统代理，包括自动配置脚本（PAC）。

GitHub API 限流或暂时无法连接时，更新器会尝试从本仓库的正式发布页读取版本和 SHA-256 校验清单。如果旧版一直提示「无法获取 GitHub 正式版本」，退出桌面应用，运行上方的新版安装包即可覆盖升级。

本版本的安装程序和桌面 EXE 未做 Authenticode 签名。使用 Windows 应用控制的受管设备需要组织批准该应用。

## 从源码启动和接入办公软件

1. 安装 Node.js 24 或更新版本，准备好已登录、支持 `app-server` 的 Codex CLI。在项目目录运行 `node server.mjs`。项目使用 Node.js 内置模块，无需安装 npm 依赖。
2. 打开[机器人接入](http://127.0.0.1:4317/settings/robot)，填写办公软件提供的基础 URL、APP ID 和 Token，然后保存。服务 URL 可以带路径，例如 `https://office.example.com/bot`，代理会追加 `/v1/messages`。
3. 点击「复制地址」，把完整的回调 URL 填入办公软件，选择 **POST** 和 **application/json**。
4. 在办公软件里向机器人发送 `00` 打开主菜单。发送 `1` 查看最近对话，`2` 按项目选择对话，或 `3` 新建对话。

控制台只监听 `127.0.0.1:4317`。回调单独监听 `0.0.0.0:4318`，设置页默认显示本机网卡的 IPv4 地址。办公软件的服务端须能访问该地址。云端平台可通过 HTTPS 反向代理转发到回调端口，将 `CODEX_PROXY_PUBLIC_URL` 设为对应的外部地址后重启。只需向平台开放回调端口。

回调 URL 中的随机密钥允许持有者以本机 Codex 用户的权限发起对话。请只将它填入受信任的机器人，并在办公平台限制能与机器人交互的人员。更换已保存的服务 URL 或 APP ID 时，重新填写 Token 并复制新回调地址。单独更新 Token 时回调地址保持有效。

## 在本机模拟办公聊天

启动服务后，打开[聊天模拟器](http://127.0.0.1:4317/chat)，直接回复数字。无需填写机器人凭据。页面将输入按办公软件相同的 `{sessionId, text}` 格式交给代理，项目列表、进展和最终回复都会出现在当前聊天窗口。

每个模拟会话独立保存聊天记录和对话选择。可以新建一个模拟会话从主菜单开始，也可以切回原会话。选择「继续对话」或创建新的 Codex 对话后，发送的任务会交给对应主机上的真实 Codex 执行。

## 在办公软件里操作

正文包含项目、对话内容或生成进度。分隔线下的「可输入」列出当前会话的选项。每次只回复一个编号，`0` 返回上一级，`00` 返回主菜单。

| 主菜单 | 在聊天里能做什么 |
| --- | --- |
| `1` 最近对话 | 查看本机和已发现主机上的近期对话，按 Codex 的最近活动时间排列。选择一条即可查看详情。 |
| `2` 选择对话 | 按项目找到已有对话，先查看进展和历史，再决定是否继续工作。 |
| `3` 新对话 | 在当前主机选择已有项目，立即在该项目下新建对话。也可先选择远程主机，或先创建项目。 |

通过代理新建的对话都属于选中的项目，默认使用 **完全访问**。Codex 可以在所选连接的系统账户权限内访问工作目录以外的文件并使用网络。远程连接的管理员策略仍然生效。

项目列表跟随 Codex 当前登记的项目。已归档或移除的项目不会因旧对话的工作目录重新出现；已登记的空项目可以直接开第一条对话。以前创建的无项目对话仍可从历史分组打开。

例如，要接着处理昨天的任务，先发 `1`，再回复目标对话前的编号。可以先阅读历史记录，选「继续对话」后再发送修改要求。如果标题不便识别，在详情中选「重命名对话」并发送新标题。各级菜单的编号以本条回复为准。

续聊时可以按菜单编号查看已生成的内容或切换模型。生成中直接发补充要求，代理会把它追加到当前轮次。需要把数字或菜单词作为任务正文时，发送 `/say 1` 或 `/say 帮助`。历史记录也支持 `记录2`、`记录 2` 或 `/history 2`。

### 本机和远程项目

工作台按主机显示本机、WSL 和远程项目。代理自动读取本机 Codex 桌面登记的连接。在这台电脑的 Codex 桌面添加或移除连接后，已打开的工作台约每 12 秒更新一次主机清单，切回工作台时也会立即检查。要更新已列主机的项目和对话，例如刚在 Codex 桌面打开了另一个项目，可以点击「刷新」。办公聊天里可以选择已发现的连接，查看项目、续聊或创建项目。

在 Windows 上，代理通过对应的 WSL 发行版读取其中的 Codex 项目。对于 Codex 桌面登记的 SSH 主机，代理使用当前用户的 OpenSSH 配置。请确认该主机已受信任、可以免交互登录，且远程账户能运行已登录的 Codex CLI。打开或刷新工作台时，代理会分别读取已发现主机的项目和未归档对话。连接失败时，工作台显示对应主机的提示，其他主机仍可查看。

可通过本机管理接口查询连接列表和项目概览。

| 请求 | 用途 |
| --- | --- |
| `GET /api/connections` | 列出本机 Codex 与自动发现的连接 |
| `GET /api/overview?connection=<URL 编码后的连接 ID>` | 查询指定主机的连接状态、项目和对话 |

### 桌面对话的状态与续聊

工作台和办公聊天优先显示当前连接的 Codex 实例报告的状态，例如「进行中」或「空闲」。历史对话从内存卸载后，代理会只读查询最近一轮记录。看到「最近一轮已完成」表示这轮已有完成记录；「记录未确认结束」表示记录里缺少明确的结束信息，可以在运行这条对话的 Codex 窗口查看实时进展。只有当前实例报告为进行中的对话才计入进行中数量。

Windows 本机、WSL 和 SSH 连接会优先尝试使用目标用户已启动的共享 App Server；单独通过标准输入输出启动的桌面实例只向自己的客户端提供实时状态。若桌面端仍持有写锁，需要先在那里释放对话，再从办公软件续聊。

使用支持远程连接的 Codex 客户端时，可以让两个客户端连接同一 App Server，查看实时状态。示例服务命令为 `codex app-server --listen ws://127.0.0.1:4500 --ws-auth capability-token --ws-token-file <令牌文件>`。代理设置 `CODEX_APP_SERVER_URL=ws://127.0.0.1:4500` 和 `CODEX_APP_SERVER_TOKEN_FILE=<同一令牌文件路径>` 后重启。此令牌与办公机器人的 Token 分别配置。

## 消息协议

**办公软件 → 代理**。向设置页复制的完整地址发送请求。

```http
POST /callbacks/office/<回调密钥> HTTP/1.1
Content-Type: application/json

{"sessionId":"office-chat-42","text":"00"}
```

代理持久化请求后返回 HTTP `202` 和 `{"accepted":true}`。JSON 或必填字段错误返回 `400`，未配置机器人返回 `503`。

**代理 → 办公软件**。对于基础 URL `https://office.example.com/bot`，投递请求如下。

```http
POST /bot/v1/messages HTTP/1.1
Host: office.example.com
Content-Type: application/json
x-app-id: <APP ID>
x-app-token: <Token>

{"sessionId":"office-chat-42","text":"**Codex 主菜单**\n\n---\n\n**可输入 · Codex 主菜单**\n\n`1` 最近对话  \n`2` 选择对话  \n`3` 新对话","format":"markdown"}
```

代理按办公会话排队执行续聊操作。网络或服务临时故障会触发持久化重试，平台返回 `413` 时自动拆分过长回复。平台按内容拒收的消息保存在本地，后续消息仍可投递。协议只提供 `sessionId` 和 `text`，平台应在收到 `202` 后停止重发。发生响应丢失时可能出现重复消息。

## 配置和数据

| 环境变量 | 用途 |
| --- | --- |
| `CODEX_PROXY_PORT` | 本机控制台端口，默认 `4317` |
| `CODEX_PROXY_CALLBACK_PORT` | 接收办公软件回调的端口，默认 `4318` |
| `CODEX_PROXY_PUBLIC_URL` | 办公软件实际可访问的代理基础地址，例如 `https://codex-hook.example.com`。外部地址含路径前缀时，反向代理应先移除前缀 |
| `CODEX_PROXY_DATA_DIR` | 保存配置、会话选择和收发队列的本机目录 |
| `CODEX_BIN` | 指定 Codex CLI 可执行文件路径。Windows 默认查找 Codex 桌面环境、PATH 和当前用户的 Microsoft Store 安装 |
| `CODEX_APP_SERVER_URL` | 可选的共享 Codex App Server WebSocket 地址 |
| `CODEX_APP_SERVER_TOKEN_FILE` | 共享 App Server 的 Bearer 令牌文件 |

Windows 默认使用 `%LOCALAPPDATA%\codex-proxy`，其他系统使用 `$XDG_STATE_HOME/codex-proxy` 或 `~/.local/state/codex-proxy`。Token 保存在本地 SQLite 数据库，设置 API 只返回是否已保存。请使用个人账户的受限数据目录。服务重启后保留选择并恢复收发队列。如果处理中的续聊已经交给 Codex，代理会发出中断提示，避免自动重复执行。

## 验证

在项目目录运行 `node --test`。测试使用临时数据目录和回环 HTTP 服务，覆盖收发契约、会话隔离、模型选择、并发进展查询、投递重试、重启恢复和 Codex 协议事件处理。

## 构建与发布 Windows 版

在 Windows x64 上运行 `./scripts/build-windows.ps1`，安装包、免安装 ZIP、小型更新包和 SHA-256 校验清单会写入 `release/`。构建脚本校验下载的依赖，完整包附带 Node.js 和 WebView2 SDK 的许可文件。

发布新版时先更新 `package.json` 中的三段式版本号并提交，再推送匹配的 Git 标签，例如 `v0.1.1`。GitHub Actions 在 Windows 上测试、构建并发布附件。桌面客户端从本仓库的最新正式 Release 查找 `CodexProxy-app-update.zip`。
