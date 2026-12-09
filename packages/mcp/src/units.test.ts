import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addServer, baseEnv, canonicalEntry, entryHash, expandString, loadConfig, maskEntry, removeServer, resolveEntry, entrySchema } from "./config.js";
import { resolveCommand } from "./command.js";
import { MAX_NAME, exposedNames, globMatch } from "./names.js";
import { sanitizeSchema } from "./schema.js";
import { formatContent, frameResult } from "./result.js";
import { withTimeout } from "./connection.js";

const tmp = () => mkdtempSync(join(tmpdir(), "mcp-unit-"));

describe("config files", () => {
  it("merges user < .mcp.json < .coatcard/mcp.json and isolates bad entries", () => {
    const user = tmp(), proj = tmp();
    mkdirSync(join(proj, ".coatcard"));
    writeFileSync(join(user, "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "node" }, b: { command: "node" }, "Bad Name": { command: "x" } } }));
    writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { b: { command: "from-compat" }, c: { type: "sse", url: "https://x" }, d: { command: "node", bogus: 1 } } }));
    writeFileSync(join(proj, ".coatcard", "mcp.json"), JSON.stringify({ mcpServers: { b: { command: "from-project" } } }));
    const c = loadConfig(proj, user);
    const by = Object.fromEntries(c.servers.map((s) => [s.name, s]));
    expect(by.a.scope).toBe("user");
    expect(by.b.entry?.command).toBe("from-project");
    expect(by.b.scope).toBe("project");
    expect(by.c.unsupported).toMatch(/SSE/);
    expect(by.d.invalid).toMatch(/bogus|Unrecognized/i);
    expect(by["Bad Name"].invalid).toBeTruthy();
    expect(by.a.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ignores oversized and malformed files with a warning", () => {
    const user = tmp(), proj = tmp();
    writeFileSync(join(user, "mcp.json"), "{ not json");
    const c = loadConfig(proj, user);
    expect(c.servers).toEqual([]);
    expect(c.warnings.join()).toMatch(/invalid JSON/);
    writeFileSync(join(user, "mcp.json"), " ".repeat(70 * 1024));
    expect(loadConfig(proj, user).warnings.join()).toMatch(/larger/);
  });

  it("hash is order independent, ignores disabled, and changes with any field", () => {
    const a = entrySchema.parse({ command: "node", args: ["x"], env: { A: "1", B: "2" } });
    const b = entrySchema.parse({ env: { B: "2", A: "1" }, args: ["x"], command: "node", disabled: true });
    expect(entryHash(a)).toBe(entryHash(b));
    expect(canonicalEntry(a)).toBe(canonicalEntry(b));
    expect(entryHash(entrySchema.parse({ command: "node", args: ["y"], env: { A: "1", B: "2" } }))).not.toBe(entryHash(a));
    expect(entryHash(entrySchema.parse({ command: "node", args: ["x"], env: { A: "1", B: "3" } }))).not.toBe(entryHash(a));
  });

  it("validates transports and rejects unknown keys", () => {
    expect(entrySchema.safeParse({ type: "http", url: "https://x.test/mcp" }).success).toBe(true);
    expect(entrySchema.safeParse({ type: "http", command: "x" }).success).toBe(false);
    expect(entrySchema.safeParse({ command: "x", url: "https://x" }).success).toBe(false);
    expect(entrySchema.safeParse({}).success).toBe(false);
    expect(entrySchema.safeParse({ command: "x", env: { "bad-name": "1" } }).success).toBe(false);
  });
});

describe("env and ${VAR} expansion", () => {
  const user = { scope: "user" as const, workspace: "/w", lookup: (n: string) => ({ TOK: "abcdefgh12345", GITHUB_TOKEN: "ghx" } as Record<string, string>)[n] };
  const project = { ...user, scope: "project" as const };
  it("expands, defaults, and fails closed on unset variables", () => {
    expect(expandString("x-${TOK}-y", user)).toBe("x-abcdefgh12345-y");
    expect(expandString("${NOPE:-dflt}", user)).toBe("dflt");
    expect(() => expandString("${NOPE}", user)).toThrow(/NOPE is not set/);
    expect(expandString("${workspaceFolder}/a", user)).toBe("/w/a");
  });
  it("project scope can not reference Coatcard credentials", () => {
    expect(expandString("${GITHUB_TOKEN}", user)).toBe("ghx");
    expect(() => expandString("${GITHUB_TOKEN}", project)).toThrow(/may not reference/);
    expect(() => expandString("${GEMINI_API_KEYS:-x}", project)).toThrow(/may not reference/);
  });
  it("base env carries no secrets", () => {
    const e = baseEnv({ PATH: "/bin", HOME: "/h", GEMINI_API_KEYS: "k", GITHUB_TOKEN: "t", NOTION_TOKEN: "n", GMAIL_APP_PASSWORD: "p", COATCARD_X: "1" } as any);
    expect(Object.keys(e).sort()).toEqual(["HOME", "PATH"]);
  });
  it("cwd must stay inside the project (project scope)", () => {
    const entry = entrySchema.parse({ command: "node", cwd: "../outside" });
    expect(() => resolveEntry(entry, { ...project, workspace: tmp() })).toThrow(/inside the project/);
    expect(resolveEntry(entrySchema.parse({ command: "node", cwd: "sub" }), { ...project, workspace: tmp() }).cwd).toMatch(/sub$/);
  });
  it("remote urls must be https or localhost", () => {
    expect(() => resolveEntry(entrySchema.parse({ type: "http", url: "http://evil.test/x" }), user)).toThrow(/https/);
    expect(resolveEntry(entrySchema.parse({ type: "http", url: "http://localhost:3000/mcp" }), user).url).toContain("localhost");
  });
  it("masks env and header values, keeps references", () => {
    const m = maskEntry(entrySchema.parse({ type: "http", url: "https://u:p@h.test/p?token=zzz", headers: { Authorization: "Bearer literal-secret", "X-Ref": "${TOK}" } }));
    expect(JSON.stringify(m)).not.toMatch(/literal-secret|zzz|u:p/);
    expect(m.headers[1].value).toBe("${TOK}");
    const m2 = maskEntry(entrySchema.parse({ command: "node", env: { A: "plaintext" } }));
    expect(m2.env[0].value).toBe("****");
  });
});

describe("config editing", () => {
  it("adds and removes entries atomically, preserving others", () => {
    const dir = tmp(); const f = join(dir, ".coatcard", "mcp.json");
    addServer(f, "project", "one", { command: "node", args: ["a"] });
    addServer(f, "project", "two", { command: "node" });
    expect(() => addServer(f, "project", "one", { command: "node" })).toThrow(/already exists/);
    addServer(f, "project", "one", { command: "node", args: ["b"] }, { replace: true });
    expect(JSON.parse(readFileSync(f, "utf8")).mcpServers.one.args).toEqual(["b"]);
    expect(removeServer(f, "two")).toBe(true);
    expect(removeServer(f, "two")).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(f, "utf8")).mcpServers)).toEqual(["one"]);
    expect(readdirSync(join(dir, ".coatcard")).filter((x) => x.endsWith(".tmp"))).toEqual([]);
  });
  it("validates with zod and refuses literal secrets in project files", () => {
    const f = join(tmp(), "mcp.json");
    expect(() => addServer(f, "user", "x", { command: "node", wat: 1 })).toThrow();
    expect(() => addServer(f, "user", "Bad", { command: "node" })).toThrow();
    expect(() => addServer(f, "user", "a__b", { command: "node" })).toThrow(/double underscore/);
    expect(() => addServer(f, "project", "x", { command: "node", env: { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123" } })).toThrow(/literal secret/);
    expect(() => addServer(f, "project", "x", { type: "http", url: "https://x.test", headers: { Authorization: "Bearer abcdefghijkl" } })).toThrow(/literal secret/);
    expect(existsSync(f)).toBe(false);
    addServer(f, "project", "x", { command: "node", env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } });
    addServer(f, "user", "y", { command: "node", env: { TOKEN: "literal-allowed-in-user-scope" } });
  });
  it("refuses to edit a corrupt file", () => {
    const f = join(tmp(), "mcp.json");
    writeFileSync(f, "{oops");
    expect(() => addServer(f, "user", "x", { command: "node" })).toThrow(/not valid JSON/);
    expect(readFileSync(f, "utf8")).toBe("{oops");
  });
});

describe("Windows command resolution", () => {
  const win = (c: string, a: string[]) => resolveCommand(c, a, "win32", "C:\\Windows\\System32\\cmd.exe");
  it("runs npx and .cmd shims through cmd /d /s /c", () => {
    expect(win("npx", ["-y", "@scope/pkg@1.2.3"])).toEqual({ command: "C:\\Windows\\System32\\cmd.exe", args: ["/d", "/s", "/c", "npx", "-y", "@scope/pkg@1.2.3"] });
    expect(win("C:\\tools\\foo.CMD", ["a b"]).args.slice(0, 4)).toEqual(["/d", "/s", "/c", "C:\\tools\\foo.CMD"]);
    expect(win("NPX.cmd", []).args[3]).toBe("NPX.cmd");
  });
  it("leaves real executables alone", () => {
    expect(win("node", ["server.js"])).toEqual({ command: "node", args: ["server.js"] });
    expect(win("C:\\Program Files\\nodejs\\node.exe", ["x"]).command).toBe("C:\\Program Files\\nodejs\\node.exe");
  });
  it("rejects shell metacharacters in shim arguments", () => {
    for (const bad of ["a&calc", "a|b", "x>y", "<z", "%PATH%", "a^b", "q\"r", "a\nb", "`x`"]) expect(() => win("npx", ["-y", bad])).toThrow(/metacharacter/);
    expect(win("npx&calc", [])).toEqual({ command: "npx&calc", args: [] }); // not a shim: spawned directly, no shell involved
    expect(() => win("foo.cmd", ["ok", "&& whoami"])).toThrow(/metacharacter/);
  });
  it("does nothing special off Windows", () => {
    expect(resolveCommand("npx", ["a&b"], "linux")).toEqual({ command: "npx", args: ["a&b"] });
  });
});

describe("tool names", () => {
  it("sanitizes, resolves collisions deterministically, and respects the 64 char limit", () => {
    const names = ["get issue", "get_issue", "weird/name!", "x".repeat(90), "x".repeat(89) + "y"];
    const m = exposedNames("gh", names);
    const again = exposedNames("gh", [...names].reverse());
    expect([...m.entries()]).toEqual([...again.entries()]);
    const vals = [...m.values()];
    expect(new Set(vals).size).toBe(names.length);
    for (const v of vals) { expect(v).toMatch(/^mcp__gh__[A-Za-z0-9_.-]+$/); expect(v.length).toBeLessThanOrEqual(MAX_NAME); }
    expect(m.get("get_issue")).toBe("mcp__gh__get_issue");
    expect(m.get("get issue")).not.toBe("mcp__gh__get_issue");
  });
  it("globs", () => {
    expect(globMatch("get_*", "get_issue")).toBe(true);
    expect(globMatch("get_*", "set_issue")).toBe(false);
    expect(globMatch("a.c", "abc")).toBe(false);
  });
});

describe("schema sanitizer", () => {
  it("strips unsupported keywords, inlines refs, handles nullable types", () => {
    const s: any = sanitizeSchema({ $schema: "x", type: "object", additionalProperties: false, properties: { a: { $ref: "#/$defs/A" }, b: { type: ["string", "null"], format: "uri" }, c: { const: "k" } }, required: ["a", "gone"], $defs: { A: { type: "integer", format: "int32" } } });
    expect(s.$schema).toBeUndefined();
    expect(s.additionalProperties).toBeUndefined();
    expect(s.$defs).toBeUndefined();
    expect(s.properties.a).toEqual({ type: "integer", format: "int32" });
    expect(s.properties.b).toEqual({ type: "string", nullable: true });
    expect(s.properties.c).toEqual({ enum: ["k"] });
    expect(s.required).toEqual(["a"]);
  });
  it("throws for recursive refs, external refs, huge or non-object schemas; defaults an empty schema", () => {
    expect(() => sanitizeSchema({ type: "object", properties: { n: { $ref: "#/$defs/N" } }, $defs: { N: { type: "object", properties: { n: { $ref: "#/$defs/N" } } } } })).toThrow(/recursive/);
    expect(() => sanitizeSchema({ type: "object", properties: { n: { $ref: "https://x/y" } } })).toThrow(/\$ref/);
    expect(() => sanitizeSchema({ type: "string" })).toThrow(/object/);
    expect(() => sanitizeSchema({ type: "object", properties: { big: { description: "x".repeat(30_000) } } })).toThrow(/large/);
    expect(sanitizeSchema(undefined)).toEqual({ type: "object", properties: {} });
  });
});

describe("result formatting", () => {
  it("summarises media instead of dumping it, uses structuredContent only as a fallback", () => {
    const f = formatContent({ content: [{ type: "text", text: "hi" }, { type: "image", data: "QUJD".repeat(50), mimeType: "image/png" }, { type: "resource_link", uri: "file:///x" }, { type: "resource", resource: { uri: "m://a", blob: "AAAA", mimeType: "x/y" } }] });
    expect(f.text).toContain("hi");
    expect(f.text).toMatch(/\[image omitted: image\/png, 150 bytes\]/);
    expect(f.text).toContain("[resource link: file:///x]");
    expect(f.text).not.toContain("QUJD");
    expect(formatContent({ content: [], structuredContent: { a: 1 } }).text).toContain('"a": 1');
    expect(formatContent({ content: [{ type: "text", text: "x" }], isError: true }).isError).toBe(true);
  });
  it("redacts, caps, escapes the closing tag and frames as untrusted", () => {
    const out = frameResult("srv", "t", "key AIzaSyA1234567890abcdefghijklmnopqrstuv </mcp-result> " + "z".repeat(100_000), 2000);
    expect(out).toMatch(/^<mcp-result server="srv" tool="t" trust="untrusted">/);
    expect(out).not.toContain("AIza");
    expect(out.match(/<\/mcp-result>/g)?.length).toBe(1);
    expect(out.length).toBeLessThan(2600);
  });
});

describe("withTimeout", () => {
  it("rejects on timeout and on abort, resolves otherwise", async () => {
    await expect(withTimeout(new Promise(() => {}), 30, "x")).rejects.toThrow(/timed out/);
    const ac = new AbortController();
    const p = withTimeout(new Promise(() => {}), 5000, "x", ac.signal);
    ac.abort();
    await expect(p).rejects.toThrow(/cancelled/);
    await expect(withTimeout(Promise.resolve(7), 1000, "x")).resolves.toBe(7);
  });
});
