import { useRef, useState, type KeyboardEvent } from "react";
import { useTheme } from "../hooks/useTheme.js";
import { resolveTheme } from "../lib/theme/registry.js";
import type { ThemeDef } from "../lib/theme/schema.js";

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
  const [errors, setErrors] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const all: ThemeDef[] = [...th.builtins, ...th.userThemes];
  const byId = (id: string) => all.find((t) => t.id === id);
  const nameOf = (id: string) => byId(id)?.name ?? id;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { th.preview(null); return; }
    const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"];
    if (!keys.includes(e.key)) return;
    const cards = [...(grid.current?.querySelectorAll<HTMLButtonElement>("button.tp-card") ?? [])];
    const i = cards.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    cards[(i + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : cards.length - 1)) % cards.length]?.focus();
  };

  const onImport = async (f: File | undefined) => {
    if (!f) return;
    setNote(""); setErrors([]);
    if (f.size > 70 * 1024) { setErrors(["theme file is larger than 64 KB"]); return; }
    const r = th.importTheme(await f.text());
    if (r.ok) { th.setPref(r.theme.id); setNote(`${r.replaced ? "Updated" : "Imported"} "${r.theme.name}" and applied it.`); }
    else setErrors(r.errors);
  };

  const exportCurrent = () => {
    const json = th.exportJson(th.savedId);
    if (json) download(`${th.savedId}.theme.json`, json);
  };

  const previewId = (id: string) => (id === "system" ? (typeof matchMedia === "function" && !matchMedia("(prefers-color-scheme: dark)").matches ? th.pair.light : th.pair.dark) : id);
  const card = (id: string, def: ThemeDef | null, label: string, sub: string) => {
    const selected = id === "system" ? th.pref === "system" : th.pref === id;
    return (
      <button key={id} type="button" role="radio" aria-checked={selected} className={`tp-card${selected ? " selected" : ""}`}
        onMouseEnter={() => th.preview(previewId(id))} onFocus={() => th.preview(previewId(id))}
        onClick={() => { th.setPref(id); setNote(`${label} applied.`); setErrors([]); }}>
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
              <button key={t.id} type="button" className="btn small ghost" aria-label={`Delete imported theme ${t.name}`} onClick={() => th.removeUserTheme(t.id)}>Delete {t.name}</button>
            ))}
          </div>
        )}
        <input ref={file} type="file" accept=".json,application/json" hidden aria-label="Theme file"
          onChange={(e) => { void onImport(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      <p className="muted small">Hover or focus a theme to preview it; click to apply. System follows your operating system using the last dark and light theme you picked. Theme files are JSON: <code className="md-code">id</code>, <code className="md-code">name</code>, <code className="md-code">type</code> (dark, light or hc) and a <code className="md-code">tokens</code> map of colours.</p>
      {errors.length > 0 && <ul className="tp-errors error small" role="alert">{errors.map((er, i) => <li key={i}>{er}</li>)}</ul>}
      <p className="sr-only" role="status" aria-live="polite">{th.themeId !== th.savedId ? `Previewing ${nameOf(th.themeId)}` : note}</p>
      {note && <p className="ok-text small" aria-hidden="true">{note}</p>}
    </div>
  );
}
