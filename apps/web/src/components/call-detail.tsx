// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's action and the calls it sent to the service, the one thing the run Journal and an
 * integration's « Appels » both open: an action has any number of calls, a call at most one known
 * action.
 */

import { Suspense } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { Fact, FactGrid } from "@appstrate/ui/components/fact-grid";
import { ToolCallDetail } from "@appstrate/ui/transcript/tool-response-detail";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { useCaller } from "../hooks/use-caller";
import type { IntegrationCall } from "../hooks/use-integration-usage";
import { useTranscriptWords, type ActionReading } from "../hooks/use-run-transcript";
import { useSpansSpaces } from "../hooks/use-spans-spaces";
import { formatDateField } from "../lib/format-date";
import { formatDuration } from "../lib/format-duration";
import { requestText, resultLabel, toolText } from "../lib/integration-calls";
import { ActorLabel } from "./actor-label";
import { CallerIdentity } from "./caller-identity";
import { TextSkeleton } from "./loading-skeletons";
import { ErrorState } from "./page-states";
import { SpaceNameOf } from "./space-name";

export function CallDetail({
  calls,
  more = false,
  action,
}: {
  calls: readonly IntegrationCall[];
  /** The action made more calls than these, its latest. */
  more?: boolean | undefined;
  /** Absent: the call belongs to no known action, so its arguments and response are not known. */
  action?: ActionReading | undefined;
}) {
  const { t } = useTranslation("settings");
  return (
    <>
      {calls.length === 1 && <CallFacts call={calls[0]!} />}
      {action ? (
        // The transcript's words (`chat`) may still be on their way: the facts stay meanwhile.
        <Suspense fallback={<ActionSkeleton />}>
          <ActionDetail action={action} />
        </Suspense>
      ) : (
        <Unread>{t("integration.usage.call.actionUnknown")}</Unread>
      )}
      {calls.length > 1 && <CallLines calls={calls} more={more} />}
    </>
  );
}

/** The calls of an action that made several (an upload in chunks), under it: they can be many. */
function CallLines({ calls, more }: { calls: readonly IntegrationCall[]; more: boolean }) {
  const { t } = useTranslation("settings");
  return (
    <section className="flex flex-col gap-1">
      <h4 className="text-muted-foreground text-xs font-medium">
        {t(more ? "integration.usage.call.latestOfAction" : "integration.usage.call.ofAction", {
          count: calls.length,
        })}
      </h4>
      <ol className="divide-y border-y">
        {calls.map((call) => (
          <li key={call.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs">
            <CallResult call={call} />
            <span className="min-w-0 font-mono break-words">{toolText(call)}</span>
            <span className="text-muted-foreground ml-auto tabular-nums">
              {formatDuration(call.duration_ms)} · {formatDateField(call.createdAt, "seconds")}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function CallFacts({ call }: { call: IntegrationCall }) {
  const { t } = useTranslation(["settings", "common"]);
  const callerOf = useCaller();
  const spanning = useSpansSpaces();
  const request = requestText(call);
  return (
    <FactGrid className="grid-cols-2 gap-x-4 gap-y-3">
      <Fact label={t("integration.usage.column.result")} className="col-span-2">
        <CallResult call={call} />
      </Fact>
      <Fact label={t("integration.usage.column.caller")}>
        <CallerIdentity caller={callerOf(call)} wrap />
      </Fact>
      <Fact label={t("integration.usage.column.actor")}>
        {call.actor_name ? (
          <ActorLabel
            actor_type={call.actor_type}
            actor_name={call.actor_name}
            iconSize="size-3.5"
          />
        ) : (
          "—"
        )}
      </Fact>
      {call.tool_name !== null && (
        <Fact label={t("integration.usage.column.tool")}>
          <span className="font-mono text-xs">{call.tool_name}</span>
        </Fact>
      )}
      <Fact label={t("integration.usage.column.connection")}>{call.connection_label ?? "—"}</Fact>
      {spanning && (
        <Fact label={t("common:table.column.space")}>
          <SpaceNameOf spaceId={call.spaceId} fallback="—" />
        </Fact>
      )}
      <Fact label={t("integration.usage.column.date")}>
        <span className="tabular-nums">{formatDateField(call.createdAt, "seconds")}</span>
      </Fact>
      <Fact label={t("integration.usage.column.duration")}>
        <span className="tabular-nums">{formatDuration(call.duration_ms)}</span>
      </Fact>
      {request && (
        <Fact label={t("integration.usage.column.request")}>
          <span className="font-mono text-xs">{request}</span>
        </Fact>
      )}
    </FactGrid>
  );
}

/** How a call ended, in a list's cell and in its detail. */
export function CallResult({ call }: { call: IntegrationCall }) {
  const { t } = useTranslation("settings");
  const text = t(resultLabel(call), { status: call.outcome });
  const status = /^\d/.test(call.outcome) && !text.includes(call.outcome);
  return (
    <Badge
      variant={call.failed ? "failed" : call.outcome === "cancelled" ? "cancelled" : "success"}
      className="relative z-10 block w-fit max-w-full truncate"
      title={status ? `${text} (${call.outcome})` : text}
    >
      {text}
    </Badge>
  );
}

const ActionSkeleton = () => <TextSkeleton lines={5} />;

const Unread = ({ children }: { children: string }) => (
  <p className="text-muted-foreground text-sm">{children}</p>
);

function ActionDetail({ action }: { action: ActionReading }) {
  const { t } = useTranslation("settings");
  const words = useTranscriptWords();
  switch (action.state) {
    case "reading":
      return <ActionSkeleton />;
    case "unavailable":
      return <Unread>{t("integration.usage.call.actionUnavailable")}</Unread>;
    case "several":
      return <Unread>{t("integration.usage.call.severalActions")}</Unread>;
    case "failed":
      return <ErrorState error={action.error} compact />;
    case "read":
      return (
        <TranscriptTextContext value={words}>
          <ToolCallDetail item={action.item} />
        </TranscriptTextContext>
      );
  }
}
