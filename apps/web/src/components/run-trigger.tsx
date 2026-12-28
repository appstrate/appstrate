// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import {
  User,
  Calendar,
  Key,
  UserCircle,
  Terminal,
  Workflow,
  Globe,
  GitBranch,
  MessageSquare,
  type LucideIcon,
} from "lucide-react";
import type { RelatedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import type { NamedRun } from "../hooks/use-run-agent-name";
import { useRunPageHref } from "../hooks/use-run-page-href";
import { useChatPath } from "../hooks/use-scope";
import { runReference } from "../lib/run-title";
import { getRunTriggerActor, getRunTriggerType, type TriggeredRun } from "../lib/run-trigger";

/** A link of the cell, raised over the row's own. */
const OVER_ROW_LINK_CLASS =
  "focus-visible:outline-ring relative z-10 -my-1.5 flex min-w-0 items-center rounded-sm py-1.5 hover:underline focus-visible:outline-2";

function runnerIcon(kind: string | null | undefined): LucideIcon {
  if (kind === "cli") return Terminal;
  if (kind === "github-action") return Workflow;
  return Globe;
}

function TriggerLine({
  icon: Icon,
  label,
  title,
  children,
}: {
  icon: LucideIcon;
  label: string;
  title?: string;
  children?: ReactNode;
}) {
  return (
    <span
      className={cn(
        "text-muted-foreground inline-flex min-w-0 items-center gap-1 text-xs",
        // Over the table row's link, which would swallow the hover (`data-table.tsx`).
        title && "relative z-10",
      )}
      title={title}
    >
      <Icon size={12} className="shrink-0" />
      <span className="truncate">{label}</span>
      {children}
    </span>
  );
}

/** The run that launched this one, linked where its page opens; the person it runs as is said beside it. */
function OriginRunLine({
  origin,
  agentName,
  actor,
}: {
  origin: RelatedRun;
  agentName: string;
  actor: string | null;
}) {
  const { t } = useTranslation("agents");
  const href = useRunPageHref(origin);
  const label = runReference(agentName, origin);
  const parent = t("run.triggerType.parent");
  const line = (
    <TriggerLine
      icon={GitBranch}
      label={label}
      title={[parent, label, actor].filter(Boolean).join(" · ")}
    >
      <span className="sr-only">{["", parent, actor].filter((s) => s !== null).join(" · ")}</span>
    </TriggerLine>
  );
  if (!href) return line;
  return (
    <Link to={href} state={{ runNumber: origin.runNumber }} className={OVER_ROW_LINK_CLASS}>
      {line}
    </Link>
  );
}

/** The conversation a message is in, which only its reader sees listed. */
function MessageLine({ conversationId }: { conversationId: string }) {
  const { t } = useTranslation("agents");
  const chat = useChatPath();
  return (
    <Link to={chat(conversationId, "all")} className={OVER_ROW_LINK_CLASS}>
      <TriggerLine icon={MessageSquare} label={t("run.triggerType.message")} />
    </Link>
  );
}

/**
 * Displays the run trigger as icon + label. Priority order:
 *
 *   1. A chat message: its conversation
 *   2. Another run: that run, or the person it runs as when the reader may not read it
 *   3. Schedule (cron-driven)
 *   4. End-user impersonation
 *   5. API key (e.g. CI integrations without runner metadata)
 *   6. Runner label (CLI hostname, GitHub Action workflow, …)
 *   7. Dashboard user
 */
export function RunTrigger({
  run,
  agentName,
}: {
  run: TriggeredRun;
  /** What to call the agent of the run that launched this one — see `use-run-agent-name.ts`. */
  agentName: (run: NamedRun) => string;
}) {
  const { t } = useTranslation("agents");
  if (run.message_session_id) return <MessageLine conversationId={run.message_session_id} />;
  if (getRunTriggerType(run) === "parent") {
    const parent = t("run.triggerType.parent");
    const actor = getRunTriggerActor(run);
    const origin = run.origin_run;
    if (origin)
      return <OriginRunLine origin={origin} agentName={agentName(origin)} actor={actor} />;
    if (!actor) return <TriggerLine icon={GitBranch} label={parent} />;
    return (
      <TriggerLine icon={GitBranch} label={actor} title={`${parent} · ${actor}`}>
        <span className="sr-only">{` · ${parent}`}</span>
      </TriggerLine>
    );
  }
  if (run.scheduleId) {
    return <TriggerLine icon={Calendar} label={run.schedule_name || t("schedule.unnamed")} />;
  }
  if (run.end_user_name) return <TriggerLine icon={UserCircle} label={run.end_user_name} />;
  if (run.api_key_name) return <TriggerLine icon={Key} label={run.api_key_name} />;
  if (run.runner_name) {
    const tooltip = run.runner_kind ? `${run.runner_name} (${run.runner_kind})` : run.runner_name;
    return (
      <TriggerLine
        icon={runnerIcon(run.runner_kind)}
        label={run.runner_name}
        title={run.user_name ? `${tooltip} · ${run.user_name}` : tooltip}
      >
        {run.user_name ? (
          <>
            <span className="shrink-0">·</span>
            <User size={12} className="shrink-0" />
            <span className="truncate">{run.user_name}</span>
          </>
        ) : null}
      </TriggerLine>
    );
  }
  if (run.user_name) return <TriggerLine icon={User} label={run.user_name} />;
  // Nothing names who launched it (a deleted member or key, a runner with no label): say the
  // kind of launch when the run records one, a dash when it does not.
  const type = getRunTriggerType(run);
  if (type === "manual") return <span className="text-muted-foreground/50">—</span>;
  return <span className="text-muted-foreground text-xs">{t(`run.triggerType.${type}`)}</span>;
}
