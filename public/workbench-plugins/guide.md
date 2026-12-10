# Codex Proxy 工作台后端插件开发指南

本文适用于工作台插件 API v1。插件提供主机与项目目录、对话正文、发送和已读五项能力，也可以实现最近对话、模型、上下文等操作。工作台同一时间使用一个后端。内置后端 `simulator` 接入本机 Codex，第三方后端可以接入自有 API、数据库或任务系统。办公机器人和人工聊天模拟器保有各自的会话。

## 安装并试用示例

1. 从工作台的「管理后端」下载 `example-backend.tgz`。保留压缩包原样，选中这个文件并点击「安装插件」。
2. 在列表中找到「示例 · 项目后端」并点击「启用」。打开「最近对话 → 试发一条消息」，也可以从「本地 → 插件示例项目」打开同一对话。
3. 发送 `你好`，预期回复为 `收到：你好`。示例在内存中保存消息，无需配置账号或上游服务。切换到其他后端再切回，或重启应用，都会重新创建示例实例。
4. 试用完成后启用原来的后端，即可恢复它的工作台。示例包和静态类型声明均由当前应用提供，路径分别为 `/workbench/plugins/example-backend.tgz` 和 `/workbench/plugins/backend.d.ts`。[示例 npm 包](./example-backend.tgz) · [TypeScript 声明](./backend.d.ts)

安装时宿主检查并保存包。点击启用时，宿主加载入口并校验必需方法，成功后保存选择。插件以应用当前用户的权限在 Node.js 进程中运行。请选择可信来源。令牌、数据库凭据等私密配置应由插件从运行环境或本机凭据存储读取。

## 创建 npm 工程

Windows 桌面版自带 Node.js 运行时。开发机需要 Node.js 24 或更新版本和 npm。可以用 JavaScript、TypeScript 或其他能生成可加载 JavaScript 的工具链，也可以在 Node.js 入口调用另一个语言实现的服务。适配器接入工作台协议，数据库访问、认证、流式生成等业务可以自由分模块。

仓库的 `docs/examples/npm-backend/` 是一个可独立打包的工程。入口、对话模块和运行依赖各在自己的文件中。

```text
npm-backend/
  package.json
  src/
    index.js
    conversation.js
  vendor/replies/        # 示例的本地 npm 依赖，有自己的 package.json
```

下面是从零开发插件所需的最小包描述。把它保存为 `package.json`，并在 `src/index.js` 导出下文的入口工厂。TypeScript 工程可将 `main` 和 `files` 指向编译产物，如 `dist/index.js` 和 `dist`。

```json
{
  "name": "codex-proxy-example",
  "version": "1.0.0",
  "type": "module",
  "main": "src/index.js",
  "files": ["src"],
  "codexProxy": {
    "apiVersion": 1,
    "id": "example-npm",
    "name": "示例 · 项目后端"
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `name`、`version` | npm 包名与发布版本。版本使用三段式版本号，可带预发布或构建后缀，如 `1.2.0-beta.1` |
| `codexProxy.apiVersion` | 工作台协议版本，当前是 JSON 数字 `1`。改变包的发布版本不会改变协议版本 |
| `codexProxy.id` | 插件在工作台里的唯一 ID。1–63 个字符，首字符为小写英文字母，其余可用小写字母、数字与短横线。避开内置 ID、已配置 ID 和 Windows 设备名 |
| `codexProxy.name` | 显示给用户的单行名称，1–80 个字符 |
| `main` | 包内实际存在的入口文件，相对包根目录，可用 `.js`、`.mjs` 或 `.cjs`，缺省为 `index.js`。推荐 ES 模块具名导出 `createBackend`，CommonJS 可以使用 `module.exports = { createBackend }` |

### 将依赖和资源带到目标机器

在开发机安装依赖并完成编译、测试。把宿主运行时需要的第三方包加入 `dependencies`，并在 `bundleDependencies` 列出随包交付的依赖名称。下面是示例工程的依赖配置。运行 `npm pack` 后，实际运行会从包内的 `node_modules/@codex-proxy-example/replies/` 加载它。

```json
{
  "dependencies": { "@codex-proxy-example/replies": "file:vendor/replies" },
  "bundleDependencies": ["@codex-proxy-example/replies"]
}
```

在仓库根目录执行以下命令即可离线打出示例包。示例使用 npm 9 或更新版本的 `--install-links` 将本地依赖作为普通文件装入。最后一行打印实际归档文件名，例如 `codex-proxy-example-1.0.0.tgz`。将生成的 `.tgz` 直接上传即可，整个过程无需发布到 npm。

```sh
cd docs/examples/npm-backend
npm install --offline --install-links --ignore-scripts --no-audit --no-fund
npm pack --ignore-scripts
```

使用公开或内部 npm 仓库的工程可以先在开发机运行 `npm install`，有锁文件时也可使用 `npm ci`。将模板、数据文件和构建产物包含在 `files` 中。用 `npm pack --dry-run --ignore-scripts` 检查清单，再用 `npm pack --ignore-scripts` 生成发布物。确认包里含生产依赖、可达的传递依赖及必需的 peer 依赖。若已将依赖编译进单一产物，包描述只需声明产物运行时仍要单独加载的依赖。宿主直接解包和加载，不会联网安装缺失依赖，也不会执行 npm 生命周期脚本。[npm pack](https://docs.npmjs.com/cli/v11/commands/npm-pack/) · [npm bundleDependencies](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bundledependencies)

包内可携带二进制资源。原生模块需与目标操作系统、CPU 架构和 Node ABI 兼容。上传文件最大 **32 MiB**，解压后的 tar 流最大 **128 MiB**（含头部和填充），最多 **8192 项**（含目录和扩展头），根 `package.json` 最大 **1 MiB**。使用 `npm pack` 生成的 `package/` 根目录。路径用 `/` 分隔，最多 64 层、总长 1024 UTF-8 字节、每段最多 255 UTF-8 字节。归档可包含普通文件和目录。绝对路径、父目录跳转、反斜杠、Windows 设备名、冒号、大小写冲突、软硬链接和特殊文件会被拒绝。

## 实现 createBackend

入口具名导出 `createBackend(context)`。每次调用返回独立的后端实例，也可以异步初始化并返回 Promise。实例接受并发请求。每个工作台操作接收一个参数对象，返回对应的 JSON 对象或 Promise。请在工厂返回前完成必需配置的校验，将读取和连接状态按主机、项目、对话隔离。

有数据库连接、长连接或定时器的实例可提供 `dispose(): void | Promise<void>`。成功切换后端或关闭宿主时，宿主会等待此前已经派发到旧实例的方法调用结束，再调用其 `dispose()`。该钩子只在实例生命周期中使用，没有对应 HTTP 操作。`send` 一旦返回受理凭据，上游生成任务仍可能运行。需要跨切换或重启继续的任务应持久化标识和结果，使新实例能通过 `content` 继续查询。

### 用类型检查验证实现

下载 `backend.d.ts` 到工程的 `types/`。它声明了 `CreateBackend`、`Backend`、`BackendContext`、`WorkbenchOperations`、各操作的参数和返回值、对话状态以及可公开的错误。它只在开发时参与类型检查。以下示例从内置模拟器读取数据，展示 TypeScript 和 JS 都能使用的完整五方法入口。[下载类型声明](./backend.d.ts)

```ts
import type { CreateBackend } from '../types/backend.js';

export const createBackend: CreateBackend = ({ sendSimulatorCommand }) => ({
  projects: args => sendSimulatorCommand('/agent-dummy-UI/projects', args),
  threads: args => sendSimulatorCommand('/agent-dummy-UI/threads', args),
  content: args => sendSimulatorCommand('/agent-dummy-UI/content', args),
  send: args => sendSimulatorCommand('/agent-dummy-UI/send', args),
  read: args => sendSimulatorCommand('/agent-dummy-UI/read', args)
});
```

JavaScript 工程可用下面的 JSDoc 替代上面的 `import type` 和类型标注。给 `createBackend` 赋值时使用同一个工厂函数体。路径中的 `.js` 遵循 NodeNext 模块解析，TypeScript 会找到同名的 `backend.d.ts`。

```js
// @ts-check
/** @type {import('../types/backend.js').CreateBackend} */
export const createBackend = ({ sendSimulatorCommand }) => ({
  projects: args => sendSimulatorCommand('/agent-dummy-UI/projects', args),
  threads: args => sendSimulatorCommand('/agent-dummy-UI/threads', args),
  content: args => sendSimulatorCommand('/agent-dummy-UI/content', args),
  send: args => sendSimulatorCommand('/agent-dummy-UI/send', args),
  read: args => sendSimulatorCommand('/agent-dummy-UI/read', args)
});
```

如需单独给某个模块加类型，可以使用 `OperationArgs<'send'>` 和 `OperationResult<'send'>`。在工程中安装 TypeScript 开发依赖后，下列命令可以检查上述 JS 入口及其依赖。使用 TS 的工程可运行自己的 `tsc --noEmit` 检查，再编译供 `main` 加载的 JS 入口。

```sh
npm exec -- tsc --allowJs --checkJs --noEmit --strict --module NodeNext --target ES2022 src/index.js
```

v1 上下文只公开 `context.sendSimulatorCommand(text, args)`。上例显式调用 `/agent-dummy-UI/<操作>` 将请求交给内置模拟器。宿主执行的插件入口是 Node.js 模块，业务服务可以用任何语言实现，例如用 Go 管理后台任务、用 Python 查询项目，再由适配器通过 HTTP 或 RPC 调用这些服务。

例如，假定业务服务的 `GET /workspaces` 返回 `{"workspaces":[{"key":"build","displayName":"构建项目"}]}`。下面的函数就可以作为工厂返回对象中的 `projects` 方法。其余四个必需方法按同一项目 ID 映射相应服务操作。

```js
export async function projects() {
  const url = new URL('/workspaces', process.env.TEAM_SERVICE_URL);
  const response = await fetch(url, {signal: AbortSignal.timeout(5000)});
  if (!response.ok) {
    throw Object.assign(new Error('暂时无法读取团队项目。'), {status: 503});
  }
  const {workspaces} = await response.json();
  return {hosts: [{
    id: 'team', name: '团队服务',
    projects: workspaces.map(item => ({id: item.key, name: item.displayName}))
  }]};
}
```

### 定位、时间和状态

- 主机、项目、对话和轮次均使用稳定且非空的字符串 ID。项目由 `connectionId + projectId` 定位，对话再加 `threadId`。每次读取和写入都应校验从属关系，包括权限变化、项目移动或对话归档的情形。
- `updatedAt`、`recencyAt` 和 `completedAt` 使用 Unix 秒。对话状态为 `active`、`idle`、`error` 或 `unknown`。轮次状态为 `inProgress`、`completed`、`failed` 或 `interrupted`。
- 主机列表可附 `kind`，内置主机类型包括 `local`、`wsl`、`ssh` 和 `endpoint`。标题、名称、进展和错误为字符串。对话正文支持 Markdown。各列表应排除已归档的内容。
- 下表的 `P` 指 `{connectionId, projectId}`，`T` 指 `{connectionId, projectId, threadId}`，`T + text` 表示在**同一个**参数对象中增加 `text`。带 `?` 的字段可以省略。HTTP 调用只接受对应操作列出的参数。

### 五个必需方法

| 方法 | 参数 | 返回值和行为 |
| --- | --- | --- |
| `projects` | `{}` 或 `{refresh:true}` | `{hosts:[{id,name,kind?,projects:[{id,name,path?,threadCount?,canCreateThread?}],pending?,error?}]}`。手动刷新时可绕过缓存。单台连接暂时不可用时，其错误可放在该主机内 |
| `threads` | `P` | `{threads:[{id,title,status,updatedAt?}]}`，列出该项目的可见对话，按最近活动排序 |
| `content` | `T + beforeTurnId?` | `{thread:{id,title,status,error?,model?,contextUsage?},turns:[…],hasMore}`。首次返回最近一页。提供锚点时返回严格早于它的一页。每页由旧到新排列，历史和实时刷新可用稳定 ID 拼接 |
| `send` | `T + text, requestId, expectedTurnId?, model?, skills?` | 新一轮受理后返回 `{accepted:true,mode:"start",turnId?}`。追加到运行中轮次返回 `{accepted:true,mode:"steer",turnId}`。应在上游受理时返回，之后轮询 `content` 查看生成内容。追加时必须核对 `expectedTurnId`，且不能更改本轮模型 |
| `read` | `T + turnId` | `{acknowledged:true}`。用户看到完成结果后才确认。此操作应可重复调用。后台轮询 `content` 只读 |

一轮完整的响应示意如下。生成中可逐步更新 `assistantText`，可附一段 `progress`。接入较晚、仅拿到部分输出时可标 `liveTextPartial:true`。失败原因放在轮次或详情的 `error`。

```json
{
  "thread": {"id":"chat-7","title":"构建任务","status":"idle"},
  "turns": [{
    "id":"turn-2","status":"completed","userText":"构建完成了吗？",
    "assistantText":"构建通过。","completedAt":1780000000
  }],
  "hasMore": false
}
```

### 最近 15 条和可选操作

`recent({})` 汇总所有可见主机和项目，按最近活动倒序排列，最多返回 15 条。每条携带能直接打开该对话的所属主机、项目和对话 ID。相同主机上的同一对话应去重，不同主机可以使用同名、同 ID 的对话。手动刷新支持 `{refresh:true}`。慢速主机可先返回 `pending:true`，故障主机列在 `unavailableHosts` 中，其他主机的结果仍然可用。

```json
{
  "threads": [{
    "id":"chat-7","title":"构建任务","status":"idle","updatedAt":1780000000,
    "recencyAt":1780000000,"connectionId":"lab","connectionName":"实验室",
    "projectId":"project:compiler","projectName":"编译器"
  }],
  "pending":false,
  "unavailableHosts":[]
}
```

`recent` 和下表各项均可按服务能力逐项实现。缺少可选方法时，工作台 API 返回 HTTP 501。旧插件未实现 `recent` 时，用户可从项目树浏览和打开对话。

| 方法 | 参数 | 成功返回及约束 |
| --- | --- | --- |
| `createThread` | `P + requestId` | `{thread:{id,title,status,updatedAt?}}`。支持创建的项目在 `projects` 中声明 `canCreateThread:true`，新对话在该项目下可继续发送 |
| `createProject` | `{connectionId,name,path,requestId}` | `{project:{id,name,path,canCreateThread}}`。`path` 为目标主机上的绝对路径 |
| `addConnection` | `{name,target,port?,requestId}` | `{host:{id,name,kind}}`。SSH 目标可用 SSH 别名、主机名或 `user@host`。`port` 为 1–65535 的整数 |
| `renameThread` | `T + name, requestId` | `{thread:{id,title,status,updatedAt?}}` |
| `models` | `T` | `{currentModel,models:[{id,name,isDefault?}]}`。无法确定当前模型时，`currentModel` 可为 `null` |
| `setModel` | `T + model, requestId` | `{currentModel}`，影响后续轮次 |
| `context` | `T` | `{usage,compactionStatus,model?}`。`usage` 为 `{used,limit}`，单位为 token。缺少用量时为 `null`，没有压缩状态时 `compactionStatus` 为 `null` |
| `compact` | `T + requestId` | `{status}`。常用值为 `started`、`inProgress`、`completed`、`failed`、`interrupted` 或 `unknown`。工作台随后轮询 `context` |
| `skills` | `T` | `{skills:[{name,path,description}]}`，用于输入框的 `$` 选择器。`send` 收到 `skills:[{name,path}]` 时须重新核验这些技能属于当前主机和工作目录 |

### 重试、错误和切换

写操作中的 `requestId` 由工作台生成。上游成功受理后，请保存请求标识、参数和结果，让重复或同时到达的请求只执行一次。生产后端应在进程重启后仍能找回写入结果。同一标识用于另一组参数时返回冲突。请求已经送达上游、受理结果无法确认时，明确返回 `outcome_unknown`，让用户先核实进展。

```js
throw Object.assign(new Error('该对话已经归档。'), {status:404});

// 已提交给上游，但在确认受理前连接中断
throw Object.assign(new Error('请打开该对话核对发送结果。'), {
  status:409, code:'outcome_unknown'
});
```

`400` 表示无效参数，`404` 表示资源不存在，`409` 表示冲突，`501` 表示能力缺失，`503` 表示服务暂不可用。能确认尚未提交写入时，可用 `503` 让调用方稍后用原 `requestId` 重试。提交后没有收到上游回执时，用 `409` 加 `outcome_unknown` 并保留请求记录，避免重发任务。有 `status` 的错误会把 `message` 返回给界面，消息中只写用户可以看到的内容。普通内部异常映射为通用 `500`。

工作台操作使用同源 `POST /api/workbench/<方法>` 和 JSON 对象。成功响应头 `X-Workbench-Backend` 指明处理本次请求的后端。后续请求应带上相同的请求头，后端已切换时旧页面收到 `412` 并重新加载。已经交给旧后端的请求由原后端处理。内置模拟器另提供 `POST /api/simulator/commands`，例如 `{"text":"/agent-dummy-UI/projects","args":{}}`。

## 管理 API 和保存位置

以下地址在本机管理端口提供，默认 `http://127.0.0.1:4317`。浏览器使用同源请求。使用命令行调试时，`Origin` 需为实际管理端口的完整来源。

| 请求 | 请求体 | 返回 |
| --- | --- | --- |
| `GET /api/workbench/backends` | 无 | `{active,backends:[{id,label,version?,source}]}` |
| `POST /api/workbench/backends/install` | `Content-Type: application/octet-stream`，请求体为插件文件的原始字节 | 同上，另有 `installed` 字段，值为插件 ID。安装后仍使用原后端 |
| `POST /api/workbench/backends/select` | `Content-Type: application/json`，`{"id":"example-npm"}` | 同列表响应，`active` 为新选择。入口初始化失败时返回错误，原后端继续可用 |

`source` 的取值为 `builtin`、`configured` 或 `installed`。`active` 为当前后端 ID。若原选择已损坏或对应插件已丢失，可能返回 `null`，此时仍可从列表选择可用后端。调用 `/backends/select` 时可将最近一次后端清单中的 `active` 值放入 `X-Workbench-Backend`。查询对话、发送消息等数据操作则原样回传上一次数据响应的同名头，以区分沿用同一 ID 的插件。另一页已完成切换时会返回 `412`，重新加载后再操作。

相同 ID 和相同内容可重复上传。相同 ID 的不同内容会收到 `409`，升级 `package.json.version` 也遵循这条规则。开发时可在单独的 `CODEX_PROXY_DATA_DIR` 验证新版。需要并行安装时可使用另一个插件 ID，两个 ID 的工作台草稿与选择分别保存。上传超过限制会收到 `413`，请求媒体类型错误会收到 `415`。

```sh
curl -H "Origin: http://127.0.0.1:4317" http://127.0.0.1:4317/api/workbench/backends
curl -H "Origin: http://127.0.0.1:4317" -H "Content-Type: application/octet-stream" --data-binary "@example-backend.tgz" http://127.0.0.1:4317/api/workbench/backends/install
```

新安装的 npm 插件保存在 `<dataDir>/workbench/npm-plugins/<id>/`，当前后端的选择记录保存在 `<dataDir>/workbench/selection.json`。Windows 默认数据目录为 `%LOCALAPPDATA%/codex-proxy`，也可以通过 `CODEX_PROXY_DATA_DIR` 指定。重启或更新应用后，已安装的 npm 插件和选择仍然保留。

如果升级前启用的是旧版 JSON 后端，升级后工作台会回到内置聊天模拟器。要恢复使用该后端，在「管理后端」安装它的新版 `.tgz`，然后手动点击「启用」。即使新包沿用原插件 ID，也需要这一步。

原有的目录部署方式仍可使用。在 `CODEX_PROXY_WORKBENCH_CONFIG` 指向的 UTF-8 JSON 文件中写入 `{"backend":"team"}`，并在该配置同级的 `backends/team/index.mjs` 中实现上述工厂。未保存界面选择时使用配置指定的后端，应用默认配置为 `simulator`。在界面显式启用某个后端后，以保存的选择为准。
