import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { applySuggestion, findTrigger, slashHintName } from "../lib/mentions.js";
import { SUGGEST_IDLE, isCommand, selectedItem, suggestReducer, type CommandItem, type Item } from "../lib/suggest.js";
import { MentionMenu, SlashGhost } from "../components/MentionMenu.js";
import { useTransport } from "./useTransport.js";

export const SUGGEST_DEBOUNCE_MS = 60;
const LIMIT = 30;

/**
 * `@` mention and `/` command popups for a textarea. The textarea keeps focus the whole time: the popup is only
 * driven by the caret position, the value and the keys the hook is asked to handle first.
 *
 *   const sg = useSuggest(ref, value, onChange);
 *   <textarea ref={ref} {...sg.aria} onSelect={sg.sync} onBlur={sg.onBlur} onKeyDown={(e) => { if (sg.onKeyDown(e)) return; ... }} />
 *   {sg.menu} {sg.ghost}
 */
export function useSuggest(ta: RefObject<HTMLTextAreaElement | null>, value: string, onChange: (v: string) => void, opts: { enabled?: boolean } = {}) {
  const enabled = opts.enabled ?? true;
  const tp = useTransport();
  const [state, dispatch] = useReducer(suggestReducer, SUGGEST_IDLE);
  const id = useId();
  const listId = `${id}-list`;
  const valueRef = useRef(value);
  valueRef.current = value;
  const pendingCaret = useRef<number | null>(null);
  /** Text set programmatically (history recall) must not pop the menu open just because it ends in a mention. */
  const quiet = useRef<{ text: string; seen: boolean } | null>(null);
  const hints = useRef(new Map<string, string>());
  const [, bump] = useState(0);

  /** Re-read the caret and value and tell the reducer which trigger (if any) the caret is in. */
  const sync = useCallback(() => {
    const el = ta.current;
    if (!enabled || !el || document.activeElement !== el) { dispatch({ type: "context", ctx: null }); return; }
    if (quiet.current) {
      if (el.value === quiet.current.text) { quiet.current.seen = true; dispatch({ type: "context", ctx: null }); return; }
      if (quiet.current.seen) quiet.current = null; // edited since: back to normal
    }
    dispatch({ type: "context", ctx: findTrigger(el.value, el.selectionStart ?? el.value.length) });
  }, [ta, enabled]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (el && pendingCaret.current !== null) {
      const c = pendingCaret.current; pendingCaret.current = null;
      el.focus(); el.setSelectionRange(c, c);
    }
    sync();
  }, [value, sync, ta]);

  // Fetch suggestions: debounced, and a response for an older query is dropped (cleanup + seq check in the reducer).
  const { seq, menu, query } = state;
  useEffect(() => {
    if (!menu) return;
    let alive = true;
    const run = () => {
      const call = menu === "mention"
        ? tp.request<{ items?: Item[]; capped?: boolean }>("suggest.mentions", { query: query.slice(0, 300), limit: LIMIT })
        : tp.request<{ items?: Item[] }>("suggest.commands", { query: query.slice(0, 200), limit: LIMIT });
      call.then((r) => {
        if (!alive) return;
        const items = Array.isArray(r?.items) ? r.items : [];
        if (menu === "slash") { for (const i of items as CommandItem[]) hints.current.set(i.name, i.argumentHint ?? ""); bump((n) => n + 1); }
        dispatch({ type: "response", seq, items, capped: !!(r as any)?.capped });
      }, () => { if (alive) dispatch({ type: "failed", seq }); });
    };
    const t = setTimeout(run, SUGGEST_DEBOUNCE_MS);
    return () => { alive = false; clearTimeout(t); };
  }, [seq, menu, query, tp]);

  // Argument-hint ghost text for a typed command name that the popup never listed (paste, restored draft).
  const ghostName = enabled ? slashHintName(value) : null;
  useEffect(() => {
    if (!ghostName || hints.current.has(ghostName)) return;
    let alive = true;
    tp.request<{ items?: CommandItem[] }>("suggest.commands", { query: ghostName, limit: 8 }).then((r) => {
      if (!alive) return;
      if (!hints.current.has(ghostName)) hints.current.set(ghostName, "");
      for (const i of r?.items ?? []) hints.current.set(i.name, i.argumentHint ?? "");
      bump((n) => n + 1);
    }, () => { hints.current.set(ghostName, ""); });
    return () => { alive = false; };
  }, [ghostName, tp]);

  const open = state.menu !== null && !(state.menu === "slash" && state.loaded && !state.loading && state.items.length === 0);
  const current = open ? selectedItem(state) : undefined;
  const optId = (i: number) => `${id}-opt-${i}`;

  const accept = useCallback((item: Item) => {
    const range = state.range;
    if (!range || !state.menu) return;
    const edit = applySuggestion(valueRef.current, range, item.insertText, state.menu === "mention");
    pendingCaret.current = edit.caret;
    onChange(edit.text);
  }, [state.range, state.menu, onChange]);

  /** Returns true when the key was consumed by the popup (caller must then stop handling it). */
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || e.nativeEvent.isComposing) return false;
    switch (e.key) {
      case "ArrowDown": case "ArrowUp":
        if (!state.items.length) return false;
        e.preventDefault(); dispatch({ type: "move", delta: e.key === "ArrowDown" ? 1 : -1 }); return true;
      case "Escape": e.preventDefault(); e.stopPropagation(); dispatch({ type: "dismiss" }); return true;
      case "Tab":
        if (e.shiftKey || !current) return false;
        e.preventDefault(); accept(current); return true;
      case "Enter": {
        if (e.shiftKey || !current) return false;
        // CLI behaviour: a built-in that takes no arguments and is already typed in full just runs.
        if (isCommand(current) && state.menu === "slash" && current.name === state.query && !current.argumentHint && current.kind !== "agent") return false;
        e.preventDefault(); accept(current); return true;
      }
    }
    return false;
  };

  const status = !open ? "" : state.loading && !state.items.length ? "Loading suggestions" : !state.items.length ? "No matches"
    : `${state.items.length} suggestion${state.items.length === 1 ? "" : "s"}. ${current ? (isCommand(current) ? `/${current.name}` : current.label) : ""} selected`;

  const menuNode: ReactNode = (
    <>
      {open && <MentionMenu ta={ta} state={state} listId={listId} optId={optId} onPick={accept} onHover={(index) => dispatch({ type: "hover", index })} />}
      <div className="sr-only" role="status" aria-live="polite">{status}</div>
    </>
  );

  const hint = ghostName ? hints.current.get(ghostName) : "";
  const ghost = ghostName && hint && !open ? <SlashGhost ta={ta} text={value} hint={hint} /> : null;

  return {
    state, open, sync, menu: menuNode, quiet: (text: string) => { quiet.current = { text, seen: false }; }, ghost, onKeyDown,
    onBlur: () => dispatch({ type: "context", ctx: null }),
    onFocus: sync,
    aria: {
      role: "combobox" as const, "aria-autocomplete": "list" as const, "aria-haspopup": "listbox" as const, "aria-expanded": open,
      "aria-controls": open ? listId : undefined, "aria-activedescendant": open && current ? optId(state.selected) : undefined,
    },
  };
}
