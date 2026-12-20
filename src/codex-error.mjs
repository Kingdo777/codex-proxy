// TurnError carries public message/detail strings alongside structured diagnostics.
// Only copy the human-readable fields into messages sent to the office platform.
function publicText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n')
    .split(/^[ \t]*(?:Traceback \(most recent call last\):|(?:stack trace|stack backtrace):|at .+?(?:\([^\n]*:\d+:\d+\)|:\d+:\d+)\s*$)/im, 1)[0]
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\b((?:Bearer|Basic)\s+)\S+/gi, '$1[redacted]')
    .replace(/\b((?:x-app-token|x-api-key|api[_-]?key|access[_-]?token|token)\s*[:=]\s*)[^\s&,;]+/gi, '$1[redacted]')
    .replace(/\bsk-[a-z0-9_-]{16,}/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .trim();
}

export function codexErrorText(error) {
  if (typeof error === 'string') return publicText(error);
  const parts = [error?.message, error?.additionalDetails, error?.detail].map(publicText).filter(Boolean);
  return [...new Set(parts)].join('\n');
}

// One transport error can reject several pending RPCs. Mark only the
// particular send whose native turn/start or turn/steer was never issued.
export function turnNotSent(cause) {
  if (cause?.turnNotSent) return cause;
  return Object.assign(new Error(cause?.message || '无法连接 Codex。',{cause}),{
    turnNotSent:true, code:cause?.code, status:cause?.status, publicMessage:cause?.publicMessage,
  });
}
