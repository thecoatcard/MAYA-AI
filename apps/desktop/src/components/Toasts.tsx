/**
 * Stage 3: the app mounts the ui ToastViewport (src/ui/Toast.tsx), built on the same notify store (lib/workbench/notify.ts).
 * This file stays as the name the shell imports, so Workbench.tsx needs no edit.
 */
export { ToastViewport as Toasts } from "../ui/Toast.js";
