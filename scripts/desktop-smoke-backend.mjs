// Installed only in the temporary native smoke test's backend directory.
export function createBackend() {
  const host = 'ssh:smoke', project = 'project:desktop-smoke', id = 'smoke-chat';
  const thread = { id, title:'工作台验收对话', status:'idle' };
  const turns = [];
  function checkTarget(args) {
    if (args.connectionId !== host || args.projectId !== project || args.threadId !== id) {
      throw new Error('Incorrect smoke chat target');
    }
  }
  return {
    async projects() {
      return {hosts:[{id:host, name:'工作台测试主机', projects:[{id:project, name:'工作台验收项目'}]}]};
    },
    async threads(args) {
      if (args.connectionId !== host || args.projectId !== project) throw new Error('Incorrect smoke project');
      return {threads:[thread]};
    },
    async content(args) {
      checkTarget(args);
      return {thread, turns, hasMore:false};
    },
    async send(args) {
      checkTarget(args);
      if (!args.requestId || args.text !== '验证客户端发送' || turns.length) throw new Error('Incorrect or duplicate smoke prompt');
      turns.push({id:'first',status:'completed',userText:args.text,assistantText:'工作台消息已送达。'});
      return {accepted:true,mode:'start',turnId:'first'};
    },
    async read(args) {
      checkTarget(args);
      return {acknowledged:args.turnId === 'first'};
    },
  };
}
