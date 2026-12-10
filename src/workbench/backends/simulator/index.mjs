export function createBackend({ onMessage }, peer) {
  return {
    async send(message) {
      onMessage(await peer(message));
    },
  };
}
