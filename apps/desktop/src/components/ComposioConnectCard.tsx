import { useLayoutEffect, useMemo, useState } from "react";
import type { Transport } from "../transport.js";
import {
  COMPOSIO_REQUEST_MS, COMPOSIO_TOOLKITS, createComposioWatch, type ComposioConnectionRequired, type ConnectAttempt,
} from "../lib/composioChatConnection.js";

interface Props {
  request: ComposioConnectionRequired;
  tp: Pick<Transport, "request">;
  isCurrent: (request: ComposioConnectionRequired) => boolean;
  onContinue: () => void;
  onDismiss: () => void;
}

export function ComposioConnectCard({ request, tp, isCurrent, onContinue, onDismiss }: Props) {
  const [state, setState] = useState<ConnectAttempt>({stage:"idle"});
  const name = COMPOSIO_TOOLKITS[request.toolkit];
  const flow = useMemo(() => createComposioWatch({
    async authorize() {
      if (!isCurrent(request)) throw new Error("Connection scope changed.");
      const response = await tp.request<{redirectUrl?: string}>("composio.connect", {toolkit:request.toolkit}, COMPOSIO_REQUEST_MS);
      if (!isCurrent(request)) throw new Error("Connection scope changed.");
      return response?.redirectUrl ?? "";
    },
    async open(url) {
      if (!isCurrent(request)) return;
      if (window.coatcard?.openExternal) await window.coatcard.openExternal(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    },
    async status() {
      if (!isCurrent(request)) return "unknown";
      const result = await tp.request<{status?:string}>("composio.toolkit-status", {toolkit:request.toolkit}, COMPOSIO_REQUEST_MS);
      if (!isCurrent(request)) return "unknown";
      return result?.status === "connected" ? "connected" : result?.status === "disconnected" ? "not-connected" : "unknown";
    },
  }, update => { if (isCurrent(request)) setState(update); }), [tp, request, isCurrent]);
  useLayoutEffect(() => () => flow.invalidate(), [flow]);

  const active = state.stage === "starting" || state.stage === "waiting";
  return <section className="dock-blocks" aria-label={`${name} connection`}>
    <div className="int">
      <strong>{state.stage === "connected" ? `${name} connected` : `Connect ${name} through Composio`}</strong>
      <p role="status">{state.stage === "idle" ? `${name} is not connected for this account. This request stopped before an app action ran.`
        : state.stage === "starting" ? "Requesting a secure authorization link…"
        : state.stage === "waiting" ? `Waiting for AiMagic to confirm authorization for ${name}. ${state.url ? "Finishing in the browser does not resume this request." : "The previous authorization was not confirmed; no new link has been requested."}`
        : state.stage === "connected" ? "Connection confirmed. Continue in chat when you’re ready. Nothing has been rerun."
        : state.stage === "timed-out" ? "Connection was not confirmed in two minutes. Use Check again without starting a new authorization."
        : state.stage === "cancelled" ? "Stopped checking. Authorization may still have started or completed."
        : state.stage === "not-sent" ? "The authorization request was not sent. You can retry when ready."
        : "Could not confirm whether authorization started. Check the connection before starting another authorization elsewhere."}</p>
      {"url" in state && state.url && <a href={state.url} target="_blank" rel="noopener noreferrer" onClick={e => { if (!isCurrent(request)) e.preventDefault(); }}>Open {name} authorization in browser</a>}
      <div className="set-actions">
        {state.stage === "idle" && <button type="button" className="btn small" aria-label={`Connect ${name}`} onClick={() => void flow.start()}>Connect {name}</button>}
        {active && <button type="button" className="btn small" onClick={flow.cancel}>Stop checking</button>}
        {(state.stage === "timed-out" || state.stage === "cancelled" || state.stage === "uncertain") && <button type="button" className="btn small" onClick={() => void flow.checkAgain()}>Check again</button>}
        {state.stage === "not-sent" && <button type="button" className="btn small" onClick={() => void flow.start()}>Retry authorization</button>}
        {state.stage === "connected" && <button type="button" className="btn small" onClick={() => { if (isCurrent(request)) onContinue(); }}>Continue in chat</button>}
        <button type="button" className="btn quiet small" onClick={() => { flow.invalidate(); onDismiss(); }}>Dismiss</button>
      </div>
    </div>
  </section>;
}
