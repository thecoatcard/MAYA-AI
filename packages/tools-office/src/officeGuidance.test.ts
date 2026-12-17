import { describe, expect, it } from "vitest";
import { mkdtemp, readdir, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SkillManager } from "@coatcard/core";
import { OFFICE_SKILLS_DIR, OFFICE_WORKFLOW_GUIDANCE, officeTools } from "./index.js";

const example = [
  { format: "pdf", intent: "Printable PDF brief", args: { blocks: [{ type: "paragraph", text: "Verified example" }] } },
  { format: "docx", intent: "Editable Word memo", args: { blocks: [{ type: "paragraph", text: "Verified example" }] } },
  { format: "xlsx", intent: "Excel worksheet with calculation", args: { sheets: [{ name: "Inputs", header: true, rows: [["Item", "Value"], ["Verified example", 2], ["Total", "=SUM(B2:B2)"]] }] } },
  { format: "pptx", intent: "Editable slides for a one-minute deck", args: { slides: [{ title: "Verified example", text: "Fixture decision and next action." }] } },
] as const;

function tool(name: string) {
  const registered = officeTools.find((t) => t.name === name);
  if (!registered) throw new Error(`Missing registered Office tool: ${name}`);
  return registered;
}
async function call(name: string, args: unknown, cwd: string) {
  const t = tool(name);
  return t.run(t.schema.parse(args), { cwd });
}

describe("lazy local Office skills", () => {
  it("loads untruncated study-depth guidance and reopens the substantive parts of synthetic Java notes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "coatcard-office-guide-"));
    try {
      const unused = join(cwd, "unused-profile");
      const card = new SkillManager({ builtinDir: OFFICE_SKILLS_DIR, home: unused, userDir: unused, env: {} }).load(cwd, "docx");
      expect(card.truncated).toBe(false);
      for (const cue of ["useful beginner-to-intermediate core Java study guide", "class/file names", "expected output", "exercises and answer guidance", "beginning, middle, and end", "do not infer completeness"]) {
        expect(card.text).toContain(cue);
      }
      const path = "java-fixture.docx";
      await call("create_docx", { path, title: "Java methods: a practice note", blocks: [
        { type: "heading", level: 1, text: "1. Return values" },
        { type: "paragraph", text: "A method returns a value to its caller. Its declared return type controls what kind of value the caller receives." },
        { type: "heading", level: 1, text: "2. Worked example" },
        { type: "paragraph", text: "Save as Demo.java. Compile with javac Demo.java, then run java Demo." },
        { type: "code", text: "public class Demo {\n  static int twice(int number) { return number * 2; }\n  public static void main(String[] args) { System.out.println(twice(6)); }\n}" },
        { type: "paragraph", text: "Expected output: 12. The method returns the result; the caller prints it." },
        { type: "paragraph", text: "Pitfall: removing return causes this int method to fail compilation." },
        { type: "heading", level: 1, text: "3. Practice and answer" },
        { type: "paragraph", text: "Exercise: add triple(int number) and call it with 5." },
        { type: "paragraph", text: "Answer guidance: return number * 3. Expected output: 15." },
      ] }, cwd);
      expect(JSON.parse(await call("validate_document", { path }, cwd))).toMatchObject({ valid: true, macroFree: true });
      const text = await call("read_document", { path }, cwd);
      expect(text).not.toContain("[truncated");
      for (const proof of ["declared return type", "javac Demo.java", "static int twice(int number)", "Expected output: 12", "Pitfall:", "Exercise:", "Expected output: 15"]) {
        expect(text).toContain(proof);
      }
    } finally {
      if (!resolve(cwd).startsWith(join(resolve(tmpdir()), "coatcard-office-guide-"))) throw new Error("Unexpected fixture path");
      for (const f of await readdir(cwd)) await unlink(join(cwd, f));
      await rmdir(cwd);
    }
  });

  it.each(example)("$format routes $intent to its registered local creator and verifies a real output", async ({ format, args }) => {
    const cwd = await mkdtemp(join(tmpdir(), "coatcard-office-guide-"));
    try {
      const notCreated = join(cwd, "unused-profile");
      const mgr = new SkillManager({ builtinDir: OFFICE_SKILLS_DIR, home: notCreated, userDir: notCreated, env: {} });
      expect(mgr.catalogue(cwd)).toContain(`- ${format}:`);
      expect(mgr.catalogue(cwd)).not.toContain("before claiming");
      const card = mgr.load(cwd, format);
      expect(card.skill).toMatchObject({ status: "enabled", source: "builtin" });
      expect(card.text).toContain(`create_${format}`);
      expect(card.text).toContain("read_document");
      expect(OFFICE_WORKFLOW_GUIDANCE).toContain("before claiming success");
      const path = `output.${format}`;
      await expect(stat(join(cwd, path))).rejects.toMatchObject({ code: "ENOENT" });
      const created = await call(`create_${format}`, { path, ...args }, cwd);
      expect(created).toContain(path);
      expect((await stat(join(cwd, path))).size).toBeGreaterThan(0);
      expect(await call("read_document", { path }, cwd)).toContain("Verified example");
      if (format === "pdf") expect(card.text).toContain("no OCR was performed");
      else {
        expect(JSON.parse(await call("validate_document", { path }, cwd))).toMatchObject({ valid: true, macroFree: true });
        if (format === "xlsx") expect(await call("read_structure", { path }, cwd)).toContain("SUM(B2:B2)");
      }
    } finally {
      if (!resolve(cwd).startsWith(join(resolve(tmpdir()), "coatcard-office-guide-"))) throw new Error("Unexpected fixture path");
      for (const f of await readdir(cwd)) await unlink(join(cwd, f));
      await rmdir(cwd);
    }
  });
});
