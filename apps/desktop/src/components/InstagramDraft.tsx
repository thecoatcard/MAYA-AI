import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { INSTAGRAM_HISTORY_LIMIT, INSTAGRAM_MESSAGE_LIMIT } from "../../shared/instagram.mjs";
import { copyText } from "../lib/clipboard.js";
import { Banner, Button, Dialog, FormField, Stack, Textarea } from "../ui/index.js";
import { useApp } from "../workbench/appContext.js";

const OpenDraftContext = createContext<(() => void) | null>(null);
export const useOpenInstagramDraft = () => useContext(OpenDraftContext);

export function InstagramDraftProvider({ children }: { children: ReactNode }) {
  const [selection, setSelection] = useState<string | null>(null);
  const open = useCallback(() => setSelection((current) => current ?? ""), []);
  useEffect(() => window.coatcard?.instagram?.onSelection((text) => {
    if (typeof text !== "string" || !text.trim() || text.length > INSTAGRAM_MESSAGE_LIMIT) return;
    setSelection((current) => current ?? text);
  }), []);
  return (
    <OpenDraftContext.Provider value={open}>
      {children}
      {selection !== null && <InstagramDraft initialText={selection} onClose={() => setSelection(null)} />}
    </OpenDraftContext.Provider>
  );
}

function InstagramDraft({ initialText, onClose }: { initialText: string; onClose: () => void }) {
  const { tp } = useApp();
  const [text, setText] = useState(initialText);
  const [history, setHistory] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [generated, setGenerated] = useState(false);

  async function generate() {
    if (busy || !text.trim()) return;
    setBusy(true);
    setError("");
    setCopied(false);
    try {
      const result = await tp.request<{ draft: string }>("instagram.draft", { text, history: history.trim() || undefined }, 45_000);
      if (typeof result?.draft !== "string" || !result.draft.trim()) throw new Error("Missing draft.");
      setDraft(result.draft);
      setGenerated(true);
    } catch {
      setError("Maya couldn’t generate a draft. Try again or check your Gemini connection in Settings.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    const ok = await copyText(draft);
    setCopied(ok);
    setError(ok ? "" : "Couldn’t copy automatically. Select and copy the draft text.");
  }

  function resetDraft() {
    setDraft("");
    setGenerated(false);
    setCopied(false);
    setError("");
  }

  return (
    <Dialog open title="Draft an Instagram reply" onClose={onClose} busy={busy} error={error}
      description="Review the message and any earlier chat you pasted. Generate draft shares both with your configured Gemini service. The draft stays in this dialog."
      footer={<>
        <Button variant="secondary" disabled={busy} onClick={onClose}>Close</Button>
        {generated && <Button variant="secondary" disabled={busy || !draft.trim()} onClick={() => void copy()}>Copy draft</Button>}
        <Button variant="primary" loading={busy} disabled={!text.trim()} onClick={() => void generate()}>{generated ? "Regenerate" : "Generate draft"}</Button>
      </>}>
      <Stack>
        <FormField label="Instagram message" hint="Select a DM in Instagram or paste its text here. Remove details you don’t want to share." required>
          <Textarea data-autofocus value={text} maxLength={INSTAGRAM_MESSAGE_LIMIT} rows={4} disabled={busy}
            onChange={(event) => { setText(event.target.value); resetDraft(); }} />
        </FormField>
        <FormField label="Earlier messages (optional)" hint="Paste relevant messages from this same DM, oldest first. Label who said what if it isn’t clear.">
          <Textarea value={history} maxLength={INSTAGRAM_HISTORY_LIMIT} rows={3} disabled={busy}
            onChange={(event) => { setHistory(event.target.value); resetDraft(); }} />
        </FormField>
        {generated && (
          <FormField label="Reply draft" hint="Edit it here, then copy it back to Instagram to send.">
            <Textarea value={draft} rows={4} maxLength={2000} disabled={busy}
              onChange={(event) => { setDraft(event.target.value); setCopied(false); }} />
          </FormField>
        )}
        {copied && <Banner tone="success">Draft copied.</Banner>}
      </Stack>
    </Dialog>
  );
}
