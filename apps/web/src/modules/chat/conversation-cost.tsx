// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { useSessionDetail } from "@appstrate/module-chat/unread";
import { cn } from "@appstrate/ui/cn";
import { formatCompactTokens } from "@appstrate/ui/context-window";
import { isCostKnown, summarySpend, totalSpend, type Spend } from "../../components/run-cost";
import { SpendReadout } from "../../components/run-total-cost";
import { SkeletonLine } from "../../components/skeleton-line";
import { useAdmittingSpaces } from "../../hooks/use-spans-spaces";
import { errorMessage } from "../../lib/mutation-error";
import { readShown, useConversationRunsSummary } from "./use-conversation-lists";

type Session = NonNullable<ReturnType<typeof useSessionDetail>["data"]>;

/** Who spent, each its shade in the bar and beside its line. */
const SHADE = {
  assistant: "bg-primary",
  agents: "bg-primary/65",
  subAgents: "bg-primary/40",
} as const;
type Spender = keyof typeof SHADE;

interface Part {
  spender: Spender;
  label: string;
  spend: Spend;
}

/** How the amount divides between its parts. The lines below say the same in figures. */
function CostBar({ parts }: { parts: readonly Part[] }) {
  const { cost: total } = totalSpend(parts.map(({ spend }) => spend));
  if (!total) return null;
  return (
    <div aria-hidden className="flex h-1.5 gap-0.5 overflow-hidden rounded-full">
      {parts.map(({ spender, spend }) =>
        spend.cost ? (
          <span
            key={spender}
            className={cn("min-w-1", SHADE[spender])}
            style={{ flex: spend.cost / total }}
          />
        ) : null,
      )}
    </div>
  );
}

function CostLine({
  part: { spender, label, spend },
  onOpen,
  children,
}: {
  part: Part;
  /** Shows what the line sums up. */
  onOpen?: () => void;
  children?: ReactNode;
}) {
  return (
    <li
      className={cn(
        "relative -mx-2 flex items-start gap-2 rounded-md px-2 py-1",
        onOpen &&
          "hover:bg-muted/50 desktop-pointer:min-h-0 min-h-11 items-center transition-colors",
      )}
    >
      <span className="flex h-5 items-center">
        <span aria-hidden className={cn("size-2 rounded-xs", SHADE[spender])} />
      </span>
      <div className="min-w-0 flex-1">
        {onOpen ? (
          <button
            type="button"
            className="text-foreground focus-visible:after:ring-ring text-left font-normal after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:ring-2"
            onClick={onOpen}
          >
            {label}
          </button>
        ) : (
          label
        )}
        {children}
      </div>
      {/* Over the line's own target: the caveat of the amount opens on it. */}
      <span className="relative tabular-nums">
        <SpendReadout spend={spend} />
      </span>
    </li>
  );
}

/** What the assistant's own calls consumed. */
function TokensLine({ usage }: Pick<Session, "usage">) {
  const { t, i18n } = useTranslation("chat");
  const read =
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0);
  const generated = usage.output_tokens ?? 0;
  if (read + generated === 0) return null;
  return (
    <span className="text-muted-foreground block text-xs">
      {t("context.cost.tokens", {
        read: formatCompactTokens(read, i18n.language),
        generated: formatCompactTokens(generated, i18n.language),
      })}
    </span>
  );
}

/**
 * What the conversation cost so far, then, once it launched agents, how that divides between the
 * assistant's own calls, those agents and the ones below them. It covers the agents the reader
 * reads, as the Agents tab does. Nothing is drawn while nothing was spent.
 */
export function ConversationCost({
  session: { id, usage, cost, cost_pricing_status },
  active,
  className,
  onShowAgents,
}: {
  session: Session;
  active: boolean;
  className: string;
  onShowAgents: () => void;
}) {
  const { t } = useTranslation("chat");
  const headingId = useId();
  const readsRuns = useAdmittingSpaces("runs", "chat").length > 0;
  const every = useConversationRunsSummary(id, active);
  const launchedSome = (every.data?.total ?? 0) > 0;
  const launched = useConversationRunsSummary(id, active && launchedSome, "root");
  const below = useConversationRunsSummary(id, active && launchedSome, "sub");
  const reads = launchedSome ? [every, launched, below] : readsRuns ? [every] : [];

  const own: Spend = { cost, pricingStatus: cost_pricing_status, inFlight: false };
  const total = totalSpend(every.data ? [own, summarySpend(every.data)] : [own]);
  const agentsPart = (spender: Spender, label: string, sum: typeof every.data): Part[] =>
    sum && sum.total > 0
      ? [{ spender, label: t(label, { count: sum.total }), spend: summarySpend(sum) }]
      : [];
  const parts: Part[] = [
    { spender: "assistant", label: t("context.cost.assistant"), spend: own },
    ...agentsPart("agents", "context.cost.agents", launched.data),
    ...agentsPart("subAgents", "transcript.run.subAgents", below.data),
  ];

  const waiting = reads.some((read) => readShown(read) === "pending");
  const failure = reads.find((read) => readShown(read) === "error")?.error;
  const divided = launchedSome || !!failure;
  if (!waiting && !divided && !isCostKnown(total)) return null;
  return (
    <section className={cn(className, "text-sm")} aria-labelledby={headingId}>
      <div className="flex items-baseline justify-between gap-x-3">
        <h3 id={headingId} className="font-semibold">
          {t("context.cost.title")}
        </h3>
        {/* Without the agents' share, the assistant's alone would pass for the total. */}
        {every.data || !readsRuns ? (
          <p className="font-semibold tabular-nums">
            <SpendReadout spend={total} />
          </p>
        ) : waiting ? (
          <SkeletonLine className="w-16" />
        ) : null}
      </div>
      {divided ? (
        <>
          {waiting || failure ? null : <CostBar parts={parts} />}
          <ul>
            {parts.map((part) =>
              part.spender === "assistant" ? (
                <CostLine key={part.spender} part={part}>
                  <TokensLine usage={usage} />
                </CostLine>
              ) : (
                <CostLine key={part.spender} part={part} onOpen={onShowAgents} />
              ),
            )}
            {waiting ? (
              <li className="py-1">
                <SkeletonLine className="w-1/2" />
              </li>
            ) : null}
          </ul>
        </>
      ) : (
        <TokensLine usage={usage} />
      )}
      {failure ? <p className="text-muted-foreground text-xs">{errorMessage(failure)}</p> : null}
    </section>
  );
}
