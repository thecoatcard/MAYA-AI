import type { ReactNode } from "react";
import { cx } from "./cx.js";

/** One key cap. Render "Ctrl+B" as two Kbd elements. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) { return <kbd className={cx("ui-kbd", className)}>{children}</kbd>; }

export function KbdCombo({ keys }: { keys: string[] }) { return <span className="ui-kbd-combo">{keys.map((k) => <Kbd key={k}>{k}</Kbd>)}</span>; }
