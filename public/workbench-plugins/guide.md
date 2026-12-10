# 工作台传输插件开发指南 · API v2

工作台插件把两端的文本消息送到对方。开发者实现一个发送方法 `send`，并在收到对端消息时调用宿主提供的 `onMessage`。Codex Proxy 生成业务请求、识别回复，并将结果显示在工作台。插件可以连接 HTTP 服务、即时消息长连接或消息队列，传输两端都使用同一种消息对象。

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

1. **在 B 配置机器人。** 在「设置 → 机器人接入」保存办公平台的服务 URL、APP ID、Token，并将显示的完整回调 URL 配到办公平台。为工作台准备一个仅授权成员可访问的会话，通过平台取得真实 `sessionId`。
2. **在 B 绑定该会话。** 将环境变量 `CODEX_PROXY_OFFICE_TRANSPORT_SESSION_ID` 设为该 ID，再启动或重启 B 上的 Codex Proxy。示例值 `office-workbench-42` 应替换为平台给出的原始 ID，代理按字符串精确匹配。绑定后该会话专供机器收发，普通文字请求返回 HTTP 400。未配置时，办公回调保持原有的人工聊天行为。
3. **在 A 接入平台 SDK。** 插件实例的 `sessionId` 属性返回相同 ID。`send` 用平台 SDK 将收到的 `text` 发给该会话。接收端只订阅该会话中来自 B 的机器人回复，将 SDK 提供的原始 `{sessionId,text}` 交给 `onMessage`。如果 SDK 也推送本账号的发送事件，应按消息来源排除自己的出站消息。
4. **从 A 验证。** 安装并启用该 SDK 插件，在工作台打开一个已知属于 B 的项目。能读到项目和对话正文就验证了完整往返。平台的发送成功回执只能确认投递。工作台要等 B 机器人的回包才能显示结果。

这条路径只使用平台机器人原有的回调和发信地址，B 的工作台管理端口可继续只监听本机。B 保存请求后向平台返回 HTTP 202，处理结果随后由同一机器人通过 `/v1/messages` 发到原会话。回复是一条完整文本，保留换行，未附加聊天菜单。SDK 应读取消息原始 `text`，避免使用渲染后的 Markdown 或截断后的通知摘要。

会话成员能够向 B 请求工作台操作，因此请在办公平台将会话访问范围设为实际授权人员，并保护带密钥的回调 URL。其他会话继续使用数字菜单，发送机器请求会被拒绝。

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
    "name": "团队消息通道"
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

v2 只加载实现消息传输契约的插件。已有 v1 工作台业务方法需要改成上述工厂、`send` 和接收回调，再将包中 `codexProxy.apiVersion` 设为 `2` 并重新打包。升级前选择的是 v1 或旧 JSON 后端时，应用会回到内置模拟器，旧文件保留。安装新版 `.tgz` 后手动点击「启用」，可以沿用原插件 ID。

已安装的 v2 包位于 `<dataDir>/workbench/transport-plugins/<id>/`。后端选择保存在 `<dataDir>/workbench/selection.json`。Windows 默认数据目录是 `%LOCALAPPDATA%/codex-proxy`，可用 `CODEX_PROXY_DATA_DIR` 指定。相同内容可重复安装，已安装的 v2 包在同一 ID 下收到不同内容时返回冲突。配置文件部署仍可使用 `CODEX_PROXY_WORKBENCH_CONFIG`，在相邻 `backends/<id>/index.mjs` 中导出同一个 v2 工厂。
