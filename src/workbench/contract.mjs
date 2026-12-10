const project = ['connectionId', 'projectId'];
const thread = [...project, 'threadId'];
const inputs = {
  projects: [[], ['refresh']],
  recent: [[], ['refresh']],
  threads: [project, []],
  content: [thread, ['beforeTurnId']],
  send: [[...thread, 'text', 'requestId'], ['expectedTurnId', 'model', 'skills']],
  read: [[...thread, 'turnId'], []],
  createThread: [[...project, 'requestId'], []],
  createProject: [['connectionId', 'path', 'name', 'requestId'], []],
  addConnection: [['name', 'target', 'requestId'], ['port']],
  models: [thread, []],
  setModel: [[...thread, 'model', 'requestId'], []],
  context: [thread, []],
  compact: [[...thread, 'requestId'], []],
  renameThread: [[...thread, 'name', 'requestId'], []],
  skills: [thread, []],
};

export const workbenchOperations = Object.freeze(Object.keys(inputs));
export const requiredWorkbenchOperations = Object.freeze(['projects', 'threads', 'content', 'send', 'read']);
export const simulatorCommandPrefix = '/agent-dummy-UI/';

export function validateWorkbenchArgs(operation, args) {
  const [required, optional] = inputs[operation];
  const string = value => typeof value === 'string' && value.trim().length > 0;
  function optionalValue(key, value) {
    if (key === 'refresh') return typeof value === 'boolean';
    if (key === 'port') return Number.isInteger(value) && value >= 1 && value <= 65535;
    if (key === 'skills') return Array.isArray(value) && value.every(skill => skill && typeof skill === 'object' &&
      Object.keys(skill).length === 2 && Object.hasOwn(skill,'name') && Object.hasOwn(skill,'path') &&
      string(skill.name) && string(skill.path));
    return string(value);
  }
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      required.some(key => !Object.hasOwn(args, key) || !string(args[key])) ||
      Object.keys(args).some(key => !required.includes(key) && (!optional.includes(key) || !optionalValue(key, args[key])))) {
    throw Object.assign(new Error('工作台操作参数无效。'), { status: 400 });
  }
  if (operation === 'send' && args.model && args.expectedTurnId) {
    throw Object.assign(new Error('追加消息不能更改正在运行的轮次模型。'), {status:400});
  }
  if (operation === 'createProject' && (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(args.path) || /[\x00\r\n]/.test(args.path))) {
    throw Object.assign(new Error('请输入所选连接上的绝对目录路径。'), {status:400});
  }
}
