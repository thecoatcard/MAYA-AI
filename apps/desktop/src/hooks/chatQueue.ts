import type { PendingImage } from "../lib/images.js";

export interface QueuedMessage {
  id: string;
  text: string;
  thinking?: boolean;
  images?: PendingImage[];
}

export interface ChatQueueState {
  busy: boolean;
  queue: QueuedMessage[];
  turnsInFlight: number;
  bypassedCommands: number;
}

export const INITIAL_CHAT_QUEUE_STATE: ChatQueueState = {
  busy: false,
  queue: [],
  turnsInFlight: 0,
  bypassedCommands: 0,
};

/** Record an outgoing `chat.send`. Built-in commands bypass the turn queue when a real turn is already running. */
export function beginDispatch(s: ChatQueueState, builtin: boolean): { state: ChatQueueState; bypassed: boolean } {
  if (builtin && s.turnsInFlight > 0) {
    return { state: { ...s, bypassedCommands: s.bypassedCommands + 1 }, bypassed: true };
  }
  return { state: { ...s, busy: true, turnsInFlight: s.turnsInFlight + 1 }, bypassed: false };
}

/** Append a message to the visible FIFO queue while a turn is active. */
export function enqueueMessage(s: ChatQueueState, msg: QueuedMessage): ChatQueueState {
  return { ...s, queue: [...s.queue, msg] };
}

/** Cancel a single queued message by ID without disturbing the active turn or remaining queue. */
export function removeQueuedMessage(s: ChatQueueState, id: string): ChatQueueState {
  const queue = s.queue.filter((item) => item.id !== id);
  return queue.length === s.queue.length ? s : { ...s, queue };
}

/** Handle `chat.done`. Ignores bypassed command completions and stale `chat.done` from an aborted turn when a newer turn is in flight. */
export function finishTurn(s: ChatQueueState, opts?: { command?: boolean }): { state: ChatQueueState; next?: QueuedMessage; ignored: boolean } {
  if (opts?.command && s.bypassedCommands > 0) {
    return { state: { ...s, bypassedCommands: s.bypassedCommands - 1 }, ignored: true };
  }
  const turnsInFlight = Math.max(0, s.turnsInFlight - 1);
  if (turnsInFlight > 0) {
    return { state: { ...s, turnsInFlight }, ignored: true };
  }
  if (s.queue.length > 0) {
    const [next, ...rest] = s.queue;
    return { state: { ...s, turnsInFlight, queue: rest, busy: true }, next, ignored: false };
  }
  return { state: { ...s, turnsInFlight, busy: false }, ignored: false };
}

/** Handle a rejected `chat.send` RPC (which will not emit `chat.done`). */
export function failDispatch(s: ChatQueueState, bypassed: boolean): { state: ChatQueueState; next?: QueuedMessage } {
  if (bypassed) {
    return { state: { ...s, bypassedCommands: Math.max(0, s.bypassedCommands - 1) } };
  }
  const turnsInFlight = Math.max(0, s.turnsInFlight - 1);
  if (turnsInFlight > 0) {
    return { state: { ...s, turnsInFlight } };
  }
  if (s.queue.length > 0) {
    const [next, ...rest] = s.queue;
    return { state: { ...s, turnsInFlight, queue: rest, busy: true }, next };
  }
  return { state: { ...s, turnsInFlight, busy: false } };
}

/** Stop the active turn and clear any queued messages, preserving `turnsInFlight` so the delayed `chat.done` is accounted for. */
export function abortQueue(s: ChatQueueState): { state: ChatQueueState; dropped: number } {
  return { state: { ...s, busy: false, queue: [] }, dropped: s.queue.length };
}
