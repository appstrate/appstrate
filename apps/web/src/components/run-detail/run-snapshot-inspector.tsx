// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { Link } from "react-router";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import type { ModelErrorReason } from "@appstrate/core/model-error";
import { RunTurnsDetail } from "./run-turns-detail";
import type { RunTurnRow } from "../../lib/run-transcript-facts";
import { RunCostReadout } from "../run-cost-readout";
import { RunTotalCost } from "../run-total-cost";
import { Modal } from "../modal";
import type { RunsBelow } from "../../hooks/use-run-tree";
import { useFiles } from "../../hooks/use-files";
import { formatDateField } from "../../lib/format-date";
import { connectionSourceKey, runConnectionRows } from "../../lib/run-connections";
import { runErrorText } from "../../lib/run-error";
import { getRunTriggerActor, getRunTriggerType } from "../../lib/run-trigger";
import { TargetArrow, TargetLink } from "../action-target";
import type { ClientResultItem, TranscriptFilter } from "@appstrate/ui/transcript/rows";
import { RunDuration } from "../run-duration";
import type { OpenFile } from "../side-panel/file-page";
import { PANEL_SECTIONS_CLASS, PanelSection } from "../side-panel/panel-section";
import { RunInput } from "./run-input";
import { SnapshotValue } from "./run-input-facts";
import { RunTreeCard } from "./run-tree-card";
import { HealthAction, HealthCard, HealthCardItem } from "../health-card";
import { useReachableSpaceLink } from "../../hooks/use-can-reach";
import { useUrlModal } from "../../hooks/use-url-modal";
import { TURNS_PARAM } from "../../lib/run-panel";
import type { RunModelFallback } from "../../lib/run-model-fallback";
import { RunWarnings } from "./run-warnings";
import { formatNumber } from "../../lib/format-number";
import { packageRest, scheduleRest } from "../../lib/addresses";
import { readRunContext } from "../run-context";
import { ContextGaugeReadout } from "./run-context-gauge";
import { Fact, FactGrid } from "@appstrate/ui/components/fact-grid";
import { SkeletonLine } from "../skeleton-line";
import { cn } from "@appstrate/ui/cn";
import { isFailedRunStatus } from "@appstrate/ui/transcript/run-call";
import { useStudioPath } from "../../hooks/use-scope";

/** The sections one under the other, then on two columns, as the panel that holds them is wide. */
const COLUMNS_CLASS =
  "divide-y @3xl/overview:grid @3xl/overview:grid-cols-2 @3xl/overview:divide-y-0";
const COLUMN_CLASS = cn("min-w-0", PANEL_SECTIONS_CLASS);
const SECOND_COLUMN_CLASS = cn(COLUMN_CLASS, "@3xl/overview:border-l");

/** A section's facts, on two columns where it holds them: it is as narrow as the panel makes it. */
function SectionFacts({ children }: { children: ReactNode }) {
  return (
    <div className="@container">
      <FactGrid columns={1} className="gap-x-6 @2xs:grid-cols-2">
        {children}
      </FactGrid>
    </div>
  );
}

export function RunSnapshotInspector({
  run,
  turns,
  counts,
  below,
  mcpLaunches,
  externalResults,
  structuredOutput,
  transcriptLoading,
  memoryChangeCount,
  memoryLoading,
  modelFallback,
  errorReason,
  onOpenTrace,
  onOpenResults,
  onOpenFile,
}: {
  run: EnrichedRun;
  turns: RunTurnRow[];
  /** The Trace's lines, counted by kind (`transcriptCounts`). */
  counts: Record<TranscriptFilter, number>;
  /** The runs below it (`useRunInTree`). */
  below: RunsBelow | null;
  /** The runs its transcript says it launched through MCP; `null` when it could not be read. */
  mcpLaunches: readonly string[] | null;
  /** The results of external tools its transcript opens on. */
  externalResults: readonly ClientResultItem[];
  structuredOutput: Record<string, unknown> | null;
  /** The transcript is still being read: what is counted from it is not known yet. */
  transcriptLoading: boolean;
  memoryChangeCount: number;
  /** The run's memory rows are still being read. */
  memoryLoading: boolean;
  /** The run's `model_fallback` warning, when it has one. */
  modelFallback: RunModelFallback | null;
  /** The structured reason of the run's model refusal, read off its error step, when it names one. */
  errorReason: ModelErrorReason | null;
  onOpenTrace: (filter?: TranscriptFilter) => void;
  onOpenResults: () => void;
  onOpenFile: OpenFile;
}) {
  const { t } = useTranslation("agents");
  const turnsParam = useUrlModal(TURNS_PARAM);
  const studio = useStudioPath();
  const linkInSpace = useReachableSpaceLink();
  // The run's whole file container (the query the Results tab reads too): its
  // inputs are what it consumed, uploads and files chained in from earlier runs.
  const filesQuery = useFiles({ runId: run.id, limit: 100 });
  const metadata = (run.metadata as Record<string, unknown> | null) ?? null;
  const usage = run.token_usage;
  // One fact per integration, listing every connection it bound, and one per
  // declared integration the run started without.
  const connections = runConnectionRows(run);
  const agentExecuted =
    [run.agent_scope, run.agent_name].filter(Boolean).join("/") || t("run.unknownValue");
  const agentHref =
    run.packageId && !run.package_ephemeral
      ? linkInSpace(studio(packageRest("agent", run.packageId)), run.spaceId)
      : undefined;
  const triggerActor = getRunTriggerActor(run);
  const runnerLabel =
    run.runner_name ??
    (run.runOrigin === "remote" ? t("run.infoRunnerRemote") : t("run.infoRunnerPlatform"));
  // Counted by the Trace's own filters: each count opens its filter there.
  const entryCount = counts.messages + counts.tools + counts.steps;
  const structuredFieldCount = Object.keys(structuredOutput ?? {}).length;
  // What ended the run, and what it lost on the way (`RunWarnings`), is part of
  // its story, so it is told here, not in a banner over every tab: a failure or a
  // timeout opens the overview as its problem card (the agent page's Diagnostic
  // card); a cancellation is no problem, so it opens it as a neutral card.
  const problem = run.error && isFailedRunStatus(run.status);
  const cancelled = run.status === "cancelled";
  // A count the run never reported stays absent; a reported zero is shown.
  const tokenFacts = [
    { label: t("run.usageInputTokens"), count: usage?.input_tokens },
    { label: t("run.usageOutputTokens"), count: usage?.output_tokens },
    { label: t("run.usageCacheCreation"), count: usage?.cache_creation_input_tokens },
    { label: t("run.usageCacheRead"), count: usage?.cache_read_input_tokens },
  ];
  const ending = problem
    ? {
        title: t("run.overview.problem"),
        tone: "blocking",
        itemTitle: runErrorText(run, t, errorReason),
        actions: (
          <HealthAction onClick={() => onOpenTrace("errors")}>{t("run.viewInTrace")}</HealthAction>
        ),
      }
    : cancelled
      ? {
          title: t("run.overview.cancelled"),
          tone: "neutral",
          // The run keeps no name for who stopped it: the platform's reason and the time do.
          itemTitle: runErrorText(run, t),
          description: run.completed_at ? formatDateField(run.completed_at, "datetime") : undefined,
          actions: null,
        }
      : null;

  return (
    <>
      <div data-run-snapshot className="@container/overview">
        <div className="flex flex-col gap-4 px-4 pt-4 empty:hidden">
          {ending && (
            <HealthCard title={ending.title} tone={ending.tone} badge={null}>
              <ul className="px-4">
                <HealthCardItem
                  title={ending.itemTitle}
                  description={ending.description}
                  actions={ending.actions}
                />
              </ul>
            </HealthCard>
          )}
          <RunWarnings run={run} modelFallback={modelFallback} />
        </div>
        <div className={COLUMNS_CLASS}>
          <div className={COLUMN_CLASS}>
            <PanelSection title={t("run.infoExecution")} quiet>
              <SectionFacts>
                <Fact label={t("run.sourceAgent")}>
                  {agentHref ? (
                    <Link className="text-primary hover:underline" to={agentHref}>
                      {agentExecuted}
                    </Link>
                  ) : (
                    agentExecuted
                  )}
                </Fact>
                {!run.package_ephemeral && (
                  <Fact label={t("run.infoVersion")}>{versionText(run, t)}</Fact>
                )}
                <Fact label={t("run.infoTriggerType")}>
                  {t(`run.triggerType.${getRunTriggerType(run)}`)}
                </Fact>
                {run.scheduleId && (
                  <Fact label={t("run.triggerType.schedule")}>
                    <Link
                      className="text-primary hover:underline"
                      to={studio(scheduleRest(run.scheduleId))}
                    >
                      {run.schedule_name || t("schedule.unnamed")}
                    </Link>
                  </Fact>
                )}
                {triggerActor && <Fact label={t("run.infoTriggeredBy")}>{triggerActor}</Fact>}
                <Fact label={t("run.infoRunner")}>{runnerLabel}</Fact>
                {run.started_at && (
                  <Fact label={t("run.infoStartedAt")}>
                    {formatDateField(run.started_at, "datetime")}
                  </Fact>
                )}
                {run.completed_at && (
                  <Fact label={t("run.infoCompletedAt")}>
                    {formatDateField(run.completed_at, "datetime")}
                  </Fact>
                )}
                {(run.duration != null || run.started_at) && (
                  <Fact label={t("run.infoDuration")}>
                    <RunDuration
                      status={run.status}
                      startedAt={run.started_at}
                      duration={run.duration}
                      className="text-foreground font-sans text-sm"
                    />
                  </Fact>
                )}
                {run.sandbox_egress && (
                  <Fact label={t("run.infoSandboxEgress")}>
                    <SandboxEgressValue mode={run.sandbox_egress} />
                  </Fact>
                )}
                <Fact label={t("run.infoRunId")}>
                  <span className="font-mono break-all">{run.id}</span>
                </Fact>
              </SectionFacts>
            </PanelSection>

            <PanelSection
              title={t("run.overview.activity")}
              quiet
              headerAction={
                entryCount > 0
                  ? {
                      label: t("run.overview.openTrace"),
                      onClick: () => onOpenTrace(),
                    }
                  : undefined
              }
            >
              <StatGrid
                loading={transcriptLoading}
                stats={[
                  [t("run.overview.events"), entryCount, () => onOpenTrace()],
                  [t("run.overview.toolCalls"), counts.tools, () => onOpenTrace("tools")],
                  [t("run.overview.warnings"), counts.warnings, () => onOpenTrace("warnings")],
                  [t("run.overview.errors"), counts.errors, () => onOpenTrace("errors")],
                ]}
              />
            </PanelSection>

            <PanelSection
              title={t("run.overview.results")}
              quiet
              headerAction={
                run.final_message ||
                run.file_counts.output + structuredFieldCount + memoryChangeCount > 0
                  ? {
                      label: t("run.overview.openResults"),
                      onClick: onOpenResults,
                    }
                  : undefined
              }
            >
              <StatGrid
                stats={[
                  [t("run.overview.outputFiles"), run.file_counts.output, onOpenResults],
                  [
                    t("run.overview.structuredFields"),
                    structuredFieldCount,
                    onOpenResults,
                    transcriptLoading,
                  ],
                  [
                    t("run.overview.memoryChanges"),
                    memoryChangeCount,
                    onOpenResults,
                    memoryLoading,
                  ],
                ]}
              />
            </PanelSection>
          </div>

          <div className={SECOND_COLUMN_CLASS}>
            <PanelSection title={t("run.infoUsage")} quiet>
              {/* Live metrics patch the totals until the run settles. */}
              {(ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status) && (
                <p className="bg-primary/15 text-primary inline-flex items-center gap-1.5 self-start rounded-full px-2 py-0.5 text-[10px] font-medium tracking-wide uppercase">
                  <span className="bg-primary size-1.5 animate-pulse rounded-full" aria-hidden />
                  {t("run.usageLive")}
                </p>
              )}
              <SectionFacts>
                {(run.cost != null || run.cost_pricing_status != null) && (
                  <Fact label={t("run.usageOwnCost")}>
                    <RunCostReadout cost={run.cost} pricingStatus={run.cost_pricing_status} />
                  </Fact>
                )}
                {run.sub_runs && (
                  <Fact label={t("run.usageTotalCost")}>
                    <RunTotalCost run={run} />
                  </Fact>
                )}
                {run.model_label && <Fact label={t("run.usageModel")}>{run.model_label}</Fact>}
                {run.model_connection_label && (
                  <Fact label={t("run.usageConnection")}>{run.model_connection_label}</Fact>
                )}
                {tokenFacts.map(
                  ({ label, count }) =>
                    count != null && (
                      <Fact key={label} label={label}>
                        {formatNumber(count)}
                      </Fact>
                    ),
                )}
                {transcriptLoading ? (
                  <Fact label={t("run.usageContext")}>
                    <SkeletonLine className="w-24" />
                  </Fact>
                ) : (
                  readRunContext(turns) && (
                    <Fact label={t("run.usageContext")}>
                      <ContextGaugeReadout turns={turns} status={run.status} />
                    </Fact>
                  )
                )}
              </SectionFacts>
              {transcriptLoading ? (
                <SkeletonLine className="w-32 text-xs" />
              ) : (
                turns.length > 0 && (
                  <TargetLink
                    target={{ onClick: () => turnsParam.open() }}
                    className="text-primary focus-visible:ring-ring group relative flex items-center gap-1 self-start rounded-sm text-xs outline-none after:absolute after:-inset-x-2 after:-inset-y-3 hover:underline focus-visible:ring-2"
                  >
                    {t("run.viewTurnDetails")}
                    <TargetArrow className="size-3.5" />
                  </TargetLink>
                )
              )}
            </PanelSection>

            <PanelSection title={t("run.infoInput")} quiet>
              <RunInput
                run={run}
                files={filesQuery}
                results={externalResults}
                resultsLoading={transcriptLoading}
                onOpenFile={onOpenFile}
              />
            </PanelSection>

            {connections.length > 0 && (
              <PanelSection title={t("run.infoConnections")} quiet>
                <FactGrid columns={1}>
                  {connections.map(
                    ({ integrationId, bound, unboundCause, servedWithoutConnection }) => (
                      <Fact key={integrationId} label={integrationId}>
                        {unboundCause !== null ? (
                          <span
                            className="flex flex-col"
                            data-testid={`run-integration-unbound-${integrationId}`}
                          >
                            <span className="text-muted-foreground">
                              {t(
                                servedWithoutConnection
                                  ? "run.integrationServedWithoutConnection"
                                  : "run.integrationUnbound",
                              )}
                            </span>
                            <span className="text-muted-foreground text-xs">{unboundCause}</span>
                          </span>
                        ) : (
                          <span className="flex flex-col">
                            {bound.map((connection, i) => (
                              <span key={`${connection.label}-${i}`}>
                                {[
                                  connection.label,
                                  connection.account_id,
                                  t(connectionSourceKey(connection), {
                                    defaultValue: connection.source,
                                  }),
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </span>
                            ))}
                          </span>
                        )}
                      </Fact>
                    ),
                  )}
                </FactGrid>
              </PanelSection>
            )}

            {metadata && Object.keys(metadata).length > 0 && (
              <PanelSection title={t("run.infoMetadata")} quiet>
                <SectionFacts>
                  {Object.entries(metadata).map(([key, value]) => (
                    <Fact key={key} label={key}>
                      <SnapshotValue value={value} />
                    </Fact>
                  ))}
                </SectionFacts>
              </PanelSection>
            )}

            {run.package_ephemeral && (
              <PanelSection title={t("run.technicalDetails")} quiet>
                {/* Compaction clears an inline run's prompt and manifest. */}
                {run.inline_prompt || run.inline_manifest ? (
                  <FactGrid columns={1}>
                    {run.inline_prompt && (
                      <Fact label={t("run.tabPrompt")}>{run.inline_prompt}</Fact>
                    )}
                    {run.inline_manifest && (
                      <Fact label={t("run.tabManifest")}>
                        {JSON.stringify(run.inline_manifest, null, 2)}
                      </Fact>
                    )}
                  </FactGrid>
                ) : (
                  <p className="text-muted-foreground text-sm">{t("runs.detailsExpired")}</p>
                )}
              </PanelSection>
            )}
          </div>

          {/* The runs it launched arrive after the page: last at every width, they move nothing. */}
          <RunTreeCard
            run={run}
            below={below}
            mcpLaunches={mcpLaunches}
            className="@3xl/overview:col-span-2 @3xl/overview:border-t"
          />
        </div>
      </div>

      {turnsParam.value !== null && (
        <Modal
          onClose={turnsParam.close}
          title={t("run.turnsTitle")}
          className="max-h-[85dvh] max-w-4xl overflow-y-auto"
        >
          <RunTurnsDetail turns={turns} />
        </Modal>
      )}
    </>
  );
}

/** A figure and where it leads; `loading` overrides the grid's own while its source is read. */
type Stat = [label: string, count: number, onClick: () => void, loading?: boolean];

const FIGURE_CLASS = "flex h-full flex-col items-start rounded-lg border px-3 py-2 text-left";

/** The figures of a section, each a small tile leading to what it counts; a zero leads nowhere. */
function StatGrid({ stats, loading = false }: { stats: Stat[]; loading?: boolean }) {
  return (
    <dl className="grid grid-cols-2 gap-2">
      {stats.map(([label, count, onClick, busy = loading]) => {
        const figure = (
          <>
            <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
            <dd className="text-foreground mt-auto text-base font-semibold tabular-nums">
              {busy ? <SkeletonLine className="w-10" /> : formatNumber(count)}
            </dd>
          </>
        );
        return (
          <div key={label} className="min-w-0">
            {count > 0 ? (
              <TargetLink
                target={{ onClick }}
                className={cn(
                  FIGURE_CLASS,
                  "hover:bg-muted/50 focus-visible:ring-ring w-full transition-colors outline-none focus-visible:ring-2",
                )}
              >
                {figure}
              </TargetLink>
            ) : (
              <div className={FIGURE_CLASS}>{figure}</div>
            )}
          </div>
        );
      })}
    </dl>
  );
}

/** The network ceiling the run's sandbox started under; what `closed` withholds, on hover. */
function SandboxEgressValue({ mode }: { mode: NonNullable<EnrichedRun["sandbox_egress"]> }) {
  const { t } = useTranslation("agents");
  if (mode === "open") return t("run.sandboxEgress.open");
  const help = t("run.sandboxEgress.closedHelp");
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} className="cursor-default" />}>
        {t("run.sandboxEgress.closed")}
        <span className="sr-only">{help}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{help}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The version a run executed: a concrete semver, or the draft — named with the
 * published version it was edited from, when there is one.
 */
function versionText(run: EnrichedRun, t: TFunction<"agents">): string {
  if (run.version_ref !== "draft") return `v${run.version_ref}`;
  return run.version_label && run.version_label !== "draft"
    ? `${t("run.draft")} (v${run.version_label} ${t("run.versionModified")})`
    : t("run.draft");
}

/**
 * The run's overview while it loads (`RunDetailSkeleton`), for the common case
 * — a finished run someone started: the sections of `RunSnapshotInspector` drawn by
 * the same components, labels included. A run id (`run_` + a UUID) breaks over
 * two lines in half of the panel.
 */
export function RunOverviewSkeleton() {
  const { t } = useTranslation("agents");
  const fact = (labelKey: string, width: string) => (
    <Fact label={t(labelKey)}>
      <SkeletonLine className={width} />
    </Fact>
  );
  const noop = () => {};
  return (
    <div className="@container/overview">
      <div className={COLUMNS_CLASS}>
        <div className={COLUMN_CLASS}>
          <PanelSection title={t("run.infoExecution")} quiet>
            <SectionFacts>
              {fact("run.sourceAgent", "w-24")}
              {fact("run.infoVersion", "w-12")}
              {fact("run.infoTriggerType", "w-16")}
              {fact("run.infoTriggeredBy", "w-24")}
              {fact("run.infoRunner", "w-20")}
              {fact("run.infoStartedAt", "w-28")}
              {fact("run.infoCompletedAt", "w-28")}
              {fact("run.infoDuration", "w-12")}
              <Fact label={t("run.infoRunId")}>
                <SkeletonLine className="w-full" inline="font-mono" />
                <SkeletonLine className="w-1/2" inline="font-mono" />
              </Fact>
            </SectionFacts>
          </PanelSection>
          <PanelSection title={t("run.overview.activity")} quiet>
            <StatGrid
              loading
              stats={[
                [t("run.overview.events"), 0, noop],
                [t("run.overview.toolCalls"), 0, noop],
                [t("run.overview.warnings"), 0, noop],
                [t("run.overview.errors"), 0, noop],
              ]}
            />
          </PanelSection>
          <PanelSection title={t("run.overview.results")} quiet>
            <StatGrid
              loading
              stats={[
                [t("run.overview.outputFiles"), 0, noop],
                [t("run.overview.structuredFields"), 0, noop],
                [t("run.overview.memoryChanges"), 0, noop],
              ]}
            />
          </PanelSection>
        </div>
        <div className={SECOND_COLUMN_CLASS}>
          <PanelSection title={t("run.infoUsage")} quiet>
            <SectionFacts>{fact("run.usageModel", "w-28")}</SectionFacts>
          </PanelSection>
          <PanelSection title={t("run.infoInput")} quiet>
            <SkeletonLine className="w-48 text-sm" />
          </PanelSection>
        </div>
      </div>
    </div>
  );
}
