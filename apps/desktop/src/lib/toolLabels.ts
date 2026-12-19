/** Tool name -> human label and icon key. One place; unknown tools are prettified. */
const LABELS: Record<string, string> = {
  render_file: "Generating and verifying file", create_pptx: "Creating PowerPoint", create_docx: "Creating Word document", create_xlsx: "Creating spreadsheet", create_pdf: "Creating PDF",
  merge_pdf: "Merging PDFs", read_document: "Reading document", read_file: "Reading file", write_file: "Writing file", edit_file: "Editing file",
  glob: "Listing files", bash: "Running command", gmail_search: "Searching Gmail", gmail_read: "Reading Gmail",
  gmail_preview: "Previewing email", gmail_send: "Sending email", gmail_draft: "Saving email draft", decide: "Making a decision", spawn_agent: "Running sub-agent", todo_write: "Updating plan", ask_user: "Asking you", web_search: "Searching the web", web_fetch: "Reading web page",
};

export function prettify(name: string): string {
  const s = name.replace(/[_\-.]+/g, " ").trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : "Tool";
}

export function toolLabel(tool?: string): string {
  if (!tool) return "Tool";
  const known = LABELS[tool];
  if (known) return known;
  const gh = /^gh_(.+)$/.exec(tool);
  if (gh) return `GitHub: ${prettify(gh[1]!)}`;
  const nt = /^notion_(.+)$/.exec(tool);
  if (nt) return `Notion: ${prettify(nt[1]!)}`;
  return prettify(tool);
}

/** A tool step can be emitted before approval; these names describe intent, not execution. */
export function toolStepLabel(tool?: string): string {
  if (!tool) return "Tool step";
  if (tool === "bash") return "Command step";
  if (tool === "spawn_agent") return "Sub-agent step";
  if (tool === "gmail_send") return "Email send step";
  return `${prettify(tool)} step`;
}

export type ToolIconKey = "slides" | "doc" | "table" | "pdf" | "file" | "edit" | "list" | "terminal" | "mail" | "tasks" | "brain" | "ask" | "web" | "tool";
export function toolIconKey(tool?: string): ToolIconKey {
  switch (tool) {
    case "create_pptx": return "slides";
    case "create_docx": return "doc";
    case "create_xlsx": return "table";
    case "create_pdf": case "merge_pdf": return "pdf";
    case "read_document": case "read_file": case "write_file": return "file";
    case "edit_file": return "edit";
    case "glob": return "list";
    case "bash": return "terminal";
    case "todo_write": return "tasks";
    case "ask_user": return "ask";
    case "decide": case "spawn_agent": return "brain";
    case "web_search": case "web_fetch": return "web";
  }
  return tool?.startsWith("gmail_") ? "mail" : "tool";
}
