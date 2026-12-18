# 工作台传输插件开发指南 · API v2

工作台插件把两端的文本消息送到对方。开发者实现一个发送方法 `send`，并在收到对端消息时调用宿主提供的 `onMessage`。Codex Proxy 生成业务请求、识别回复，并将结果显示在工作台。插件可以连接 HTTP 服务、即时消息长连接或消息队列，传输两端都使用同一种消息对象。

浏览器请求本机 `/api/workbench/<操作>`。除插件管理外，宿主将所有业务请求编码为工作台消息，经选中的插件传给接收端。续聊与追加使用 `send`，停止使用 `interrupt`，分叉使用 `forkThread`。这些操作名由两端 Codex Proxy 识别，插件只透传文本。切换后端后，原页面指向旧后端的请求会被拒绝，请刷新页面重新选择对话。

分叉需要两端 Codex Proxy 都升级至 v0.1.27 或更高版本，接收端的 Codex 还需要支持 `thread/fork`。创建请求只传递原对话的定位信息和请求编号。读取新对话时，若原对话的历史仍在缓存里，工作台会发送每轮摘要供接收端核对，复用内容相同的轮次。

## 消息与入口

模块导出 `createBackend(context)`。v2 的 `context` 只提供接收回调，通常直接写成 `createBackend({onMessage})`。

| 接口 | 调用方 | 约定 |
| --- | --- | --- |
| `createBackend({onMessage})` | 宿主 | 入口模块的具名导出。每次返回独立的插件实例，可异步初始化 |
| `send({sessionId, text})` | 宿主 | 将本条消息投递给对端，返回 `void` 或 `Promise<void>`。完成表示本次发送调用结束 |
| `onMessage({sessionId, text})` | 插件 | 每收到一条对端回复就调用一次。它同步接收消息，宿主负责关联请求 |
| `sessionId?: string` | 插件实例的可选属性 | 指定实际使用的传输会话，例如已配置的办公会话 ID。省略时，宿主为当前实例生成一个独立 ID，供该实例的多次调用复用 |
| `dispose?()` | 宿主 | 释放当前实例的连接、监听器和定时器，可返回 Promise |

`sessionId` 和 `text` 都是字符串。显式指定的 `sessionId` 必须为非空字符串，最长 1024 个 JavaScript 字符单元。它标识传输会话，同一个会话可以承载多次并行请求。对 `text` 逐字透传，保留空格、换行、标点和 Unicode。取到业务回复后，通过当前实例的 `onMessage` 上报对端返回的原始会话 ID 和文本。

**发送确认与回复各走一条路径。** HTTP 可以在 `send` 内收到响应并立即调用 `onMessage`。长连接或消息队列可以让 `send` 先结束，稍后由接收监听器调用 `onMessage`。同一实例上的两次发送可能按相反顺序收到回复，宿主也能处理在 `send` 完成前到达的回复。只收到平台的受理回执时，继续等真实回复。在 `send` 中 `return reply`、按收件顺序配对、改写会话 ID 或回显刚发出的文本，都会丢失或破坏业务回复。

## 增量同步和恢复

代理负责生成快照、比较差异、压缩、还原和校验。**v2 插件无需修改**。同一条查询的首次请求、后续查询和异常恢复可能长得不同。不要根据文本长度过滤短消息，不要拼接、改写、去重或解析其中的命令，尤其要保留原始换行。请避免在插件日志中记录消息正文。

跨机器部署时先升级接收端，再升级工作台。新版工作台连接 v0.1.25 或更早的接收端时，会暂停查询并提示升级，以免每次刷新都发送完整历史。旧工作台连接新版接收端仍使用旧的完整回复，两端都升级后才能减少流量。

| 场景 | 消息通道的行为 |
| --- | --- |
| 首次查询 | 发送查询参数，建立当前范围的快照。外部插件的对话正文每页最多 3 轮，按需加载更早记录 |
| 再次轮询或点击刷新 | 发送关联编号和已确认的快照标识。强制重新检查数据源仍复用传输缓存 |
| 没有变化 | 仅确认版本，保留本地内容。本机工作台可带上 `X-Workbench-Revision`，版本相同会收到空正文的 HTTP 204 |
| 列表、状态、模型、技能或上下文变化 | 发送字段变化、行的新增和删除、顺序调整。未改动的行沿用原值 |
| 生成和翻页 | 按轮次复用已显示的记录和文字片段。已知的旧记录移到相邻历史页时，优先用摘要复用 |
| 回复丢失、迟到或重复 | 只接受当前会话中仍在等待的关联编号。下一次查询从工作台实际持有的版本开始，允许跨过丢失的回复 |
| 找不到旧版本或合并校验失败 | 自动补查发生冲突的一个范围。历史页先核对每轮摘要和末轮文本前缀，补齐所缺内容。再次失败则保留上次通过校验的数据并暂停，不循环重试 |

每次还原后，代理将查询范围和规范化 JSON 一起计算 SHA-256，取前 96 位作为快照标识。客户端缓存按插件实例隔离，接收端按消息会话隔离，办公回调还区分机器人账号。不同主机、项目、对话和历史游标分别校验。接收端在容量允许时为同一范围保留最近使用的 4 个版本。每个缓存最多 256 项，按序列化数据量约 64 MiB 淘汰，单个快照上限为 16 MiB。快照不会另行落盘。重启、切换插件或容量淘汰后可自动重新建立快照。

快照恢复只用于查询。已读回执、发送、停止、创建、重命名等操作继续单独投递，不会作为增量恢复的一部分重放。慢查询模式继续限制请求频率。需要恢复时，同一查询最多占用两次收发。

传输时只在能缩短文本的情况下使用 Brotli 和 Base64URL。版本摘要用于发现数据不一致，压缩只减少文本量。敏感内容仍可能出现在首次读取、用户新输入、新增输出和恢复消息中，办公平台也可能保留聊天记录。请使用获授权的会话并遵守组织的数据处理要求。

## 运行 HTTP 中继示例

1. 在工作台打开「管理后端」，下载并安装 `example-backend.tgz`，点击「示例 · HTTP 中继」旁的「启用」。[示例包](./example-backend.tgz)
2. 默认会向本机 `http://127.0.0.1:4317/api/simulator/transport` 发起请求。如果设置了 `CODEX_PROXY_PORT`，默认地址使用该端口。在「最近对话」或项目树中打开已有对话即可验证读取。这里显示的是对端 Codex 的实际数据，向所选对话发送消息会在对端执行任务。
3. 连接其他对端时，在启动插件宿主前将 `CODEX_PROXY_PEER_URL` 设置为完整端点 URL，包含协议、端口和路径。这个变量属于示例插件。切回「聊天模拟器」即可恢复内置后端。

对端需要能处理 Codex Proxy 的机器消息。HTTP 中继使用现成的 `POST /api/simulator/transport`，请求体和成功响应各是一条 JSON 消息 `{sessionId,text}`。响应沿用原 `sessionId` 并带回对端生成的回复文本。办公软件也可以承载这段传输，接法见下文。

### 只通过本机或可信隧道对接

该端点位于**管理端口**，受本机地址和同源检查保护。示例 HTTP 客户端使用 `Content-Type: application/json` 并将 `Origin` 设置为端点的 origin。连接自己的远程 Codex Proxy 时，将远端回环管理端口通过可信隧道转发至本机，保持端口和请求来源一致。

例如，远端管理服务使用 4317 时，可让本机 Codex Proxy 使用 `CODEX_PROXY_PORT=4327`，再运行下列命令，将本机 4317 转发至远端 4317。随后显式设置示例的端点为 `http://127.0.0.1:4317/api/simulator/transport`。管理服务保持绑定在远端回环地址。网络连接和插件都应来自可信来源，插件享有本机当前用户的文件和网络权限。

```sh
ssh -N -L 127.0.0.1:4317:127.0.0.1:4317 your-ssh-host
```

## 通过真实办公会话连接两端

例如，A 机运行工作台和你编写的平台 SDK 插件，B 机运行有 Codex 项目的代理。A 把请求发到指定办公会话，B 的机器人通过已配置的办公回调收到请求、调用 B 上的 Codex，并向同一会话回复。处理机器消息的能力由 B 上的 Codex Proxy 提供。

1. **在 B 配置机器人。** 在「机器人接入」保存办公平台的服务 URL、APP ID、Token，并将显示的完整回调 URL 配到办公平台。
2. **在 A 接入平台 SDK。** 插件实例的 `sessionId` 属性返回实际办公会话 ID。`send` 用平台 SDK 将收到的 `text` 发给该会话。接收端只订阅该会话中来自 B 的机器人回复，将 SDK 提供的原始 `{sessionId,text}` 交给 `onMessage`。如果 SDK 也推送本账号的发送事件，应按消息来源排除自己的出站消息。安装并启用插件，打开工作台即可发起首次请求。
3. **在 A 验证。** 在工作台打开一个已知属于 B 的项目，验证能读取对话正文。平台发送成功只表示消息已投递，工作台要等 B 机器人的回复才能显示结果。

接收端自动识别工作台消息。一个办公会话可以同时使用聊天菜单和工作台，多个会话的回复按原始会话 ID 分开投递。工作台查询不会推进聊天菜单，也不会把该会话自动登记为完成提醒的接收方。

这条路径只使用平台机器人原有的回调和发信地址，B 的工作台管理端口可继续只监听本机。B 保存请求后向平台返回 HTTP 202，处理结果随后由同一机器人通过 `/v1/messages` 发到原会话。回复是一条完整文本，保留换行，未附加聊天菜单。SDK 应读取消息原始 `text`，避免使用渲染后的 Markdown 或截断后的通知摘要。

可向机器人提交请求的会话都可以请求 B 上的工作台操作。请在办公平台将机器人访问范围设为实际授权人员，并保护带密钥的回调 URL。

若办公软件持续提示 HTTP 400，请先将接收端 B 升级到 v0.1.23 或更高版本。v0.1.22 的接收端会拒绝未预先指定会话的请求。工作台 A 从 v0.1.23 起会在发送失败或等待回复超时时暂停自动刷新。检查回调地址、插件的收件通道和原始换行是否完整，修复后在工作台点「刷新」恢复连接。

## 慢查询模式

从 v0.1.24 起，如果消息通道响应较慢或限制发送频率，用户可在「对话工作台 → 管理后端」为对应插件开启「慢查询」。已安装的插件不用重新打包。也可以在启用插件前先勾选，避免首次连接按普通频率请求。

开发者可在插件 `package.json` 的 `codexProxy` 中增加 `"slowQuery": true`。普通模式是默认值。用户的选择优先于包内默认值，按插件来源和 ID 保存在本机，切换后端和重启后仍生效。修改正在使用的插件时，工作台会重新加载。

| 操作 | 慢查询模式下的行为 |
|---|---|
| 打开工作台 | 先读取本地设置，再依次请求项目和可见的最近对话。之后约每 5 分钟更新一次，后台页面暂停轮询 |
| 点击「刷新列表」 | 手动更新主机、项目及可见的最近对话 |
| 展开项目 | 首次展开按需读取对话列表。重复展开沿用缓存，点「更新列表」重新读取 |
| 选择对话 | 只切换到所选对话的本地视图。点「更新对话」读取最新正文，点「加载更早的记录」单独读取历史页 |
| 发送或追加提示 | 发出用户操作，收到确认后等待手动更新。生成期间不轮询正文 |
| 停止生成 | 有当前轮次编号时可以点击「停止生成」，之后点「更新对话」确认结果。接收端也需要支持中断操作，传输插件按原有接口透传即可 |
| 分叉对话 | 点击「分叉」并确认后，在同一项目下创建一条继承最新历史的对话。可以直接续聊，点「更新对话」再读取历史。若原对话仍在运行，先等待结束或停止生成 |
| 查看模型、上下文或压缩进展 | 点击相应按钮后查询，压缩中可点「重新读取」查看进展 |

工作台页面两次发起请求至少间隔 1.5 秒。同一代理内的多个工作台页面共用慢插件的一个发送名额，收到回复或请求结束后才发送下一条。插件仍需将 `sessionId` 和原始 `text` 交给宿主匹配。宿主等待单条回复的上限由 25 秒延长到 90 秒。插件自身的网络超时和平台限额仍然生效。

手动更新后，实际显示的已完成答复仍会发送已读回执，避免后续重复提醒。切换回本页缓存不会再次请求正文或补查模型、上下文。

## 编写传输入口

例如，将已有消息客户端的发件 API 和收件事件接入插件。这里的 `connectChannel` 和 `subscribe` 代表开发者自己的消息 SDK。每个实例只订阅自己的来源，切换后端或关闭应用时由 `dispose` 撤销订阅并关闭连接。

```js
import { connectChannel } from './channel.js';

export async function createBackend({ onMessage }) {
  const channel = await connectChannel();
  const unsubscribe = channel.subscribe(({ sessionId, text }) => {
    onMessage({ sessionId, text });
  });
  return {
    sessionId: channel.sessionId,
    async send({ sessionId, text }) {
      await channel.post({ sessionId, text });
    },
    async dispose() {
      unsubscribe();
      await channel.close();
    }
  };
}
```

采用 HTTP 时，下面是完整工厂。把 `CODEX_PROXY_PEER_URL` 设置为可信的完整端点，或使用回环默认值。此实现验证 HTTP 状态和外层消息结构，再原样转交对端消息。业务文本对插件保持不透明。

```js
export function createBackend({ onMessage }) {
  const port = process.env.CODEX_PROXY_PORT || '4317';
  const peer = new URL(process.env.CODEX_PROXY_PEER_URL ||
    `http://127.0.0.1:${port}/api/simulator/transport`);
  return {
    async send(message) {
      const response = await fetch(peer, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: peer.origin },
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) throw new Error(`对端返回 HTTP ${response.status}`);
      const reply = await response.json();
      if (reply?.sessionId !== message.sessionId || typeof reply.text !== 'string') {
        throw new Error('对端返回了不匹配的会话或无效的消息');
      }
      onMessage({ sessionId: reply.sessionId, text: reply.text });
    }
  };
}
```

投递失败时，`send` 应抛出异常或拒绝 Promise。连接断开后可能已经送达，避免自动重复投递不确定的请求。若消息平台使用独立的接收通道，让监听器在发送前就绪，避免漏掉快速回复。宿主只接受当前实例、匹配的会话和在途请求对应的答复。超时后，读取可以重新发起，写入结果待确认时应先核实对话。面向用户的错误信息请使用简短描述，避免附带凭据或原始消息。

### 为 JS 或 TypeScript 工程检查类型

从「管理后端」下载 `backend.d.ts` 到工程的 `types/`。它只用于开发时的静态检查。对于 `src/index.ts`，可以用 `import type { CreateBackend } from '../types/backend.js'` 标注工厂。JavaScript 入口可以在工厂声明上写 `/** @type {import('../types/backend.js').CreateBackend} */` 并启用 `checkJs`。这里的 `.js` 是 NodeNext 解析时与 `backend.d.ts` 对应的导入名，无需在运行时加载声明文件。[TypeScript 声明](./backend.d.ts)

## 用 npm 打包和安装

桌面版自带 Node.js 运行时。开发机使用 Node.js 24 或更新版本及 npm。入口可以用 JS 编写，也可以从 TS 编译成 JS。另一端的服务可以使用任何语言。下面是一份可用于独立插件的包清单。

```json
{
  "name": "codex-proxy-my-transport",
  "version": "1.0.0",
  "type": "module",
  "main": "src/index.js",
  "files": ["src"],
  "codexProxy": {
    "apiVersion": 2,
    "id": "my-transport",
    "name": "团队消息通道",
    "slowQuery": true
  }
}
```

`codexProxy.apiVersion` 是接口版本号，须为数字 `2`。`version` 是插件自身的三段式发布版本。插件 ID 长 1–63 字符，以小写英文字母开头，其余字符可使用小写英文字母、数字和短横线，需避开内置 ID 和 Windows 设备名。显示名是 1–80 个字符的单行文本。`main` 指向包内的 `.js`、`.mjs` 或 `.cjs` 文件，省略时为 `index.js`。ES 模块具名导出工厂，CommonJS 可使用 `module.exports = { createBackend }`。

在开发机安装并测试依赖，把必需的运行依赖列在 `dependencies` 和 `bundleDependencies` 中。打包时要包含可达的传递依赖及必需的 peer 依赖。将资源和编译产物加入 `files`。在插件目录用 `npm pack --dry-run --ignore-scripts` 检查清单，再用 `npm pack --ignore-scripts` 生成 `.tgz`。宿主只校验、解包和加载，不会联网补装依赖或执行 npm 安装脚本。[npm pack](https://docs.npmjs.com/cli/v11/commands/npm-pack/) · [npm bundleDependencies](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bundledependencies)

仓库附带的 `docs/examples/npm-backend/` 是完整工程。它包含入口、对端 URL 配置和独立的 HTTP 客户端包。使用 npm 9 或更新版本，在仓库根目录执行以下命令可离线构建。

```sh
cd docs/examples/npm-backend
npm install --offline --ignore-scripts --install-links --no-audit --no-fund --no-package-lock
npm pack --ignore-scripts
```

上传生成的 `codex-proxy-example-2.0.0.tgz`。安装包最大 128 MiB，解压后的 tar 流最大 128 MiB（含头部和填充），最多 8192 项（含目录和扩展头），`package.json` 最大 1 MiB。包路径以 `package/` 为根，使用普通文件和目录。原生模块必须与目标操作系统、架构及 Node ABI 匹配。

## 迁移已有插件

v2 只加载实现消息传输契约的插件。已有 v1 工作台业务方法需要改成上述工厂、`send` 和接收回调，再将包中 `codexProxy.apiVersion` 设为 `2` 并重新打包。升级前选择的是 v1 或旧 JSON 后端时，应用会保留旧文件并暂停工作台请求。请在「管理后端」中显式选择可用后端。安装新版 `.tgz` 后手动点击「启用」，可以沿用原插件 ID。

已安装的 v2 包位于 `<dataDir>/workbench/transport-plugins/<id>/`。后端选择保存在 `<dataDir>/workbench/selection.json`。Windows 默认数据目录是 `%LOCALAPPDATA%/codex-proxy`，可用 `CODEX_PROXY_DATA_DIR` 指定。相同内容可重复安装，已安装的 v2 包在同一 ID 下收到不同内容时返回冲突。配置文件部署仍可使用 `CODEX_PROXY_WORKBENCH_CONFIG`，在相邻 `backends/<id>/index.mjs` 中导出同一个 v2 工厂。
