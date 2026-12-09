import { useRef, useState } from "react";
import { useEnter } from "../hooks/useMotion.js";
import type { Step } from "../hooks/useTurns.js";
import { fmtDuration } from "../lib/format.js";
import { toolIconKey, toolLabel, type ToolIconKey } from "../lib/toolLabels.js";
import { approvalChip } from "../lib/permissions.js";
import { useStepOutput } from "../hooks/useToolOutput.js";
import { Tag } from "../ui/index.js";
import { TerminalOutput } from "./TerminalOutput.js";
import { AgentSteps } from "./AgentSteps.js";
import { BrainIcon, CheckIcon, DocIcon, PencilIcon, FileIcon, ListIcon, LockIcon, MailIcon, PdfIcon, QuestionIcon, SlidesIcon, SpinnerIcon, TableIcon, TasksIcon, TerminalIcon, ToolIcon, XCircleIcon, GlobeIcon } from "./Icons.js";

const ICONS: Record<ToolIconKey, typeof ToolIcon> = {
  slides: SlidesIcon, doc: DocIcon, table: TableIcon, pdf: PdfIcon, file: FileIcon, edit: PencilIcon, list: ListIcon,
  terminal: TerminalIcon, mail: MailIcon, tasks: TasksIcon, brain: BrainIcon, ask: QuestionIcon, web: GlobeIcon, tool: ToolIcon,
};

const STATUS_TEXT = { running: "running", done: "done", error: "failed", denied: "denied" } as const;

function StatusMark({ status }: { status: Step["status"] }) {
  if (status === "running") return <SpinnerIcon size={14} className="spin" />;
  if (status === "error") return <XCircleIcon size={14} />;
  if (status === "denied") return <LockIcon size={14} />;
  return <CheckIcon size={14} />;
}

const LONG = 220;

/** One line per step: icon, title, outcome, duration, then the detail cut to one line. Output and sub-agent steps open below the line. */
export function StepRow({ step, compact, fresh = false }: { step: Step; compact?: boolean; fresh?: boolean }) {
  const [more, setMore] = useState(false);
  const li = useRef<HTMLLIElement>(null);
  useEnter(li, "fadeUp", fresh);
  const thinking = step.kind === "thinking";
  const Icon = thinking ? BrainIcon : ICONS[toolIconKey(step.tool)];
  const title = thinking ? "Thinking" : toolLabel(step.tool);
  const dur = step.endedAt !== undefined ? fmtDuration(step.endedAt - step.startedAt) : "";
  const detail = step.detail?.trim();
  const output = useStepOutput(step.id);
  const chip = approvalChip(step.approvedBy);
  const long = !!detail && thinking && step.status !== "running" && (detail.length > LONG || detail.split("\n").length > 3);
  const oneLine = !!detail && (!thinking || (long && !more));
  const thought = !!detail && thinking && !oneLine;
  return (
    <li ref={li} className={`step ${step.status} ${compact ? "compact" : ""}`} aria-busy={step.status === "running" || undefined}>
      <span className="step-icon"><Icon size={14} /></span>
      <span className="step-title">{title}</span>
      <span className={`step-status ${step.status}`} role="img" aria-label={STATUS_TEXT[step.status]}><StatusMark status={step.status} /></span>
      {dur && <span className="step-dur">{dur}</span>}
      {step.status === "denied" && <span className="step-dur">denied</span>}
      {chip && <Tag tone="ok" title={chip.title}>{chip.text}</Tag>}
      {oneLine && <code className="step-detail mono" title={detail}>{detail!.replace(/\s*\n\s*/g, " ")}</code>}
      {long && <button type="button" className="linkish" aria-expanded={more} onClick={() => setMore((m) => !m)}>{more ? "Show less" : "Show more"}</button>}
      {(thought || (!thinking && output) || !!step.children?.length) && (
        <div className="step-more">
          {thought && <p className="step-thought">{detail}</p>}
          {!thinking && output && <TerminalOutput output={output} running={step.status === "running"} />}
          {step.children?.length ? <AgentSteps steps={step.children} /> : null}
        </div>
      )}
    </li>
  );
}
