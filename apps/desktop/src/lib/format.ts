export function timeAgo(v?: number | string, now = Date.now()): string {
  if (v === undefined || v === "") return "";
  const t = typeof v === "number" ? v : Date.parse(v);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString();
}

export function formatSize(n?: number): string {
  if (n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Full, untruncated arguments; a shell command is shown verbatim so the user sees exactly what will run. */
export function showArgs(args: unknown): string {
  const a = args as any;
  if (a && typeof a.command === "string") {
    const { command, ...rest } = a;
    return `$ ${command}` + (Object.keys(rest).length ? `\n${JSON.stringify(rest)}` : "");
  }
  return JSON.stringify(args, null, 2) ?? String(args);
}

/** "Always allow" is never offered for shells/exec, nor for external or destructive actions. */
export const SHELL_TOOL = /^(bash|sh|shell|powershell|pwsh|cmd|exec)/i;
export const canAlwaysAllow = (tool: string, risk: string) => risk === "write" && !SHELL_TOOL.test(tool);

/** 8412 -> "8.4 s"; 75000 -> "1m 15s". */
export function fmtDuration(ms: number): string {
  const tenths = Math.round(Math.max(0, ms) / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)} s`;
  const seconds = Math.round(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
