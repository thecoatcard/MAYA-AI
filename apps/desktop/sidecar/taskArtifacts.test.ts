import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { Tool } from "@coatcard/core";
import { trackArtifacts } from "./registry.js";
import { readOfficeArtifactReceipt } from "./artifacts.js";
import { matchesOfficeOutput, requestedOfficeOutputs } from "./taskArtifacts.js";

it("recognizes explicit named and format deliverables without inferring a file from the subject", () => {
  expect(requestedOfficeOutputs("Write notes about PDFs; create a PDF parser")).toEqual([]);
  expect(requestedOfficeOutputs("Summarize source.pdf in chat")).toEqual([]);
  expect(requestedOfficeOutputs("Create notes based on a file named source.pdf")).toEqual([]);
  expect(requestedOfficeOutputs('Create a Java guide and save as "outputs/Java Basics.pdf"')).toEqual([
    { extension: "pdf", path: "outputs/Java Basics.pdf" },
  ]);
  expect(requestedOfficeOutputs("Create a Word document about Java. Generate outputs/tables.xlsx. Export as PowerPoint")).toEqual([
    { extension: "docx" }, { extension: "xlsx", path: "outputs/tables.xlsx" }, { extension: "pptx" },
  ]);
  expect(matchesOfficeOutput({ extension: "pdf", path: "requested/report.pdf" }, "different/report.pdf")).toBe(false);
});

it("verifies a changed file after a successful trusted writer, not an unchanged preexisting path", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "cc-task-office-"));
  try {
    const p = join(cwd, "brief.pdf");
    await writeFile(p, "synthetic original");
    const callback = vi.fn();
    const run = vi.fn(async (_args: unknown) => "mocked tool finished");
    const tool: Tool = { name: "create_pdf", description: "fixture", risk: "write", schema: z.object({ path: z.string() }), run };
    const [tracked] = trackArtifacts([tool], async () => {}, callback, new Set([tool]));
    await tracked!.run({ path: "brief.pdf" }, { cwd });
    expect(callback).not.toHaveBeenCalled();
    run.mockImplementationOnce(async () => { await writeFile(p, "synthetic replacement content"); return "mocked tool finished"; });
    await tracked!.run({ path: "brief.pdf" }, { cwd });
    expect(callback).toHaveBeenCalledExactlyOnceWith(await readOfficeArtifactReceipt(cwd, "brief.pdf"));
    run.mockImplementationOnce(async () => { await writeFile(join(cwd, "new.pdf"), "synthetic new file"); return "mocked tool finished"; });
    await tracked!.run({ path: "new.pdf" }, { cwd });
    expect(callback).toHaveBeenLastCalledWith(await readOfficeArtifactReceipt(cwd, "new.pdf"));
    expect(callback).toHaveBeenCalledTimes(2);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});