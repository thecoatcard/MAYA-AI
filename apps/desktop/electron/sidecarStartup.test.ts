import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { StartupReadinessError, createWindowRecovery, superviseSidecar } from "./sidecarStartup.mjs";

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: Error) => void;
  const value = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { value, resolve, reject };
}
function setup(now = Date.now) {
  const children: Array<{ process: EventEmitter; ack: ReturnType<typeof deferred<{ applied: number }>> }> = [];
  const schedule: Array<() => void> = [];
  const publish = vi.fn();
  const reconnected = vi.fn();
  const attach = vi.fn();
  const retire = vi.fn();
  const supervisor = superviseSidecar({
    spawn: () => {
      const process = new EventEmitter(), ack = deferred<{ applied: number }>();
      children.push({ process, ack });
      return process;
    },
    initialize: (process: EventEmitter) => children.find((c) => c.process === process)!.ack.value,
    attach, retire, publish, reconnected, now,
    schedule: (fn: () => void) => schedule.push(fn),
  });
  return { children, schedule, publish, retire, reconnected, attach, ...supervisor };
}

describe("desktop sidecar startup", () => {
  it("DS01: retires and schedules only once for error without exit and for error followed by exit", async () => {
    const s = setup();
    s.start();
    const first = s.children[0].process;
    const wait = s.waitReady();
    first.emit("error", new Error("fixture failure"));
    expect(await wait).toBe(false);
    expect(s.retire).toHaveBeenCalledExactlyOnceWith(first);
    expect(s.schedule).toHaveLength(1);
    s.schedule.shift()!();
    const second = s.children[1].process;
    second.emit("error", new Error("fixture failure"));
    second.emit("exit", 1);
    expect(s.schedule).toHaveLength(1);
    expect(s.retire).toHaveBeenCalledTimes(2);
    s.stop();
    s.schedule.shift()!();
    expect(s.children).toHaveLength(2);
  });

  it("DS03/DS04: retains early status and does not reconnect before current-generation protocol confirmation", async () => {
    const s = setup();
    s.start();
    s.children[0].process.emit("exit", 1);
    expect(s.get()).toMatchObject({ phase: "retrying", failures: 1, message: expect.any(String) });
    s.schedule.shift()!();
    s.children[1].process.emit("spawn");
    s.children[0].ack.resolve({ applied: 9 });
    await flush();
    expect(s.reconnected).not.toHaveBeenCalled();
    expect(s.get().phase).toBe("retrying");
    s.children[1].ack.resolve({ applied: 0 });
    expect(await s.waitReady()).toBe(true);
    expect(s.reconnected).toHaveBeenCalledOnce();
    expect(s.get()).toMatchObject({ phase: "ready", failures: 1, message: null, recoveryId: 1 });
  });

  it.each([
    ["timeout", "The desktop service took too long to respond."],
    ["unconfirmed", "The desktop service could not confirm its configuration."],
    ["rejected", "The desktop service could not apply its configuration."],
  ])("uses safe startup copy for %s without carrying the warning into readiness", async (kind, message) => {
    const s = setup();
    s.start();
    s.children[0].ack.reject(new StartupReadinessError(kind, "private-fixture-problem"));
    expect(await s.waitReady()).toBe(false);
    expect(s.get()).toMatchObject({ phase: "retrying", message, recoveryId: 0 });
    expect(JSON.stringify(s.publish.mock.calls)).not.toContain("private-fixture-problem");
    s.schedule.shift()!();
    s.children[1].ack.resolve({ applied: 0 });
    expect(await s.waitReady()).toBe(true);
    expect(s.get()).toEqual({ phase: "ready", failures: 1, message: null, recoveryId: 1 });
  });

  it("uses a new recovery identity even after the healthy retry budget resets", async () => {
    let time = 0;
    const s = setup(() => time);
    s.start();
    s.children[0].process.emit("exit", 1);
    s.schedule.shift()!();
    s.children[1].ack.resolve({ applied: 0 });
    expect(await s.waitReady()).toBe(true);
    const first = s.get().recoveryId;
    time = 60_000;
    s.children[1].process.emit("exit", 1);
    s.schedule.shift()!();
    s.children[2].ack.resolve({ applied: 1 });
    expect(await s.waitReady()).toBe(true);
    expect(s.get()).toMatchObject({ phase: "ready", failures: 1, recoveryId: first + 1 });
  });
  it("DS06: fail-closed on rejected/malformed config, retry within budget, publish no payload/error details", async () => {
    const s = setup();
    s.start();
    s.children[0].ack.reject(new Error("never-display-this-fixture-value"));
    expect(await s.waitReady()).toBe(false);
    expect(JSON.stringify(s.publish.mock.calls)).not.toContain("never-display-this-fixture-value");
    for (let i = 1; i <= 3; i++) {
      s.schedule.shift()!();
      s.children[i].ack.resolve({ applied: -1 });
      expect(await s.waitReady()).toBe(false);
    }
    expect(s.schedule).toHaveLength(0);
    expect(s.get()).toMatchObject({ phase: "failed", failures: 4 });
    expect(s.reconnected).not.toHaveBeenCalled();
  });
});

describe("desktop window recovery", () => {
  it("DS09: uses a single native recovery prompt, retries a failed reload, then accepts close", async () => {
    const prompt = vi.fn().mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 });
    const reload = vi.fn().mockRejectedValue(new Error("fixture load failure"));
    const close = vi.fn();
    const show = createWindowRecovery({ usable: () => true, prompt, reload, close });
    const first = show();
    expect(show()).toBe(first);
    await first;
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("DS09: a late prompt result cannot reload a closed window", async () => {
    let usable = true;
    const answer = deferred<{ response: number }>();
    const reload = vi.fn(), close = vi.fn();
    const show = createWindowRecovery({ usable: () => usable, prompt: () => answer.value, reload, close });
    const pending = show();
    usable = false;
    answer.resolve({ response: 0 });
    await pending;
    expect(reload).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});
