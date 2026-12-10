/** Codex Proxy Workbench provider API v1. This file contains types only. */
export type Awaitable<T> = T | Promise<T>;
/** Unix time in seconds. */
export type UnixSeconds = number;
export type ThreadStatus = 'active' | 'idle' | 'error' | 'unknown';
export type TurnStatus = 'inProgress' | 'completed' | 'failed' | 'interrupted';
export type CompactionStatus = 'started' | 'inProgress' | 'completed' | 'failed' | 'interrupted' | 'unknown';

export interface ProjectScope {
  connectionId: string;
  projectId: string;
}
export interface ThreadScope extends ProjectScope {
  threadId: string;
}
/** A mutation receipt key. Bind it to the method, full scope, and arguments. */
export interface Mutation {
  requestId: string;
}
export interface RefreshOptions {
  refresh?: boolean;
}
export interface Project {
  id: string;
  name: string;
  /** Absolute path on this connection's host, when applicable. */
  path?: string;
  threadCount?: number;
  canCreateThread?: boolean;
}
export interface Host {
  id: string;
  name: string;
  /** Built-in values include local, wsl, ssh, endpoint, and remote. */
  kind?: string;
  locationName?: string;
}
export interface HostProjects extends Host {
  projects: Project[];
  pending?: boolean;
  /** User-facing diagnostic for this host. */
  error?: string;
}
export interface Thread {
  id: string;
  title: string;
  status: ThreadStatus;
  updatedAt?: UnixSeconds;
}
export interface RecentThread extends Thread, ProjectScope {
  connectionName: string;
  projectName: string;
  /** Used to rank activity across all hosts; the route uses id as threadId. */
  recencyAt: UnixSeconds;
}
export interface TokenUsage {
  used: number;
  /** A provider can know the latest usage without knowing the window size. */
  limit: number | null;
}
export interface ThreadDetails extends Thread {
  error?: string;
  model?: string;
  contextUsage?: TokenUsage;
}
export interface Turn {
  id: string;
  status: TurnStatus;
  userText: string;
  /** Visible Markdown answer, or the generated portion of a running answer. */
  assistantText: string;
  /** True when only output since attachment is available. */
  liveTextPartial?: boolean;
  progress?: string;
  error?: string;
  completedAt?: UnixSeconds;
}
export interface Model {
  id: string;
  name: string;
  isDefault?: boolean;
}
export interface SkillRef {
  name: string;
  path: string;
}
export interface Skill extends SkillRef {
  description: string;
}

export interface ContentOptions extends ThreadScope {
  /** Exclusive cursor. Return the preceding page, oldest to newest. */
  beforeTurnId?: string;
}
interface SendMessage extends ThreadScope, Mutation {
  text: string;
  skills?: SkillRef[];
}
export type SendOptions = SendMessage & (
  | { expectedTurnId?: never; model?: string }
  | { expectedTurnId: string; model?: never }
);
export type SendResult =
  | { accepted: true; mode: 'start'; turnId?: string }
  | { accepted: true; mode: 'steer'; turnId: string };

/** Each entry is [argument object, successful JSON response]. */
export interface WorkbenchOperations {
  projects: [RefreshOptions, { hosts: HostProjects[] }];
  threads: [ProjectScope, { threads: Thread[] }];
  content: [ContentOptions, { thread: ThreadDetails; turns: Turn[]; hasMore: boolean }];
  send: [SendOptions, SendResult];
  read: [ThreadScope & { turnId: string }, { acknowledged: true }];
  recent: [RefreshOptions, { threads: RecentThread[]; pending?: boolean; unavailableHosts?: Host[] }];
  createThread: [ProjectScope & Mutation, { thread: Thread }];
  createProject: [Mutation & { connectionId: string; path: string; name: string }, { project: Project }];
  addConnection: [Mutation & { name: string; target: string; port?: number }, { host: Host }];
  models: [ThreadScope, { currentModel: string | null; models: Model[] }];
  setModel: [ThreadScope & Mutation & { model: string }, { currentModel: string }];
  context: [ThreadScope, { usage: TokenUsage | null; compactionStatus: CompactionStatus | null; model?: string }];
  compact: [ThreadScope & Mutation, { status: CompactionStatus }];
  renameThread: [ThreadScope & Mutation & { name: string }, { thread: Thread }];
  skills: [ThreadScope, { skills: Skill[] }];
}
export type Operation = keyof WorkbenchOperations;
export type OperationArgs<K extends Operation> = WorkbenchOperations[K][0];
export type OperationResult<K extends Operation> = WorkbenchOperations[K][1];
export type RequiredOperation = 'projects' | 'threads' | 'content' | 'send' | 'read';
type Methods = { [K in Operation]: (args: OperationArgs<K>) => Awaitable<OperationResult<K>> };

/** Instances may receive overlapping polls, acknowledged reads, and writes. */
export type Backend = Pick<Methods, RequiredOperation> & Partial<Omit<Methods, RequiredOperation>> & {
  /** Called after switching away or shutting down, once dispatched calls have ended. */
  dispose?(): Awaitable<void>;
};
export interface BackendContext {
  /** Optional to use. Forwards to the built-in local simulator's machine API. */
  readonly sendSimulatorCommand: <K extends Operation>(
    text: `/agent-dummy-UI/${K}`, args: OperationArgs<K>
  ) => Promise<OperationResult<K>>;
}
/** Named export createBackend from the installed package's entry module. */
export type CreateBackend = (context: BackendContext) => Awaitable<Backend>;

/** Throw an Error carrying status. Its message is returned to the user. */
export interface WorkbenchError extends Error {
  status: number;
  /** For a 409 where an issued write may have succeeded. */
  code?: 'outcome_unknown';
}
