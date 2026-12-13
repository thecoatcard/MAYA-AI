import { win32 } from "node:path";

export function windowsStageRoot(projectRoot, candidates, canonicalDirectory) {
  const project = canonicalDirectory(projectRoot);
  const volume = (entry) => win32.parse(entry).root.toLowerCase();
  if (!win32.isAbsolute(project) || !volume(project)) {
    throw new Error("Expected an absolute Windows project root.");
  }
  // A sibling avoids inserting a pnpm deploy's output into its input tree.
  for (const candidate of [...candidates, win32.dirname(project)]) {
    if (typeof candidate !== "string" || !win32.isAbsolute(candidate)) continue;
    try {
      const canonical = canonicalDirectory(candidate);
      const relative = win32.relative(project, canonical);
      const outsideProject = relative === ".." || relative.startsWith("..\\");
      if (outsideProject && volume(canonical) === volume(project)) return canonical;
    } catch {
      // Missing or unusable temp directory.
    }
  }
  throw new Error("No usable same-volume Windows package staging directory.");
}
