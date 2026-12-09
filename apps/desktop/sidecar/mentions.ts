// RPC surface for `@` mentions and `/` commands. Kept out of rpc.ts so the shared file only holds wiring.
import { z } from "zod";
import { PERMISSION_MODES, type AgentManager, type CheckpointStore, type ModeController, type PermissionMode, type SkillManager } from "@coatcard/core";
import type { DecodedImage } from "@coatcard/core";
import { cachedScanCommands, expandCommand, expandMentions, noteRecentFile, parseSlash, resolveSlash, suggestCommands, suggestMentions, invalidateFileIndex, type MentionMeta } from "@coatcard/tools-fs";

export const mentionSchemas = {
  "suggest.mentions": z.object({ query: z.string().max(300), limit: z.number().int().min(1).max(100).optional() }).strict(),
  "suggest.commands": z.object({ query: z.string().max(200), limit: z.number().int().min(1).max(100).optional() }).strict(),
  "commands.expand": z.object({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/), args: z.string().max(8192).optional() }).strict(),
} as const;
export type MentionsMethod = keyof typeof mentionSchemas;
export const isMentionsMethod = (m: string): m is MentionsMethod => Object.hasOwn(mentionSchemas, m);

/** Built-ins the desktop chat handles itself (everything else, incl. unknown names, passes through as text / custom command). */
export const DESKTOP_BUILTINS: ReadonlySet<string> = new Set(["mode", "clear", "new", "undo"]);

export interface MentionHostDeps {
  cwd: () => string;
  agents: AgentManager;
  skills: SkillManager;
  env: NodeJS.ProcessEnv;
  modes: ModeController;
  checkpoints: () => CheckpointStore;
  /** Start a fresh session (the host asserts idleness). */
  newSession: () => Promise<unknown>;
}

export interface Prepared {
  /** Echoed to the UI as `chat.user`: what the user typed + chips. */
  display: string;
  mentions: MentionMeta[];
  warnings: string[];
  /** Expanded message for the agent. Absent when a built-in command consumed the line. */
  send?: string;
  /** Built-in command outcome (no agent turn). */
  command?: { name: string; ok: boolean; message: string; action?: "confirm-undo"; checkpoint?: { id: string; label: string; files: number; paths: string[] } };
  /** `!` commands of a custom command (not run; the model is told to run them via bash). */
  shellCommands?: string[];
  /** Image files named with @image.png (validated; the host attaches them as image parts). */
  images?: DecodedImage[];
}

export class MentionHost {
  constructor(private d: MentionHostDeps) {}

  private ctx() {
    const cwd = this.d.cwd();
    const all = this.d.agents.list(cwd);
    return {
      cwd,
      agents: all.filter((a) => a.status === "enabled").map((a) => a.name),
      disabledAgents: all.filter((a) => a.status === "disabled").map((a) => a.name),
      onRead: (_abs: string, rel: string) => noteRecentFile(cwd, rel),
    };
  }

  /** Server-side expansion shared by chat.send, tasks and voice-typed text. Never throws for bad mentions. */
  async prepare(text: string, o: { builtins?: boolean; imageSlots?: number; imageBytes?: number } = {}): Promise<Prepared> {
    const cwd = this.d.cwd();
    const slash = text.trimStart().startsWith("/") ? await resolveSlash(text.trim(), {
      ...this.ctx(), env: this.d.env, hostBuiltins: o.builtins === false ? new Set<string>() : DESKTOP_BUILTINS,
      skill: (name, args) => {
        const s = this.d.skills.get(cwd, name);
        if (!s) return undefined;
        if (!s.userInvocable) return { error: `Skill ${name} is model-only (user-invocable: false).` };
        try {
          const r = this.d.skills.load(cwd, name, { by: "user" });
          return { prompt: `${r.text}\n\nThe user invoked the skill "${r.skill.name}"${args ? `: ${args}` : "; follow it for their current request."}` };
        } catch (e) { return { error: (e as Error).message }; }
      },
    }) : { type: "none" as const };
    if (slash.type === "error") return { display: text, mentions: [], warnings: [], command: { name: parseSlash(text)?.name ?? "", ok: false, message: slash.message } };
    if (slash.type === "builtin") return { display: text, mentions: [], warnings: [], command: await this.builtin(slash.name, slash.args) };
    if (slash.type === "prompt") return { display: text, mentions: slash.mentions, warnings: slash.warnings, send: slash.prompt, ...(slash.shellCommands.length ? { shellCommands: slash.shellCommands } : {}) };
    const ex = await expandMentions(text, { ...this.ctx(), ...(o.imageSlots !== undefined ? { imageSlots: o.imageSlots } : {}), ...(o.imageBytes !== undefined ? { imageBytes: o.imageBytes } : {}) });
    return { display: text, mentions: ex.mentions, warnings: ex.warnings, send: ex.text, ...(ex.images.length ? { images: ex.images } : {}) };
  }

  /** Expansion only (tasks: the stored prompt stays what the user typed). */
  async expandText(text: string): Promise<string> { return (await this.prepare(text)).send ?? text; }

  private async builtin(name: string, args: string): Promise<NonNullable<Prepared["command"]>> {
    switch (name) {
      case "mode": {
        const want = args.trim().toLowerCase();
        const m = (PERMISSION_MODES as readonly string[]).find((x) => x === want) as PermissionMode | undefined;
        if (!m) return { name, ok: false, message: `Usage: /mode ${PERMISSION_MODES.filter((x) => x !== "allow-all").join(" | ")}` };
        if (m === "allow-all") return { name, ok: false, message: "allow-all needs an explicit confirmation: switch it from the mode selector." };
        this.d.modes.set(m, "user");
        return { name, ok: true, message: `Mode: ${m}` };
      }
      case "clear":
      case "new":
        try { await this.d.newSession(); return { name, ok: true, message: "New session" }; } catch (e) { return { name, ok: false, message: (e as Error).message }; }
      case "undo": {
        const c = (await this.d.checkpoints().list())[0];
        if (!c) return { name, ok: false, message: "Nothing to undo." };
        // Never restored here: the UI must confirm, then call checkpoint.restore {id}.
        return { name, ok: true, message: `Restore ${c.files} file(s) to before: ${c.label}`, action: "confirm-undo", checkpoint: { id: c.id, label: c.label, files: c.files, paths: c.paths.slice(0, 30) } };
      }
    }
    return { name, ok: false, message: "Unsupported here." };
  }

  async handle(method: MentionsMethod, p: any): Promise<unknown> {
    const cwd = this.d.cwd();
    switch (method) {
      case "suggest.mentions": {
        const agents = this.d.agents.enabled(cwd).map((a) => ({ name: a.name, description: a.description }));
        const r = await suggestMentions({ cwd, query: p.query, limit: p.limit, agents }); // MCP resources: not listable by @coatcard/mcp yet
        return { items: r.items, ...(r.capped ? { capped: true } : {}) };
      }
      case "suggest.commands": {
        const skills = this.d.skills.list(cwd).filter((s) => s.status === "enabled" && s.userInvocable).map((s) => ({ name: s.name, description: s.description }));
        const agents = this.d.agents.enabled(cwd).map((a) => ({ name: a.name, description: a.description }));
        return suggestCommands({ cwd, query: p.query, limit: p.limit, surface: "desktop", skills, agents, env: this.d.env, userDir: this.d.agents.userDir });
      }
      case "commands.expand": {
        const cmd = cachedScanCommands({ cwd, env: this.d.env, userDir: this.d.agents.userDir }).commands.find((c) => c.name === p.name);
        if (!cmd) throw new Error(`unknown command: /${p.name.slice(0, 64)}`);
        const r = await expandCommand(cmd, p.args ?? "", this.ctx());
        return { prompt: r.prompt, warnings: r.warnings, mentions: r.mentions, shellCommands: r.shellCommands };
      }
    }
  }

  /** The workspace file index is stale after the model wrote files. */
  invalidate() { invalidateFileIndex(this.d.cwd()); }
}
