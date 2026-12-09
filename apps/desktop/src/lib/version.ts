declare const __APP_VERSION__: string | undefined;
/** Version from apps/desktop/package.json, injected by vite (`define`); "dev" when not built by vite (tests). */
export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
