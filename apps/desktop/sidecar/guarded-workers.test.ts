import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Permissions, type GenerateRequest, type Part } from "@coatcard/core";
import { Workspace } from "./workspace.js";
import { buildRegistry } from "./registry.js";
import { guardedWorkerStatus, nativeGuardedWorker } from "./guarded-workers.js";

const fixtures: string[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map((p) => rm(p, { force: true, recursive: true }))); });
const native = { COATCARD_NATIVE_DESKTOP: "1", COATCARD_DESKTOP_GUARDED_WORKERS: "1" };

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "coatcard-worker-"));
  fixtures.push(dir);
  const root = join(dir, "workspace");
  await mkdir(root);
  await writeFile(join(root, "visible.txt"), "public sample");
  await writeFile(join(root, ".env"), "private sample");
  await writeFile(join(dir, "outside.txt"), "outside sample");
  return { dir, root, workspace: new Workspace({ cwd: root, explicit: true }) };
}

describe("native guarded-worker binding", () => {
  it("is default off and omits the opted-in worker on a surface missing a trusted host scope", async () => {
    expect(guardedWorkerStatus({ COATCARD_DESKTOP_GUARDED_WORKERS: "1" })).toEqual({ enabled: false, tools: [] });
    expect(guardedWorkerStatus({ COATCARD_NATIVE_DESKTOP: "1" })).toEqual({ enabled: false, tools: [] });
    expect(guardedWorkerStatus(native)).toEqual({ enabled: true, tools: ["read_file"] });
    const f = await fixture();
    const deps = { cwd: f.root, tools: [], permissions: new Permissions(async () => "deny"),
      model: { generate: vi.fn(async () => ({ role: "model" as const, parts: [] })) } };
    expect(buildRegistry({ ...deps, env: {} }).get("spawn_agent")).toBeDefined();
    expect(buildRegistry({ ...deps, env: native }).get("spawn_agent")).toBeUndefined();
  });

  it("reads a bounded local file while refusing sensitive paths and workspace traversal", async () => {
    const f = await fixture();
    const seen: GenerateRequest[] = [];
    const paths = ["visible.txt", ".env", "../outside.txt", join(f.dir, "outside.txt"), "visible.txt:stream"];
    const registry = buildRegistry({
      cwd: f.root, tools: [], permissions: new Permissions(async () => "deny"), env: native, guardedWorker: nativeGuardedWorker(f.workspace, f.root),
      model: { async generate(request) {
        seen.push(request);
        const parts: Part[] = seen.length === 1
          ? paths.map((path, n) => ({ type: "call", id: String(n), name: "read_file", args: { path } }))
          : [{ type: "text", text: "done" }];
        return { role: "model", parts };
      } },
    });
    await registry.get("spawn_agent")!.run({ task: "Read the fixture." }, { cwd: f.root, signal: new AbortController().signal });
    expect(seen[0].tools.map((t) => t.name)).toEqual(["read_file"]);
    const results = seen[1].messages.at(-1)?.parts ?? [];
    expect(results[0]).toMatchObject({ output: "public sample" });
    expect(results.slice(1).every((p) => p.type === "result" && p.isError)).toBe(true);
    expect(JSON.stringify(results)).not.toMatch(/outside sample|private sample/);
  });

  it("invalidates an old capability even when the user reselects the exact same directory", async () => {
    const f = await fixture();
    const worker = nativeGuardedWorker(f.workspace, f.root);
    const signal = new AbortController().signal;
    const access = await worker.open(f.root, signal);
    expect(await access.read("visible.txt", signal)).toBe("public sample");
    await f.workspace.set(f.root);
    expect(access.isCurrent()).toBe(false);
    await expect(access.read("visible.txt", signal)).rejects.toThrow("current");
    await expect(worker.open(f.root, signal)).rejects.toThrow("current");
  });

  it.skipIf(process.platform === "win32")("refuses a redirected directory under the workspace", async () => {
    const f = await fixture();
    await symlink(f.dir, join(f.root, "link"), "dir");
    const signal = new AbortController().signal;
    const access = await nativeGuardedWorker(f.workspace, f.root).open(f.root, signal);
    await expect(access.read("link/outside.txt", signal)).rejects.toThrow("Symlinks");
  });
});
