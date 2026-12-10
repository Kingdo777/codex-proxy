// The receiver owns the meaning of text. Forward it without decoding or trimming.
export async function postMessage(url, {sessionId, text}, lifetime) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: url.origin},
    body: JSON.stringify({sessionId, text}),
    redirect: 'error',
    signal: AbortSignal.any([lifetime, AbortSignal.timeout(30000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`中继对端返回 HTTP ${response.status}。`);
  }
  const reply = await response.json();
  if (reply?.sessionId !== sessionId || typeof reply.text !== 'string') throw new Error('中继对端未返回本会话的文本消息。');
  return {sessionId: reply.sessionId, text: reply.text};
}
