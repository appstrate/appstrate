// SPDX-License-Identifier: Apache-2.0

import { useId, type Dispatch, type ReactNode } from "react";
import { ShieldIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSessionDetail } from "@appstrate/module-chat/unread";
import {
  conversationStats,
  type ConversationStats,
} from "@appstrate/module-chat/conversation-stats";
import type { ConversationTools } from "@appstrate/module-chat/conversation-tools";
import { CopyButton } from "@appstrate/ui/components/copy-button";
import { Fact, FactGrid } from "@appstrate/ui/components/fact-grid";
import { IntegrationLogoStack } from "@appstrate/ui/components/integration-logo-stack";
import { Progress } from "@appstrate/ui/components/progress";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { formatCompactTokens, formatTokenFigure } from "@appstrate/ui/context-window";
import { ErrorState } from "../../components/page-states";
import { Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { formatDateField } from "../../lib/format-date";
import { errorMessage } from "../../lib/mutation-error";
import { countRights } from "./chat-access";
import type { ConversationSidebarAction, PanelPage } from "./conversation-sidebar-state";
import { useChatAccess, type ConversationScope } from "./use-chat-access";
import { readShown, useConversationIntegrations } from "./use-conversation-lists";
import { useConversationTools } from "./use-conversation-tools";

type Session = NonNullable<ReturnType<typeof useSessionDetail>["data"]>;

const SECTION_CLASS = "flex flex-col gap-3 px-4 py-4";

/** A fact on one row: its label at the start, its value beside it. */
function OverviewFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Fact
      label={label}
      className="flex gap-3 [&>dd]:mt-0 [&>dd]:flex-1 [&>dt]:w-24 [&>dt]:shrink-0 [&>dt]:text-sm [&>dt]:font-normal"
    >
      {children}
    </Fact>
  );
}

/** How full the context is, against the model's window, and the summaries made of the history. */
function ContextGauge({ stats: { context, summaries } }: { stats: ConversationStats }) {
  const { t, i18n } = useTranslation("chat");
  return (
    <>
      {context ? (
        <Progress
          aria-hidden
          value={Math.min(context.tokens, context.window)}
          max={context.window}
          className="h-1.5"
        />
      ) : null}
      <div className="text-muted-foreground flex flex-col gap-1 text-xs empty:hidden">
        {context ? null : <p>{t("context.overview.notMeasured")}</p>}
        {context?.windowAssumed ? (
          <p>
            {t("contextUsage.windowAssumed", {
              window: formatCompactTokens(context.window, i18n.language),
            })}
          </p>
        ) : null}
        {summaries ? (
          <p>
            {t("context.overview.summarized", {
              count: summaries.count,
              turn: summaries.lastTurn,
            })}
          </p>
        ) : null}
      </div>
    </>
  );
}

function ModelsFact({ models }: Pick<ConversationStats, "models">) {
  const { t } = useTranslation("chat");
  if (models.length === 0) return null;
  return (
    <OverviewFact label={t("context.overview.models", { count: models.length })}>
      <ul className="flex flex-col gap-0.5">
        {models.map((model) => (
          <li key={model.modelId}>
            {t(
              model.failed > 0
                ? "context.overview.modelTurnsFailed"
                : "context.overview.modelTurns",
              { model: model.label, count: model.turns, failed: model.failed },
            )}
          </li>
        ))}
      </ul>
    </OverviewFact>
  );
}

/** What every metered call consumed, from the server's ledger. */
function TokensFact({ usage }: Pick<Session, "usage">) {
  const { t, i18n } = useTranslation("chat");
  const read =
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0);
  const generated = usage.output_tokens ?? 0;
  if (read + generated === 0) return null;
  return (
    <OverviewFact label={t("context.overview.tokens")}>
      {t("context.overview.tokensReadGenerated", {
        read: formatCompactTokens(read, i18n.language),
        generated: formatCompactTokens(generated, i18n.language),
      })}
      <span className="text-muted-foreground block text-xs">
        {t("context.overview.tokensScope")}
      </span>
    </OverviewFact>
  );
}

/** The integrations the conversation reached, its agents' included. */
function IntegrationsFact({ conversationId, active }: { conversationId: string; active: boolean }) {
  const { t } = useTranslation("chat");
  const { query, integrations } = useConversationIntegrations(conversationId, active);
  const read = readShown(query);
  return (
    <OverviewFact label={t("context.overview.integrations")}>
      {read === "pending" ? <SkeletonLine className="w-32" /> : null}
      {read === "error" ? errorMessage(query.error) : null}
      {read === "ready" && integrations.length === 0 ? t("context.overview.noIntegration") : null}
      {integrations.length > 0 ? (
        <span className="flex flex-wrap items-center gap-x-2">
          <IntegrationLogoStack
            tilesOnly
            integrations={integrations.map(({ id, display_name, icon }) => ({
              id,
              name: display_name,
              icon,
            }))}
          />
          <span className="min-w-0">
            {integrations.map(({ display_name }) => display_name).join(", ")}
          </span>
        </span>
      ) : null}
    </OverviewFact>
  );
}

/** A line of the overview opening a page: what it is about, over what it comes to. */
function PageLine({
  icon: Icon,
  title,
  children,
  onOpen,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className="hover:bg-muted/50 focus-visible:ring-ring flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
      onClick={onOpen}
    >
      <span className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-lg">
        <Icon aria-hidden="true" className="text-muted-foreground size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-foreground block text-sm font-medium">{title}</span>
        <span className="text-muted-foreground block text-xs">{children}</span>
      </span>
    </button>
  );
}

function CallsLine({ calls, onOpen }: Pick<ConversationTools, "calls"> & { onOpen: () => void }) {
  const { t } = useTranslation("chat");
  const failed = calls.filter((call) => call.status === "error").length;
  return (
    <PageLine icon={WrenchIcon} title={t("context.calls.title")} onOpen={onOpen}>
      {t("context.calls.count", { count: calls.length })}
      {failed > 0 ? (
        <>
          {" · "}
          <span className="text-destructive">{t("context.calls.failures", { count: failed })}</span>
        </>
      ) : null}
    </PageLine>
  );
}

function AccessLine({
  conversation,
  onOpen,
}: {
  conversation: ConversationScope | null;
  onOpen: () => void;
}) {
  const { t } = useTranslation("chat");
  const access = useChatAccess(conversation);
  const describe = ({ standing, capabilities }: NonNullable<typeof access>) => {
    const held = countRights(capabilities);
    const rights = t("context.access.rights", { count: held.rights });
    return [
      standing.headline,
      held.spaces > 0 ? t("context.access.rightsIn", { rights, count: held.spaces }) : rights,
    ].join(" · ");
  };
  return (
    <PageLine icon={ShieldIcon} title={t("context.access.title")} onOpen={onOpen}>
      {access ? describe(access) : <SkeletonLine className="w-40" />}
    </PageLine>
  );
}

function OverviewSkeleton() {
  return (
    <Waiting>
      <div className="divide-y">
        <div className={SECTION_CLASS}>
          <SkeletonLine className="w-24 text-sm" />
          <SkeletonLine className="h-1.5 w-full" />
          {["w-2/3", "w-3/4", "w-1/2"].map((width) => (
            <SkeletonLine key={width} className={`text-sm ${width}`} />
          ))}
        </div>
        <div className="py-2">
          {["w-40", "w-28"].map((width) => (
            <div key={width} className="flex min-h-14 items-center gap-3 px-4 py-2">
              <Skeleton className="size-8 shrink-0 rounded-lg" />
              <div className="flex-1">
                <SkeletonLine className={`text-sm ${width}`} />
                <SkeletonLine className="w-36 text-xs" />
              </div>
            </div>
          ))}
        </div>
        <div className={SECTION_CLASS}>
          {["w-2/3", "w-1/3", "w-3/4"].map((width) => (
            <SkeletonLine key={width} className={`text-sm ${width}`} />
          ))}
        </div>
      </div>
    </Waiting>
  );
}

/**
 * The Conversation tab: how full its context is and what it used, the assistant's calls and the
 * reader's access, each a line opening its page, then its record. One not stored yet has its access alone.
 */
export function ConversationOverview({
  conversationId,
  active,
  dispatch,
}: {
  conversationId: string | null;
  active: boolean;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t, i18n } = useTranslation("chat");
  const headingId = useId();
  const { data: session, error } = useSessionDetail(conversationId, { enabled: active });
  const { tools, messages, error: unreadable } = useConversationTools(conversationId, active);
  const open = (kind: Extract<PanelPage["kind"], "calls" | "access">) => () =>
    dispatch({ type: "open-page", page: { kind } });

  if (!conversationId) {
    return (
      <div className="py-2">
        <p className="text-muted-foreground px-4 py-2 text-sm">{t("context.unsaved")}</p>
        <AccessLine conversation={null} onOpen={open("access")} />
      </div>
    );
  }
  // A refetch that fails keeps what is already read.
  if (session === undefined && error) return <ErrorState error={error} compact />;
  if (unreadable) return <ErrorState error={unreadable} compact />;
  // Not read yet, or held while the panel is closed: never an error.
  if (session === undefined || tools === undefined) return <OverviewSkeleton />;
  // The server holds no such conversation.
  if (session === null || tools === null) return <ErrorState compact />;

  const stats = conversationStats(messages ?? []);
  const { context } = stats;
  return (
    <div className="divide-y">
      <section className={SECTION_CLASS} aria-labelledby={headingId}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
          <h3 id={headingId} className="font-semibold">
            {t("context.overview.context")}
          </h3>
          {context ? (
            <p className="text-muted-foreground tabular-nums">
              {t("contextUsage.counts", {
                used: formatCompactTokens(context.tokens, i18n.language),
                max: formatTokenFigure(
                  context.window,
                  context.windowAssumed === true,
                  i18n.language,
                ),
              })}
            </p>
          ) : null}
        </div>
        <ContextGauge stats={stats} />
        <FactGrid columns={1}>
          <ModelsFact models={stats.models} />
          <TokensFact usage={session.usage} />
          <IntegrationsFact conversationId={conversationId} active={active} />
        </FactGrid>
      </section>
      <div className="py-2">
        <CallsLine calls={tools.calls} onOpen={open("calls")} />
        <AccessLine conversation={session} onOpen={open("access")} />
      </div>
      <FactGrid columns={1} className={SECTION_CLASS}>
        <OverviewFact label={t("context.overview.created")}>
          {formatDateField(session.createdAt)}
        </OverviewFact>
        <OverviewFact label={t("context.overview.messages")}>{messages?.length}</OverviewFact>
        <OverviewFact label={t("context.overview.id")}>
          <span className="flex items-center gap-1">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{conversationId}</code>
            <CopyButton
              value={conversationId}
              className="desktop-pointer:size-6 -my-2 shrink-0"
              aria-label={`${t("common:btn.copy")} (${t("context.overview.id")})`}
            />
          </span>
        </OverviewFact>
      </FactGrid>
    </div>
  );
}
