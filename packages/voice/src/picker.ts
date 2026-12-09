import { classify, type Kind } from "@coatcard/models";

export interface LiveSlot { id: string; model: string; keyId: string; key: string }

const COOLDOWN_MS = { quota: 60_000, transient: 10_000, model: 5 * 60_000, fatal: 10_000 };

/** Picks the next healthy (model,key) slot; cooldown rules mirror the models package pool. */
export class LiveSlotPicker {
  readonly slots: LiveSlot[];
  private slotUntil = new Map<string, number>();
  private modelUntil = new Map<string, number>();
  private deadKeys = new Set<string>();

  constructor(keys: string[], models: string[], private now: () => number = Date.now) {
    this.slots = models.flatMap((model, mi) =>
      keys.map((_, ki) => {
        const k = (ki + mi) % keys.length;
        return { id: `${model}#${k + 1}`, model, keyId: `key${k + 1}`, key: keys[k] };
      }),
    );
  }
  private readyAt(s: LiveSlot) {
    return this.deadKeys.has(s.keyId) ? Infinity : Math.max(this.slotUntil.get(s.id) ?? 0, this.modelUntil.get(s.model) ?? 0);
  }
  /** First ready slot in priority order, else null. */
  next(): LiveSlot | null {
    const t = this.now();
    return this.slots.find((s) => this.readyAt(s) <= t) ?? null;
  }
  /** ms until some slot is ready (Infinity if all dead). */
  waitMs(): number {
    const n = Math.min(...this.slots.map((s) => this.readyAt(s)));
    return Number.isFinite(n) ? Math.max(0, n - this.now()) : Infinity;
  }
  fail(slot: LiveSlot, err: unknown): Kind {
    const kind = classify(err);
    if (kind === "auth") this.deadKeys.add(slot.keyId);
    else if (kind === "model") this.modelUntil.set(slot.model, this.now() + COOLDOWN_MS.model);
    else this.slotUntil.set(slot.id, this.now() + COOLDOWN_MS[kind]);
    return kind;
  }
}
