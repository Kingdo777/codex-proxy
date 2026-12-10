import { createConversation } from './conversation.js';

export function createBackend() {
  const host = {id:'demo-local', name:'本地', kind:'local'};
  const project = {id:'sample-project', name:'插件示例项目', threadCount:1};
  const chat = createConversation();
  function checkProject({connectionId, projectId}) {
    if (connectionId !== host.id || projectId !== project.id) {
      throw Object.assign(new Error('找不到该项目。'), {status:404});
    }
  }
  function checkChat(args) {
    checkProject(args);
    if (args.threadId !== chat.thread.id) throw Object.assign(new Error('找不到该对话。'), {status:404});
  }
  return {
    projects() { return {hosts:[{...host, projects:[project]}]}; },
    recent() {
      return {threads:[{...chat.thread, recencyAt:chat.thread.updatedAt, connectionId:host.id,
        connectionName:host.name, projectId:project.id, projectName:project.name}], unavailableHosts:[]};
    },
    threads(args) { checkProject(args); return {threads:[chat.thread]}; },
    content(args) { checkChat(args); return chat.content(args.beforeTurnId); },
    send(args) { checkChat(args); return chat.send(args); },
    read(args) { checkChat(args); return chat.read(args.turnId); },
  };
}
