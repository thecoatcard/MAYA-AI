import { describe, expect, it } from "vitest";
import { ComposioConnectBroker } from "./composioConnect.js";

describe("ComposioConnectBroker", () => {
  it("emits request and resolves when replied", async () => {
    const events: { event: string; data: any }[] = [];
    const broker = new ComposioConnectBroker((event, data) => events.push({ event, data }));
    const connect = broker.connector("text", { turnId: () => "t1" });

    const pending = connect({ toolkit: "github", appName: "GitHub" });
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toBe("composio.connect.request");
    expect(events[0]!.data).toMatchObject({ toolkit: "github", appName: "GitHub", turnId: "t1" });

    broker.reply({ id: events[0]!.data.id, connected: true });
    await expect(pending).resolves.toEqual({ connected: true });
  });

  it("cancels pending requests on abort and emits cancel event", async () => {
    const events: { event: string; data: any }[] = [];
    const broker = new ComposioConnectBroker((event, data) => events.push({ event, data }));
    const connect = broker.connector("text");

    const pending = connect({ toolkit: "slack", appName: "Slack" });
    const reqId = events[0]!.data.id;
    broker.cancel("text");

    await expect(pending).resolves.toEqual({ connected: false, cancelled: true });
    expect(events[1]).toEqual({ event: "composio.connect.cancel", data: { id: reqId } });
  });
});
