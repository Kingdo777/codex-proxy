# 接入对话工作台

浏览器对 `/api/workbench/<操作>` 发送同源 JSON POST。服务启动后，在第一次工作台请求时按配置加载后端。默认的 `simulator` 适配器把每次调用转换成 `/agent-dummy-UI/<操作>` 命令，交给聊天模拟器的机器命令处理器。开发时也可以在本机通过 `POST /api/simulator/commands` 向同一处理器发送 `{"text":"/agent-dummy-UI/projects","args":{}}`。浏览器会自动携带来源信息，命令行测试时应提供本机控制台地址作为 `Origin`。

## 添加和启用后端

1. 创建 `backends/team/index.mjs`，导出 `createBackend()`。它返回一个对象，按下表实现异步方法。连接地址、协议映射、认证和请求去重都可以放在这个后端目录内。
2. 在与 `backends` 同级的目录创建 `config.json`，内容为 `{"backend":"team"}`。
3. 将 `CODEX_PROXY_WORKBENCH_CONFIG` 设为该配置文件的绝对路径，重新启动 Codex Proxy。桌面安装版建议将整个目录放在安装目录以外，以便跨版本保留。

```text
workbench/
  config.json
  backends/
    team/
      index.mjs
```

仓库内的默认配置在 `src/workbench/config.json`。随应用发行的后端放在 `src/workbench/backends/<名称>/index.mjs`。要切回内置模拟器，可在配置中写入 `{"backend":"simulator"}` 后重启。适配器可参考[模拟器后端](../src/workbench/backends/simulator/index.mjs)。

## 操作契约

每个方法接收一个参数对象，并返回下表的 JSON 数据。主机、项目、对话和轮次 ID 都是不透明字符串。一个项目由主机和项目 ID 共同定位，一个对话还需要对话 ID。后端应验证这些从属关系，同名或同 ID 的远程对话也应各自独立。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `projects` | `{}` 或手动刷新的 `{refresh:true}` | `{hosts:[{id,name,projects:[{id,name,path?,threadCount?,canCreateThread?}],pending?,error?}]}`。主机还在连接时可标记 `pending:true`，单台主机不可用时可单独返回其错误 |
| `threads` | `connectionId, projectId` | `{threads:[{id,title,status,updatedAt?}]}`，按最近活动排序 |
| `content` | `connectionId, projectId, threadId, beforeTurnId?` | `{thread:{id,title,status,error?,model?,contextUsage?},turns:[{id,status,userText,assistantText,progress?,error?,completedAt?}],hasMore}`。首次取最新一页，指定锚点时取其之前的一页，每页内部按旧到新排列 |
| `send` | `connectionId, projectId, threadId, text, requestId, expectedTurnId?, skills?, model?` | 接受后返回 `{accepted:true,mode,turnId?}`。新一轮可选模型。指定 `expectedTurnId` 时只向该运行中轮次追加，轮次已变更时返回冲突。技能参数为选中的 `[{name,path}]` |
| `read` | `connectionId, projectId, threadId, turnId` | `{acknowledged:true}`。仅由用户实际看到已完成的结果触发，重复确认应安全 |
| `createThread`（可选） | `connectionId, projectId, requestId` | `{thread:{id,title,status}}`。实现此方法且项目允许创建时，返回项目的 `canCreateThread:true` 供界面显示入口 |
| `createProject`（可选） | `connectionId, name, path, requestId` | `{project:{id,name,path,canCreateThread}}`。路径为目标主机上的绝对路径 |
| `addConnection`（可选） | `name, target, port?, requestId` | `{host:{id,name,kind}}`。SSH 目标可为别名、主机名或 `user@host`，显式端口为整数 |
| `renameThread`（可选） | `connectionId, projectId, threadId, name, requestId` | `{thread:{id,title,status}}` |
| `models` / `setModel`（可选） | 均需 `connectionId, projectId, threadId`。切换时另传 `model, requestId` | 查询返回 `{currentModel,models:[{id,name,isDefault?}]}`，保存返回 `{currentModel}`。变更适用于后续轮次 |
| `context` / `compact`（可选） | 均需 `connectionId, projectId, threadId`。压缩时另传 `requestId` | 查询返回 `{usage,compactionStatus,model?}`。用量单位为 token，形如 `{used,limit}`，未上报时为 `null`。压缩返回 `{status}` |
| `skills`（可选） | `connectionId, projectId, threadId` | `{skills:[{name,path,description}]}`。返回当前主机、当前工作目录已启用的技能。发送前按名称和路径重新核验，保留同名技能的区别 |

对话状态使用 `active`、`idle`、`error` 或 `unknown`。轮次状态使用 `inProgress`、`completed`、`failed` 或 `interrupted`。正文和进展是字符串，时间戳使用 Unix 秒。内容轮询只读，需要 `requestId` 的写操作重试时沿用原 ID。后端应将这个 ID 绑定到原始参数，在重试或并发时避免重复执行写操作。自定义后端可逐项实现可选操作，未实现的方法返回 HTTP 501。

当写请求已发出但无法确认受理结果时，后端抛出带 `status:409`、`code:"outcome_unknown"` 的错误。界面会提示先查看结果，重试相同操作时保留原请求号。工作台也会用响应头 `X-Workbench-Backend` 区分各后端的草稿和未确认请求。服务切换后，旧页面发来的操作会得到 HTTP 412，页面会重新加载。
