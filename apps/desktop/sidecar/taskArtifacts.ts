export type OfficeExtension = "docx" | "pdf" | "xlsx" | "pptx" | "zip" | "txt" | "html" | "md" | "json" | "csv";
export type OfficeRequest = { extension: OfficeExtension; path?: string };

const formats: Record<string, OfficeExtension> = {
  zip:"zip", txt:"txt", html:"html", md:"md", json:"json", csv:"csv",
  docx: "docx", "word document": "docx", pdf: "pdf",
  xlsx: "xlsx", "excel workbook": "xlsx", "excel spreadsheet": "xlsx",
  pptx: "pptx", "powerpoint presentation": "pptx", powerpoint: "pptx",
};
const action = "(?:create|write|make|generate|export|save|produce)";
const extension = "(?:docx|pdf|xlsx|pptx|zip|txt|html|md|json|csv)";
const target = "(?:[\"']([^\"'\\r\\n]+\\." + extension + ")[\"']|\\x60([^\\x60\\r\\n]+\\." + extension +
  ")\\x60|([a-z0-9_.-]+(?:[/\\\\][a-z0-9_.-]+)*\\." + extension + "))(?![a-z0-9_]|\\.[a-z0-9])";
const format = Object.keys(formats).sort((a, b) => b.length - a.length).join("|");

function outputPath(value: string) { return value.trim().replace(/\\/g, "/").replace(/^\.\//, ""); }

/** Conservative English output intent. An input filename or the subject of notes is not a deliverable. */
export function requestedOfficeOutputs(prompt: string): OfficeRequest[] {
  // Inline text attachments are fenced; prose inside them cannot create an output requirement.
  const clean = prompt.replace(/^```[^\n]*\n[\s\S]*?^```[^\S\n]*$/gm, "");
  const requested = new Map<string, OfficeRequest>();
  // Long briefs often use "export ... into:" followed by format bullets.
  // Only read consecutive format-only bullets under an explicit output heading.
  const listedFormats = new Set<OfficeExtension>();
  let formatList = false;
  for (const raw of clean.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(?:where file-generation capabilities are available,\s*)?(?:export|save|deliver|output)\b.{0,160}\b(?:as|in|into|to):$/i.test(line)) {
      formatList = true;
      continue;
    }
    const bullet = /^[-*]\s+(?:(?:professionally |well[- ]?)?formatted |(?:editable |print-ready |single ))?(.+?)\.?$/i.exec(line);
    if (formatList && bullet && Object.hasOwn(formats, bullet[1]!.toLowerCase())) {
      listedFormats.add(formats[bullet[1]!.toLowerCase()]!);
      continue;
    }
    formatList = false;
  }
  const clauses = clean.split(/\n|[!?;]|\.(?=\s+[A-Z]|$)/);
  for (const original of clauses) {
    const clause = original.trim().replace(/^(?:[-*]\s+|\d+[.)]\s+)?(?:please\s+)?/i, "");
    if (!new RegExp("^" + action + "\\b", "i").test(clause)) continue;
    const direct = new RegExp("^" + action + "\\s+" + target, "i");
    const destination = new RegExp("\\b(?:save|export)(?:\\s+(?:it|the (?:report|file|document|workbook|presentation)))?\\s+(?:as|to)\\s+" + target +
      "|\\b(?:named|called)\\s+" + target, "gi");
    const matches = [direct.exec(clause), ...clause.matchAll(destination)];
    const paths = new Set<string>();
    for (const match of matches) {
      const name = match && match.slice(1).find(Boolean);
      if (!match || !name) continue;
      if (/^(?:named|called)\b/i.test(match[0]) && /\b(?:from|based on|using|source|input|reference)\b/i.test(clause.slice(0, match.index))) continue;
      const path = outputPath(name);
      if (path.length > 240) continue;
      const ext = path.split(".").at(-1)!.toLowerCase() as OfficeExtension;
      paths.add(ext);
      requested.set(path, { extension: ext, path });
    }
    const end = "(?=$|[.,:]|\\s+(?:file|document|report|guide|book|workbook|presentation|spreadsheet|about|for|of|on|with|using|named|called|and)\\b)";
    const typed = new RegExp("^" + action + "\\s+(?:(?:a|an|the)\\s+)?(" + format + ")\\b" + end +
      "|\\b(?:save|export)\\b[^\\n]*?\\bas\\s+(?:(?:a|an)\\s+)?(" + format + ")\\b" + end +
      "|\\bas\\s+(?:a|an)\\s+(" + format + ")\\b" + end, "gi");
    for (const match of clause.matchAll(typed)) {
      if (match[3] && /\b(?:known|described|viewed|referred to)\s*$/i.test(clause.slice(0, match.index))) continue;
      const ext = formats[(match[1] || match[2] || match[3]).toLowerCase()];
      if (!paths.has(ext)) requested.set("*." + ext, { extension: ext });
    }
  }
  for (const ext of listedFormats) if (![...requested.values()].some(item => item.extension === ext)) requested.set("*." + ext, { extension: ext });
  return [...requested.values()];
}

export function matchesOfficeOutput(request: OfficeRequest, verifiedPath: string, caseInsensitive = process.platform === "win32"): boolean {
  const full = outputPath(verifiedPath);
  if (full.split(".").at(-1)?.toLowerCase() !== request.extension) return false;
  if (!request.path) return true;
  const expected = outputPath(request.path);
  const actual = expected.includes("/") ? full : full.split("/").at(-1)!;
  return caseInsensitive ? expected.toLowerCase() === actual.toLowerCase() : expected === actual;
}