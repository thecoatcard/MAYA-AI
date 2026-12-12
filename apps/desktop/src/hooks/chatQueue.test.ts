import { describe, expect, it } from "vitest";
import {
  INITIAL_CHAT_QUEUE_STATE, abortQueue, beginDispatch, enqueueMessage, failDispatch, finishTurn, removeQueuedMessage,
  type ChatQueueState, type QueuedMessage,
} from "./chatQueue.js";

const msg = (id: string, text = id): QueuedMessage => ({ id, text });

describe("chatQueue", () => {
  it("queues rapid consecutive submissions in FIFO order and keeps busy=true until drained", () => {
    let s: ChatQueueState = INITIAL_CHAT_QUEUE_STATE;

    // First message dispatches immediately
    const d1 = beginDispatch(s, false);
    s = d1.state;
    expect(d1.bypassed).toBe(false);
    expect(s.busy).toBe(true);
    expect(s.turnsInFlight).toBe(1);

    // Rapid 2nd and 3rd submissions queue in order
    s = enqueueMessage(s, msg("q1", "second"));
    s = enqueueMessage(s, msg("q2", "third"));
    expect(s.queue.map((m) => m.id)).toEqual(["q1", "q2"]);
    expect(s.busy).toBe(true);

    // 1st turn finishes -> pops q1, stays busy=true without ever flipping to false
    const f1 = finishTurn(s);
    expect(f1.ignored).toBe(false);
    expect(f1.next?.id).toBe("q1");
    expect(f1.state.busy).toBe(true);
    expect(f1.state.queue.map((m) => m.id)).toEqual(["q2"]);
    s = beginDispatch(f1.state, false).state;
    expect(s.busy).toBe(true);
    expect(s.turnsInFlight).toBe(1);

    // 2nd turn finishes -> pops q2, stays busy=true
    const f2 = finishTurn(s);
    expect(f2.ignored).toBe(false);
    expect(f2.next?.id).toBe("q2");
    expect(f2.state.busy).toBe(true);
    expect(f2.state.queue).toEqual([]);
    s = beginDispatch(f2.state, false).state;

    // 3rd turn finishes -> queue empty -> busy=false
    const f3 = finishTurn(s);
    expect(f3.ignored).toBe(false);
    expect(f3.next).toBeUndefined();
    expect(f3.state.busy).toBe(false);
    expect(f3.state.turnsInFlight).toBe(0);
  });

  it("removes a specific queued item without disturbing others or busy state", () => {
    let s = beginDispatch(INITIAL_CHAT_QUEUE_STATE, false).state;
    s = enqueueMessage(s, msg("a"));
    s = enqueueMessage(s, msg("b"));
    s = enqueueMessage(s, msg("c"));

    s = removeQueuedMessage(s, "b");
    expect(s.queue.map((m) => m.id)).toEqual(["a", "c"]);
    expect(s.busy).toBe(true);

    // No-op when id is not found
    expect(removeQueuedMessage(s, "missing")).toBe(s);
  });

  it("ignores stale chat.done from an aborted turn when a new turn is already dispatched", () => {
    let s = beginDispatch(INITIAL_CHAT_QUEUE_STATE, false).state;
    s = enqueueMessage(s, msg("q1"));
    s = enqueueMessage(s, msg("q2"));

    // User clicks Stop: clears queue and sets busy=false, while aborted turn is still in flight on sidecar
    const aborted = abortQueue(s);
    s = aborted.state;
    expect(aborted.dropped).toBe(2);
    expect(s.busy).toBe(false);
    expect(s.queue).toEqual([]);
    expect(s.turnsInFlight).toBe(1);

    // User immediately sends a new message + queues another before the aborted turn's chat.done arrives
    s = beginDispatch(s, false).state;
    s = enqueueMessage(s, msg("q3"));
    expect(s.turnsInFlight).toBe(2);
    expect(s.busy).toBe(true);

    // Delayed chat.done from aborted turn arrives -> must be ignored!
    const staleDone = finishTurn(s);
    expect(staleDone.ignored).toBe(true);
    expect(staleDone.next).toBeUndefined();
    expect(staleDone.state.busy).toBe(true);
    expect(staleDone.state.turnsInFlight).toBe(1);
    expect(staleDone.state.queue.map((m) => m.id)).toEqual(["q3"]);
    s = staleDone.state;

    // New turn finishes -> pops q3
    const nextDone = finishTurn(s);
    expect(nextDone.ignored).toBe(false);
    expect(nextDone.next?.id).toBe("q3");
    expect(nextDone.state.busy).toBe(true);
  });

  it("does not let bypassed built-in commands prematurely finish an active turn or pop the queue", () => {
    let s = beginDispatch(INITIAL_CHAT_QUEUE_STATE, false).state;
    s = enqueueMessage(s, msg("q1"));

    // User runs /mode while turn is active
    const cmd = beginDispatch(s, true);
    expect(cmd.bypassed).toBe(true);
    s = cmd.state;
    expect(s.turnsInFlight).toBe(1);
    expect(s.bypassedCommands).toBe(1);

    // Sidecar emits chat.done { command: true } -> ignored!
    const cmdDone = finishTurn(s, { command: true });
    expect(cmdDone.ignored).toBe(true);
    expect(cmdDone.next).toBeUndefined();
    expect(cmdDone.state.busy).toBe(true);
    expect(cmdDone.state.queue.map((m) => m.id)).toEqual(["q1"]);
    s = cmdDone.state;

    // If a bypassed command fails RPC, it also does not disturb the active turn or queue
    const cmd2 = beginDispatch(s, true);
    const cmdFail = failDispatch(cmd2.state, cmd2.bypassed);
    expect(cmdFail.next).toBeUndefined();
    expect(cmdFail.state.busy).toBe(true);
    expect(cmdFail.state.turnsInFlight).toBe(1);
    expect(cmdFail.state.queue.map((m) => m.id)).toEqual(["q1"]);

    // Real turn finishes -> pops q1
    const realDone = finishTurn(cmdFail.state);
    expect(realDone.ignored).toBe(false);
    expect(realDone.next?.id).toBe("q1");
  });

  it("handles built-in commands while idle and unknown slash commands queued while busy", () => {
    // Built-in while idle
    const idleCmd = beginDispatch(INITIAL_CHAT_QUEUE_STATE, true);
    expect(idleCmd.bypassed).toBe(false);
    expect(idleCmd.state.busy).toBe(true);
    const idleDone = finishTurn(idleCmd.state, { command: true });
    expect(idleDone.ignored).toBe(false);
    expect(idleDone.state.busy).toBe(false);

    // Unknown slash command queued while busy (builtin=false)
    let s = beginDispatch(INITIAL_CHAT_QUEUE_STATE, false).state;
    s = enqueueMessage(s, msg("cmd1", "/unknown"));
    const f1 = finishTurn(s);
    s = beginDispatch(f1.state, false).state;
    const f2 = finishTurn(s, { command: true });
    expect(f2.ignored).toBe(false);
    expect(f2.state.busy).toBe(false);
  });

  it("advances queue or clears busy when chat.send RPC rejects", () => {
    let s = beginDispatch(INITIAL_CHAT_QUEUE_STATE, false).state;
    s = enqueueMessage(s, msg("q1"));

    const failed = failDispatch(s, false);
    expect(failed.next?.id).toBe("q1");
    expect(failed.state.busy).toBe(true);

    const s2 = beginDispatch(failed.state, false).state;
    const failedLast = failDispatch(s2, false);
    expect(failedLast.next).toBeUndefined();
    expect(failedLast.state.busy).toBe(false);
  });
});
