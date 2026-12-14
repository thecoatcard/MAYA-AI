import type { z } from "zod";

/** read = no side effects; write = local files/shell; external = leaves the machine (email, push); destructive = hard to undo. */
export type Risk = "read" | "write" | "external" | "destructive";

/** A question the model wants the user to answer (ask_user). */
export interface Question {
  question: string;
  header?: string;
  options?: { label: string; description?: string; value?: string }[];
  multiSelect?: boolean;
  allowFreeText?: boolean;
  placeholder?: string;
  defaultValue?: string;
}

/** The user's reply. `selected` holds option values (or labels when an option has no value); `cancelled` = skipped/abandoned. */
export interface Answer {
  selected?: string[];
  text?: string;
  cancelled?: boolean;
}

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  /** Ask the human a question and wait for the answer. Absent when nobody can answer (headless). Must resolve {cancelled:true} when abandoned. */
  ask?: (q: Question) => Promise<Answer>;
  /** Prompt the user in-chat to connect an external app and wait for authorization. Absent when headless. */
  connectApp?: (req: { toolkit: string; appName: string }) => Promise<{ connected: boolean; cancelled?: boolean }>;
  /** Show a rendered preview (e.g. an email) to the user, when the host supports it. Fire-and-forget. */
  showPreview?: (p: ToolPreview) => void;
  /** Live output streaming from long-running tools (e.g. bash). Fire-and-forget; hosts may drop chunks. */
  onOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }, callId?: string) => void;
  /** Ask the user to approve a plan (exit_plan_mode). Absent when nobody can answer (headless). */
  /** Snapshot paths before modification. May reject when a snapshot is incomplete so the Agent can report that undo is unavailable. */
  checkpoint?: (paths: string[]) => Promise<void>;
  /** Report a file produced by a successful tool run when its path is chosen at runtime. */
  reportArtifact?: (path: string) => void;
  reviewPlan?: (plan: string) => Promise<PlanReview>;
  /** Mark the current session/agent as tainted by untrusted content (e.g. web, email, document, MCP). */
  markUntrusted?: (source?: string) => void;
  /** Whether the current workspace has been explicitly trusted by the user (default: false). */
  trustedWorkspace?: boolean;
}

export interface PlanReview {
  decision: "approve-auto-edit" | "approve-manual" | "revise" | "reject";
  feedback?: string;
}

/** What the user sees before approving a call (e.g. the rendered email). Never contains credentials. */
export interface ToolPreview {
  kind: "email";
  from?: string;
  to: string;
  cc?: string;
  subject: string;
  /** Full rendered HTML (may be absent for plain-text mail). */
  html?: string;
  /** Plain-text alternative: always present. */
  text: string;
  attachments?: { name: string; size: number }[];
  note?: string;
}

export interface Tool<T = any> {
  name: string;
  description: string;
  risk: Risk;
  /** Require a human review even when the workspace is in allow-all mode. */
  alwaysReview?: boolean | ((args: T, ctx: ToolContext) => boolean);
  /** Opt into direct execution in Auto Edit mode. */
  autoApproveInAutoEdit?: boolean;
  schema: z.ZodType<T>;
  run(args: T, ctx: ToolContext): Promise<string>;
  /** Optional: render what the call would do, shown with the approval prompt. Must never throw (return undefined instead). */
  preview?(args: T, ctx: ToolContext): Promise<ToolPreview | undefined>;
  /** Optional: plain-text summary of what the call will do, shown with the approval prompt (e.g. which tools a new agent is granted). Must never throw. */
  approvalNote?(args: T, ctx: ToolContext): string | undefined;
  /** Optional: arg keys the user may patch while the approval is pending (e.g. email format/theme/accent). Merged args must still satisfy `schema`. */
  editable?: string[];
  /** Optional per-call risk override (e.g. bash: `git status` => read, `rm -rf` => destructive). Must never throw. */
  riskFor?(args: T, ctx: ToolContext): Risk | undefined;
  /** Optional: absolute or cwd-relative paths this call will modify (for checkpoints). Must never throw. */
  touches?(args: T, ctx: ToolContext): string[];
  /** Optional: JSON Schema advertised to the model instead of `z.toJSONSchema(schema)` (e.g. MCP tools; `schema` then only validates "is an object"). */
  jsonSchema?: Record<string, unknown>;
  /** Optional: false = effects cannot be undone by a checkpoint (UI copy only; default true for local tools). */
  undoable?: boolean;
  /** Optional: true when this tool's output is untrusted external/document data; taints the session when run. */
  untrusted?: boolean;
}

export type Part =
  | { type: "text"; text: string }
  /** Image input (untrusted content). `data` = base64, present in memory when it will be sent; `ref` = stored attachment id (<sha256>.<ext>), the only form that is persisted. */
  | { type: "image"; mime: string; name?: string; bytes?: number; data?: string; ref?: string }
  | { type: "call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "result"; id: string; name: string; output: string; isError?: boolean };

export interface Message {
  role: "user" | "model";
  parts: Part[];
  /** Presentation metadata for messages captured from a voice transcript. */
  via?: "voice";
  /** Provider-native payload, replayed verbatim (e.g. Gemini thought signatures). */
  raw?: unknown;
  /** Why the model stopped (provider value, e.g. STOP, MAX_TOKENS, SAFETY, "BLOCKED:<reason>"). */
  finishReason?: string;
  /** Concatenated thought summaries for this reply (never part of `parts`; display only). */
  thoughts?: string;
  /** Token accounting for this reply, when the provider reports it. */
  usage?: Usage;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  /** Prompt tokens served from the provider's implicit/explicit cache (cachedContentTokenCount). */
  cachedTokens?: number;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface GenerateRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  /** true => ask for a higher thinking budget/level where the model supports it. Thought summaries are always requested. */
  thinking?: boolean;
  /** Called once when the first chunk of the reply arrives (streaming) or when the reply completes (non-streaming); lets callers measure TTFT. */
  onFirstChunk?: () => void;
}

/** Streaming event: a text chunk, a thought-summary chunk, or "reset" = discard everything streamed so far (a failover restarted the reply). */
export type StreamDelta = { type: "text"; text: string } | { type: "thought"; text: string } | { type: "reset" };

export interface ModelProvider {
  generate(req: GenerateRequest): Promise<Message>;
  /** Optional streaming path; resolves with the complete message (same shape as generate). */
  stream?(req: GenerateRequest, onDelta: (d: StreamDelta) => void): Promise<Message>;
}
