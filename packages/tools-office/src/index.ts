import { fileURLToPath } from "node:url";
import type { Tool } from "@coatcard/core";
import { createPptx } from "./pptx.js";
import { createDocx } from "./docx.js";
import { createXlsx } from "./xlsx.js";
import { createPdf, mergePdf } from "./pdf.js";
import { readDocument } from "./read.js";

/** Directory containing built-in Office skills (e.g. `docx/SKILL.md`). */
export const OFFICE_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

export const officeTools: Tool[] = [createPptx, createDocx, createXlsx, createPdf, mergePdf, readDocument];
