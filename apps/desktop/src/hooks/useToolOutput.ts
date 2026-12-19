import { createContext, useContext } from "react";

/** Live terminal output per step id, folded from `tool.output {turnId,id,stream,text}`. Capped so a noisy command cannot grow memory. */
export interface ToolOutput { text: string; /** earlier output was dropped to stay under the cap */ truncated: boolean; /** any stderr text was seen */ hasErr: boolean }
export type OutputsState = Record<string, ToolOutput>;
export const MAX_OUTPUT_CHARS = 20000;
export const MAX_OUTPUT_STEPS = 60;

export const stepOutputKey = (id: string, turnId?: string) => turnId ? JSON.stringify([turnId, id]) : id;
export function reduceOutputs(state: OutputsState, ev: string, d: any): OutputsState {
  if (ev !== "tool.output") return state;
  const id = typeof d?.id === "string" ? d.id : "";
  const text = typeof d?.text === "string" ? d.text : "";
  if (!id || !text) return state;
  const key = stepOutputKey(id, typeof d.turnId === "string" ? d.turnId : undefined);
  const prev = state[key];
  let joined = (prev?.text ?? "") + text;
  let truncated = prev?.truncated ?? false;
  if (joined.length > MAX_OUTPUT_CHARS) {
    joined = joined.slice(joined.length - MAX_OUTPUT_CHARS);
    const nl = joined.indexOf("\n"); // start on a line boundary when there is one nearby
    if (nl >= 0 && nl < 200) joined = joined.slice(nl + 1);
    truncated = true;
  }
  const next: OutputsState = { ...state, [key]: { text: joined, truncated, hasErr: (prev?.hasErr ?? false) || d?.stream === "stderr" } };
  const keys = Object.keys(next);
  if (keys.length > MAX_OUTPUT_STEPS) for (const k of keys.slice(0, keys.length - MAX_OUTPUT_STEPS)) delete next[k];
  return next;
}

export const OutputsContext = createContext<OutputsState>({});
export const useStepOutput = (id: string, turnId?: string): ToolOutput | undefined => useContext(OutputsContext)[stepOutputKey(id, turnId)];

/** Plan mode refuses writes with a tool error instead of asking; show that as a notice, never as a permission card. */
export const isPlanBlock = (v: unknown): boolean => typeof v === "string" && /plan mode is active/i.test(v);
