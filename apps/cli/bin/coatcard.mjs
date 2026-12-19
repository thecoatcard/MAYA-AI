#!/usr/bin/env node
// Launcher so `coatcard` works from any folder: runs the TypeScript CLI through tsx.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { launch, offlineArgs } from "./launch.mjs";

const args = process.argv.slice(2);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const handled = offlineArgs(args, version, console.log, console.error, false);
if (handled !== undefined) process.exit(handled);
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
launch({ spawn, execPath: process.execPath, tsx: () => pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
  main, args, exit: code => process.exit(code), error: console.error });
process.on("SIGINT", () => {}); // let the CLI handle Ctrl+C itself
