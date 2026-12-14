import type { Handler, Transport } from "../transport.js";
import { RpcError } from "../transport.js";
import { DEMO_MARKDOWN } from "./demoMarkdown.js";
import { DEMO_MATH } from "./demoMath.js";
import { renderMockEmail, sampleEmail, type EmailStyle, type MockEmailState } from "./emailSamples.js";
import { mergePatch } from "../lib/emailRevise.js";
import { createAgentDemo, createExtensionsMock, runAgentDemo } from "./extensionsMock.js";
import { createMentionsMock } from "./mentionsMock.js";
import { createMockSecrets } from "./secretsMock.js";
import { isMode } from "../lib/modes.js";

/** In-memory backend for UI development (?mock=1). Mirrors the planned sidecar contract. */
export function createMockTransport(): Transport {
  // Visual QA selects one fixture on a fresh ?mock=1 document.
  const qaScene = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("qaScene");
  const pendingList = qaScene === "tasks-loading" ? "tasks.list" : qaScene === "activity-loading" ? "activity.list" : null;
  const handlers = new Set<Handler>();
  const emit = (ev: string, data: unknown) => handlers.forEach((h) => h(ev, data));
  const later = (ms: number, fn: () => void) => setTimeout(fn, ms);
  const now = Date.now();
  let cwd = "C:\\Projects\\VideoAi";
  const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
  const sessions: { id: string; title: string; updatedAt: number; messages: { role: "user" | "model"; text: string; via?: "voice"; images?: { id: string; name: string; mime: string; bytes: number }[] }[] }[] = [
    { id: "s1", title: "Plan the launch deck", updatedAt: now - 3600e3, messages: [
      { role: "user", text: "Outline a launch deck" },
      { role: "model", text: "Here is a **draft outline**:\n\n1. Problem\n2. Solution\n3. Demo\n\nWant me to build it as a `pptx`?" }] },
    { id: "s2", title: "Research competitors", updatedAt: now - 86400e3 * 2, messages: [] },
  ];
  let current = "";
  let voiceRun = 0;
  let indexingFolder: string | undefined;
  const indexStatus = () => ({
    cwd,
    ...(indexingFolder === cwd
      ? { state: "indexing", message: "Scanning workspace files…" }
      : { state: "idle", mode: "lexical", files: 3, chunks: 7, embedded: 0 }),
  });
  let memory = "# Project instructions\n\nPrefer concise answers. Output files go in `out/`.\n";
  const tasks: any[] = [
    { id: "t1", title: "Summarise Q3 report", status: "done", startedAt: now - 7200e3, finishedAt: now - 7100e3, todos: [{ content: "Read report", status: "completed" }, { content: "Write summary", status: "completed" }], result: "Summary saved to **summary.md**." },
  ];
  const activity: any[] = [
    { ts: now - 600e3, kind: "tool", title: "fs.read README.md", status: "done" },
    { ts: now - 300e3, kind: "task", title: "Summarise Q3 report", status: "done" },
  ];
  if (qaScene === "activity-empty") activity.length = 0;
  if (qaScene === "activity-many") {
    const events = [
      { kind: "task", title: "Summarise the weekly report", status: "done" },
      { kind: "tool", title: "fs.read notes/meeting.md", status: "done" },
      { kind: "voice", title: "Voice session", status: "ended" },
      { kind: "error", title: "Could not open reports/weekly.csv", status: "failed" },
    ];
    activity.splice(0, activity.length, ...Array.from({ length: 40 }, (_, i) => ({
      ...events[i % events.length], ts: now - (i + 1) * 3600e3,
    })));
  }
  const act = (item: any) => { activity.unshift(item); emit("activity", { item }); };

  /** Pending question id -> resolver; filled by askMe(), settled by "question.reply" / "chat.abort". */
  const asking = new Map<string, (a: any) => void>();
  const ask = (q: Record<string, unknown>) => new Promise<any>((resolve) => { asking.set(String(q.id), resolve); emit("question.request", q); });
  const nap = (ms: number) => new Promise<void>((r) => later(ms, r));

  /** Scripted "ask me" turn: single-select, then free-text only, then multi-select + free text, then a summary. */
  const askMe = async () => {
    const turnId = "turn" + Date.now();
    const t0 = Date.now();
    const step = (o: Record<string, unknown>) => emit("step", { turnId, ...o });
    emit("turn.start", { turnId, startedAt: t0 });
    step({ id: "s1", kind: "thinking", title: "Thinking", detail: "I am not sure what format you want. I should ask.", status: "done", startedAt: t0, endedAt: t0 + 400 });
    await nap(500);
    const run = async (n: number, q: Record<string, unknown>) => {
      const id = "ask" + n + "-" + t0;
      step({ id: "a" + n, kind: "tool", tool: "ask_user", title: "ask_user", status: "running", startedAt: Date.now() });
      const a = await ask({ id, turnId, ...q });
      step({ id: "a" + n, kind: "tool", tool: "ask_user", title: "ask_user", status: "done", startedAt: t0, endedAt: Date.now() });
      return a;
    };
    const a1 = await run(1, { header: "Format", question: "Which format should the report use?", allowFreeText: false, options: [
      { label: "Slide deck", description: "A PowerPoint file with one slide per section.", value: "pptx" },
      { label: "Word document", description: "A long-form document with headings and tables.", value: "docx" },
      { label: "One-page PDF", description: "A compact summary you can share quickly.", value: "pdf" }] });
    if (a1?.aborted) return;
    const a2 = await run(2, { header: "Audience", question: "Who is going to read it?", allowFreeText: true, placeholder: "For example: the leadership team", options: [] });
    if (a2?.aborted) return;
    const a3 = await run(3, { header: "Sections", question: "Which sections should I include?", multiSelect: true, allowFreeText: true, placeholder: "Or type your own answer…", options: [
      { label: "Summary", description: "Key findings in five lines." },
      { label: "Charts", description: "Revenue and growth visuals." },
      { label: "Risks", description: "What could go wrong, ranked." }] });
    if (a3?.aborted) return;
    const fmt = a1?.cancelled ? "no preference" : (a1?.selected ?? []).join(", ");
    const who = a2?.cancelled ? "an unspecified audience" : a2?.text ?? "an unspecified audience";
    const sec = a3?.cancelled ? "no sections" : [...(a3?.selected ?? []), a3?.text].filter(Boolean).join(", ");
    const out = `Thanks. Here is what I will do:

- **Format:** ${fmt}
- **Audience:** ${who}
- **Sections:** ${sec}

Shall I start?`;
    emit("text", { turnId, text: out });
    emit("turn.end", { turnId, endedAt: Date.now(), steps: 4, turns: 1, outputTokens: 80, tokensPerSec: 3.2 });
    emit("chat.done", {});
  };

  /** Pending permission id -> resolver; settled by "permission.reply" / "chat.abort". */
  const approving = new Map<string, (decision: string) => void>();
  /** Open email approvals: remembered design + revision note, and feedback for a pending "revise". */
  const emails = new Map<string, MockEmailState>();
  const feedbacks = new Map<string, string>();

  /** Scripted "email me" turn: style question, gmail_preview step, gmail_send approval with a rendered preview, reply. */
  const emailMe = async () => {
    const turnId = "turn" + Date.now();
    const t0 = Date.now();
    const step = (o: Record<string, unknown>) => emit("step", { turnId, ...o });
    emit("turn.start", { turnId, startedAt: t0 });
    step({ id: "e1", kind: "tool", tool: "ask_user", title: "ask_user", status: "running", startedAt: t0 });
    const a = await ask({ id: "askemail-" + t0, turnId, header: "Style", question: "How should the email look?", allowFreeText: false, options: [
      { label: "Professional (Recommended)", description: "Clean, simple layout that works in every mail client.", value: "professional" },
      { label: "Custom page", description: "Designed email with a hero, button, cards and footer.", value: "custom" },
      { label: "Plain text", description: "No formatting at all.", value: "plain" }] });
    if (a?.aborted) return;
    step({ id: "e1", kind: "tool", tool: "ask_user", title: "ask_user", status: "done", startedAt: t0, endedAt: Date.now() });
    const style = ((a?.cancelled ? "professional" : (a?.selected ?? [])[0]) ?? "professional") as EmailStyle;
    const email = sampleEmail(style);
    const t1 = Date.now();
    step({ id: "e2", kind: "tool", tool: "gmail_preview", title: "gmail_preview", detail: email.subject, status: "running", startedAt: t1 });
    await nap(900);
    step({ id: "e2", kind: "tool", tool: "gmail_preview", title: "gmail_preview", detail: email.subject, status: "done", startedAt: t1, endedAt: Date.now() });
    let st: MockEmailState = { base: email, format: style };
    let tries = 0;
    let decision = "";
    let t2 = Date.now(), id = "";
    for (;;) {
      id = `perm-email-${t0}-${tries}`;
      t2 = Date.now();
      step({ id: "e3-" + tries, kind: "tool", tool: "gmail_send", title: "gmail_send", detail: st.base.subject, status: "running", startedAt: t2 });
      const cur = st;
      emails.set(id, cur);
      decision = await new Promise<string>((resolve) => {
        approving.set(id, resolve);
        emit("permission.request", { id, tool: "gmail_send", risk: "external", args: { to: email.to, subject: renderMockEmail(cur).subject, format: cur.format }, preview: renderMockEmail(cur), editable: ["format", "theme", "accent"] });
      });
      if (decision === "aborted") { emails.delete(id); return; }
      if (decision !== "revise") break;
      const fb = feedbacks.get(id) ?? "";
      feedbacks.delete(id);
      step({ id: "e3-" + tries, kind: "tool", tool: "gmail_send", title: "gmail_send", detail: st.base.subject, status: "denied", startedAt: t2, endedAt: Date.now() });
      const tr = Date.now();
      step({ id: "r" + tries, kind: "thinking", title: "Revising the email", detail: fb, status: "running", startedAt: tr });
      await nap(1400);
      step({ id: "r" + tries, kind: "thinking", title: "Revising the email", detail: fb, status: "done", startedAt: tr, endedAt: Date.now() });
      st = { ...(emails.get(id) ?? st), revision: fb };
      emails.delete(id);
      tries++;
    }
    const final = renderMockEmail(emails.get(id) ?? st);
    emails.delete(id);
    const sent = decision.startsWith("allow");
    step({ id: "e3-" + tries, kind: "tool", tool: "gmail_send", title: "gmail_send", detail: final.subject, status: sent ? "done" : "denied", startedAt: t2, endedAt: Date.now() });
    const out = sent ? `Done. I sent **${final.subject}** to ${email.to}.` : "Okay, I did not send it. Tell me what to change and I will prepare a new version.";
    emit("text", { turnId, text: out });
    emit("turn.end", { turnId, endedAt: Date.now(), steps: 3, turns: 1, outputTokens: 60, tokensPerSec: 3.1 });
    emit("chat.done", {});
  };

  /* ---- Permission modes, plan approval, terminal output, jobs, checkpoints ---- */
  let mode = "manual";
  const setMode = (m: string, reason = "user") => { mode = m; emit("mode", { mode, reason }); };
  const checkpoints: { id: string; createdAt: number; label: string; files: number; paths: string[]; skipped: unknown[]; bytes: number }[] = [
    { id: "cp-old", createdAt: now - 5400e3, label: "Add a README section", files: 1, paths: ["README.md"], skipped: [], bytes: 2210 },
  ];
  const addCheckpoint = (label: string, paths: string[]) => { checkpoints.unshift({ id: "cp" + Date.now(), createdAt: Date.now(), label, files: paths.length, paths, skipped: [], bytes: 1500 * paths.length }); };
  const approvedBy = () => (mode === "auto-edit" ? "mode:auto-edit" : mode === "allow-all" ? "mode:allow-all" : "user");

  const planning = new Map<string, (r: { decision: string; feedback?: string }) => void>();
  const askPlan = (id: string, turnId: string, plan: string) => new Promise<{ decision: string; feedback?: string }>((resolve) => { planning.set(id, resolve); emit("plan.request", { id, turnId, plan }); });
  const PLAN_V1 = `## Plan: add input validation to the signup form

1. **Read** \`src/signup.ts\` and the existing tests to see how errors are shown.
2. **Edit** \`src/signup.ts\`: validate the email and password length before submit.
3. **Add** tests in \`src/signup.test.ts\` for the empty, short and valid cases.
4. **Run** \`npm test\` and fix anything that fails.

> Risk: low. Only two files change; nothing is deleted.`;

  /** Streams `lines` into a bash step as tool.output events, then closes the step. */
  const streamBash = async (turnId: string, stepId: string, command: string, lines: string[], by: string | undefined, opts: { err?: boolean; /** close the step as failed */ fail?: boolean } = {}) => {
    const t0 = Date.now();
    emit("step", { turnId, id: stepId, kind: "tool", tool: "bash", title: "bash", detail: command, status: "running", startedAt: t0, approvedBy: by });
    for (const [i, l] of lines.entries()) {
      await nap(260);
      emit("tool.output", { turnId, id: stepId, stream: opts.err && i === lines.length - 1 ? "stderr" : "stdout", text: l + "\n" });
    }
    emit("step", { turnId, id: stepId, kind: "tool", tool: "bash", title: "bash", detail: command, status: opts.fail ? "error" : "done", startedAt: t0, endedAt: Date.now(), approvedBy: by });
  };
  /** "progress" demo: a 4-item checklist that updates step by step (spinner moves, counter 0/4 -> 4/4). */
  const progressMe = async () => {
    const turnId = "turn" + Date.now();
    const items = ["Read the brief", "Draft the scenarios", "Write the files", "Review and summarise"];
    const list = (n: number) => ({ todos: items.map((content, i) => ({ content, status: i < n ? "completed" : i === n ? "in_progress" : "pending" })) });
    emit("turn.start", { turnId, startedAt: Date.now() });
    for (let n = 0; n <= items.length; n++) {
      emit("todos", list(n));
      await new Promise((r) => setTimeout(r, 900));
    }
    emit("text", { turnId, text: "All steps done." });
    emit("turn.end", { turnId, endedAt: Date.now(), steps: 0, turns: 1, outputTokens: 10, tokensPerSec: 4.0 });
    emit("chat.done", {});
  };

  const planMe = async () => {
    const turnId = "turn" + Date.now();
    const t0 = Date.now();
    const step = (o: Record<string, unknown>) => emit("step", { turnId, ...o });
    emit("turn.start", { turnId, startedAt: t0 });
    step({ id: "p1", kind: "thinking", title: "Thinking", detail: "Let me look at the signup code before proposing anything.", status: "done", startedAt: t0, endedAt: t0 + 500 });
    step({ id: "p2", kind: "tool", tool: "read_file", title: "read_file", detail: "src/signup.ts", status: "done", startedAt: t0 + 500, endedAt: t0 + 900 });
    await nap(900);
    if (mode !== "plan") setMode("plan", "user");
    let plan = PLAN_V1, n = 0, outcome = "";
    for (;;) {
      const id = `plan-${t0}-${n++}`;
      step({ id: "x" + n, kind: "tool", tool: "exit_plan_mode", title: "exit_plan_mode", status: "running", startedAt: Date.now() });
      const r = await askPlan(id, turnId, plan);
      step({ id: "x" + n, kind: "tool", tool: "exit_plan_mode", title: "exit_plan_mode", status: r.decision === "aborted" ? "error" : "done", startedAt: t0, endedAt: Date.now() });
      if (r.decision === "aborted") return;
      outcome = r.decision;
      if (r.decision !== "revise") break;
      await nap(900);
      plan = PLAN_V1 + `\n\n**Revised per your feedback:** ${r.feedback ?? ""}`;
    }
    if (outcome === "reject") {
      emit("text", { turnId, text: "Understood. I dropped the plan and changed nothing." });
    } else {
      if (outcome === "approve-auto-edit") setMode("auto-edit", "plan-approved"); else setMode("manual", "plan-approved");
      await nap(400);
      step({ id: "e1", kind: "tool", tool: "edit_file", title: "edit_file", detail: "src/signup.ts", status: "done", startedAt: Date.now(), endedAt: Date.now() + 300, approvedBy: outcome === "approve-auto-edit" ? "mode:auto-edit" : "user" });
      addCheckpoint("Add input validation to the signup form", ["src/signup.ts", "src/signup.test.ts"]);
      await streamBash(turnId, "b1", "npm test", ["> signup@1.0.0 test", "> vitest run", "", " ✓ src/signup.test.ts (3 tests) 12ms", "", " Test Files  1 passed (1)", "      Tests  3 passed (3)"], outcome === "approve-auto-edit" ? "mode:auto-edit" : "user");
      emit("text", { turnId, text: "Done. I added validation and three tests, and `npm test` passes." });
    }
    emit("turn.end", { turnId, endedAt: Date.now(), steps: 5, turns: 2, outputTokens: 140, tokensPerSec: 3.8 });
    emit("chat.done", {});
  };

  const jobs: any[] = [];
  const startJob = (command: string) => {
    const job: any = { id: "j" + Date.now(), command, status: "running", startedAt: Date.now(), tail: "VITE v6 ready in 312 ms\n  Local: http://localhost:5173/\n" };
    jobs.unshift(job);
    emit("job", { job: { ...job } });
    const h = setInterval(() => {
      if (job.status !== "running") { clearInterval(h); return; }
      job.tail += `[${new Date().toLocaleTimeString()}] hmr update /src/App.tsx\n`;
      emit("job", { job: { ...job } });
    }, 3000);
    return job;
  };

  /** bash with a permission card (with prefix), streamed output, a background job and a checkpoint. */
  const bashMe = async (text: string) => {
    const turnId = "turn" + Date.now();
    const t0 = Date.now();
    const step = (o: Record<string, unknown>) => emit("step", { turnId, ...o });
    emit("turn.start", { turnId, startedAt: t0 });
    step({ id: "k1", kind: "thinking", title: "Thinking", detail: "I will check the diff, run the tests and start the dev server.", status: "done", startedAt: t0, endedAt: t0 + 400 });
    await nap(500);
    if (mode === "plan") {
      step({ id: "k2", kind: "tool", tool: "bash", title: "bash", detail: "Plan mode is active: only read-only tools are allowed. Finish exploring, then call exit_plan_mode with your plan.", status: "error", startedAt: Date.now(), endedAt: Date.now() + 50 });
      emit("text", { turnId, text: "I am in Plan mode, so I can only read. Ask me to plan this and I will propose steps for your approval." });
      emit("turn.end", { turnId, endedAt: Date.now(), steps: 2, turns: 1, outputTokens: 40, tokensPerSec: 3 });
      emit("chat.done", {});
      return;
    }
    let by: string | undefined = approvedBy();
    if (mode === "manual") {
      const id = "perm-bash-" + t0;
      step({ id: "k2", kind: "tool", tool: "bash", title: "bash", detail: "git diff --stat", status: "running", startedAt: Date.now() });
      const decision = await new Promise<string>((resolve) => { approving.set(id, resolve); emit("permission.request", { id, tool: "bash", risk: "exec", prefix: "git diff", args: { command: "git diff --stat" } }); });
      if (decision === "aborted") return;
      if (decision === "deny") {
        step({ id: "k2", kind: "tool", tool: "bash", title: "bash", detail: "git diff --stat", status: "denied", startedAt: t0, endedAt: Date.now() });
        emit("text", { turnId, text: "Okay, I did not run it." });
        emit("turn.end", { turnId, endedAt: Date.now(), steps: 2, turns: 1, outputTokens: 30, tokensPerSec: 3 });
        emit("chat.done", {});
        return;
      }
      by = decision === "allow-prefix" ? "rule" : "user";
      step({ id: "k2", kind: "tool", tool: "bash", title: "bash", detail: "git diff --stat", status: "done", startedAt: t0, endedAt: Date.now(), approvedBy: by });
    } else step({ id: "k2", kind: "tool", tool: "bash", title: "bash", detail: "git diff --stat", status: "done", startedAt: t0, endedAt: Date.now() + 200, approvedBy: by });
    await streamBash(turnId, "k3", "npm run build", ["> app@1.0.0 build", "> vite build", "vite v6.0.0 building for production...", "transforming (1) src/main.tsx", "transforming (84) src/App.tsx", "✓ 112 modules transformed.", "dist/index.html          0.46 kB", "dist/assets/index.js   212.30 kB │ gzip: 68.10 kB", "✓ built in 3.21s"], by);
    step({ id: "k4", kind: "tool", tool: "write_file", title: "write_file", detail: "notes/build-log.txt", status: "done", startedAt: Date.now(), endedAt: Date.now() + 200, approvedBy: by });
    addCheckpoint(text.slice(0, 60) || "Run the build", ["notes/build-log.txt"]);
    startJob("npm run dev");
    step({ id: "k5", kind: "tool", tool: "bash", title: "bash", detail: "npm run dev (background)", status: "done", startedAt: Date.now(), endedAt: Date.now() + 100, approvedBy: by });
    emit("text", { turnId, text: "The build passes. I started the dev server as a background job. Open **Jobs** to see its output or stop it." });
    emit("turn.end", { turnId, endedAt: Date.now(), steps: 6, turns: 1, outputTokens: 90, tokensPerSec: 3.5 });
    emit("chat.done", {});
  };

  const chat = (text: string) => {
    if (/bquotab/i.test(text)) {
      emit("error", { message: "Free quota used up: All AI models are busy or out of quota right now.", error: { kind: "models_quota", title: "AI quota used up", message: "Free quota is used up on all your API keys.", hint: "It resets daily; add another key to GEMINI_API_KEYS or try again in ~2 min.", retryAfterMs: 8_000, retryable: true, detail: "70 slots (5 keys x 14 models): 70 quota; retry in ~2 min" } });
      emit("chat.done", {});
      return;
    }
    if (/panels? demo/i.test(text)) { void panelsMe(); return; }
    if (/\bplan\b/i.test(text)) { void planMe(); return; }
    if (/\b(stream|terminal|build|tests?)\b/i.test(text) && !/demo markdown/i.test(text)) { void bashMe(text); return; }
    if (/progress/i.test(text) && !/demo markdown/i.test(text)) { void progressMe(); return; }
    if (/email me/i.test(text)) { void emailMe(); return; }
    if (/\buse the [a-z0-9-]+ agent\b/i.test(text)) { void runAgentDemo(emit, nap); return; }
    if (/create agent/i.test(text)) { void createAgentDemo(emit, (req) => new Promise<string>((resolve) => { approving.set(String(req.id), resolve); emit("permission.request", req); })); return; }
    if (/ask me/i.test(text)) { void askMe(); return; }
    const demo = /demo markdown/i.test(text);
    const math = !demo && /\b(math|formulas?)\b/i.test(text);
    const full = demo || /run|bash|list|file|deck|demo|work/i.test(text);
    const reply = `Sure. Here is what I found about **${text.slice(0, 40)}**:

- First point with \`inline code\`
- Second point with a [link](https://example.com)

\`\`\`ts
const answer = 42;
\`\`\`

Let me know if you want more detail.`;
    const out = demo ? DEMO_MARKDOWN : math ? DEMO_MATH : reply;
    const turnId = "turn" + Date.now();
    const t0 = Date.now();
    const step = (o: Record<string, unknown>) => emit("step", { turnId, ...o });
    let t = 200;
    later(0, () => emit("turn.start", { turnId, startedAt: t0 }));
    const thought = "The user wants a quick answer. I will check the workspace first, then draft a reply and keep it short. " + "Considering the available tools and whether anything needs approval before I write files. ".repeat(2);
    later(t, () => step({ id: "s1", kind: "thinking", title: "Thinking", detail: thought.slice(0, 60), status: "running", startedAt: t0 + t }));
    later(t += 900, () => step({ id: "s1", kind: "thinking", title: "Thinking", detail: thought, status: "running", startedAt: t0 + 200 }));
    later(t += 900, () => step({ id: "s1", kind: "thinking", title: "Thinking", detail: thought, status: "done", startedAt: t0 + 200, endedAt: t0 + t }));
    if (full) {
      const a = t + 100;
      later(t += 100, () => { step({ id: "s2", kind: "tool", tool: "create_pptx", title: "create_pptx", detail: "out/launch-deck.pptx (6 slides)", status: "running", startedAt: t0 + a }); emit("tool", { turnId, name: "create_pptx", status: "run" }); });
      later(t += 1800, () => step({ id: "s2", kind: "tool", tool: "create_pptx", title: "create_pptx", detail: "out/launch-deck.pptx (6 slides)", status: "done", startedAt: t0 + a, endedAt: t0 + t }));
      const b = t + 100;
      later(t += 100, () => step({ id: "s3", kind: "tool", tool: "bash", title: "bash", detail: "rm -rf build/", status: "running", startedAt: t0 + b }));
      later(t += 700, () => step({ id: "s3", kind: "tool", tool: "bash", title: "bash", detail: "rm -rf build/", status: "denied", startedAt: t0 + b, endedAt: t0 + t }));
      later(t += 100, () => emit("todos", { todos: [{ content: "Inspect workspace", status: "in_progress" }, { content: "Summarise findings", status: "pending" }] }));
    }
    t += 200;
    const size = demo || math ? 7 : 14, gap = demo || math ? 22 : 40;
    const chunks: string[] = [];
    for (let p = 0; p < out.length; p += size) chunks.push(out.slice(p, p + size));
    chunks.forEach((c, i) => later(t + i * gap, () => emit("text.delta", { turnId, text: c })));
    const end = t + chunks.length * gap + 50;
    later(end, () => {
      emit("text", { turnId, text: out });
      if (full) emit("todos", { todos: [{ content: "Inspect workspace", status: "completed" }, { content: "Summarise findings", status: "completed" }] });
      act({ ts: Date.now(), kind: "tool", title: "chat reply", status: "done" });
      const endedAt = Date.now();
      emit("turn.end", { turnId, endedAt, steps: full ? 3 : 1, turns: 1, outputTokens: 120, tokensPerSec: 4.0 });
      emit("chat.done", {});
    });
  };

  /* ---- Tasks (tasks.*): simulated runs with steps, streamed output and an approval in Manual mode ---- */
  const taskApproving = new Map<string, (decision: string) => void>();
  const taskAsking = new Map<string, (a: any) => void>();
  interface MockTask { id: string; title: string; prompt: string; mode: string; images: { id: string; name: string; mime: string; bytes: number }[]; status: string; createdAt: number; startedAt?: number; finishedAt?: number; todos: { content: string; status: string }[]; result?: string; waitingForUser?: boolean; steps: any[]; output: string; run: number }
  const mtasks: MockTask[] = [
    { id: "t1", title: "Summarise Q3 report", prompt: "Read reports/q3.pdf and write a one-page summary to notes/summary.md", mode: "auto-edit", images: [], status: "done", createdAt: now - 7300e3, startedAt: now - 7200e3, finishedAt: now - 7100e3,
      todos: [{ content: "Read report", status: "completed" }, { content: "Write summary", status: "completed" }], result: "Summary saved to **notes/summary.md**.", run: 0,
      steps: [{ id: "c1", name: "read_file", summary: "reports/q3.pdf", status: "done", startedAt: now - 7190e3, ms: 820 }, { id: "c2", name: "write_file", summary: "notes/summary.md", status: "done", startedAt: now - 7150e3, ms: 140 }],
      output: "Read the Q3 report (12 pages).\n\nRevenue grew **8%**; churn fell to 2.1%.\n" },
  ];
  const summaryOf = (t: MockTask) => { const { steps, output, run, ...rest } = t; return { ...rest, stepCount: steps.length, outputLength: output.length }; };
  if (qaScene === "tasks-empty") mtasks.length = 0;
  if (qaScene === "tasks-many") {
    const titles = ["Summarise the weekly report", "Review the release notes", "Organise meeting notes", "Check the budget spreadsheet"];
    mtasks.splice(0, mtasks.length, ...Array.from({ length: 40 }, (_, i): MockTask => {
      const title = titles[i % titles.length];
      const createdAt = now - (i + 1) * 3600e3;
      const status = i % 6 === 0 ? "queued" : i % 7 === 0 ? "failed" : "done";
      return {
        id: `qa-task-${i + 1}`, title: `${title} (batch ${1 + Math.floor(i / titles.length)})`,
        prompt: title, mode: "auto-edit", status, createdAt, images: [], todos: [], steps: [], output: "", run: 0,
        ...(status === "queued" ? {} : { startedAt: createdAt + 1000, finishedAt: createdAt + 60e3 }),
      };
    }));
  }
  const pushTask = (t: MockTask) => emit("task.update", { task: summaryOf(t) });
  const findTask = (id: string) => { const t = mtasks.find((x) => x.id === id); if (!t) throw new Error("no such task"); return t; };
  const live = (t: MockTask, run: number) => t.run === run && (t.status === "running" || t.status === "waiting-input");
  const tstep = (t: MockTask, s: any) => { const i = t.steps.findIndex((x) => x.id === s.id); if (i < 0) t.steps.push(s); else t.steps[i] = { ...t.steps[i], ...s }; emit("task.step", { taskId: t.id, step: { ...s } }); };
  const tout = (t: MockTask, text: string) => { t.output += text; emit("task.output", { taskId: t.id, text }); };
  const startTask = (t: MockTask) => {
    if (t.status === "running" || t.status === "waiting-input") throw new Error("already running");
    if (mtasks.filter((x) => x.status === "running" || x.status === "waiting-input").length >= 3) throw new Error("Too many tasks running (max 3)");
    const run = ++t.run;
    Object.assign(t, { status: "running", startedAt: Date.now(), finishedAt: undefined, result: undefined, waitingForUser: false, steps: [], output: "", todos: [{ content: "Read the inputs", status: "in_progress" }, { content: "Make the change", status: "pending" }, { content: "Run the checks", status: "pending" }] });
    pushTask(t);
    void (async () => {
      const todo = (n: number) => { t.todos = t.todos.map((x, i) => ({ ...x, status: i < n ? "completed" : i === n ? "in_progress" : "pending" })); pushTask(t); };
      const wait = async (ms: number) => { await nap(ms); return live(t, run); };
      const finish = (status: string, result?: string) => { if (t.run !== run) return; t.status = status; t.finishedAt = Date.now(); t.waitingForUser = false; if (result) t.result = result; if (status === "done") todo(3); pushTask(t); act({ ts: Date.now(), kind: "task", title: t.title, status }); };
      const s1 = Date.now();
      tstep(t, { id: "s1", name: "read_file", summary: "src/signup.ts", status: "running", startedAt: s1 });
      tout(t, "Reading the signup form and its tests...\n");
      if (!(await wait(1200))) return;
      tstep(t, { id: "s1", name: "read_file", summary: "src/signup.ts", status: "done", startedAt: s1, ms: 1190 });
      todo(1);
      if (/\bask\b|\bquestion\b/i.test(t.prompt)) {
        const qid = "tq-" + t.id + "-" + run;
        const question = "Which files should I change?";
        t.status = "waiting-input"; t.waitingForUser = true; pushTask(t);
        act({ ts: Date.now(), kind: "tool", title: `ask_user: ${question}`, status: "waiting" });
        const a = await new Promise<any>((resolve) => { taskAsking.set(qid, resolve); emit("question.request", { id: qid, taskId: t.id, header: "Scope", question, allowFreeText: false, options: [{ label: "Only signup.ts", value: "one" }, { label: "signup.ts and its tests", value: "two" }] }); });
        if (a?.aborted || t.run !== run) return;
        t.status = "running"; t.waitingForUser = false; pushTask(t);
        tout(t, `Scope: ${a?.cancelled ? "no preference" : (a?.selected ?? []).join(", ")}\n`);
      }
      if (/\bfail/i.test(t.prompt)) { // demo: a task that ends in a failure (Problems panel, status bar count)
        const sf = Date.now();
        tstep(t, { id: "s2", name: "edit_file", summary: "src/billing.ts", status: "running", startedAt: sf });
        if (!(await wait(700))) return;
        tstep(t, { id: "s2", name: "edit_file", summary: "src/billing.ts", status: "error", startedAt: sf, ms: Date.now() - sf, error: "EACCES: permission denied, open src/billing.ts" });
        tout(t, "Could not edit src/billing.ts.\n");
        finish("failed", "Stopped: the edit failed with a permission error (EACCES).");
        return;
      }
      const s2 = Date.now();
      tstep(t, { id: "s2", name: "edit_file", summary: "src/signup.ts", status: "running", startedAt: s2 });
      if (t.mode === "manual" || t.mode === "plan") {
        const id = "tp-" + t.id + "-" + run;
        t.status = "waiting-input"; t.waitingForUser = true; pushTask(t);
        const d = await new Promise<string>((resolve) => { taskApproving.set(id, resolve); emit("permission.request", { id, taskId: t.id, tool: "edit_file", risk: "write", args: { path: "src/signup.ts", edit: "validate the email and password length before submit" } }); });
        if (d === "aborted" || t.run !== run) return;
        t.status = "running"; t.waitingForUser = false; pushTask(t);
        if (d === "deny") { tstep(t, { id: "s2", name: "edit_file", summary: "src/signup.ts", status: "denied", startedAt: s2, ms: Date.now() - s2 }); finish("failed", "Stopped: the edit was denied."); return; }
      } else if (!(await wait(500))) return;
      tstep(t, { id: "s2", name: "edit_file", summary: "src/signup.ts", status: "done", startedAt: s2, ms: Date.now() - s2 });
      tout(t, "Added validation to **src/signup.ts**.\n");
      todo(2);
      const s3 = Date.now();
      tstep(t, { id: "s3", name: "bash", summary: "npm test", status: "running", startedAt: s3 });
      for (const l of ["$ vitest run", " ✓ src/signup.test.ts (3 tests)", " Tests  3 passed (3)"]) { if (!(await wait(700))) return; tout(t, l + "\n"); }
      tstep(t, { id: "s3", name: "bash", summary: "npm test", status: "done", startedAt: s3, ms: Date.now() - s3 });
      finish("done", "Done. I added input validation to the signup form and the tests pass.");
    })();
  };
  const cancelTask = (t: MockTask) => {
    if (t.status === "queued") { t.status = "cancelled"; t.finishedAt = Date.now(); pushTask(t); return; }
    if (t.status !== "running" && t.status !== "waiting-input") throw new Error("not running");
    t.run++; t.status = "cancelled"; t.finishedAt = Date.now(); t.waitingForUser = false;
    for (const [id, done] of taskApproving) if (id.startsWith("tp-" + t.id + "-")) { emit("permission.cancel", { id }); done("aborted"); taskApproving.delete(id); }
    for (const [id, done] of taskAsking) if (id.startsWith("tq-" + t.id + "-")) { emit("question.cancel", { id }); done({ cancelled: true, aborted: true }); taskAsking.delete(id); }
    t.steps = t.steps.map((s) => (s.status === "running" ? { ...s, status: "error", error: "cancelled" } : s));
    pushTask(t);
  };
  const createTask = (prompt: string, title?: string, tmode: string = mode, images: MockTask["images"] = []) => {
    const t: MockTask = { id: "t" + Date.now() + Math.floor(Math.random() * 100), title: (title?.trim() || String(prompt).trim().slice(0, 60)), prompt: String(prompt), mode: tmode, images, status: "queued", createdAt: Date.now(), todos: [], steps: [], output: "", run: 0 };
    mtasks.unshift(t); pushTask(t); return t;
  };

  /** "panels demo": fills every panel at once: streaming commands (one failing), a denied tool, a warning, an MCP error, a job and a failing task. */
  const panelsMe = async () => {
    const turnId = "turn" + Date.now();
    const t0 = Date.now();
    const step = (o: Record<string, unknown>) => emit("step", { turnId, ...o });
    emit("turn.start", { turnId, startedAt: t0 });
    emit("todos", { todos: [{ content: "Install dependencies", status: "completed" }, { content: "Run the build", status: "in_progress" }, { content: "Run the tests", status: "pending" }] });
    step({ id: "p1", kind: "tool", tool: "read_file", title: "read_file", detail: "package.json", status: "done", startedAt: t0, endedAt: t0 + 150 });
    await streamBash(turnId, "p2", "npm run build", ["> app@1.0.0 build", "> vite build", "vite v6.0.0 building for production...", "\u001b[32m✓\u001b[0m 112 modules transformed.", "dist/assets/index.js   212.30 kB │ gzip: 68.10 kB", "\u001b[32m✓ built in 3.21s\u001b[0m"], undefined);
    startJob("npm run dev");
    addCheckpoint("Run the panels demo", ["notes/build-log.txt"]);
    await streamBash(turnId, "p3", "npm test", ["> app@1.0.0 test", " ✓ src/format.test.ts (4)", " ✗ src/signup.test.ts (1 failed)", "AssertionError: expected undefined to equal Enter a valid email"], undefined, { err: true, fail: true });
    step({ id: "p4", kind: "tool", tool: "write_file", title: "write_file", detail: "C:\\Windows\\system.ini", status: "denied", startedAt: Date.now(), endedAt: Date.now() + 50 });
    emit("notice", { level: "warn", message: "@docs/missing.md could not be attached: file not found." });
    emit("mcp.status", { server: "docs-search", scope: "user", status: "error", error: "spawn docs-mcp ENOENT: the command was not found on PATH", toolCount: 0 });
    startTask(createTask("Fail on purpose: refactor the billing module"));
    emit("text", { turnId, text: "The build passes, but one test fails and a write was denied. See **Problems** and **Terminal** in the panel." });
    emit("turn.end", { turnId, endedAt: Date.now(), steps: 5, turns: 1, outputTokens: 70, tokensPerSec: 3 });
    emit("chat.done", {});
  };
  if (typeof location !== "undefined" && /[?&]demo=panels\b/.test(location.search)) later(1500, () => void panelsMe());

  /* ---- Artifacts: in-memory files; rename/delete behave like the real backend (same validation messages) ---- */
  const svgImg = "data:image/svg+xml;utf8," + encodeURIComponent("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"320\" height=\"180\"><rect width=\"320\" height=\"180\" fill=\"#312e81\"/><path d=\"M20 150 90 90l50 40 70-80 90 100\" fill=\"none\" stroke=\"#a5b4fc\" stroke-width=\"6\"/></svg>");
  interface MockFile { path: string; size: number; modifiedAt: number; text?: string }
  const files: MockFile[] = [
    { path: "out/launch-deck.pptx", size: 482113, modifiedAt: now - 3600e3 },
    { path: "out/report.pdf", size: 120400, modifiedAt: now - 7200e3 },
    { path: "out/budget.xlsx", size: 20900, modifiedAt: now - 86400e3 },
    { path: "out/chart.png", size: 80300, modifiedAt: now - 86400e3 * 3 },
    { path: "notes/summary.md", size: 640, modifiedAt: now - 7100e3, text: "# Q3 summary\n\n- Revenue up **8%**\n- Churn down to 2.1%\n- Next: hire two support engineers\n" },
    { path: "src/signup.ts", size: 1830, modifiedAt: now - 5400e3, text: "export function validate(email: string, password: string) {\n  if (!/^\\S+@\\S+$/.test(email)) return \"Enter a valid email\";\n  if (password.length < 8) return \"Password must be at least 8 characters\";\n  return null;\n}\n" },
    { path: "data/customers.csv", size: 2210, modifiedAt: now - 86400e3 * 2, text: "id,name,plan\n1,Acme,pro\n2,Globex,team\n3,Initech,free\n" },
    { path: "out/cover-letter.docx", size: 38400, modifiedAt: now - 86400e3 * 5 },
  ];
  const trash: string[] = [];
  const baseName = (p: string) => p.split("/").pop() ?? p;
  const kindOf = (n: string) => { const e = (n.split(".").pop() ?? "").toLowerCase(); return e === "pptx" ? "pptx" : e === "docx" ? "docx" : e === "xlsx" ? "xlsx" : e === "pdf" ? "pdf" : ["png", "jpg", "jpeg", "gif", "webp"].includes(e) ? "image" : "other"; };
  const findFile = (p: string) => { const f = files.find((x) => x.path === p); if (!f) throw new Error("File not found: " + p); return f; };

  /* ---- Per-user memory (memory.*): global, not per folder ---- */
  interface MockMemory { id: string; text: string; createdAt: number; source: "user" | "agent"; tags?: string[] }
  const memories: MockMemory[] = [
    { id: "m1", text: "I prefer short answers with the key point first.", createdAt: now - 86400e3 * 4, source: "user", tags: ["style"] },
    { id: "m2", text: "Reports go to the Finance team; use a formal tone for anything sent by email.", createdAt: now - 86400e3 * 2, source: "agent", tags: ["work", "email"] },
    { id: "m3", text: "My timezone is Asia/Kolkata and I work Monday to Friday.", createdAt: now - 3600e3 * 5, source: "user" },
  ];
  if (qaScene === "memory-empty") memories.length = 0;
  const SECRETISH = /password|passwd|api[_ -]?key|secret|token|\bsk-[a-z0-9]{8,}|\b(?:\d[ -]?){13,16}\b/i;
  const memCheck = (text: unknown) => {
    const t = String(text ?? "").trim();
    if (!t) throw new Error("Memory text is empty.");
    if (t.length > 2000) throw new Error("Memory is too long (max 2000 characters).");
    if (SECRETISH.test(t)) throw new Error("That looks like a secret (a password, key, token or card number). I do not store those.");
    return t;
  };
  let memSeq = 10;

  /* ---- Image attachments: fake store (id = hash.ext), same limits as the real backend ---- */
  const attachments = new Map<string, { id: string; name: string; mime: string; bytes: number; dataBase64: string }>();
  const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
  const storeImages = (list: unknown): { id: string; name: string; mime: string; bytes: number }[] => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw new Error("invalid params: images");
    if (list.length > 4) throw new Error("invalid params: at most 4 images per message");
    let total = 0;
    const out = list.map((im: any, i: number) => {
      const mime = String(im?.mime ?? "").toLowerCase();
      if (!EXT[mime]) throw new Error(`${im?.name ?? "image"}: not a supported image (png, jpeg, webp or gif only).`);
      const b64 = String(im?.dataBase64 ?? "");
      const bytes = Math.floor((b64.length * 3) / 4);
      if (bytes > 5 * 1024 * 1024) throw new Error("invalid params: image is larger than 5 MB");
      total += bytes;
      let h = 2166136261; for (let k = 0; k < b64.length; k += 7) h = Math.imul(h ^ b64.charCodeAt(k), 16777619);
      const id = `${(h >>> 0).toString(16).padStart(8, "0")}${i}${bytes.toString(16)}.${EXT[mime]}`;
      const rec = { id, name: String(im?.name ?? `image-${i + 1}.${EXT[mime]}`), mime, bytes, dataBase64: b64 };
      attachments.set(id, rec);
      return { id, name: rec.name, mime, bytes };
    });
    if (total > 12 * 1024 * 1024) throw new Error("invalid params: images are larger than 12 MB in total");
    return out;
  };
  const secrets = createMockSecrets(() => emit("connections.changed", { names: ["GEMINI_API_KEYS"] }));

  const mm = createMentionsMock({
    setMode: (m) => setMode(m, "user"),
    newSession: () => { const id = "s" + (sessions.length + 1 + Math.floor(Math.random() * 1e6)); sessions.unshift({ id, title: "New conversation", updatedAt: Date.now(), messages: [] }); current = id; emit("session", { id, title: "New conversation" }); },
    latestCheckpoint: () => checkpoints[0],
  });
  const methods: Record<string, (p: any) => unknown> = {
    "workspace.get": () => ({ cwd, name: nameOf(cwd), trusted: false, recent: [{ path: cwd, name: nameOf(cwd) }, { path: "C:\\Projects\\Notes", name: "Notes" }] }),
    "workspace.set": (p) => { voiceRun++; cwd = p.path; return { cwd, name: nameOf(cwd), trusted: false }; },
    "workspace.trust": (p) => ({ cwd, name: nameOf(cwd), trusted: !!p?.trusted }),
    "rag.status": () => indexStatus(),
    "rag.reindex": () => {
      if (indexingFolder !== cwd) {
        indexingFolder = cwd;
        const folder = cwd;
        emit("rag.status", indexStatus());
        later(700, () => {
          if (indexingFolder !== folder) return;
          indexingFolder = undefined;
          if (cwd === folder) emit("rag.status", indexStatus());
        });
      }
      return indexStatus();
    },
    "sessions.list": () => sessions.map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, messageCount: s.messages.length })),
    "sessions.load": (p) => { const s = sessions.find((x) => x.id === p.id); if (!s) throw new Error("no such session"); voiceRun++; current = s.id; return { id: s.id, title: s.title, messages: s.messages }; },
    "sessions.new": () => { voiceRun++; const id = "s" + (sessions.length + 1 + Math.floor(Math.random() * 1e6)); sessions.unshift({ id, title: "New conversation", updatedAt: Date.now(), messages: [] }); current = id; return { id }; },
    "sessions.delete": (p) => { const i = sessions.findIndex((s) => s.id === p.id); if (i >= 0) sessions.splice(i, 1); return { ok: true }; },
    "sessions.rename": (p) => { const s = sessions.find((x) => x.id === p.id); if (s) s.title = p.title; return { ok: true }; },
    "chat.send": (p) => {
      const prep = mm.prepare(String(p.text));
      const imgs = storeImages(p.images);
      if (!String(p.text ?? "").trim() && !imgs.length) throw new Error("invalid params: text or images required");
      if (prep.command) { emit("command.result", prep.command); emit("chat.done", { command: true }); return { ok: true, command: prep.command }; }
      let s = sessions.find((x) => x.id === current);
      if (!s) { s = { id: "s" + Date.now(), title: String(p.text).slice(0, 40), updatedAt: Date.now(), messages: [] }; sessions.unshift(s); current = s.id; }
      else if (s.title === "New conversation") s.title = String(p.text).slice(0, 40);
      s.messages.push({ role: "user", text: p.text, ...(imgs.length ? { images: imgs } : {}) }); s.updatedAt = Date.now();
      emit("session", { id: s.id, title: s.title });
      emit("chat.user", { text: p.text, mentions: prep.mentions, ...(imgs.length ? { images: imgs } : {}) });
      for (const w of prep.warnings) emit("notice", { level: "warn", message: w });
      chat(p.text);
      return { ok: true };
    },
    "chat.abort": () => { for (const [id, done] of approving) { emit("permission.cancel", { id }); done("aborted"); } approving.clear(); for (const [id, done] of asking) { emit("question.cancel", { id }); done({ cancelled: true, aborted: true }); } asking.clear(); for (const [id, done] of planning) { emit("plan.cancel", { id }); done({ decision: "aborted" }); } planning.clear(); return { ok: true }; },
    "mode.get": () => ({ mode, persisted: mode !== "allow-all" }),
    "mode.set": (p) => {
      if (!["manual", "auto-edit", "plan", "allow-all"].includes(p.mode)) throw new Error("invalid mode");
      if (mode === "plan" && p.mode !== "plan") for (const [id, done] of planning) { emit("plan.cancel", { id }); done({ decision: "aborted" }); planning.delete(id); }
      setMode(p.mode, "user");
      return { mode };
    },
    "plan.reply": (p) => {
      const done = planning.get(p.id);
      if (!done) throw new Error("no such plan request");
      if (p.decision === "revise" && !String(p.feedback ?? "").trim()) throw new Error("feedback is required");
      planning.delete(p.id);
      done({ decision: String(p.decision), feedback: p.feedback });
      return { ok: true };
    },
    "checkpoint.list": () => ({ checkpoints: checkpoints.map((c) => ({ ...c })) }),
    "checkpoint.restore": (p) => {
      const i = checkpoints.findIndex((c) => c.id === p.id);
      if (i < 0) throw new Error("no such checkpoint");
      const gone = checkpoints.splice(0, i + 1); // this one and every newer one are consumed
      return { restored: [...new Set(gone.flatMap((c) => c.paths))] };
    },
    "project.info": () => ({ cwd, os: "win32", shell: "powershell", git: { branch: "main", staged: 0, modified: 2, untracked: 1, deleted: 0, conflicts: 0, clean: false }, packageManager: "pnpm", languages: ["typescript"], frameworks: ["react"], hasTests: true, text: "" }),
    "jobs.list": () => ({ jobs: jobs.map((j) => ({ ...j })) }),
    "jobs.kill": (p) => {
      const j = jobs.find((x) => x.id === p.id);
      if (!j) throw new Error("no such job");
      j.status = "killed"; j.endedAt = Date.now(); j.tail += "^C\n";
      emit("job", { job: { ...j } });
      return { ok: true };
    },
    "jobs.output": (p) => ({ text: (jobs.find((x) => x.id === p.id)?.tail ?? "") as string }),
    "question.reply": (p) => { const tdone = taskAsking.get(p.id); if (tdone) { taskAsking.delete(p.id); tdone(p.answer ?? { cancelled: true }); return { ok: true }; } const done = asking.get(p.id); if (!done) throw new Error("no such question"); asking.delete(p.id); done(p.answer ?? { cancelled: true }); return { ok: true }; },
    "permission.reply": (p) => {
      const tdone = taskApproving.get(p.id);
      if (tdone) { taskApproving.delete(p.id); tdone(String(p.decision)); return { ok: true }; }
      const done = approving.get(p.id);
      if (p.decision === "revise") { if (!p.feedback?.text) throw new Error("feedback.text is required"); feedbacks.set(p.id, String(p.feedback.text)); }
      if (done) { approving.delete(p.id); done(String(p.decision)); }
      return { ok: true };
    },
    "permission.preview": (p) => {
      const st = emails.get(p.id);
      if (!st) throw new Error("This approval cannot be edited.");
      const patch = mergePatch({}, p.patch ?? {});
      const next: MockEmailState = { ...st, format: patch.format ?? st.format, theme: patch.theme, accent: patch.accent };
      emails.set(p.id, next);
      return { preview: renderMockEmail(next) };
    },
    "tasks.list": () => mtasks.map(summaryOf),
    "tasks.get": (p) => { const t = findTask(p.id); return { ...summaryOf(t), steps: t.steps.map((x) => ({ ...x })), output: t.output }; },
    "tasks.create": (p) => {
      const prep = mm.prepare(String(p.prompt), false);
      const m = p.mode === undefined ? mode : String(p.mode);
      if (!isMode(m)) throw new Error("invalid params: mode");
      if (m === "allow-all" && p.mode !== undefined && p.confirmAllowAll !== true) throw new Error("allow-all needs confirmAllowAll: true");
      const t = createTask(p.prompt, p.title, m, storeImages(p.images));
      return { id: t.id, task: summaryOf(t), mentions: prep.mentions, warnings: prep.warnings };
    },
    "tasks.setMode": (p) => {
      const t = findTask(p.id);
      if (!isMode(p.mode)) throw new Error("invalid params: mode");
      if (!["queued", "running", "waiting-input"].includes(t.status)) throw new Error("The mode can only be changed while the task is queued or running.");
      if (p.mode === "allow-all" && p.confirmAllowAll !== true) throw new Error("allow-all needs confirmAllowAll: true");
      t.mode = p.mode; pushTask(t);
      return { ok: true, task: summaryOf(t) };
    },
    "tasks.start": (p) => { const t = findTask(p.id); startTask(t); return { id: t.id, task: summaryOf(t) }; },
    "tasks.run": (p) => { const t = findTask(p.id); startTask(t); return { id: t.id, task: summaryOf(t) }; },
    "tasks.cancel": (p) => { const t = findTask(p.id); cancelTask(t); return { ok: true, task: summaryOf(t) }; },
    "tasks.delete": (p) => { const t = findTask(p.id); if (t.status === "running" || t.status === "waiting-input") cancelTask(t); mtasks.splice(mtasks.indexOf(t), 1); return { ok: true }; },
    "tasks.rename": (p) => { const t = findTask(p.id); t.title = String(p.title).trim(); pushTask(t); return { ok: true, task: summaryOf(t) }; },
    "task.run": (p) => { const t = createTask(p.text); startTask(t); return { id: t.id }; },
    "task.list": () => mtasks.map(summaryOf),
    "task.cancel": (p) => { cancelTask(findTask(p.id)); return { ok: true }; },
    "artifacts.list": () => files.map((f) => ({ path: f.path, name: baseName(f.path), kind: kindOf(f.path), size: f.size, modifiedAt: f.modifiedAt })).sort((x, y) => y.modifiedAt - x.modifiedAt),
    "artifacts.rename": (p) => {
      const f = findFile(p.path);
      const n = String(p.newName ?? "").trim();
      if (!n) throw new Error("Enter a new file name.");
      if (n === baseName(f.path)) throw new Error("That is already the file's name.");
      if (/[\\/]/.test(n)) throw new Error("The name cannot contain slashes.");
      if (/[<>:"|?*]/.test(n)) throw new Error("The name cannot contain < > : \" | ? *");
      const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/") + 1) : "";
      if (files.some((x) => x.path === dir + n)) throw new Error(`A file named "${n}" already exists in this folder.`);
      f.path = dir + n; f.modifiedAt = Date.now();
      return { ok: true, path: f.path, name: n };
    },
    "artifacts.delete": (p) => { const f = findFile(p.path); files.splice(files.indexOf(f), 1); const trashPath = ".coatcard/trash/" + Date.now() + "__" + baseName(f.path); trash.push(trashPath); return { ok: true, method: "coatcard-trash", trashPath }; },
    "artifacts.reveal": (p) => ({ path: p.path, absPath: cwd + "\\" + String(p.path).replace(/\//g, "\\") }),
    "artifacts.preview": (p) => {
      const f = findFile(p.path);
      if (f.text !== undefined) return { kind: "text", text: f.text, truncated: false, size: f.size };
      if (kindOf(f.path) === "image") return { kind: "image", mime: "image/svg+xml", dataUrl: svgImg, size: f.size };
      return { kind: "unsupported", message: "This file type cannot be previewed here. Use Open to view it in its own app." };
    },
    "memory.list": () => {
      if (qaScene === "memory-error") throw new RpcError("Memory storage is temporarily unavailable.");
      return { memories: memories.map((m) => ({ ...m })).sort((x, y) => y.createdAt - x.createdAt) };
    },
    "memory.add": (p) => {
      const t = memCheck(p.text);
      const dup = memories.find((m) => m.text.toLowerCase() === t.toLowerCase());
      if (dup) return { ok: true, memory: { ...dup }, duplicate: true };
      const m: MockMemory = { id: "m" + ++memSeq, text: t, createdAt: Date.now(), source: "user", ...(p.tags?.length ? { tags: p.tags } : {}) };
      memories.unshift(m);
      return { ok: true, memory: { ...m }, duplicate: false };
    },
    "memory.update": (p) => {
      const m = memories.find((x) => x.id === p.id);
      if (!m) throw new Error("No such memory.");
      if (p.text !== undefined) m.text = memCheck(p.text);
      if (p.tags !== undefined) m.tags = p.tags;
      return { ok: true, memory: { ...m } };
    },
    "memory.delete": (p) => { const i = memories.findIndex((x) => x.id === p.id); if (i < 0) throw new Error("No such memory."); memories.splice(i, 1); return { ok: true }; },
    "memory.get": () => ({ path: cwd + "\\COATCARD.md", content: memory, exists: true }),
    "memory.set": (p) => { memory = String(p.content); return { ok: true }; },
    "connections.status": () => secrets.connections(),
    "connections.test": (p) => secrets.test(p),
    "attachments.get": (p) => { const a = attachments.get(String(p.id)); if (!a) throw new Error("Attachment not found."); return { id: a.id, mime: a.mime, bytes: a.bytes, dataBase64: a.dataBase64 }; },
    "attachments.saveToFolder": (p) => {
      const a = attachments.get(String(p.id));
      if (!a) throw new Error("Attachment not found.");
      const safe = String(p.name ?? a.name).replace(/\.[A-Za-z0-9]+$/, "").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "") || "image";
      let name = `${safe}.${EXT[a.mime]}`, n = 0;
      while (files.some((x) => x.path === name)) name = `${safe}-${++n}.${EXT[a.mime]}`;
      files.unshift({ path: name, size: a.bytes, modifiedAt: Date.now() });
      return { ok: true, path: name, mention: `@${name}`, bytes: a.bytes };
    },
    "activity.list": () => {
      if (qaScene === "activity-error") throw new RpcError("Activity history is temporarily unavailable.");
      return activity.slice();
    },
    "settings.get": () => ({ models: ["gemini-2.5-pro", "gemini-2.5-flash"], liveModels: ["gemini-live-2.5-flash"], keyCount: 2 }),
    "instagram.draft": () => ({ draft: "Thanks for the update. What time works for you?" }),
    // A short silent PCM fixture exercises reply playback without contacting Gemini.
    "speech.synthesize": () => ({ pcmBase64: "AAAA".repeat(3200), sampleRate: 24_000 }),
    "speech.cancel": () => ({ ok: true }),
    "voice.start": () => {
      const generation = ++voiceRun;
      const transcript = (role: "user" | "model", text: string) => {
        if (generation !== voiceRun) return;
        let session = sessions.find((s) => s.id === current);
        if (!session) {
          session = { id: "s" + Date.now(), title: text, updatedAt: Date.now(), messages: [] };
          sessions.unshift(session);
          current = session.id;
        }
        if (session.title === "New conversation") session.title = text;
        session.messages.push({ role, text, via: "voice" });
        session.updatedAt = Date.now();
        emit("voice.transcript", { role, text });
        emit("session", { id: session.id, title: session.title });
      };
      later(800, () => transcript("user", "Hello, can you hear me?"));
      later(1600, () => transcript("model", "Loud and clear."));
      return { ok: true };
    },
    "voice.stop": () => { voiceRun++; return { ok: true }; },
    "voice.text": () => ({ ok: true }),
    "voice.audio": () => ({ ok: true }),
  };

  Object.assign(methods, createExtensionsMock(emit, later)); // skills.*, mcp.*, agents.*
  Object.assign(methods, mm.methods); // suggest.mentions, suggest.commands, commands.expand

  const run = (method: string, params: unknown) => {
    const fn = methods[method];
    if (!fn) throw new RpcError(`unknown method: ${method}`);
    return fn((params ?? {}) as any);
  };
  return {
    mock: true,
    call: (method, params) => { try { run(method, params); } catch (e: any) { emit("error", { message: e.message }); } },
    request: (method, params) => new Promise((resolve, reject) => {
      // Keep the first-load skeleton visible until QA navigates away.
      if (method === pendingList) return;
      later(60, () => { try { resolve(run(method, params) as any); } catch (e) { reject(e); } });
    }),
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    secrets: secrets.api,
  };
}
