import { postMessage } from '@codex-proxy-example/http-relay';
import { peerUrl } from './peer.js';

export function createBackend({onMessage}) {
  const url = peerUrl();
  const lifetime = new AbortController();
  return {
    async send({sessionId, text}) {
      const reply = await postMessage(url, {sessionId, text}, lifetime.signal);
      await onMessage(reply);
    },
    dispose() { lifetime.abort(); },
  };
}
