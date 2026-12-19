export type Page = "chat" | "tasks" | "artifacts" | "memory" | "extensions" | "activity" | "settings";

export interface MentionMeta { kind: "file" | "dir" | "agent" | "mcp"; path: string; range?: { start: number; end: number }; bytes: number; truncated?: boolean; status: "attached" | "refused" | "missing" | "skipped"; reason?: string }
/** A picture attached to a message. `id` (`<sha256>.<ext>`) comes from the backend (chat.user / sessions.load); `localUrl` is the in-memory preview of a picture that was just sent. */
export interface ImageRef { id?: string; name: string; mime: string; bytes: number; localUrl?: string; /** the sent bytes, kept only until the backend echo gives the picture its id */ localBlob?: Blob }
export interface ChatMsg { files?: {id:string;path:string;size:number;sha256:string}[]; kind: "msg"; id: string; role: "user" | "model"; text: string; streaming?: boolean; via?: "text" | "voice"; turnId?: string; ts?: number; thinking?: boolean; isClarification?: boolean; pending?: boolean; replayable?: boolean; attachmentNames?: string[]; /** Attached @ mentions echoed by the backend (chat.user). */ mentions?: MentionMeta[]; /** Attached pictures (user messages). */ images?: ImageRef[] }
export interface ToolItem { kind: "tool"; id: string; name: string; status: string; args?: unknown; turnId?: string }
import type { UiError } from "./errors.js";
export interface NoticeItem { kind: "notice"; id: string; turnId?: string; text: string; tone?: "info"; /** Structured failure: rendered as an error card instead of a one-line notice. */ error?: UiError }
export interface WorkItem { kind: "work"; id: string; turnId: string }
export type ChatItem = ChatMsg | ToolItem | NoticeItem | WorkItem;

export interface FilePilotDiff { path: string; offset: number; removed: string; added: string }
export interface FilePilotReceipt { id: string; path: string }
export interface Perm { fileDiff?: FilePilotDiff; id: string; turnId?: string; /** set when the approval belongs to a background task (shown on the Tasks page, never in chat) */ taskId?: string; tool: string; risk: string; /** command prefix that can be remembered for this workspace (shell tools only) */ prefix?: string; args: unknown; preview?: unknown; editable?: string[]; /** Approval text from the tool (for example what create_agent will grant); plain text */ note?: string; /** Set locally once a revision was requested: the card becomes a read-only summary until the next request replaces it. */ revised?: string }
export interface Todo { content: string; status: string }
export interface SessionInfo { id: string; title: string; updatedAt?: number | string; messageCount?: number }
export interface Workspace { cwd: string; name: string; trusted?: boolean; recent?: { path: string; name: string }[] }
export interface TaskInfo {
  id: string; title: string; status: "running" | "done" | "failed" | "cancelled";
  startedAt?: number | string; finishedAt?: number | string; todos?: Todo[]; result?: string;
}
export interface ArtifactInfo { path: string; name: string; kind: "pptx" | "docx" | "xlsx" | "pdf" | "image" | "other"; size?: number; modifiedAt?: number | string }
export interface ConnectionInfo { id: string; name: string; configured: boolean; detail?: string }
export interface ActivityItem { ts: number | string; kind: "tool" | "task" | "voice" | "error"; title: string; status?: string }
export interface SettingsInfo { models?: string[]; liveModels?: string[]; keyCount?: number; theme?: string; /** only when the backend reports it */ webSearch?: boolean }
