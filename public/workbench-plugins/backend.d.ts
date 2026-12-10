/** Codex Proxy workbench transport plugin API v2. Types only. */
export type Awaitable<T> = T | Promise<T>;

/** The text is opaque. Forward both strings exactly as received. */
export interface TransportMessage {
  readonly sessionId: string;
  readonly text: string;
}

/** The callbacks belong to the backend instance created with this context. */
export interface BackendContext {
  /** Deliver one message from the peer. Replies may arrive early or out of order. */
  readonly onMessage: (message: TransportMessage) => void;
}

export interface Backend {
  /** Optionally select an existing transport conversation. Otherwise the host supplies an ID. */
  readonly sessionId?: string;
  /** Submit one message to the peer. Deliver its business reply through onMessage. */
  send(message: TransportMessage): Awaitable<void>;
  /** Release listeners, network connections and timers owned by this instance. */
  dispose?(): Awaitable<void>;
}

/** Named entry point. Each call creates an independent transport instance. */
export type CreateBackend = (context: BackendContext) => Awaitable<Backend>;
