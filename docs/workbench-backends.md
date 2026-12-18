# 开发工作台传输插件

插件让 Codex Proxy 通过指定的 HTTP 服务、消息队列或办公聊天会话收发文本。工作台负责生成请求和识别回复。插件按原样转发 `{sessionId, text}`，业务服务和传输系统可以使用任意语言。插件的入口由桌面应用自带的 Node.js 运行。

## 试用 HTTP 中继

1. 在工作台打开「管理后端」，下载 `example-backend.tgz`，选择该包，点击「安装插件」。
2. 启用「示例 · HTTP 中继」。默认对端是当前机器的 Codex Proxy 模拟器。在「最近对话」或项目树中打开一条已有对话，即可通过这个中继读取对端的真实内容。
3. 要接另一台机器，可以将对端的管理端口通过可信隧道转发到本机的同号端口，在启动本机 Codex Proxy 的环境中设置 `CODEX_PROXY_PEER_URL` 为完整端点，例如 `http://127.0.0.1:4317/api/simulator/transport`。本机与对端使用支持此传输协议的版本。向打开的对话发送消息会交给所选对端实际执行。

## 使用办公平台的消息通道

在保存 Codex 项目的接收端配置办公机器人和回调地址。工作台一侧的插件使用平台提供的 `sessionId`，通过平台 SDK 发信，将同一会话中来自对端机器人的原始回复交给 `onMessage`。代理按消息内容自动区分工作台请求和普通聊天，同一会话仍可使用数字菜单。[完整接入步骤](../public/workbench-plugins/guide.md#通过真实办公会话连接两端)

## 增量传输

先把接收端升级到 v0.1.26 或更高版本，再升级工作台。已有 v2 插件无需重新打包。请求可能只含上次快照的引用，回复也可能只确认版本。请逐字转发原始 `text`，保留每条消息的 `sessionId`。两端自动核对版本并处理丢失的差异，插件无需保存项目和会话的副本。[增量同步和恢复](../public/workbench-plugins/guide.md#增量同步和恢复)

## 适配限频通道

已安装的插件可以在「管理后端」中勾选「慢查询」。若要让新安装的插件默认启用，在包的 `package.json` 中将 `codexProxy.slowQuery` 设为布尔值 `true`。插件的 `send` 和 `onMessage` 接口保持不变。[慢查询的行为和配置](../public/workbench-plugins/guide.md#慢查询模式)

## 从源码打包

在仓库根目录用 Node.js 24 或更新版本、npm 9 或更新版本执行以下命令。示例的 HTTP 客户端依赖已随源码提供，可以离线生成 `codex-proxy-example-2.0.0.tgz`。

```sh
cd docs/examples/npm-backend
npm install --offline --ignore-scripts --install-links --no-audit --no-fund --no-package-lock
npm pack --ignore-scripts
```

自有工程在 `package.json` 中声明 `codexProxy.apiVersion: 2` 和入口。入口导出 `createBackend({onMessage})`，返回对象至少实现 `send({sessionId,text})`。收到对端消息时调用 `onMessage`。每次发送可以在回复到达前先结束，多个回复也可以乱序到达。下面的指南和类型文件分别给出完整约定和可直接用于 JS/TS 类型检查的签名。

| 资源 | 用途 |
| --- | --- |
| [插件开发指南](../public/workbench-plugins/guide.md) | 实现收发、配置对端、打包安装、处理并发和迁移 v1 插件 |
| [类型声明](../public/workbench-plugins/backend.d.ts) | `CreateBackend`、`BackendContext`、`Backend` 和 `TransportMessage` |
| [HTTP 中继工程](examples/npm-backend/) · [可安装的包](../public/workbench-plugins/example-backend.tgz) | 多模块 Node.js 工程，包含随包交付的 HTTP 客户端依赖 |
