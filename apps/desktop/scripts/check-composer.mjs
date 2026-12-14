// Scripted check of the composer's @ mentions and / commands, picture paste / attach / drop (synthetic ClipboardEvent) and the new-task
// box with its per-task permission mode, in a real (headless) Chrome against the mock backend.
//   1. start the app:  npx vite --port 1477 --strictPort   (from apps/desktop)
//   2. run:            node scripts/check-composer.mjs [baseUrl] [shotDir] [chromePath]
// Drives real key events over CDP (Node built-ins only), checks popups, keyboard, drill-down, chips, history and
// that no console errors / exceptions happen, and saves screenshots (dark + light, 1200x800 and 760 wide) to shotDir.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://localhost:1477";
const shots = process.argv[3] ?? join(tmpdir(), "composer-shots");
const chrome = process.argv[4] ?? process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const port = 9300 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(shots, { recursive: true });

const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "composer-"))}`, "about:blank"], { stdio: "ignore" });
let ws, id = 0; const pend = new Map(); const consoleErrors = [];
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) { ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; }); break; }
    } catch { /* not up yet */ }
    await sleep(250);
  }
  if (!ws) throw new Error("could not connect to Chrome");
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); return; }
    if (d.method === "Runtime.exceptionThrown") consoleErrors.push(`exception: ${d.params.exceptionDetails?.exception?.description ?? d.params.exceptionDetails?.text}`);
    if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") consoleErrors.push(`console.error: ${d.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`);
  };
}
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const run = async (expr) => { const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text + " " + expr); return r.result?.result?.value; };

const failures = [];
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failures.push(msg); };

const KEYS = { ArrowDown: 40, ArrowUp: 38, Enter: 13, Tab: 9, Escape: 27, Backspace: 8, a: 65 };
async function key(name, mods = 0) {
  const vk = KEYS[name];
  const text = name === "Enter" ? "\r" : undefined;
  await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: name, code: name === "a" ? "KeyA" : name, windowsVirtualKeyCode: vk, modifiers: mods, ...(text ? { text } : {}) });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: vk, modifiers: mods });
  await sleep(60);
}
async function type(text) {
  for (const ch of text) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
  }
  await sleep(250); // debounce (60ms) + mock latency (60ms)
}
const clear = async () => { await key("a", 2); await key("Backspace"); await sleep(120); };
const val = () => run(`document.querySelector('.composer textarea').value`);
const menu = () => run(`(()=>{const m=document.querySelector('.mm');if(!m)return null;return {kind:m.dataset.menu,rows:[...m.querySelectorAll('[role=option]')].map(o=>o.textContent),heads:[...m.querySelectorAll('.mm-head')].map(h=>h.textContent),sel:[...m.querySelectorAll('[role=option]')].findIndex(o=>o.getAttribute('aria-selected')==='true'),rect:m.getBoundingClientRect().toJSON(),empty:!!m.querySelector('.mm-empty')}})()`);
const aria = () => run(`(()=>{const t=document.querySelector('.composer textarea');return {role:t.getAttribute('role'),exp:t.getAttribute('aria-expanded'),act:t.getAttribute('aria-activedescendant'),focused:document.activeElement===t}})()`);
async function shot(name) { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(shots, `${name}.png`), Buffer.from(r.result.data, "base64")); }
const setTheme = (t) => run(`document.documentElement.dataset.theme=${JSON.stringify(t)}`);
const focus = () => run(`document.querySelector('.composer textarea').focus()`);
const primary = () => run(`(() => {
  const row = document.querySelector('.composer-primary');
  const by = (q) => row.querySelector(q).getBoundingClientRect().toJSON();
  return { row: row.getBoundingClientRect().toJSON(), attach: by('[aria-label="Attach a file or image"]'),
    prompt: by('textarea'), voice: by('.wave'), submit: by('.send') };
})()`);
const fitsPrimary = ({ row, attach, prompt, voice, submit }) => attach.right <= prompt.left
  && prompt.right <= voice.left && voice.right <= submit.left && submit.right <= row.right + 1
  && prompt.width >= 80 && Math.abs(attach.bottom - submit.bottom) < 2;
const activeLabel = () => run(`document.activeElement.getAttribute('aria-label')`);


try {
  await connect();
  await send("Page.enable"); await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${base}/?mock=1` }); await sleep(3500);
  await run(`document.querySelector('.ab-item[data-activity="chat"]')?.click()`);
  await sleep(500);
  const hasBox = await run(`!!document.querySelector('.composer textarea')`);
  check(hasBox, "composer textarea is on the page");
  await focus();

  // 1. @ popup
  await type("@sr");
  let m = await menu();
  check(m?.kind === "mention" && m.rows.length > 0, `@sr opens the mention popup (${m?.rows.length} rows)`);
  check(m?.rows.some((r) => /src/.test(r)), "suggestions include src entries");
  check((m?.heads ?? []).length > 0, `group headers shown: ${m?.heads?.join(", ")}`);
  let a = await aria();
  check(a.role === "combobox" && a.exp === "true" && !!a.act && a.focused, "combobox aria + focus stays in the textarea");
  check(await run(`document.getElementById(${JSON.stringify(a.act)})?.getAttribute('role')==='option'`), "aria-activedescendant points at an option");
  check(await run(`!!document.querySelector('.mm mark')`), "matched characters are highlighted");
  check(m && m.rect.top >= 0 && m.rect.bottom <= 800 && m.rect.left >= 0 && m.rect.right <= 1200, "popup is inside the viewport");
  await shot("1200-dark-mention");
  
  // arrows move, Enter inserts; a directory keeps the popup open (drill-down)
  const before = (await menu()).sel;
  await key("ArrowDown");
  check((await menu()).sel !== before, "ArrowDown moves the selection");
  await key("ArrowUp");
  await clear(); await type("@src");
  m = await menu();
  const dirIdx = m.rows.findIndex((r) => /^src\/?$|src\/$/.test(r.replace(/\s/g, "")) || r.startsWith("src/"));
  check(m.rows.some((r) => r.trim() === "src/"), `@src lists the src/ folder (${m.rows.slice(0, 4).join(" | ")})`);
  for (let i = 0; i < m.rows.length; i++) { if ((await menu()).rows[(await menu()).sel].trim() === "src/") break; await key("ArrowDown"); }
  await key("Enter");
  check((await val()) === "@src/", `Enter on a folder inserts it without a space (${JSON.stringify(await val())})`);
  await sleep(250);
  m = await menu();
  check(m?.kind === "mention" && m.rows.length > 0 && m.rows.some((r) => /components|lib|signup/.test(r)), "popup stays open and lists the folder contents");
  await type("components/Comp");
  m = await menu();
  check(m?.rows.some((r) => /Composer\.tsx/.test(r)), "drill-down narrows to Composer.tsx");
  await key("Tab");
  check((await val()).startsWith("@src/components/Composer.tsx "), `Tab accepts the file with a trailing space (${JSON.stringify(await val())})`);
  check((await menu()) === null, "popup closes after a file is accepted");
  check(await run(`document.querySelectorAll('.mention-chips .mchip').length===1`), "a chip mirrors the completed @ token");
  await run(`document.querySelector('.mention-chips .mchip-x').click()`); await sleep(150);
  check((await val()) === "", "removing the chip deletes the token from the text");

  // Esc dismisses, focus stays, same trigger does not reopen
  await focus(); await type("@do");
  check((await menu())?.kind === "mention", "@do opens the popup");
  await key("Escape");
  check((await menu()) === null, "Esc dismisses the popup");
  a = await aria(); check(a.focused && (await val()) === "@do", "focus and text unchanged after Esc");
  await type("c"); check((await menu()) === null, "typing more of a dismissed token does not reopen it");
  await clear();

  // mid-word and e-mail never trigger
  await type("mail me user@exa");
  check((await menu()) === null, "an e-mail address does not open the popup");
  await clear();
  await type("`@sr"); check((await menu()) === null, "@ inside backticks does not open the popup"); await clear();
  await type("@zzzzqq"); m = await menu(); check(m?.empty === true, "no results shows the empty state"); await clear();

  // 2. / popup
  await type("/");
  m = await menu();
  check(m?.kind === "slash" && m.rows.length >= 6, `/ opens the command popup (${m?.rows.length} rows)`);
  check((m?.heads ?? []).some((h) => /Built-in/.test(h)) && (m?.heads ?? []).some((h) => /frontend/.test(h)), `groups: ${m?.heads?.join(", ")}`);
  check(await run(`!!document.querySelector('.mm .mm-badge')`), "rows carry a source badge");
  await shot("1200-dark-slash");
  await type("rev");
  m = await menu(); check(m?.rows.some((r) => /review/.test(r)), "typing filters the commands");
  await key("Tab");
  check((await val()) === "/review ", `Tab inserts "/name " (${JSON.stringify(await val())})`);
  await sleep(150);
  check(await run(`/<file>/.test(document.querySelector('.ta-ghost')?.textContent||'')`), "argument-hint ghost text is shown after the command");
  await clear();
  await type("hello /re"); check((await menu()) === null, "/ not at the start does not open the popup"); await clear();

  // built-in commands: no model message, notice instead; retired commands stay local
  await type("/mode plan"); await key("Enter"); await sleep(400);
  check(await run(`![...document.querySelectorAll('.msg.user')].some(e=>/\\/mode/.test(e.textContent))`), "/mode plan is not shown as a user message");
  check(await run(`[...document.querySelectorAll('.notice')].some(e=>/Mode: plan/.test(e.textContent))`), "/mode plan shows a system notice");
  for (const command of ["/undo", "/checkpoints"]) {
    await type(command);
    check(!(await menu())?.rows.some(row => row.trim().startsWith(command)), command + " is not suggested");
    await key("Enter"); await sleep(400);
    check(await run(`!document.querySelector('[role=alertdialog]') && ![...document.querySelectorAll('.msg.user')].some(e=>e.textContent.trim()===${JSON.stringify(command)}) && [...document.querySelectorAll('.notice')].some(e=>e.textContent.includes('Agent file Undo is no longer available'))`), command + " stays local without restore dialog");
  }

  await type("/undo");
  await run(`document.querySelector('[aria-label="Run as task"]').click()`); await sleep(200);
  check(await val() === "" && await run(`!document.querySelector('[role=alertdialog]') && [...document.querySelectorAll('.notice')].filter(e=>e.textContent.includes('Agent file Undo is no longer available')).length===3`), "Run as task retires /undo locally");

  // 3. send with mentions: chips while composing and after sending
  await focus();
  await send("Input.insertText", { text: "check @src/signup.ts and @.env and @nope.txt please" }); await sleep(300);
  check(await run(`document.querySelectorAll('.mention-chips .mchip').length===3`), "compose chip row mirrors 3 mentions");
  await shot("1200-dark-compose-chips");
  await key("Enter"); await sleep(4500);
  const sent = JSON.parse(await run(`JSON.stringify({chips:document.querySelectorAll('.msg-mentions .mchip').length,bad:document.querySelectorAll('.msg-mentions .mchip.bad').length,notices:[...document.querySelectorAll('.notice')].map(n=>n.textContent)})`));
  check(sent.chips === 3 && sent.bad === 2, `user bubble shows 3 chips, 2 flagged (${JSON.stringify(sent)})`);
  check(sent.notices.some((n) => /not attached|not found/.test(n)), "warning notices are rendered");
  await send("Input.insertText", { text: "see @data/customers.csv and @docs/roadmap.md now" }); await key("Enter"); await sleep(5000);
  await shot("1200-dark-sent");

  // history
  await focus(); await key("ArrowUp");
  check((await val()).startsWith("see @data/customers.csv"), `Up in an empty box recalls the previous message (${JSON.stringify((await val()).slice(0, 30))})`);
  await key("ArrowUp");
  check((await val()).startsWith("check @src/signup.ts"), "Up again goes further back");
  await key("ArrowDown"); await key("ArrowDown");
  check((await val()) === "", "Down returns to the empty draft");

  // 4. pictures: paste (synthetic ClipboardEvent), drop, limits, send, thumbnails, preview, Save to folder
  await run(`window.__mk = async (w, h, type = 'image/png', name = 'image.png') => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d'); const g = x.createLinearGradient(0, 0, w, h); g.addColorStop(0, '#3b82f6'); g.addColorStop(1, '#ec4899'); x.fillStyle = g; x.fillRect(0, 0, w, h); for (let i = 0; i < 3000; i++) { x.fillStyle = 'rgb(' + (i * 7 % 255) + ',' + (i * 13 % 255) + ',' + (i * 29 % 255) + ')'; x.fillRect((i * 97) % w, (i * 57) % h, 28, 28); } const b = await new Promise((r) => c.toBlob(r, type, 0.95)); return new File([b], name, { type }); };
    window.__dt = (files, text) => { const dt = new DataTransfer(); for (const f of files) dt.items.add(f); if (text) dt.setData('text/plain', text); return dt; };
    window.__paste = (files, text) => { const ta = document.querySelector('.composer textarea'); ta.focus(); const ev = new ClipboardEvent('paste', { clipboardData: window.__dt(files, text), bubbles: true, cancelable: true }); ta.dispatchEvent(ev); return ev.defaultPrevented; };
    window.__chips = () => [...document.querySelectorAll('.composer-wrap .img-chip')].map((c) => ({ ok: c.dataset.image === 'ok', text: c.innerText.split(String.fromCharCode(10)).join(' | ') })); 0`);
  await clear(); await focus();
  check(await run(`window.__paste([], 'plain pasted text') === false`), "pasting text is left to the browser (not prevented)");
  check(await run(`window.__paste([new File(['x'], 'sheet.png', { type: 'image/png' })], 'A1\\tB1') === false`), "a clipboard with text AND a picture pastes the text");
  check(await run(`(async () => { const p = window.__paste([await window.__mk(900, 600)]); await new Promise((r) => setTimeout(r, 900)); return p && window.__chips().length === 1 && window.__chips()[0].ok })()`), "Ctrl+V of a picture adds one thumbnail chip (paste prevented)");
  check(await run(`/pasted-image-\\d+\\.png/.test(window.__chips()[0].text) && !!document.querySelector('.composer-wrap .img-chip img')?.src.startsWith('blob:')`), "the chip shows a preview and a name for the nameless clipboard image");
  await shot("1200-dark-image-chip");
  // paste of a picture while the @ popup is open does not break the popup
  await focus(); await type("@sr");
  check((await menu())?.kind === "mention", "@sr opens the mention popup before the paste");
  check(await run(`(async () => { const p = window.__paste([await window.__mk(300, 200, 'image/jpeg')]); await new Promise((r) => setTimeout(r, 700)); return p && window.__chips().length === 2 })()`), "a picture pasted while the @ popup is open still attaches");
  m = await menu();
  check(m?.kind === "mention" && m.rows.length > 0 && (await val()) === "@sr", `the @ popup stays open and the text is intact (${JSON.stringify(await val())})`);
  await key("Escape"); await clear();
  // big pictures are downscaled before base64
  check(await run(`(async () => { window.__paste([await window.__mk(3400, 2200)]); await new Promise((r) => setTimeout(r, 1800)); return window.__chips().some((c) => /scaled down from 3400x2200/.test(c.text)) })()`), "a 3400x2200 picture is downscaled in the renderer (chip says so)");
  // drop of OS files: an unsupported file gets an error chip, a 4-image limit applies
  check(await run(`(() => { const dt = window.__dt([new File(['hello'], 'notes.txt', { type: 'text/plain' })]); const c = document.querySelector('.composer'); const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }); c.dispatchEvent(ev); return ev.defaultPrevented })()`), "dropping a file on the message box is handled");
  await sleep(400);
  let chips = JSON.parse(await run(`JSON.stringify(window.__chips())`));
  check(chips.some((c) => !c.ok && /not a supported image/.test(c.text)), `an unsupported dropped file shows an error chip (${chips.filter((c) => !c.ok).map((c) => c.text).join(" ; ")})`);
  check(await run(`(async () => { window.__paste([await window.__mk(150, 100, 'image/png', 'p4.png')]); await new Promise((r) => setTimeout(r, 600)); return window.__chips().filter((c) => c.ok).length === 4 })()`), "four pictures fit");
  check(await run(`(async () => { window.__paste([await window.__mk(120, 90, 'image/png', 'p5.png')]); await new Promise((r) => setTimeout(r, 600)); return window.__chips().some((c) => !c.ok && /up to 4 images/.test(c.text)) })()`), "a fifth picture is refused with the 4-image limit");
  await shot("1200-dark-image-errors");
  await run(`document.querySelectorAll('.composer-wrap .img-chip.bad .img-x').forEach((b) => b.click())`); await sleep(200);
  chips = JSON.parse(await run(`JSON.stringify(window.__chips())`));
  check(chips.length === 4 && chips.every((c) => c.ok), `the x button removes error chips (${chips.length} good pictures left)`);
  check(await run(`document.querySelector('.composer-wrap .img-chip .img-x').getAttribute('aria-label').startsWith('Remove ')`), "remove buttons are labelled");
  // send: user bubble thumbnails (lazy, from the stored copy), preview dialog, Save to folder -> @mention
  await focus(); await send("Input.insertText", { text: "what do these show?" }); await sleep(150);
  check(fitsPrimary(await primary()), "primary row lays out Attach, prompt, Voice and Send");
  await run(`document.querySelector('.composer-primary [aria-label="Attach a file or image"]').focus()`);
  await key("Tab");
  check(await activeLabel() === "Write a message", "Tab from Attach focuses the prompt");
  await key("Tab");
  check(await activeLabel() === "Start voice", "Tab from the prompt focuses Voice");
  await key("Tab");
  check(await activeLabel() === "Send message", "Tab from Voice focuses Send");
  const sendSlot = (await primary()).submit;
  await run(`window.__submitBefore = document.activeElement`);
  await key("Enter");
  check(await activeLabel() === "Stop generating" && await run(`document.activeElement === window.__submitBefore`),
    "focused Send becomes Stop in the same button without moving keyboard focus");
  const stopSlot = (await primary()).submit;
  check(sendSlot.left === stopSlot.left && sendSlot.width === stopSlot.width, "Send and Stop use the same horizontal slot");
  await sleep(2500);
  check(await run(`document.querySelectorAll('.composer-wrap .img-chip').length === 0`), "the tray is cleared after sending");
  check(await run(`document.querySelectorAll('.msg.user .sent-img').length === 4`), "the user bubble shows 4 thumbnails");
  check(await run(`[...document.querySelectorAll('.msg.user .sent-img img')].every((i) => i.naturalWidth > 0)`), "thumbnails load");
  await run(`document.querySelector('.msg.user .sent-img-open').click()`); await sleep(500);
  const dlg = JSON.parse(await run(`JSON.stringify((() => { const s = document.querySelector('.ui-scrim'), g = document.querySelector('.img-dlg'); if (!s || !g) return null; const r = g.getBoundingClientRect(); return { body: s.parentElement.tagName, cx: Math.round(r.left + r.width / 2 - innerWidth / 2), cy: Math.round(r.top + r.height / 2 - innerHeight / 2), img: g.querySelector('img')?.naturalWidth > 0 } })())`));
  check(dlg && dlg.body === "BODY" && Math.abs(dlg.cx) <= 2 && Math.abs(dlg.cy) <= 2 && dlg.img, `clicking a thumbnail opens a centred preview dialog (${JSON.stringify(dlg)})`);
  await shot("1200-dark-image-preview");
  await key("Escape"); await sleep(250);
  check(await run(`!document.querySelector('.img-dlg')`), "Esc closes the preview");
  await run(`document.querySelector('.msg.user .sent-img-save').click()`); await sleep(700);
  check(await run(`/Saved .* in the working folder/.test(document.querySelector('.ui-toasts')?.innerText || '')`), "Save to folder confirms with a toast");
  await run(`[...document.querySelectorAll('.ui-toasts button')].find((b) => /Insert @/.test(b.textContent)).click()`); await sleep(300);
  check(/^@[\w.-]+\.(png|jpg)/.test(await val()), `the toast action inserts the @mention into the message box (${JSON.stringify(await val())})`);
  await clear();
  await shot("1200-dark-image-sent");

  // 5. Tasks: per-task mode selector, default = current mode, confirm for Allow all, mode chips, pictures
  await run(`document.querySelector('.ab-item[data-activity=tasks]').click()`); await sleep(900);
  const tm = () => run(`JSON.stringify({ pill: document.querySelector('.task-composer .mode-pill')?.dataset.mode, note: document.querySelector('.tc-mode-note')?.textContent, global: document.querySelector('.status-bar .sb-mode')?.textContent })`).then(JSON.parse);
  let t = await tm();
  check(t.pill === "plan" && /^Plan for this task: /.test(t.note), `the new-task box defaults to the current global mode (${t.pill}); helper text names that mode`);
  await run(`document.querySelector('.task-composer .mode-pill').click()`); await sleep(300);
  check(await run(`document.querySelectorAll('.ui-popover [role=menuitemradio]').length === 4`), "the mode menu lists Manual, Auto-edit, Plan and Allow all");
  await shot("1200-dark-task-mode-menu");
  await run(`document.querySelector('.ui-popover [data-mode="auto-edit"]').click()`); await sleep(250);
  t = await tm();
  check(t.pill === "auto-edit" && /^Auto-edit for this task: Edits are approved automatically/.test(t.note) && !/your current mode/.test(t.note), `picking Auto-edit changes the helper text to that task mode (${t.note.slice(0, 40)})`);
  check(/Plan/.test(t.global), `the global mode is unchanged (${t.global.trim()})`);
  await run(`document.querySelector('.task-composer .mode-pill').click()`); await sleep(250);
  await run(`document.querySelector('.ui-popover [data-mode="allow-all"]').click()`); await sleep(250);
  check(await run(`!!document.querySelector('.ui-popover .mode-confirm')`), "Allow all asks for a confirmation first");
  await run(`[...document.querySelectorAll('.ui-popover .mode-confirm button')].find((b) => /Cancel/.test(b.textContent)).click()`); await sleep(250);
  t = await tm();
  check(await run(`!!document.querySelector('.ui-popover [role=menuitemradio]')`), "cancelling goes back to the mode list");
  await run(`document.querySelector('.ui-popover [data-mode="manual"]').click()`); await sleep(250); // close the menu with another pick, then re-pick
  await run(`document.querySelector('.task-composer .mode-pill').click()`); await sleep(250);
  await run(`document.querySelector('.ui-popover [data-mode="allow-all"]').click()`); await sleep(250);
  await run(`[...document.querySelectorAll('.ui-popover .mode-confirm button')].find((b) => /Turn on Allow all/.test(b.textContent)).click()`); await sleep(250);
  t = await tm();
  check(t.pill === "allow-all" && /^Allow all for this task: /.test(t.note), "confirming selects Allow all for this task");
  check(/Plan/.test(t.global), "the global mode still is not changed by a task");
  // a picture in the task box
  await run(`(async () => { const ta = document.querySelector('#task-prompt'); ta.focus(); const ev = new ClipboardEvent('paste', { clipboardData: window.__dt([await window.__mk(640, 400)]), bubbles: true, cancelable: true }); ta.dispatchEvent(ev); })()`); await sleep(900);
  check(await run(`document.querySelectorAll('.task-composer .img-chip').length === 1`), "pasting a picture into the task box adds a thumbnail");
  await run(`document.querySelector('#task-prompt').focus()`); await send("Input.insertText", { text: "Describe the attached picture" }); await sleep(150);
  await run(`document.querySelector('.task-composer .btn.primary').click()`); await sleep(1200);
  const card = JSON.parse(await run(`JSON.stringify((() => { const c = document.querySelector('.task-card'); return { mode: c?.querySelector('.mode-pill')?.dataset.mode, side: [...document.querySelectorAll('.sb-view .mode-chip')].map((e) => e.dataset.mode) } })())`));
  check(card.mode === "allow-all", `the new task card shows its own mode (${card.mode})`);
  check(card.side.includes("allow-all"), `the Tasks side bar row shows the mode chip (${card.side.join(",")})`);
  check(await run(`document.querySelectorAll('.task-composer .img-chip').length === 0 && /Manual|Plan/.test(document.querySelector('.tc-mode .mode-pill').textContent)`), "the new-task box resets to the default mode after starting");
  await run(`document.querySelector('.task-card .mode-pill').click()`); await sleep(250);
  await run(`document.querySelector('.ui-popover [data-mode="manual"]').click()`); await sleep(500);
  check(await run(`document.querySelector('.task-card .mode-pill').dataset.mode === 'manual'`), "a running task's mode can be changed from its card");
  await shot("1200-dark-task-modes");
  await run(`document.querySelector('.ab-item[data-activity=chat]').click()`); await sleep(500);

  // 760px wide
  await send("Emulation.setDeviceMetricsOverride", { width: 760, height: 800, deviceScaleFactor: 1, mobile: false }); await sleep(500);
  await focus(); await type("@co");
  m = await menu();
  check(m && m.rect.left >= 0 && m.rect.right <= 760 && m.rect.top >= 0, "popup fits a 760px viewport");
  await shot("760-dark-mention");
  await key("Escape"); await clear();
  check(await run(`document.documentElement.scrollWidth <= window.innerWidth + 1`), "no horizontal page overflow at 760px");

  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false }); await sleep(450);
  check(fitsPrimary(await primary()), "a narrow viewport keeps primary controls visible around an editable prompt");
  check(await run(`document.querySelector('.composer').scrollWidth <= document.querySelector('.composer').clientWidth + 1`),
    "composer (including wrapping utility controls) does not overflow at 360px");

  // light theme: same scenes after a reload with the theme stored (the app reads coatcard.theme at start)
  for (const [w, tag] of [[1200, "1200"], [760, "760"]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: 800, deviceScaleFactor: 1, mobile: false });
    await run(`localStorage.setItem('coatcard.theme','coatcard-light')`);
    await send("Page.navigate", { url: `${base}/?mock=1` }); await sleep(3500);
    await focus(); await send("Input.insertText", { text: "check @src/signup.ts and @.env and @nope.txt please" }); await sleep(300);
    await shot(`${tag}-light-compose-chips`);
    await key("Enter"); await sleep(4500);
    await shot(`${tag}-light-sent`);
    await focus(); await type("@co"); await shot(`${tag}-light-mention`); await clear(); await type("/"); await shot(`${tag}-light-slash`);
    check((await run(`getComputedStyle(document.body).backgroundColor`)) !== "rgb(11, 12, 20)" , `${tag} light theme is applied`);
    await key("Escape"); await clear();
  }
  // Mock voice: no microphone or hosted audio. Exercise the actual Composer and app motion preference.
  const voice = () => run(`(() => {
    const c = document.querySelector('.composer-wrap'), status = c.querySelector('[data-voice-state]'), button = c.querySelector('.wave');
    return { state: status.dataset.voiceState, label: status.textContent, role: status.getAttribute('role'),
      pressed: button.getAttribute('aria-pressed'), linked: button.getAttribute('aria-describedby') === status.id,
      meter: button.querySelectorAll('[data-vfx=bar]').length };
  })()`);
  const setMotion = (value) => run(`import('/src/lib/motion.ts').then(m => m.setMotionPref(${JSON.stringify(value)}, false))`);
  const voiceButton = () => run(`document.querySelector('.composer .wave').click()`);
  await setMotion("full"); await sleep(100);
  const off = await voice();
  check(off.state === "off" && off.role === "status" && off.linked && off.pressed === "false" && off.meter === 0,
    "voice off is announced and the toggle is linked to its static status");
  await voiceButton(); await sleep(420);
  const listening = await voice();
  check(listening.state === "listening" && listening.pressed === "true" && listening.meter === 7,
    "connected open mic gate shows Listening with the Full motion meter (mock)");
  await setMotion("reduced"); await sleep(100);
  check((await voice()).state === "listening" && (await voice()).meter === 0, "Reduced motion keeps text but removes the meter");
  await setMotion("off"); await sleep(100);
  check((await voice()).state === "listening" && (await voice()).meter === 0, "Motion Off keeps text but removes the meter");
  await setMotion("full"); await sleep(100);
  check((await voice()).meter === 7, "returning to Full motion restores the active meter");
  await run(`document.querySelector('.composer .mute').click()`); await sleep(100);
  check((await voice()).state === "muted" && (await voice()).meter === 0, "muting removes microphone activity without stopping voice");
  await voiceButton(); await sleep(150);
  check((await voice()).state === "off" && (await voice()).meter === 0, "stopping voice returns to the static Off state");

  await run(`localStorage.removeItem('coatcard.theme')`);

  check(consoleErrors.length === 0, `no console errors${consoleErrors.length ? ": " + consoleErrors.slice(0, 3).join(" ; ") : ""}`);
} finally { try { ws?.close(); } catch { /* ignore */ } proc.kill(); }
console.log(`screenshots: ${shots}`);
if (failures.length) { console.error(`\n${failures.length} composer check(s) failed`); process.exit(1); }
console.log("\nAll composer checks passed");
