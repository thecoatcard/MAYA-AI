/** Pure logic behind the keyboard hooks: roving tabindex, typeahead, focus trap and scroll-lock counting. No DOM, unit tested. */

export type Orientation = "horizontal" | "vertical" | "both";
export interface RovingInput {
  count: number;
  /** index that currently has focus / is current, -1 when none */
  current: number;
  key: string;
  orientation?: Orientation;
  loop?: boolean;
  /** disabled[i] true = skipped */
  disabled?: readonly boolean[];
  /** right-to-left layouts swap ArrowLeft and ArrowRight */
  rtl?: boolean;
}

/** Next enabled index for an arrow/Home/End key, or null when the key is not handled or nothing is enabled. */
export function rovingIndex(i: RovingInput): number | null {
  const { count, current, key } = i;
  if (count <= 0) return null;
  const orientation = i.orientation ?? "horizontal", loop = i.loop ?? true;
  const ok = (n: number) => !i.disabled?.[n];
  const fwdKeys = orientation === "horizontal" ? [i.rtl ? "ArrowLeft" : "ArrowRight"] : orientation === "vertical" ? ["ArrowDown"] : ["ArrowDown", i.rtl ? "ArrowLeft" : "ArrowRight"];
  const backKeys = orientation === "horizontal" ? [i.rtl ? "ArrowRight" : "ArrowLeft"] : orientation === "vertical" ? ["ArrowUp"] : ["ArrowUp", i.rtl ? "ArrowRight" : "ArrowLeft"];
  const first = () => { for (let n = 0; n < count; n++) if (ok(n)) return n; return null; };
  const last = () => { for (let n = count - 1; n >= 0; n--) if (ok(n)) return n; return null; };
  if (key === "Home") return first();
  if (key === "End") return last();
  const step = fwdKeys.includes(key) ? 1 : backKeys.includes(key) ? -1 : 0;
  if (!step) return null;
  let n = current < 0 && step < 0 ? 0 : current; // nothing current: ArrowUp starts from the end
  for (let tries = 0; tries < count; tries++) {
    n += step;
    if (n >= count || n < 0) { if (!loop) return null; n = (n + count) % count; }
    if (ok(n)) return n;
  }
  return null;
}

/** Index to give tabindex=0: the selected one if enabled, else the first enabled. */
export function rovingTabStop(count: number, selected: number, disabled?: readonly boolean[]): number {
  if (selected >= 0 && selected < count && !disabled?.[selected]) return selected;
  for (let n = 0; n < count; n++) if (!disabled?.[n]) return n;
  return -1;
}

export const TYPEAHEAD_MS = 600;
export interface TypeaheadState { buffer: string; at: number }
/** Update the type-ahead buffer with a printable key. Keys within `timeout` of the previous one extend the buffer. */
export function typeaheadBuffer(s: TypeaheadState, key: string, now: number, timeout = TYPEAHEAD_MS): TypeaheadState {
  if (key.length !== 1 || key === " " && !s.buffer) return s; // not printable, or a leading space (that activates the item)
  return { buffer: now - s.at > timeout ? key.toLowerCase() : s.buffer + key.toLowerCase(), at: now };
}
/** Next item whose label starts with the buffer, searching after `current` and wrapping. A single repeated letter cycles. */
export function typeaheadMatch(labels: readonly string[], disabled: readonly boolean[] | undefined, current: number, buffer: string): number {
  const n = labels.length;
  if (!n || !buffer) return -1;
  const repeated = buffer.length > 1 && [...buffer].every((c) => c === buffer[0]);
  const needle = repeated ? buffer[0]! : buffer;
  const from = repeated || buffer.length === 1 ? current + 1 : Math.max(current, 0);
  for (let k = 0; k < n; k++) {
    const idx = (from + k + n) % n;
    if (!disabled?.[idx] && labels[idx]!.trim().toLowerCase().startsWith(needle)) return idx;
  }
  return -1;
}

/** Where Tab should go inside a trap of `count` focusables. null = let the browser move focus normally. -1 = focus the container (nothing focusable). */
export function trapTarget(count: number, active: number, shift: boolean): number | null {
  if (count === 0) return -1;
  if (active < 0) return shift ? count - 1 : 0; // focus is outside the trap: pull it in
  if (!shift && active === count - 1) return 0;
  if (shift && active === 0) return count - 1;
  return null;
}

/** Reference-counted scroll lock: nested dialogs lock once and unlock when the last one closes. */
export function createScrollLockCounter() {
  let n = 0;
  return { acquire: () => { n++; return n === 1; }, release: () => { n = Math.max(0, n - 1); return n === 0; }, count: () => n };
}

export const FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"]';
/** Element-level filter for tabbables, kept pure so it can be tested with plain objects. */
export interface TabbableProbe { tabIndex: number; disabled?: boolean; hidden?: boolean; ariaDisabled?: boolean; inert?: boolean; visible?: boolean }
export const isTabbable = (e: TabbableProbe) => e.tabIndex >= 0 && !e.disabled && !e.hidden && !e.inert && e.visible !== false;

/** Textarea auto-grow: pixel height for the content, clamped between minRows and maxRows. `overflowing` = content is taller than the cap (show a scrollbar). */
export function autoGrowHeight(scrollHeight: number, lineHeight: number, verticalChrome: number, minRows: number, maxRows: number): { height: number; overflowing: boolean } {
  const min = minRows * lineHeight + verticalChrome, max = Math.max(minRows, maxRows) * lineHeight + verticalChrome;
  return { height: Math.min(Math.max(scrollHeight, min), max), overflowing: scrollHeight > max };
}
