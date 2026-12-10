const project = ['connectionId', 'projectId'];
const thread = [...project, 'threadId'];
const inputs = {
  projects: [[], ['refresh']],
  threads: [project, []],
  content: [thread, ['beforeTurnId']],
  send: [[...thread, 'text', 'requestId'], ['expectedTurnId']],
  read: [[...thread, 'turnId'], []],
  createThread: [[...project, 'requestId'], []],
};

export const workbenchOperations = Object.freeze(Object.keys(inputs));
export const requiredWorkbenchOperations = Object.freeze(workbenchOperations.filter(name => name !== 'createThread'));
export const simulatorCommandPrefix = '/agent-dummy-UI/';

export function validateWorkbenchArgs(operation, args) {
  const [required, optional] = inputs[operation];
  const string = value => typeof value === 'string' && value.trim().length > 0;
  const optionalValue = (key, value) => key === 'refresh' ? typeof value === 'boolean' : string(value);
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      required.some(key => !Object.hasOwn(args, key) || !string(args[key])) ||
      Object.keys(args).some(key => !required.includes(key) && (!optional.includes(key) || !optionalValue(key, args[key])))) {
    throw Object.assign(new Error('工作台操作参数无效。'), { status: 400 });
  }
}
