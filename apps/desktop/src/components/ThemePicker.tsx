import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTheme } from "../hooks/useTheme.js";
import { importUserTheme, resolveTheme } from "../lib/theme/registry.js";
import { MAX_THEME_BYTES, THEME_SIZE_ERROR, type ThemeDef } from "../lib/theme/schema.js";

/** Miniature app drawn from the theme's own tokens (inline style values are parsed colours from the registry). */
function Preview({ def }: { def: ThemeDef }) {
  const t = resolveTheme(def).tokens;
  const line = (w: string, c: string, o = 1) => <i style={{ width: w, background: c, opacity: o }} />;
  return (
    <span className="tp-mini" aria-hidden="true" style={{ background: t["surface.base"], borderColor: t["border.strong"] }}>
      <span className="tp-side" style={{ background: t["sideBar.bg"] ?? t["surface.raised"], borderColor: t["border.default"] }}>
        {line("70%", t["text.secondary"], 0.8)}{line("55%", t["text.secondary"], 0.5)}{line("62%", t["accent.base"])}
      </span>
      <span className="tp-main">
        <span className="tp-msg" style={{ background: t["chat.userBubbleFrom"] }}>{line("60%", t["chat.userFg"])}</span>
        <span className="tp-msg tp-ai" style={{ background: t["surface.raised"], borderColor: t["border.default"] }}>
          {line("80%", t["text.primary"])}{line("45%", t["text.secondary"])}
        </span>
        <span className="tp-code" style={{ background: t["code.bg"] }}>
          {line("25%", t["syntax.kw"])}{line("30%", t["syntax.str"])}{line("20%", t["syntax.fn"])}
        </span>
        <span className="tp-btn" style={{ background: t["accent.base"] }}>{line("40%", t["text.onAccent"])}</span>
      </span>
    </span>
  );
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Theme grid with live preview on hover / keyboard focus (reverts on leave / Esc), apply on click, import and export. */
export function ThemePicker() {
  const th = useTheme();
  const file = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const reviewCancel = useRef<HTMLButtonElement>(null);
  const restoreImport = useRef(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [focused, setFocused] = useState<string | null>(null);
  const [staged, setStaged] = useState<{ raw: string; theme: ThemeDef; prior: string | null } | null>(null);
  const [remove, setRemove] = useState<ThemeDef | null>(null);
  const generation = useRef(0);
  const currentThemes = useRef(th.userThemes);
  currentThemes.current = th.userThemes;
  useEffect(() => () => { generation.current++; }, []);
  useLayoutEffect(() => {
    if (staged) reviewCancel.current?.focus();
    else if (restoreImport.current) { restoreImport.current = false; importButton.current?.focus(); }
  }, [staged]);
  const closeImport = () => { restoreImport.current = true; setStaged(null); };
  const all: ThemeDef[] = [...th.builtins, ...th.userThemes];
  const tabId = focused && (focused === "system" || all.some(t => t.id === focused)) ? focused : th.pref;
  const byId = (id: string) => all.find((t) => t.id === id);
  const nameOf = (id: string) => byId(id)?.name ?? id;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { th.preview(null); return; }
    const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const cards = [...(grid.current?.querySelectorAll<HTMLButtonElement>("button.tp-card") ?? [])];
    const i = cards.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const index = e.key === "Home" ? 0 : e.key === "End" ? cards.length - 1 : (i + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : cards.length - 1)) % cards.length;
    cards[index]?.focus();
  };

  const onImport = async (f: File | undefined) => {
    if (!f) return;
    const gen = ++generation.current;
    setNote(""); setErrors([]); setStaged(null); setRemove(null);
    if (f.size > MAX_THEME_BYTES) { setErrors([THEME_SIZE_ERROR]); return; }
    try {
      const raw = await f.text();
      if (gen !== generation.current) return;
      const current = currentThemes.current;
      const r = importUserTheme(raw, current);
      if (!r.ok) { setErrors(r.errors); return; }
      const prior = current.find(t => t.id === r.theme.id);
      setStaged({ raw, theme: r.theme, prior: prior ? JSON.stringify(prior) : null });
    } catch {
      if (gen === generation.current) setErrors(["Could not read this theme file. Choose it again or try another file."]);
    }
  };

  const applyImport = () => {
    if (!staged) return;
    const prior = currentThemes.current.find(t => t.id === staged.theme.id);
    if ((prior ? JSON.stringify(prior) : null) !== staged.prior) {
      closeImport();
      setErrors(["This theme changed while you were reviewing it. Import the file again to review the current replacement."]);
      return;
    }
    const r = th.importTheme(staged.raw);
    if (r.ok) {
      closeImport();
      th.setPref(r.theme.id);
      setNote(`${r.replaced ? "Updated" : "Imported"} "${r.theme.name}" and applied it.`);
    } else setErrors(r.errors);
  };

  const exportCurrent = () => {
    const json = th.exportJson(th.savedId);
    if (json) download(`${th.savedId}.theme.json`, json);
  };

  const previewId = (id: string) => (id === "system" ? (typeof matchMedia === "function" && !matchMedia("(prefers-color-scheme: dark)").matches ? th.pair.light : th.pair.dark) : id);
  const card = (id: string, def: ThemeDef | null, label: string, sub: string) => {
    const selected = id === "system" ? th.pref === "system" : th.pref === id;
    return (
      <button key={id} type="button" role="radio" aria-checked={selected} tabIndex={tabId === id ? 0 : -1} className={`tp-card${selected ? " selected" : ""}`}
        onMouseEnter={() => th.preview(previewId(id))} onFocus={() => { setFocused(id); th.preview(previewId(id)); }}
        onClick={() => { setFocused(id); th.setPref(id); setNote(`${label} applied.`); setErrors([]); }}>
        {def ? <Preview def={def} /> : (
          <span className="tp-system" aria-hidden="true">
            <span className="tp-half"><Preview def={byId(th.pair.dark)!} /></span>
            <span className="tp-half"><Preview def={byId(th.pair.light)!} /></span>
          </span>
        )}
        <span className="tp-name">{label}</span>
        <span className="tp-sub muted small">{sub}</span>
      </button>
    );
  };

  return (
    <div className="theme-picker">
      <div ref={grid} className="tp-grid" role="radiogroup" aria-label="Color theme" onKeyDown={onKey} onMouseLeave={() => th.preview(null)}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) th.preview(null); }}>
        {card("system", null, "System", `${nameOf(th.pair.dark)} / ${nameOf(th.pair.light)}`)}
        {all.map((t) => card(t.id, t, t.name, t.type === "light" ? "Light" : t.type === "hc" ? "High contrast" : "Dark"))}
      </div>
      <div className="tp-actions">
        <button type="button" className="btn small" onClick={() => file.current?.click()}>Import theme…</button>
        <button type="button" className="btn small" onClick={exportCurrent}>Export current theme</button>
        {th.userThemes.length > 0 && (
          <div className="tp-remove muted small">Imported:
            {th.userThemes.map((t) => (
              <button key={t.id} type="button" className="btn small ghost" aria-label={`Delete imported theme ${t.name}`} onClick={() => { generation.current++; setStaged(null); setRemove(t); setNote(""); setErrors([]); }}>Delete {t.name}</button>
            ))}
          </div>
        )}
        <input ref={file} type="file" accept=".json,application/json" hidden aria-label="Theme file"
          onChange={(e) => { void onImport(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      {staged && (
        <div role="group" aria-label="Review imported theme">
          <p>{staged.prior ? "Replace the existing imported theme" : "Import a new theme"}: <b>{staged.theme.name}</b></p>
          <Preview def={staged.theme} />
          <button type="button" className="btn small" onClick={applyImport}>{staged.prior ? "Replace and apply theme" : "Import and apply theme"}</button>
          <button ref={reviewCancel} type="button" className="btn small" onClick={closeImport}>Cancel theme import</button>
        </div>
      )}
      {remove && (
        <div role="group" aria-label="Confirm theme deletion">
          <p>Delete the imported theme <b>{remove.name}</b>? If it is in use, a default theme will replace it.</p>
          <button type="button" className="btn small" onClick={() => {
            const latest = currentThemes.current.find(t => t.id === remove.id);
            if (latest && JSON.stringify(latest) === JSON.stringify(remove)) th.removeUserTheme(remove.id);
            else setErrors(["This theme changed. Review it again before deleting."]);
            setRemove(null);
          }}>Confirm theme deletion</button>
          <button type="button" className="btn small" onClick={() => setRemove(null)}>Cancel theme deletion</button>
        </div>
      )}
      <p className="muted small">Hover or use the arrow keys to preview a theme. Click or press Enter or Space to apply it. System follows your operating system using the last dark and light theme you picked. Theme files are JSON (up to {MAX_THEME_BYTES / 1024} KiB): <code className="md-code">id</code>, <code className="md-code">name</code>, <code className="md-code">type</code> (dark, light or hc) and a <code className="md-code">tokens</code> map of colours.</p>
      {errors.length > 0 && <ul className="tp-errors error small" role="alert">{errors.map((er, i) => <li key={i}>{er}</li>)}</ul>}
      <p className="sr-only" role="status" aria-live="polite">{th.themeId !== th.savedId ? `Previewing ${nameOf(th.themeId)}` : note}</p>
      {note && <p className="ok-text small" aria-hidden="true">{note}</p>}
    </div>
  );
}
