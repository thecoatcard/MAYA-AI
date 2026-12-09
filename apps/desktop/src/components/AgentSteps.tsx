import { toolLabel } from "../lib/toolLabels.js";
import type { ChildStep } from "../lib/extensions.js";
import { LockIcon, SparkleIcon, XCircleIcon } from "./Icons.js";

const STATUS = { run: "ran", denied: "denied", error: "failed" } as const;

/** Steps a custom agent took, shown indented under the spawn_agent step that started it. */
export function AgentSteps({ steps }: { steps: ChildStep[] }) {
  if (!steps.length) return null;
  const names = [...new Set(steps.map((s) => s.agent))];
  return (
    <ul className="agent-steps" aria-label={`Steps taken by the ${names.join(", ")} agent`}>
      {steps.map((s) => (
        <li key={s.id} className={`agent-step ${s.status}`}>
          <span className="agent-step-ic" role="img" aria-label={STATUS[s.status]}>
            {s.status === "denied" ? <LockIcon size={13} /> : s.status === "error" ? <XCircleIcon size={13} /> : <SparkleIcon size={13} />}
          </span>
          <span className="agent-step-name" title="Custom agent">{s.agent}</span>
          <span className="agent-step-tool">{toolLabel(s.tool)}</span>
          {s.detail && <code className="agent-step-detail mono">{s.detail}</code>}
        </li>
      ))}
    </ul>
  );
}
