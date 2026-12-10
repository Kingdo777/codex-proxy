import { randomUUID } from 'node:crypto';
import { replyTo } from '@codex-proxy-example/replies';

function fail(status, message) {
  throw Object.assign(new Error(message), {status});
}

// The example keeps turns and request receipts in memory. A service adapter
// can put both in the same database transaction when persisting a new turn.
export function createConversation() {
  const thread = {id:'sample-chat', title:'试发一条消息', status:'idle', updatedAt:Math.floor(Date.now() / 1000)};
  const turns = [];
  const receipts = new Map();
  function send({text, requestId, expectedTurnId, model, skills}) {
    if (expectedTurnId) fail(409, '上一轮已完成，请发送新的一轮。');
    if (model || skills?.length) fail(501, '此示例仅支持文本消息。');
    const previous = receipts.get(requestId);
    if (previous) {
      if (previous.text !== text) fail(409, '同一请求编号已用于另一条消息。');
      return previous.result;
    }
    const turnId = randomUUID(), completedAt = Math.floor(Date.now() / 1000);
    turns.push({id:turnId, userText:text, assistantText:replyTo(text), status:'completed', completedAt});
    thread.updatedAt = completedAt;
    const result = {accepted:true, mode:'start', turnId};
    receipts.set(requestId, {text, result});
    return result;
  }
  function content(beforeTurnId) {
    const end = beforeTurnId ? turns.findIndex(turn => turn.id === beforeTurnId) : turns.length;
    if (end < 0) fail(404, '找不到该轮对话。');
    const start = Math.max(end - 20, 0);
    return {thread, turns:turns.slice(start, end), hasMore:start > 0};
  }
  function read(turnId) {
    if (!turns.some(turn => turn.id === turnId)) fail(404, '找不到该轮对话。');
    return {acknowledged:true};
  }
  return {thread, send, content, read};
}
