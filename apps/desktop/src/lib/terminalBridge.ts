export type TerminalProfile = { id: string; name: string };
export type TerminalEvent = { id: string; kind: "data"; data: string } | { id: string; kind: "exit"; exitCode: number };
export interface TerminalBridge {
  profiles(): Promise<TerminalProfile[]>;
  create(args: { id: string; profile: string; cols: number; rows: number }): Promise<{ id: string; cwd: string }>;
  input(args: { id: string; data: string }): Promise<void>;
  resize(args: { id: string; cols: number; rows: number }): Promise<void>;
  close(id: string): Promise<void>;
  onEvent(cb: (event: TerminalEvent) => void): () => void;
}
