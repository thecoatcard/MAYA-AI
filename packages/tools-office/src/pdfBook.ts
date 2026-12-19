import { z } from "zod";
import { mkdir, open, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Tool } from "@coatcard/core";
import { blockSchema, resolveSafeDocumentPath, type Block } from "./util.js";
import { renderPdf } from "./pdf.js";

const CHAPTER_LIMIT = 64 * 1024;
const MAX_CHAPTERS = 200;
const chapterPath = z.string().min(1).max(240).regex(/\.pdf-chapter\.json$/i)
  .describe("Relative workspace path ending in .pdf-chapter.json; use a unique name per chapter.");
const chapterSchema = z.object({
  title: z.string().trim().min(1).max(160),
  blocks: z.array(blockSchema).min(1).max(80),
});

function checkChapter(chapter: z.infer<typeof chapterSchema>) {
  const prose = chapter.blocks.filter(b => b.type === "paragraph").map(b => b.text.trim()).join(" ").trim();
  if (prose.length < 120) throw new Error("Chapter needs at least 120 characters of explanatory paragraph text, not just headings or bullets. Expand this chapter only; no file was written.");
  for (const [i, b] of chapter.blocks.entries()) {
    if (b.type === "heading" && b.level === 1) throw new Error("blocks[" + i + "].level: use 2–6 for subsections; the chapter title supplies level 1. No file was written.");
    if ((b.type === "bullets" || b.type === "numbered") && !b.items.some(item => item.trim())) {
      throw new Error("blocks[" + i + "].items: supply a nonblank list item or remove the block. No file was written.");
    }
  }
}

export const draftPdfChapter: Tool = {
  name: "draft_pdf_chapter",
  description: "Validate and save ONE book or report chapter as a workspace .pdf-chapter.json checkpoint. Give a chapter title and typed blocks (list blocks require items, subsection headings use levels 2–6). Include explanations, worked code with expected output where relevant, and practice. A checkpoint is not a PDF.",
  risk: "write",
  schema: chapterSchema.extend({ path: chapterPath }),
  async run({ path, title, blocks }, { cwd }) {
    const chapter = chapterSchema.parse({ title, blocks });
    checkChapter(chapter);
    const json = JSON.stringify(chapter);
    if (Buffer.byteLength(json) > CHAPTER_LIMIT) throw new Error("Chapter exceeds 64 KiB. Break it into smaller chapters. No file was written.");
    const abs = await resolveSafeDocumentPath(cwd, path);
    await mkdir(dirname(abs), { recursive: true });
    try {
      await writeFile(await resolveSafeDocumentPath(cwd, path), json, { flag: "wx" });
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=="EEXIST" ||
        JSON.stringify(await readChapter(cwd,path))!==json) throw error;
      return "Reused identical validated checkpoint "+path;
    }
    return "Saved validated chapter checkpoint " + path + ". Reuse this path when assembling; only draft the next missing chapter.";
  },
};

async function readChapter(cwd: string, path: string) {
  const file = await open(await resolveSafeDocumentPath(cwd, path), "r");
  try {
    const buffer = Buffer.alloc(CHAPTER_LIMIT + 1);
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular chapter file.");
    let n = 0;
    while (n < buffer.length) {
      const { bytesRead } = await file.read(buffer, n, buffer.length - n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > CHAPTER_LIMIT) throw new Error("Chapter exceeds 64 KiB.");
    const chapter = chapterSchema.parse(JSON.parse(buffer.toString("utf8", 0, n)));
    checkChapter(chapter);
    return chapter;
  } finally { await file.close(); }
}

export const assemblePdfBook: Tool = {
  name: "assemble_pdf_book",
  description: "Create one PDF study book from an ordered list of validated .pdf-chapter.json checkpoints (2–200). For general books and multilingual reports set layout to report. expected checks the total pages including the contents page. Builds the table of contents from chapter titles and main subsections. Include every requested chapter; the tool checks structure, not coverage or correctness. Does not overwrite an existing PDF.",
  risk: "write",
  schema: z.object({
    path: z.string().min(1).max(240).regex(/\.pdf$/i),
    title: z.string().trim().min(1).max(160),
    layout:z.enum(["study","report"]).optional(),
    expected:z.number().int().positive().optional(),
    chapters: z.array(chapterPath).min(2).max(MAX_CHAPTERS),
  }),
  async run({ path, title, chapters, layout, expected }, ctx) {
    const {cwd}=ctx;
    const reportPages:{title:string;body:string}[]=[];
    const unique = new Set<string>();
    const contents: Block[] = [{ type: "heading", level: 1, text: "Table of Contents" }];
    const manuscript: Block[] = [];
    let hasCode = false;
    for (const [i, chapterPath] of (chapters as string[]).entries()) {
      ctx.signal?.throwIfAborted();
      ctx.progress?.("assemble","Reading chapter "+(i+1)+" of "+chapters.length);
      const abs = await resolveSafeDocumentPath(cwd, chapterPath);
      const key = process.platform === "win32" ? abs.toLowerCase() : abs;
      if (unique.has(key)) throw new Error("chapters[" + i + "]: the same checkpoint is listed twice. No PDF was written.");
      unique.add(key);
      let chapter;
      try { chapter = await readChapter(cwd, chapterPath); }
      catch { throw new Error("chapters[" + i + "] could not be read or failed chapter validation. Check or re-draft only that checkpoint. No PDF was written."); }
      const heading = (i + 1) + ". " + chapter.title;
      if(layout==="report" || expected) {
        let body:string[]=[];
        let name=heading;
        for(const block of chapter.blocks) {
          if(block.type==="pagebreak") {
            if(body.length) reportPages.push({title:name,body:body.join("\n\n")});
            name=heading+" (continued)";
            body=[];
          } else if("text" in block) body.push(block.text);
          else if("items" in block) body.push(block.items.map((v,n)=>(block.type==="numbered"?String(n+1)+". ":"• ")+v).join("\n"));
          else if("rows" in block) body.push(block.rows.map(row=>row.join(" | ")).join("\n"));
        }
        if(body.length) reportPages.push({title:name,body:body.join("\n\n")});
      }
      contents.push({ type: "heading", level: 2, text: heading });
      const subtopics = chapter.blocks.flatMap(b => b.type === "heading" && b.level === 2 ? [b.text] : []);
      if (subtopics.length) contents.push({ type: "bullets", items: subtopics });
      manuscript.push({ type: "pagebreak" }, { type: "heading", level: 1, text: heading }, ...chapter.blocks);
      hasCode ||= chapter.blocks.some(b => b.type === "code" && Boolean(b.text.trim()));
    }
    if(layout==="report" || expected) {
      const {renderFile}=await import("./render.js");
      const toc=contents.flatMap(b=>b.type==="heading" && b.level===2?[b.text]:[]).join("\n");
      return renderFile.run({path,expected,pages:[{title,body:toc},...reportPages]},ctx);
    }
    if (!hasCode) throw new Error("None of the chapters contains a worked code block. Re-draft a relevant chapter with code before assembling. No PDF was written.");
    return renderPdf({ path, title, blocks: [...contents, ...manuscript] }, cwd, true);
  },
};
