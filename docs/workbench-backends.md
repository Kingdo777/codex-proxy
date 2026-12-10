# 接入对话工作台

后端插件是一个实现工作台 v1 接口的 Node.js 包。可以让现有的远程服务、数据库或任务系统出现在工作台的主机树、最近对话和聊天面板中。服务本身可以使用任意语言，随包交付的 Node.js 入口负责将工作台操作映射到它。Windows 桌面应用自带运行时。

从工作台打开「管理后端」，下载示例 `example-backend.tgz`，选中后点击「安装插件」，再启用「示例 · 项目后端」。打开「插件示例项目 → 试发一条消息」，发送 `你好` 可以看到 `收到：你好`。

## 从工程生成安装包

用 Node.js 24 或更新版本和 npm 9 或更新版本，在仓库根目录运行以下命令。示例的第三方包通过一个随源码提供的本地 npm 依赖演示，因此可以离线打包。

```sh
cd docs/examples/npm-backend
npm install --offline --install-links --ignore-scripts --no-audit --no-fund
npm pack --ignore-scripts
```

上传生成的 `codex-proxy-example-1.0.0.tgz` 即可。自己的工程同样用 `package.json.main` 指定编译后的入口，通过 `codexProxy` 声明 API 版本、插件 ID 和显示名。运行依赖通过 `bundleDependencies` 随包交付，宿主在安装时只校验和解包。

## 开发资源

| 开发资源 | 内容 |
| --- | --- |
| [后端插件开发指南](../public/workbench-plugins/guide.md) | npm 包格式、入口与释放钩子、依赖、内容分页、追加消息、幂等、错误码、管理 API 和兼容的目录部署 |
| [TypeScript 类型声明](../public/workbench-plugins/backend.d.ts) | JS 和 TS 工程均可用来检查必需方法、可选能力、参数和结果类型 |
| [可编辑 npm 工程](examples/npm-backend/) · [可上传的 npm 包](../public/workbench-plugins/example-backend.tgz) | 多个源码模块及随包的作用域依赖，可安装并试聊 |
| [内置模拟器适配器](../src/workbench/backends/simulator/index.mjs) | 将工作台方法映射为独立的模拟器命令 |
