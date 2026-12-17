export const CLI_HELP = "Usage: coatcard [--help | --version]\nOpen interactive Maya AI with no arguments. Type /help for interactive commands.";
export function offlineArgs(args, version, output, error, strict = true) {
  if (!args.length) return undefined;
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) { output(CLI_HELP); return 0; }
  if (args.length === 1 && ["--version", "-v"].includes(args[0])) { output(version); return 0; }
  if (!strict) return undefined; // let the entry's argument handler interpret forwarded argv
  error("Unrecognized CLI arguments. Use coatcard --help.");
  return 2;
}

export function launch({ spawn, execPath, tsx, main, args, exit, error }) {
  let finished = false;
  const complete = code => { if (!finished) { finished = true; exit(code); } };
  const failed = () => { if (!finished) { error("Could not start Maya AI. Check that Node and the CLI installation are available."); complete(1); } };
  try {
    const child = spawn(execPath, ["--import", tsx(), main, ...args], { stdio: "inherit" });
    child.once("error", failed);
    child.once("exit", (code, signal) => complete(code ?? (signal ? 1 : 0)));
  } catch { failed(); }
}
