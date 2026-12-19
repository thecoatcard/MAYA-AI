import { useEffect, useRef, useState } from "react";
import type { UiError } from "../lib/errors.js";
import { retryCountdown } from "../lib/errors.js";
import { ChevronDown, RefreshIcon } from "./Icons.js";
import { Banner, Button, type BannerTone } from "../ui/index.js";
import { useEnter } from "../hooks/useMotion.js";

/** Authentication failures are errors; quota, overload and network problems are warnings that usually pass. */
export const toneOf = (kind: string): BannerTone => (kind === "models_auth" || kind === "auth" ? "error" : "warn");

export function watchRetryCountdown(until: number, onChange: (left: number) => void, now = Date.now) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    const left = Math.max(0, until - now());
    onChange(left);
    if (left > 0) timeout = setTimeout(tick, Math.min(1000, left));
  };
  tick();
  return () => clearTimeout(timeout);
}

/** A failure in the thread: a Banner aligned with the assistant text. Title, one sentence, hint, "Try again" (counts down when a wait is known), collapsible details. */
export function ErrorCard({ error, onRetry, anchor }: { error: UiError; onRetry?: () => void; /** chat item id, so Problems can scroll here */ anchor?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEnter(ref, "slideIn");
  const [until] = useState(() => (error.retryAfterMs ? Date.now() + error.retryAfterMs : 0));
  const [left, setLeft] = useState(error.retryAfterMs ?? 0);
  useEffect(() => {
    if (!until) return;
    return watchRetryCountdown(until, setLeft);
  }, [until]);
  const wait = retryCountdown(left);
  const canRetry = error.retryable && !!onRetry;
  return (
    <div ref={ref} data-item-id={anchor} className={`chat-err kind-${error.kind}`}>
      <Banner tone={toneOf(error.kind)} title={error.title}
        actions={canRetry ? <Button variant="secondary" size="sm" iconLeading={<RefreshIcon size={14} />} disabled={!!wait} onClick={onRetry}>{wait ? `Try again in ${wait}` : "Try again"}</Button> : undefined}>
        <p>{error.message}</p>
        {error.hint && <p className="err-hint">{error.hint}</p>}
        {(error.detail || error.requestId) && (
          <details className="err-details">
            <summary><ChevronDown size={14} />Details</summary>
            {error.detail && <code>{error.detail}</code>}
            {error.requestId && <p>Support request ID: <code>{error.requestId}</code></p>}
          </details>
        )}
      </Banner>
    </div>
  );
}
