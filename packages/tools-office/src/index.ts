import { renderFile } from "./render.js";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import type { Tool } from "@coatcard/core";
import { createPptx } from "./pptx.js";
import { createDocx } from "./docx.js";
import { createXlsx } from "./xlsx.js";
import { createPdf, mergePdf } from "./pdf.js";
import { assemblePdfBook, draftPdfChapter } from "./pdfBook.js";
import { readDocument } from "./read.js";
import { readStructure } from "./xlsxStructure.js";
import { editDocx } from "./docxEdit.js";
import { editXlsx } from "./xlsxEdit.js";
import { validateDocument } from "./validate.js";
import { listDocThemes, loadWorkspaceDocTheme } from "./theme.js";

/** Short routing only; full format instructions are loaded by use_skill when relevant. */
export const OFFICE_WORKFLOW_GUIDANCE = "Prefer render_file for multilingual PDFs, explicit page/slide/row counts, simple editable Office exports, text and project ZIPs. Repair reported validation errors at most twice, preserving all content. Use specialized tools for richer layouts. For a requested PDF, Word, Excel, or PowerPoint deliverable, load the matching built-in pdf, docx, xlsx, or pptx skill with use_skill if it is available. For long multilingual documents, general books and exact page targets use draft_pdf_chapter then assemble_pdf_book with layout report. Reuse existing checkpoints. For a long PDF study book, save chapters separately with draft_pdf_chapter, then assemble_pdf_book. Use only registered typed Office tools and verify the returned output path and content before claiming success. State any unverified rendering, OCR, or recalculation; a draft in chat is not a file.";

/** Directory containing built-in Office skills (e.g. `docx/SKILL.md`). */
export const OFFICE_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

export const listThemes: Tool = {
  name: "list_themes",
  description: "List built-in document theme presets (coatcard-doc-theme/1) and any workspace .coatcard/theme.json override.",
  risk: "read",
  autoApproveInAutoEdit: true,
  undoable: false,
  touches: () => [],
  schema: z.object({}),
  async run(_args, { cwd }) {
    let workspaceTheme = null;
    let workspaceError: string | undefined;
    try {
      workspaceTheme = await loadWorkspaceDocTheme(cwd);
    } catch (e: any) {
      workspaceError = e?.message ?? String(e);
    }
    return JSON.stringify({
      presets: listDocThemes(),
      workspaceTheme,
      ...(workspaceError ? { workspaceError } : {}),
    }, null, 2);
  },
};

export { createPptx, createDocx, createXlsx, createPdf, mergePdf, readDocument, readStructure, editDocx, editXlsx, validateDocument };

export const officeTools: Tool[] = [
  renderFile,
  createPptx,
  createDocx,
  createXlsx,
  createPdf,
  draftPdfChapter,
  assemblePdfBook,
  mergePdf,
  readDocument,
  readStructure,
  editDocx,
  editXlsx,
  validateDocument,
  listThemes,
];

export { previewPdf } from "./preview.js";
export { previewSlide } from "./render.js";
