export function sidecarRuntimeEnv(inherited: NodeJS.ProcessEnv, packaged: boolean): NodeJS.ProcessEnv;
export function desktopDotenvPaths(env: NodeJS.ProcessEnv): string[];
export function managedAuthValues<T extends Record<string, string | null | undefined>>(values: T, packaged: boolean): T;
