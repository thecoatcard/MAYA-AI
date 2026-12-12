import { useCallback, useEffect, useRef, useState } from "react";
import { useTransport } from "../hooks/useTransport.js";
import { useEnter } from "../hooks/useMotion.js";
import { AlertIcon, SpinnerIcon } from "./Icons.js";
import { Button, Tag } from "../ui/index.js";

export interface ComposioConnectReq {
  id: string;
  toolkit: string;
  appName: string;
  turnId?: string;
}

interface Props {
  req: ComposioConnectReq;
  onReply: (id: string, connected: boolean) => void;
}

export function isSecureOAuthUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

export function ComposioConnectCard({ req, onReply }: Props) {
  const transport = useTransport();
  const ref = useRef<HTMLElement>(null);
  useEnter(ref, "fadeUp");
  const [phase, setPhase] = useState<"idle" | "connecting" | "authorizing" | "checking">("idle");
  const [error, setError] = useState("");
  const settledRef = useRef(false);
  const checkingRef = useRef(false);

  const finishConnected = useCallback(() => {
    if (settledRef.current) return;
    settledRef.current = true;
    onReply(req.id, true);
  }, [onReply, req.id]);

  const checkStatus = useCallback(async (manual: boolean) => {
    if (settledRef.current || checkingRef.current) return;
    checkingRef.current = true;
    if (manual) { setPhase("checking"); setError(""); }
    try {
      const page = await transport.request<{ items?: { slug?: string; connected?: boolean; isNoAuth?: boolean }[] }>("composio.toolkits", { search: req.toolkit }, 25_000);
      const match = page.items?.find((item) => item.slug?.toLowerCase() === req.toolkit.toLowerCase());
      if (match?.connected || match?.isNoAuth) {
        finishConnected();
        return;
      }
      if (manual) {
        setPhase("authorizing");
        setError(`${req.appName} is not connected yet. Finish authorizing in your browser and try again.`);
      }
    } catch (e: any) {
      if (manual) {
        setPhase("authorizing");
        setError(e?.message ?? "Could not check connection status.");
      }
    } finally {
      checkingRef.current = false;
    }
  }, [finishConnected, req.appName, req.toolkit, transport]);

  useEffect(() => {
    if (phase !== "authorizing") return;
    const timer = window.setInterval(() => { void checkStatus(false); }, 2500);
    const onFocus = () => { void checkStatus(false); };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [checkStatus, phase]);

  const connect = async () => {
    setPhase("connecting");
    setError("");
    try {
      const link = await transport.request<{ id: string; redirectUrl?: string }>("composio.connect", { toolkit: req.toolkit }, 25_000);
      if (!isSecureOAuthUrl(link.redirectUrl)) throw new Error("No secure authorization link was returned.");
      if (settledRef.current) return;
      if (window.coatcard?.openExternal) {
        await window.coatcard.openExternal(link.redirectUrl);
      } else {
        const win = window.open(link.redirectUrl, "_blank", "noopener,noreferrer");
        if (!win) throw new Error("Could not open authorization link. Allow pop-ups and try again.");
      }
      if (!settledRef.current) setPhase("authorizing");
    } catch (e: any) {
      if (settledRef.current) return;
      setPhase("idle");
      setError(e?.message ?? "Could not start connection.");
    }
  };

  return (
    <section ref={ref} className="int perm external" data-tone="info" role="dialog" aria-label={`Connect ${req.appName}`}>
      <div className="int-head">
        <AlertIcon size={16} />
        <span className="int-title"><b>{req.appName}</b> is not connected</span>
        <Tag tone="info">App required</Tag>
      </div>
      <p className="muted small">
        {phase === "authorizing" || phase === "checking"
          ? `Finish authorizing ${req.appName} in your browser. Maya will continue your request automatically once connected.`
          : `Connect ${req.appName} to continue this request in the current chat.`}
      </p>
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="int-actions">
        {phase === "idle" && (
          <Button variant="primary" size="sm" onClick={() => void connect()}>Connect {req.appName}</Button>
        )}
        {phase === "connecting" && (
          <Button variant="primary" size="sm" disabled><SpinnerIcon size={14} className="spin" /> Opening…</Button>
        )}
        {(phase === "authorizing" || phase === "checking") && (
          <Button variant="primary" size="sm" disabled={phase === "checking"} onClick={() => void checkStatus(true)}>
            {phase === "checking" ? <><SpinnerIcon size={14} className="spin" /> Checking…</> : "Check & continue"}
          </Button>
        )}
        <Button size="sm" onClick={() => { settledRef.current = true; onReply(req.id, false); }}>Cancel</Button>
      </div>
    </section>
  );
}
