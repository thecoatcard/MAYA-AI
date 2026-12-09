import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Answer, Question } from "@coatcard/core";

export type QOrigin = "text" | "voice" | "task";
export type AskUser = (q: Question) => Promise<Answer>;

export const QUESTION_LIMITS = {
  pending: 5,
  /** Hard cap on how long a question may stay open (the user may take their time, but never forever). */
  maxWaitMs: 24 * 60 * 60 * 1000,
  selected: 12,
  value: 200,
  text: 4000,
  id: 100,
};

/** question.reply params. `{cancelled:true}` or a non-empty selection/text; size-capped. */
export const questionReplySchema = z.object({
  id: z.string().min(1).max(QUESTION_LIMITS.id),
  answer: z.union([
    z.object({ cancelled: z.literal(true) }).strict(),
    z.object({
      selected: z.array(z.string().min(1).max(QUESTION_LIMITS.value)).max(QUESTION_LIMITS.selected).optional(),
      text: z.string().max(QUESTION_LIMITS.text).optional(),
    }).strict(),
  ]),
});
export type QuestionReply = z.infer<typeof questionReplySchema>;

interface Pending {
  q: Question & { allowFreeText: boolean };
  origin: QOrigin;
  taskId?: string;
  resolve: (a: Answer) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** Pending ask_user questions: emits question.request / question.cancel, resolves with the UI's answer or {cancelled:true}. Never leaves the agent hanging. */
export class QuestionBroker {
  private pending = new Map<string, Pending>();
  constructor(
    private emit: (event: string, data: unknown) => void,
    private o: { maxPending?: number; maxWaitMs?: number; onSettled?: (info: { id: string; origin: QOrigin; taskId?: string; question: string; outcome: "answered" | "skipped" | "cancelled" }) => void; onAsked?: (info: { id: string; origin: QOrigin; taskId?: string; question: string }) => void } = {},
  ) {}

  get size(): number { return this.pending.size; }
  count(taskId: string): number { let n = 0; for (const p of this.pending.values()) if (p.taskId === taskId) n++; return n; }

  /** Bind an origin (and task) and a turn-id getter: returns the function handed to tools as ctx.ask. */
  asker(origin: QOrigin, o: { taskId?: string; turnId?: () => string | undefined } = {}): AskUser {
    return (q) => this.ask(origin, q, o.taskId, o.turnId?.());
  }

  private ask(origin: QOrigin, q: Question, taskId?: string, turnId?: string): Promise<Answer> {
    if (this.pending.size >= (this.o.maxPending ?? QUESTION_LIMITS.pending)) return Promise.resolve({ cancelled: true });
    const id = randomUUID();
    const hasOptions = (q.options?.length ?? 0) > 0;
    const norm = { ...q, allowFreeText: q.allowFreeText ?? !hasOptions };
    return new Promise<Answer>((resolve) => {
      const p: Pending = { q: norm, origin, taskId, resolve };
      p.timer = setTimeout(() => this.settle(id, { cancelled: true }, "cancelled"), this.o.maxWaitMs ?? QUESTION_LIMITS.maxWaitMs);
      p.timer.unref?.();
      this.pending.set(id, p);
      this.o.onAsked?.({ id, origin, taskId, question: q.question });
      this.emit("question.request", {
        id,
        ...(turnId ? { turnId } : {}),
        ...(taskId ? { taskId } : {}),
        ...(q.header ? { header: q.header } : {}),
        question: q.question,
        ...(hasOptions ? { options: q.options!.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}), ...(o.value ? { value: o.value } : {}) })) } : {}),
        ...(q.multiSelect ? { multiSelect: true } : {}),
        allowFreeText: norm.allowFreeText,
        ...(q.placeholder ? { placeholder: q.placeholder } : {}),
        ...(q.defaultValue ? { defaultValue: q.defaultValue } : {}),
      });
    });
  }

  private settle(id: string, a: Answer, outcome: "answered" | "skipped" | "cancelled", announceCancel = true): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (announceCancel && outcome === "cancelled") this.emit("question.cancel", { id });
    p.resolve(a);
    this.o.onSettled?.({ id, origin: p.origin, taskId: p.taskId, question: p.q.question, outcome });
    return true;
  }

  /** The UI's answer. Throws (leaving the question pending) for unknown/duplicate ids and invalid answers. */
  reply(r: QuestionReply): void {
    const p = this.pending.get(r.id);
    if (!p) throw new Error("unknown question id"); // unknown or already answered (duplicate)
    const a = r.answer;
    if ("cancelled" in a) { this.settle(r.id, { cancelled: true }, "skipped", false); return; }
    const selected = a.selected ?? [];
    const text = (a.text ?? "").trim();
    if (!selected.length && !text) throw new Error("empty answer: choose an option, type a reply, or send {cancelled:true}");
    if (text && !p.q.allowFreeText) throw new Error("free text is not allowed for this question");
    if (selected.length) {
      const offered = new Set((p.q.options ?? []).flatMap((o) => [o.value ?? o.label, o.label]));
      if (!p.q.multiSelect && selected.length > 1) throw new Error("only one option may be selected");
      const bad = selected.find((s) => !offered.has(s));
      if (bad !== undefined && !p.q.allowFreeText) throw new Error("selected value was not offered");
    }
    this.settle(r.id, { ...(selected.length ? { selected } : {}), ...(text ? { text } : {}) }, "answered", false);
  }

  /** Abandon pending questions (all, or of one origin / task): the agent gets {cancelled:true}; the UI is told to drop the card. */
  cancel(origin?: QOrigin, taskId?: string): void {
    for (const [id, p] of [...this.pending]) {
      if (origin && p.origin !== origin) continue;
      if (taskId && p.taskId !== taskId) continue;
      this.settle(id, { cancelled: true }, "cancelled");
    }
  }
}
