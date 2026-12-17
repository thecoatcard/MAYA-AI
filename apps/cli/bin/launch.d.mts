export const CLI_HELP: string;
export function offlineArgs(args: readonly string[], version: string, output: (message: string) => void, error: (message: string) => void, strict?: boolean): number | undefined;
export function launch(options: {
  spawn: (file: string, args: string[], options: { stdio: "inherit" }) => {
    once(event: "error", listener: (error: Error) => void): unknown;
    once(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  };
  execPath: string;
  tsx: () => string;
  main: string;
  args: readonly string[];
  exit: (code: number) => void;
  error: (message: string) => void;
}): void;
