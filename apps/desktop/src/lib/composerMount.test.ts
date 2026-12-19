import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Composer } from "../components/Composer.js";

vi.mock("../hooks/useTransport.js", () => ({ useTransport: () => ({}) }));
vi.mock("../hooks/useSuggest.js", () => ({ useSuggest: () => ({ aria: {}, state: {} }) }));

it("mounts the actual Composer after initializing its file and image draft state", () => {
  const html = renderToStaticMarkup(createElement(Composer, {
    draftScope: "synthetic", value: "saved draft", onChange() {}, busy: false,
    voiceOn: false, voiceLive: false, voiceMicActive: false, voiceStatus: "",
    onToggleVoice() {}, muted: false, onToggleMute() {}, onSend() {}, async onRunTask() { return false; }, onAbort() {}, onNotice() {},
  }));
  expect(html).toContain("saved draft");
  expect(html).toContain("Send message");
});
