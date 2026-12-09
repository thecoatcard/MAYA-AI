import { z } from "zod";
import type { Tool, ToolSpec } from "./types.js";

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    tools.forEach((t) => this.add(t));
  }
  private cache?: ToolSpec[];
  add(tool: Tool) {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, tool);
    this.cache = undefined;
  }
  get(name: string) {
    return this.tools.get(name);
  }
  /** Specs sorted by name (byte-stable across registration order, for prompt caching). Cached until a tool is added; the returned array is shared, do not mutate. */
  specs(): ToolSpec[] {
    return (this.cache ??= [...this.tools.values()]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.jsonSchema ?? (z.toJSONSchema(t.schema) as Record<string, unknown>),
      })));
  }
  /** Remove a tool by name (no-op when absent). Clears the specs cache. Returns whether something was removed. */
  remove(name: string): boolean {
    const had = this.tools.delete(name);
    if (had) this.cache = undefined;
    return had;
  }
  /** Add or replace one tool (never throws on duplicates). */
  replace(tool: Tool) {
    this.tools.set(tool.name, tool);
    this.cache = undefined;
  }
  /**
   * Atomically swap every tool whose name starts with `prefix` for `tools` (all of which must start with the prefix).
   * Validates first, so a bad list leaves the registry untouched. Clears the specs cache once.
   */
  replaceNamespace(prefix: string, tools: Tool[]) {
    if (!prefix) throw new Error("replaceNamespace: empty prefix");
    const seen = new Set<string>();
    for (const t of tools) {
      if (!t.name.startsWith(prefix)) throw new Error(`Tool ${t.name} is outside namespace ${prefix}`);
      if (seen.has(t.name)) throw new Error(`Duplicate tool: ${t.name}`);
      seen.add(t.name);
      const existing = this.tools.get(t.name);
      if (existing && !existing.name.startsWith(prefix)) throw new Error(`Duplicate tool: ${t.name}`);
    }
    for (const name of [...this.tools.keys()]) if (name.startsWith(prefix)) this.tools.delete(name);
    for (const t of tools) this.tools.set(t.name, t);
    this.cache = undefined;
  }
  list(): Tool[] {
    return [...this.tools.values()];
  }
  /** New registry with only the named tools (unknown names ignored). */
  subset(names: string[]): ToolRegistry {
    return new ToolRegistry(names.map((n) => this.tools.get(n)).filter((t): t is Tool => !!t));
  }
}
