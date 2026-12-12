import { PROMPT_LIMITS } from "../../shared/promptLimits.js";

export type TextAttachment = { name: string; text: string };
export function withAttachments(files: TextAttachment[], prompt: string): string {
  const attached = files.map((f) => `Attached file ${f.name}:\n\`\`\`\n${f.text}\n\`\`\``).join("\n\n");
  return [attached, prompt.trim()].filter(Boolean).join("\n\n");
}

export function promptError(text: string, mode: keyof typeof PROMPT_LIMITS): string | null {
  const max = PROMPT_LIMITS[mode];
  return text.length > max
    ? `This ${mode} prompt exceeds the ${max.toLocaleString("en-US")}-character limit. Shorten it or mention files with @ instead.`
    : null;
}
