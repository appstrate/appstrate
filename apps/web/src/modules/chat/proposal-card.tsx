// SPDX-License-Identifier: Apache-2.0

/**
 * A change of its own settings the assistant proposed, in the conversation where it did. Every
 * value comes from the platform; the assistant's own words are its reason alone. Only a click here
 * applies it, all of it or nothing.
 */

import { useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { cn } from "@appstrate/ui/cn";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { ApiError } from "../../api/errors";
import { PendingButton } from "../../components/app-ui/pending-button";
import { Waiting } from "../../components/loading-skeletons";
import { RetryAlert } from "../../components/retry-alert";
import { RoleLimitNotice } from "../../components/role-limit-notice";
import {
  useAnswerProposal,
  useAssistantAccess,
  useAssistantProposal,
  type AssistantProposal,
} from "../../hooks/use-assistant";
import { useSpaceGrant } from "../../hooks/use-permissions";
import { useOwnPersonalSpaceId } from "../../hooks/use-spaces";
import {
  changedItems,
  changedLines,
  detailsAccess,
  type ProposalChange,
  type TextLine,
} from "../../lib/assistant-proposal";
import { formatNumber } from "../../lib/format-number";
import { describeSchedule } from "../../lib/frequency-summary";

type Change<K extends ProposalChange["kind"]> = Extract<ProposalChange, { kind: K }>;
type Access = NonNullable<Change<"integration">["after"]>;
type Schedule = NonNullable<Change<"schedule">["after"]>;

const CARD_CLASS = "border-border bg-card mt-2 mb-6 rounded-lg border p-4 text-sm";

const STATUS = {
  applied: { labelKey: "proposal.applied", variant: "success" },
  refused: { labelKey: "proposal.refused", variant: "pending" },
  out_of_date: { labelKey: "proposal.outOfDate", variant: "warning" },
} as const;

export function ProposalCard({ proposalId }: { proposalId: string }) {
  const { t } = useTranslation("chat");
  const access = useAssistantAccess();
  const { data: proposal, error, refetch } = useAssistantProposal(proposalId);
  if (access === "preview") return <Unread>{t("proposal.previewed")}</Unread>;
  if (access === "refused") {
    return (
      <RoleLimitNotice
        className="my-2"
        refusal={{ refusal: "chat:assistant.roleLimit", needs: ["chat:write"] }}
      />
    );
  }
  if (proposal) return <Proposal proposal={proposal} />;
  if (!error) return <ProposalSkeleton />;
  if (error instanceof ApiError && error.status === 404) {
    return <Unread>{t("proposal.gone")}</Unread>;
  }
  return (
    <RetryAlert
      className="my-2"
      message={t("proposal.unreadable")}
      onRetry={() => void refetch()}
    />
  );
}

function Unread({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground my-2 text-sm">{children}</p>;
}

function ProposalSkeleton() {
  return (
    <Waiting className={cn(CARD_CLASS, "flex flex-col gap-3")}>
      <Skeleton className="h-5 w-40" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-3/4" />
      <div className="flex gap-2">
        <Skeleton className="desktop-pointer:h-8 h-10 w-24 rounded-md" />
        <Skeleton className="desktop-pointer:h-8 h-10 w-24 rounded-md" />
      </div>
    </Waiting>
  );
}

function Proposal({ proposal }: { proposal: AssistantProposal }) {
  const { t } = useTranslation(["chat", "common"]);
  const { status } = proposal;
  const titleId = useId();
  const outcome = useRef<HTMLDivElement>(null);
  const answer = useAnswerProposal(proposal.id);
  // Answered under the reader's eyes, it stays unfolded.
  const [answeredBefore] = useState(status !== "open");
  const { spaceId } = useOwnPersonalSpaceId();
  const permissions = useSpaceGrant(spaceId)?.permissions;
  const missing =
    permissions && proposal.required_permissions.find((need) => !permissions.includes(need));

  const give = (choice: "accept" | "refuse") =>
    // The buttons that held the focus leave with the answer.
    answer.mutate(choice, { onSuccess: () => outcome.current?.focus() });
  // The other answer was given first, in another tab.
  const elsewhere =
    (answer.variables === "accept" && status === "refused") ||
    (answer.variables === "refuse" && status === "applied");

  const changes = (
    <ul className="divide-border divide-y">
      {proposal.changes.map((change, index) => (
        <li key={index} className="py-3 first:pt-0 last:pb-0">
          <ChangeDetail change={change} card={proposal.changes} />
        </li>
      ))}
    </ul>
  );

  return (
    <section
      aria-labelledby={titleId}
      data-testid="proposal-card"
      data-status={status}
      className={cn(CARD_CLASS, "flex flex-col gap-3")}
    >
      <div className="flex min-h-5 flex-wrap items-center gap-2">
        <h3 id={titleId} className="font-medium">
          {t("proposal.title")}
        </h3>
        <div ref={outcome} tabIndex={-1} role="status" className="rounded-full outline-none">
          {status !== "open" && (
            <Badge variant={STATUS[status].variant}>{t(STATUS[status].labelKey)}</Badge>
          )}
        </div>
      </div>
      {proposal.reason && (
        <blockquote className="border-border text-muted-foreground border-l-2 pl-3 break-words whitespace-pre-wrap">
          {proposal.reason}
        </blockquote>
      )}
      {elsewhere && <p>{t("proposal.answeredElsewhere")}</p>}
      {status === "out_of_date" && <p>{t("proposal.outOfDateHint")}</p>}
      {answeredBefore ? (
        <Collapsible className="group/changes">
          <CollapsibleTrigger className="focus-visible:ring-ring desktop-pointer:min-h-6 inline-flex min-h-10 items-center gap-1 rounded-sm text-xs font-medium outline-none hover:underline focus-visible:ring-2">
            <span className="group-data-open/changes:hidden">
              {t("common:settingRow.showDetails")}
            </span>
            <span className="hidden group-data-open/changes:inline">
              {t("common:settingRow.hideDetails")}
            </span>
            <ChevronDown
              aria-hidden
              className="size-3 group-data-open/changes:rotate-180 motion-safe:transition-transform"
            />
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-3">{changes}</CollapsibleContent>
        </Collapsible>
      ) : (
        changes
      )}
      {status === "open" && (
        <>
          {missing && (
            <RoleLimitNotice
              refusal={{ refusal: "chat:proposal.roleLimit", needs: [missing], spaceId }}
            />
          )}
          <div className="flex flex-wrap gap-2">
            {!missing && (
              <PendingButton
                size="sm"
                className="max-sm:h-10"
                pending={answer.isPending && answer.variables === "accept"}
                disabled={answer.isPending}
                onClick={() => give("accept")}
              >
                {t("proposal.apply")}
              </PendingButton>
            )}
            <PendingButton
              size="sm"
              variant="outline"
              className="max-sm:h-10"
              pending={answer.isPending && answer.variables === "refuse"}
              disabled={answer.isPending}
              onClick={() => give("refuse")}
            >
              {t("proposal.refuse")}
            </PendingButton>
          </div>
        </>
      )}
    </section>
  );
}

function ChangeDetail({
  change,
  card,
}: {
  change: ProposalChange;
  /** Every change of the card. */
  card: readonly ProposalChange[];
}) {
  const { t } = useTranslation("chat");
  switch (change.kind) {
    case "instructions":
      return (
        <Detail title={t("assistant.instructions")}>
          <Lines lines={changedLines(change.before, change.after)} />
        </Detail>
      );
    case "skill":
      return (
        <Detail
          title={t(change.action === "add" ? "proposal.skillAdd" : "proposal.skillRemove", {
            name: change.display_name,
          })}
        />
      );
    case "memory":
      return <Detail title={t(change.after ? "proposal.memoryOn" : "proposal.memoryOff")} />;
    case "model":
      return <ModelDetail change={change} />;
    case "integration": {
      const name = (change.after ?? change.before)?.display_name ?? change.id;
      if (!change.after) return <Detail title={t("proposal.integrationRemove", { name })} />;
      return (
        <Detail
          title={t(change.before ? "proposal.integrationEdit" : "proposal.integrationAdd", {
            name,
          })}
        >
          <AccessFields before={change.before} after={change.after} />
          {change.switches_on && <Effect>{t("proposal.switchesOn")}</Effect>}
          {!change.before && <Effect>{t("proposal.schedulesToo")}</Effect>}
        </Detail>
      );
    }
    case "schedule":
      return <ScheduleDetail change={change} card={card} />;
  }
}

function Detail({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h4 className="font-medium break-words">{title}</h4>
      {children}
    </div>
  );
}

/** What accepting a change does beside the values it shows. */
function Effect({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground">{children}</p>;
}

const LINE_CLASS: Record<TextLine["state"], string> = {
  same: "",
  removed: "text-muted-foreground bg-destructive/10 line-through",
  added: "bg-success/15",
};
const LINE_TAG = { same: "span", removed: "del", added: "ins" } as const;

/** Struck or underlaid; `del` and `ins` say it to a screen reader. */
function Line({ line, className }: { line: TextLine; className?: string }) {
  const Tag = LINE_TAG[line.state];
  return <Tag className={cn("no-underline", LINE_CLASS[line.state], className)}>{line.text}</Tag>;
}

function Lines({ lines }: { lines: TextLine[] }) {
  const { t } = useTranslation("chat");
  return (
    <div
      role="group"
      // Scrolled from the keyboard.
      tabIndex={0}
      aria-label={t("assistant.instructions")}
      className="border-border focus-visible:ring-ring max-h-72 overflow-y-auto rounded-md border p-3 outline-none focus-visible:ring-2"
    >
      {lines.map((line, index) => (
        <Line key={index} line={line} className="block min-h-5 break-words whitespace-pre-wrap" />
      ))}
    </div>
  );
}

function Fields({ children }: { children: ReactNode }) {
  return <dl className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[8rem_minmax(0,1fr)]">{children}</dl>;
}

function Field({ label, lines }: { label: string; lines: TextLine[] }) {
  if (lines.length === 0) return null;
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 max-sm:mb-1">
        {lines.map((line) => (
          <Line
            key={`${line.state}:${line.text}`}
            line={line}
            className="min-w-0 break-words whitespace-pre-wrap"
          />
        ))}
      </dd>
    </>
  );
}

const oneOf = (value: string | null) => (value === null ? [] : [value]);

/** One value and the one it replaces; `before` is `undefined` for something new. */
function replaced(before: string | null | undefined, after: string | null): TextLine[] {
  return changedItems(before === undefined ? null : oneOf(before), oneOf(after));
}

function ModelDetail({ change: { before, after } }: { change: Change<"model"> }) {
  const { t } = useTranslation(["chat", "settings"]);
  const model = (side: typeof after) => side.label ?? side.id ?? t("proposal.modelDefault");
  const setting = (generation: ModelGenerationSettings | null) => ({
    reasoning: generation?.reasoning_level
      ? t(`settings:models.generation.levels.${generation.reasoning_level}`)
      : null,
    temperature: generation?.temperature == null ? null : formatNumber(generation.temperature),
  });
  const was = setting(before.generation);
  const is = setting(after.generation);
  return (
    <Detail title={t("assistant.model")}>
      <Fields>
        <Field label={t("assistant.model")} lines={replaced(model(before), model(after))} />
        <Field
          label={t("settings:models.generation.reasoning")}
          lines={replaced(was.reasoning, is.reasoning)}
        />
        <Field
          label={t("settings:models.generation.temperature")}
          lines={replaced(was.temperature, is.temperature)}
        />
      </Fields>
    </Detail>
  );
}

function AccessFields({ before, after }: { before: Access | null; after: Access }) {
  const { t } = useTranslation("chat");
  const accounts = (access: Access) => access.accounts.map(({ label }) => label);
  const tools = (access: Access) =>
    access.tools.map(({ name, writes }) =>
      t(writes ? "proposal.toolWrites" : "proposal.toolReads", { name }),
    );
  const limit = (access: Access) =>
    access.api_access
      ? [...(access.api_access.methods ?? []), ...(access.api_access.uris ?? [])]
      : [];
  return (
    <Fields>
      <Field
        label={t("proposal.account", { count: after.accounts.length })}
        lines={changedItems(before && accounts(before), accounts(after))}
      />
      <Field
        label={t("proposal.tools")}
        lines={changedItems(before && tools(before), tools(after))}
      />
      <Field
        label={t("proposal.apiLimit")}
        lines={changedItems(before && limit(before), limit(after))}
      />
    </Fields>
  );
}

function ScheduleDetail({
  change: { before, after, run },
  card,
}: {
  change: Change<"schedule">;
  card: readonly ProposalChange[];
}) {
  const { t } = useTranslation("chat");
  const name = (after ?? before)?.name ?? t("proposal.scheduleUnnamed");
  if (!after) return <Detail title={t("proposal.scheduleRemove", { name })} />;
  const frequency = (schedule: Schedule) => describeSchedule(schedule).text;
  const state = (schedule: Schedule) =>
    t(schedule.enabled ? "proposal.scheduleOn" : "proposal.scheduleOff");
  return (
    <Detail title={t(before ? "proposal.scheduleEdit" : "proposal.scheduleAdd", { name })}>
      <Fields>
        {before && before.name !== after.name && (
          <Field label={t("proposal.scheduleName")} lines={replaced(before.name, after.name)} />
        )}
        <Field
          label={t("proposal.frequency")}
          lines={replaced(before ? frequency(before) : undefined, frequency(after))}
        />
        <Field label={t("proposal.request")} lines={replaced(before?.request, after.request)} />
        {/* Said when it changes, or when the schedule would be created off. */}
        {(before ? before.enabled !== after.enabled : !after.enabled) && (
          <Field
            label={t("proposal.scheduleState")}
            lines={replaced(before ? state(before) : undefined, state(after))}
          />
        )}
        {run && (
          <Field label={t("assistant.model")} lines={[{ state: "same", text: run.model.label }]} />
        )}
      </Fields>
      {run && (
        <div className="bg-muted/50 flex flex-col gap-2 rounded-md p-3">
          <p className="text-muted-foreground">
            {t(run.integrations.length > 0 ? "proposal.runGets" : "proposal.runGetsNothing")}
          </p>
          {run.integrations.map((access) => (
            <Detail key={access.id} title={access.display_name}>
              {!detailsAccess(card, access) && <AccessFields before={null} after={access} />}
            </Detail>
          ))}
        </div>
      )}
    </Detail>
  );
}
