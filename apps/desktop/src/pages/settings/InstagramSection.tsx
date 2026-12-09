import { useState } from "react";
import { useOpenInstagramDraft } from "../../components/InstagramDraft.js";
import { Banner, Button, Cluster, Dialog } from "../../ui/index.js";
import { Group } from "./ui.js";

export function InstagramSection() {
  const api = window.coatcard?.instagram;
  const openDraft = useOpenInstagramDraft();
  const [pending, setPending] = useState<"open" | "clear">();
  const [confirmClear, setConfirmClear] = useState(false);
  const [status, setStatus] = useState<"open-error" | "clear-error" | "cleared">();

  async function run(action: "open" | "clear") {
    if (!api || pending) return;
    setPending(action);
    setStatus(undefined);
    try {
      await api[action]();
      if (action === "clear") {
        setStatus("cleared");
        setConfirmClear(false);
      }
    } catch {
      setStatus(action === "open" ? "open-error" : "clear-error");
    } finally {
      setPending(undefined);
    }
  }

  return (
    <Group title="Instagram" hint={api
      ? "Sign in on Instagram. Its login stays in a separate browser profile on this device. Select a DM and right-click for Draft with Maya, or paste its text below."
      : "Saved Instagram login is available in the desktop app."}>
      <Cluster>
        {api && <Button variant="secondary" loading={pending === "open"} disabled={!!pending} onClick={() => void run("open")}>Open Instagram</Button>}
        {openDraft && <Button variant="secondary" disabled={!!pending} onClick={openDraft}>Draft from pasted text</Button>}
        {api && <Button variant="ghost" disabled={!!pending} onClick={() => { setStatus(undefined); setConfirmClear(true); }}>Clear saved login</Button>}
      </Cluster>
      {status === "open-error" && <Banner tone="error">Instagram couldn’t open. Check your connection and try again.</Banner>}
      {status === "cleared" && <Banner tone="success">Saved Instagram login cleared from this device.</Banner>}
      <Dialog open={confirmClear} title="Clear saved Instagram login?" destructive busy={pending === "clear"}
        description="This closes Maya’s Instagram window and clears its local Instagram site data. You’ll need to sign in again."
        error={status === "clear-error" ? "Couldn’t clear the saved login. Try again." : undefined}
        onClose={() => setConfirmClear(false)} confirmLabel="Clear saved login" onConfirm={() => void run("clear")} />
    </Group>
  );
}
