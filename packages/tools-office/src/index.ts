import type { Tool } from "@coatcard/core";
import { createPptx } from "./pptx.js";
import { createDocx } from "./docx.js";
import { createXlsx } from "./xlsx.js";
import { createPdf, mergePdf } from "./pdf.js";
import { readDocument } from "./read.js";

export const officeTools: Tool[] = [createPptx, createDocx, createXlsx, createPdf, mergePdf, readDocument];
