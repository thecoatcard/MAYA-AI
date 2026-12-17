import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, readFile, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Agent, MalformedResponseError, Permissions, ToolRegistry, type Message } from "@coatcard/core";
import { officeTools } from "./index.js";

const fixture = async (fn: (cwd: string) => Promise<void>) => {
  const cwd = await mkdtemp(join(tmpdir(), "coatcard-book-"));
  try { await fn(cwd); }
  finally {
    for (const name of await readdir(cwd)) await unlink(join(cwd, name));
    await rmdir(cwd);
  }
};
const call = (name: string, args: unknown, cwd: string) => {
  const tool = officeTools.find(t => t.name === name)!;
  return tool.run(tool.schema.parse(args), { cwd });
};
const chapter = (index: number, title: string, code: string) => ({
  path: "chapter-" + index + ".pdf-chapter.json",
  title,
  blocks: [
    { type: "heading", level: 2, text: "Hands-on " + title },
    { type: "paragraph", text: "A Java program starts at the main method. Compile the source with javac before running it. Compare the output with the expected result and explain why it matches." },
    { type: "code", text: code },
    { type: "numbered", items: ["Compile the example.", "Change the input and predict the result."] },
  ],
});

describe("PDF book checkpoints", () => {
  it("repairs a bad list block, retains successful drafts, and assembles without resending chapters", () => fixture(async cwd => {
    const first = chapter(1, "Compile and run", "class Hello { public static void main(String[] args) {} }");
    const next = chapter(2, "Return values", "static int twice(int n) { return 2 * n; }");
    const output = { path: "guide.pdf", title: "Java study book", chapters: [first.path, next.path] };
    const turn = (id: string, name: string, args: Record<string, unknown>): Message =>
      ({ role: "model", parts: [{ type: "call", id, name, args }] });
    const generate = vi.fn()
      .mockResolvedValueOnce(turn("1", "draft_pdf_chapter", first))
      .mockResolvedValueOnce(turn("2", "draft_pdf_chapter", { ...next, blocks: [...next.blocks.slice(0, -1), { type: "numbered" }] }))
      .mockResolvedValueOnce(turn("3", "draft_pdf_chapter", next))
      .mockResolvedValueOnce(turn("4", "assemble_pdf_book", output))
      .mockResolvedValueOnce({ role: "model", parts: [{ type: "text", text: "Done" }] });
    const agent = new Agent({ model: { generate }, tools: new ToolRegistry(officeTools),
      permissions: new Permissions(async () => "allow", ["read", "write"]),
      system: "", ctx: { cwd } });
    await expect(agent.send("Create a thorough Java study book PDF")).resolves.toBe("Done");
    expect(generate).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(agent.history)).toMatch(/Invalid arguments:[\s\S]*items/);
    const toc = await call("read_document", { path: output.path, range: { unit: "page", start: 1, end: 1 } }, cwd);
    expect(toc).toContain("Table of Contents");
    expect(toc).toContain("Hands-on Return values");
    const read = await call("read_document", { path: output.path }, cwd);
    expect(read).toMatch(/class\s+Hello/);
    expect(read).toMatch(/static\s+int\s+twice/);
    const original = await readFile(join(cwd, output.path));
    await expect(call("assemble_pdf_book", output, cwd)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(join(cwd, output.path))).toEqual(original);
  }));

  it.each(["recover", "unexpected-call", "second-malformed"])("recovers only the unfinished book step (%s)", mode => fixture(async cwd => {
    const setup = chapter(1, "Basics", "class Hello {}");
    const methods = chapter(2, "Methods", "static int twice(int n) { return 2*n; }");
    const output = { path: "guide.pdf", title: "Java study book", chapters: [setup.path, methods.path] };
    const modelCall = (id: string, name: string, args: Record<string, unknown>): Message =>
      ({ role: "model", parts: [{ type: "call", id, name, args }] });
    const unexpected = vi.fn(async () => "not expected");
    const generate = vi.fn()
      .mockResolvedValueOnce(modelCall("setup", "draft_pdf_chapter", setup))
      .mockRejectedValueOnce(new MalformedResponseError({ inputTokens: 23 }, "test-attempt-id"))
      .mockImplementationOnce(async () => {
        if (mode === "second-malformed") throw new MalformedResponseError(undefined, "test-second-id");
        if (mode === "unexpected-call") return modelCall("unexpected", "unexpected_fixture", {});
        return modelCall("methods", "draft_pdf_chapter", methods);
      })
      .mockResolvedValueOnce(modelCall("assemble", "assemble_pdf_book", output))
      .mockResolvedValueOnce({ role: "model", parts: [{ type: "text", text: "Ready" }] });
    const usage = vi.fn();
    const agent = new Agent({ model: { generate }, tools: new ToolRegistry([...officeTools, {
      name: "unexpected_fixture", risk: "write", description: "fixture", schema: z.object({}), run: unexpected,
    }]), permissions: new Permissions(async () => "allow", ["read", "write"]), system: "", ctx: { cwd }, onUsage: usage });
    if (mode === "recover") {
      await expect(agent.send("Make the Java study PDF")).resolves.toBe("Ready");
      expect(generate).toHaveBeenCalledTimes(5);
      expect(await stat(join(cwd, output.path))).toBeDefined();
    } else {
      await expect(agent.send("Make the Java study PDF")).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });
      expect(generate).toHaveBeenCalledTimes(3);
      await expect(stat(join(cwd, output.path))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await stat(join(cwd, setup.path))).toBeDefined();
    expect(unexpected).not.toHaveBeenCalled();
    const request = generate.mock.calls[2]![0];
    expect(request.tools.map((t: { name: string }) => t.name)).toEqual(["draft_pdf_chapter"]);
    expect(request.requiredTool).toBe("draft_pdf_chapter");
    expect(request.messages).toEqual(generate.mock.calls[1]![0].messages);
    expect(agent.history.flatMap(m => m.parts).filter(p => p.type === "call" && p.id === "setup")).toHaveLength(1);
    expect(usage.mock.calls.filter(([u]) => u.inputTokens === 23)).toHaveLength(1);
  }));

  it("uses the previous saved checkpoint only when explicitly continuing the failed book", () => fixture(async cwd => {
    const setup = chapter(1, "Basics", "class Hello {}");
    const methods = chapter(2, "Methods", "static int twice(int n) { return 2*n; }");
    const saved = await call("draft_pdf_chapter", setup, cwd);
    const generate = vi.fn()
      .mockRejectedValueOnce(new MalformedResponseError(undefined, "retry-fixture"))
      .mockResolvedValueOnce({ role: "model", parts: [{ type: "call", id: "next", name: "draft_pdf_chapter", args: methods }] })
      .mockResolvedValueOnce({ role: "model", parts: [{ type: "text", text: "Chapter saved" }] });
    const agent = new Agent({ model: { generate }, tools: new ToolRegistry(officeTools),
      permissions: new Permissions(async () => "allow", ["read", "write"]), system: "", ctx: { cwd } });
    agent.todos = [{ content: "Draft methods chapter", status: "pending" }];
    agent.history.push(
      { role: "user", parts: [{ type: "text", text: "Create a Java study book PDF" }] },
      { role: "model", parts: [{ type: "call", id: "saved", name: "draft_pdf_chapter", args: setup }] },
      { role: "user", parts: [{ type: "result", id: "saved", name: "draft_pdf_chapter", output: saved }] },
    );
    await expect(agent.send("Continue from the last successful step.")).resolves.toBe("Chapter saved");
    expect(generate.mock.calls[1]![0].tools.map((tool: { name: string }) => tool.name)).toEqual(["draft_pdf_chapter"]);
    expect(await stat(join(cwd, methods.path))).toBeDefined();
  }));

  it("writes no PDF if a checkpoint is missing, duplicated, or too thin", () => fixture(async cwd => {
    const first = chapter(1, "Basics", "class Hello {}");
    await call("draft_pdf_chapter", first, cwd);
    const second = chapter(2, "Methods", "static int twice(int n) { return 2*n; }");
    await expect(call("draft_pdf_chapter", { ...second, blocks: [{ type: "paragraph", text: "Outline only." }] }, cwd))
      .rejects.toThrow(/this chapter only/);
    const output = { title: "Draft book", path: "guide.pdf" };
    await expect(call("assemble_pdf_book", { ...output, chapters: [first.path, second.path] }, cwd)).rejects.toThrow(/chapters\[1\]/);
    await expect(call("assemble_pdf_book", { ...output, chapters: [first.path, "./" + first.path] }, cwd)).rejects.toThrow(/twice/);
    await expect(stat(join(cwd, output.path))).rejects.toMatchObject({ code: "ENOENT" });
  }));

  it("explains the missing level-1 structure on the single-shot PDF route", () => fixture(async cwd => {
    await expect(call("create_pdf", { path: "outline.pdf", studyBook: true, blocks: [
      { type: "heading", level: 2, text: "Chapter topic" },
      { type: "paragraph", text: "Details in the wrong heading scope." },
    ] }, cwd)).rejects.toThrow(/two level-1 chapter headings.*found 0.*code block/);
    await expect(stat(join(cwd, "outline.pdf"))).rejects.toMatchObject({ code: "ENOENT" });
  }));
});
