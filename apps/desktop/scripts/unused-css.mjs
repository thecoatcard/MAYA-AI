import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = resolve(root, "src");

async function filesUnder(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return /\.(?:ts|tsx|mjs|html)$/.test(entry.name) ? [path] : [];
  }));
  return nested.flat();
}

const sourceFiles = [...await filesUnder(sourceRoot), resolve(root, "index.html"), ...await filesUnder(resolve(root, "scripts"))];
const source = (await Promise.all(sourceFiles.map((path) => readFile(path, "utf8")))).join("\n");
const dynamicClassParts = [...source.matchAll(/`([^`]*\$\{[^`]*)`/g)].flatMap((match) => {
  const fragments = match[1].split(/\$\{[^}]*\}/g);
  return fragments.flatMap((part) => {
    const start = /^[_a-zA-Z][\w-]{2,}/.exec(part)?.[0];
    const end = /[_a-zA-Z][\w-]{2,}$/.exec(part)?.[0];
    return [start, end].filter(Boolean);
  });
});
const cssFiles = (await readdir(resolve(sourceRoot, "styles")))
  .filter((name) => name.endsWith(".css"))
  .sort();

for (const file of cssFiles) {
  const path = resolve(sourceRoot, "styles", file);
  const css = (await readFile(path, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
  const selectors = [...css.matchAll(/(?:^|})\s*([^{}]+)\{/g)].map((match) => match[1]);
  const classes = [...new Set(selectors.flatMap((selector) => [...selector.matchAll(/\.([_a-zA-Z][\w-]*)/g)].map((match) => match[1])))];
  const unused = classes.filter((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wholeToken = new RegExp("(^|[^\\w-])" + escaped + "($|[^\\w-])").test(source);
    const builtDynamically = dynamicClassParts.some((part) => part.endsWith("-") ? name.startsWith(part) : part.startsWith("-") && name.endsWith(part));
    return !wholeToken && !builtDynamically;
  });
  console.log(relative(root, path) + " (" + unused.length + ")");
  for (const name of unused) console.log("  ." + name);
}
