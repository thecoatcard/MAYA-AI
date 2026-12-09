import { createElement, lazy, type ComponentType } from "react";
import { retryImport } from "../lib/crash.js";

/**
 * A lazily loaded page whose import is retried once on a chunk-load failure. React caches a rejected lazy component forever, so `reset()`
 * (called by the page's error boundary on "Try again") builds a fresh one and the import is attempted again.
 */
export function lazyPage<C extends ComponentType<any>>(load: () => Promise<{ default: C }>) {
  let Inner = lazy(() => retryImport(load));
  const Page = ((props: object) => createElement(Inner as ComponentType<any>, props)) as unknown as C;
  return { Page, reset: () => { Inner = lazy(() => retryImport(load)); } };
}
