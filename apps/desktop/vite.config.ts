import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

const version = (() => { try { return JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version as string; } catch { return "dev"; } })();

export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  // Never inline fonts as data: URIs (CSP font-src falls back to 'self'): KaTeX fonts must ship as files.
  build: { assetsInlineLimit: (file: string) => (/\.(woff2?|ttf)$/i.test(file) ? false : undefined) },
  // Same stability settings as the root vitest.config.ts: spawn-heavy sidecar tests need more than vitest's 5 s default under load.
  test: { include: ["src/**/*.test.ts", "sidecar/**/*.test.ts", "electron/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 30_000, maxWorkers: 6 },
} as any);
