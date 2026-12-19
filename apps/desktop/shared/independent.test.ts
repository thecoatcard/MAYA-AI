import { describe, expect, it } from "vitest";
import { independentRequest } from "./independent.js";

describe("spoken Composio connection status", () => {
  it.each([
    ["I just wanted to know like if I'm connected with my Gmail through Compose or not. Can we just check it?", "gmail"],
    ["Check if Gmail is connected through Composio.", "gmail"],
    ["Can you check whether Notion is connected via Composio?", "notion"],
    ["I want to know if I’m connected to GitHub through Composio or not.", "github"],
    ["Check my Gmail connection through Composio.", "gmail"],
  ])("uses a metadata read for %s", (request, toolkit) => {
    expect(independentRequest(request)).toEqual({ kind: "status", toolkit });
  });

  it.each([
    'Check if Gmail is connected through Composio and read my mail.',
    'Check if Gmail is connected through Composio. Connect it if needed.',
    'Check if Gmail is connected through Compose or not, and if not send an email.',
    'Check if Gmail is connected through Composio? Then read my inbox.',
    '"Check if Gmail is connected through Composio."',
    'Check if Gmail is connected through Composio.\nDelete a draft.',
    'Check if Gmail and Notion are connected through Composio.',
    'Check if Gmail is connected through Outlook.',
    'Check if I’m connected to Gmail through Compose or not. Can we just check it? Email me the result.',
  ])("does not promote an ambiguous or compound request: %s", request => {
    expect(independentRequest(request)).toBeUndefined();
  });
});
