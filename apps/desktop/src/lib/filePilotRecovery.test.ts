import { describe, expect, it } from "vitest";
import { FILE_PILOT_RECOVERY, filePilotRecoveryMessage, observeFilePilotRecovery, summarizeFilePilotRecovery } from "./filePilotRecovery.js";
import { createRpcCore } from "../transport.js";
import { reduceTurns } from "../hooks/useTurns.js";

describe("opt-in file pilot recovery display", () => {
  it("does not expose raw records or identifiers and explicitly tells the user a retry did not happen", () => {
    const status = summarizeFilePilotRecovery({
      enabled: true, blocked: true, attempts: [
        { status: "outcome_unknown", runKey: "opaque", path: "sensitive.txt", args: { value: "fixture-content" } },
        { status: "applied", errorDetails: "fixture-content" },
      ],
    });
    expect(status).toEqual({ blocked: true, unknownCount: 1 });
    const copy = filePilotRecoveryMessage(status!);
    expect(copy).toMatchObject({ title: "One file action has an unknown outcome" });
    expect(copy.message).toMatch(/No action was automatically retried/);
    expect(JSON.stringify(copy)).not.toMatch(/sensitive|fixture-content|opaque/);
  });

  it("hides clean and disabled states but shows a blocked ledger with no entries", () => {
    expect(summarizeFilePilotRecovery({ enabled: false, blocked: true, attempts: [{ status: "outcome_unknown" }] })).toBeNull();
    expect(summarizeFilePilotRecovery({ enabled: true, blocked: false, attempts: [{ status: "applied" }] })).toBeNull();
    const stat = summarizeFilePilotRecovery({ enabled: true, blocked: true, attempts: [] });
    expect(filePilotRecoveryMessage(stat!).message).toMatch(/paused/);
  });

  it("requests metadata only after restart and discards an out-of-order old status", async () => {
    const sent: Array<{ id: number; method: string; params?: unknown }> = [];
    const core = createRpcCore((line) => sent.push(JSON.parse(line)));
    const statuses: unknown[] = [];
    const off = observeFilePilotRecovery(core.transport, (s) => statuses.push(s));
    core.emit("sidecar.disconnected", {});
    core.emit("sidecar.reconnected", {});
    expect(sent.map(({ method, params }) => [method, params])).toEqual([[FILE_PILOT_RECOVERY, undefined], [FILE_PILOT_RECOVERY, undefined]]);
    core.dispatch(JSON.stringify({ id: sent[0].id, result: { enabled: false, blocked: false, attempts: [] } }));
    core.dispatch(JSON.stringify({ id: sent[1].id, result: { enabled: true, blocked: true, attempts: [{ status: "outcome_unknown", original: "must not be shown" }] } }));
    await Promise.resolve();
    expect(statuses).toEqual([{ blocked: true, unknownCount: 1 }]);
    off();
  });

  it("does not mark a crashed local tool as successful", () => {
    let turns = reduceTurns({}, "turn.start", { turnId: "a" }, 1);
    turns = reduceTurns(turns, "step", { turnId: "a", id: "step-1", kind: "tool", tool: "edit_file", status: "running" }, 2);
    const stopped = reduceTurns(turns, "sidecar.disconnected", {}, 3);
    expect(stopped.a).toMatchObject({ done: true, outcome: "interrupted", endedAt: 3, steps: [{ id: "step-1", status: "unreported", detail: "Interrupted; outcome unknown." }] });
  });
});

it("does not warn for a healthy running write, but warns for uncertain ownership", () => {
  const attempts = [{ status: "running" }];
  expect(summarizeFilePilotRecovery({ enabled: true, blocked: true, blockedReason: "running", attempts })).toBeNull();
  expect(summarizeFilePilotRecovery({ enabled: true, blocked: true, blockedReason: "owner_uncertain", attempts })).toEqual({ blocked: true, unknownCount: 0 });
  expect(summarizeFilePilotRecovery({ enabled: true, blocked: true, blockedReason: "running", attempts: [...attempts, { status: "outcome_unknown" }] })).toEqual({ blocked: true, unknownCount: 1 });
});
