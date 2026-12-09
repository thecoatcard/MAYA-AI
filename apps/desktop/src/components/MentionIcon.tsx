import type { ComponentType } from "react";
import { ART_COLOR, artType, type ArtType } from "../lib/artifacts.js";
import { CodeIcon, DocIcon, FileIcon, FolderIcon, ImageIcon, MarkdownIcon, PdfIcon, PlugIcon, SlidesIcon, SparkleIcon, TableIcon } from "./Icons.js";

type IconC = ComponentType<{ size?: number; className?: string }>;
const BY_TYPE: Record<ArtType, IconC> = { doc: DocIcon, slides: SlidesIcon, sheet: TableIcon, pdf: PdfIcon, image: ImageIcon, code: CodeIcon, md: MarkdownIcon, other: FileIcon };

/** Icon + accent colour for a mention: file types reuse the Artifacts page icons and colours. */
export function mentionVisual(kind: string, name: string): { Icon: IconC; color: string } {
  if (kind === "dir") return { Icon: FolderIcon, color: "var(--accent)" };
  if (kind === "agent") return { Icon: SparkleIcon, color: "var(--accent)" };
  if (kind === "mcp") return { Icon: PlugIcon, color: "var(--info)" };
  const t = artType({ name: name.replace(/#L.*$/, "") });
  return { Icon: BY_TYPE[t], color: ART_COLOR[t] };
}

export function MentionIcon({ kind, name, size = 16 }: { kind: string; name: string; size?: number }) {
  const { Icon, color } = mentionVisual(kind, name);
  return <span className="mm-ic" style={{ color }} aria-hidden="true"><Icon size={size} /></span>;
}
