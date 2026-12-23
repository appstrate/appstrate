// SPDX-License-Identifier: Apache-2.0

import { useId, useState, type Dispatch } from "react";
import { ChevronUpIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import { RunDuration } from "../../components/run-duration";
import { AgentLine } from "./conversation-agents-tab";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { useConversationAgentNames, useConversationGoingLaunches } from "./use-conversation-lists";

/** The agents the unfolded band lists, before the link to the panel's tab. */
const LISTED_AGENTS = 3;

/**
 * Stands on the composer while agents the conversation launched go, whether the assistant answers
 * or waits for them: how many, since when, and, unfolded, each one's line, which opens its page in
 * the context panel. `count` is the conversation's own (`active_runs`): the runs are read for the
 * rest, by a reader who may.
 */
export function RunningAgentsBand({
  conversationId,
  count,
  dispatch,
}: {
  conversationId: string;
  count: number;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const listId = useId();
  const runs = useConversationGoingLaunches(conversationId);
  const names = useConversationAgentNames(open);
  const starts = runs.flatMap((run) => run.started_at ?? []).sort();
  const listed = open ? runs.slice(0, LISTED_AGENTS) : [];
  return (
    <section
      aria-label={t("agentsBand.running", { count })}
      data-testid="chat-running-agents"
      className="bg-card mx-3 overflow-hidden rounded-t-xl border border-b-0"
    >
      <div className="bg-primary/5">
        <div className="desktop-pointer:min-h-8 flex min-h-11 items-center gap-2 pr-1 pl-3 text-sm">
          <Spinner className="text-primary size-3.5 shrink-0" />
          <span className="min-w-0 truncate font-medium">{t("agentsBand.running", { count })}</span>
          {starts[0] ? (
            <RunDuration
              status="running"
              startedAt={starts[0]}
              duration={null}
              className="shrink-0"
            />
          ) : null}
          {runs.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground desktop-pointer:h-6 ml-auto h-10 gap-1 px-2 text-xs"
              aria-expanded={open}
              aria-controls={listId}
              onClick={() => setOpen(!open)}
            >
              {t("agentsBand.details")}
              <ChevronUpIcon
                className={cn(
                  "duration-fast ease-surface size-3.5 transition-transform",
                  open && "rotate-180",
                )}
              />
            </Button>
          ) : null}
        </div>
        <div id={listId} hidden={listed.length === 0} className="border-t">
          {listed.map((run) => (
            <AgentLine
              key={run.id}
              run={run}
              lines={{
                names,
                onOpen: ({ id }) => dispatch({ type: "show-page", page: { kind: "agent", id } }),
              }}
            />
          ))}
          {count > LISTED_AGENTS ? (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="text-muted-foreground desktop-pointer:h-8 h-11 px-4 text-xs underline"
              onClick={() => dispatch({ type: "select-tab", tab: "agents" })}
            >
              {t("agentsBand.seeAll", { count })}
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
