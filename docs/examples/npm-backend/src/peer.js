export function peerUrl() {
  const port = process.env.CODEX_PROXY_PORT || '4317';
  const url = new URL(process.env.CODEX_PROXY_PEER_URL || `http://127.0.0.1:${port}/api/simulator/transport`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('对端地址需要使用 HTTP 或 HTTPS。');
  return url;
}
