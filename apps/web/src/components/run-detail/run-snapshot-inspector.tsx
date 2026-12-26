// SPDX-License-Identifier: Apache-2.0

import { Suspense, type ReactNode } from "react";
import { Link } from "react-router";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Activity,
  ChartNoAxesCombined,
  CirclePlay,
  Code2,
  FileInput,
  Link2,
  Tags,
  Trophy,
} from "lucide-react";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import type { ModelErrorReason } from "@appstrate/core/model-error";
import type { QuestionOutcome } from "@appstrate/core/question";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { extractFileIds } from "@appstrate/core/file-uri";
import { RunTurnsDetail } from "./run-turns-detail";
import type { RunTurnRow } from "../../lib/run-transcript-facts";
import { RunCostReadout } from "../run-cost-readout";
import { RunTotalCost } from "../run-total-cost";
import { Modal } from "../modal";
import type { RunsBelow } from "../../hooks/use-run-tree";
import { useFiles, type FileDto } from "../../hooks/use-files";
import { useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { FILES_READ, roleRefusalText, RUN_INPUT_READ } from "../../lib/role-refusal";
import { DocumentListPanel } from "../document-list-panel";
import { JsonView } from "../json-view";
import { humanizeInputKey } from "../../lib/agent-input";
import { runFileDirection } from "../../lib/files";
import { formatDateField } from "../../lib/format-date";
import { connectionSourceKey, runConnectionRows } from "../../lib/run-connections";
import { runErrorText } from "../../lib/run-error";
import { launchedOnResultsAlone, runInputWithheld } from "../../lib/run-external-tools";
import { getRunTriggerActor, getRunTriggerType } from "../../lib/run-trigger";
import { OverviewCardAction } from "../overview-card-action";
import {
  externalToolResult,
  type ClientResultItem,
  type TranscriptFilter,
} from "@appstrate/ui/transcript/rows";
import { RunDuration } from "../run-duration";
import { DetailSectionCard } from "../detail-section-card";
import { RunTreeCard } from "./run-tree-card";
import { HealthAction, HealthCard, HealthCardItem } from "../health-card";
import { useReachableSpaceLink } from "../../hooks/use-can-reach";
import { useUrlModal } from "../../hooks/use-url-modal";
import type { RunModelFallback } from "../../lib/run-model-fallback";
import { RunWarnings } from "./run-warnings";
import { formatNumber } from "../../lib/format-number";
import { packageRest, scheduleRest } from "../../lib/addresses";
import { readRunContext } from "../run-context";
import { ContextGaugeReadout } from "./run-context-gauge";
import { Fact, FactGrid } from "@appstrate/ui/components/fact-grid";
import { OperationalStat } from "../operational-stat";
import { SkeletonLine } from "../skeleton-line";
import { cn } from "@appstrate/ui/cn";
import { isFailedRunStatus } from "@appstrate/ui/transcript/run-call";
import { useStudioPath, useCurrentSpaceId } from "../../hooks/use-scope";

export function RunSnapshotInspector({
  run,
  turns,
  journalCounts,
  below,
  mcpLaunches,
  externalResults,
  answer,
  structuredOutput,
  journalLoading,
  memoryChangeCount,
  memoryLoading,
  modelFallback,
  errorReason,
  onOpenJournal,
  onOpenResults,
}: {
  run: EnrichedRun;
  turns: RunTurnRow[];
  /** The Journal's lines, counted by kind (`transcriptCounts`). */
  journalCounts: Record<TranscriptFilter, number>;
  /** The runs below it (`useRunInTree`). */
  below: RunsBelow | null;
  /** The runs its transcript says it launched through MCP; `null` when it could not be read. */
  mcpLaunches: readonly string[] | null;
  /** The results of external tools its transcript opens on. */
  externalResults: readonly ClientResultItem[];
  /** The answer to a question its transcript opens on. */
  answer: QuestionOutcome | undefined;
  structuredOutput: Record<string, unknown> | null;
  /** The transcript is still being read: what is counted from it is not known yet. */
  journalLoading: boolean;
  memoryChangeCount: number;
  /** The run's memory rows are still being read. */
  memoryLoading: boolean;
  /** The run's `model_fallback` warning, when it has one. */
  modelFallback: RunModelFallback | null;
  /** The structured reason of the run's model refusal, read off its error step, when it names one. */
  errorReason: ModelErrorReason | null;
  onOpenJournal: (filter?: TranscriptFilter) => void;
  onOpenResults: () => void;
}) {
  const { t } = useTranslation("agents");
  const turnsParam = useUrlModal("turns");
  const studio = useStudioPath();
  const linkInSpace = useReachableSpaceLink();
  // The run's whole file container (the query the Results tab reads too): its
  // inputs are what it consumed, uploads and files chained in from earlier runs.
  const filesQuery = useFiles({ runId: run.id, limit: 100 });
  const { can } = usePermissions();
  const filesDenied = !can("files:read");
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
  // Counted by the Journal's own filters: each count opens its filter there.
  const journalTotal = journalCounts.messages + journalCounts.tools + journalCounts.steps;
  const structuredFieldCount = Object.keys(structuredOutput ?? {}).length;
  // What ended the run, and what it lost on the way (`RunWarnings`), is part of
  // its story, so it is told here, not in a banner over every tab: a failure or a timeout opens the overview as its
  // problem card (the agent page's Diagnostic card); a cancellation is no
  // problem, so it opens the overview as a neutral card of its own.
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
          <HealthAction onClick={() => onOpenJournal("errors")}>
            {t("run.overview.problemJournal")}
          </HealthAction>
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
      <div data-run-snapshot>
        {ending && (
          <div className="mb-6">
            <HealthCard title={ending.title} tone={ending.tone} badge={null}>
              <ul className="px-4">
                <HealthCardItem
                  title={ending.itemTitle}
                  description={ending.description}
                  actions={ending.actions}
                />
              </ul>
            </HealthCard>
          </div>
        )}
        <RunWarnings run={run} modelFallback={modelFallback} />
        {/* The runs it launched arrive after the page: last at every width, they move nothing. From `xl`
            they close the left column, the right one spanning both rows. */}
        <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,2fr)_minmax(20rem,1fr)] xl:grid-rows-[auto_1fr] xl:gap-y-0">
          <div className="grid min-w-0 content-start gap-6 lg:grid-cols-2">
            <DetailSectionCard
              title={t("run.infoExecution")}
              icon={CirclePlay}
              className="lg:col-span-2"
            >
              <FactGrid columns={4}>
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
              </FactGrid>
            </DetailSectionCard>

            <DetailSectionCard
              title={t("run.overview.activity")}
              icon={Activity}
              bodyClassName="p-0"
              headerAction={
                journalTotal > 0
                  ? {
                      label: t("run.overview.openJournal"),
                      onClick: () => onOpenJournal(),
                    }
                  : undefined
              }
            >
              <StatGrid
                loading={journalLoading}
                stats={[
                  [t("run.overview.logEvents"), journalTotal, () => onOpenJournal()],
                  [t("run.overview.toolCalls"), journalCounts.tools, () => onOpenJournal("tools")],
                  [
                    t("run.overview.warnings"),
                    journalCounts.warnings,
                    () => onOpenJournal("warnings"),
                  ],
                  [t("run.overview.errors"), journalCounts.errors, () => onOpenJournal("errors")],
                ]}
              />
            </DetailSectionCard>

            <DetailSectionCard
              title={t("run.overview.results")}
              icon={Trophy}
              bodyClassName="p-0"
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
                    journalLoading,
                  ],
                  [
                    t("run.overview.memoryChanges"),
                    memoryChangeCount,
                    onOpenResults,
                    memoryLoading,
                  ],
                ]}
              />
            </DetailSectionCard>
          </div>

          <div className="grid min-w-0 content-start gap-6 xl:row-span-2">
            <DetailSectionCard
              title={t("run.infoUsage")}
              icon={ChartNoAxesCombined}
              bodyClassName="flex flex-col p-0"
            >
              <div className="flex-1 p-4">
                {/* Live metrics patch the totals until the run settles. */}
                {(ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status) && (
                  <p className="bg-primary/15 text-primary mb-3 inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium tracking-wide uppercase">
                    <span className="bg-primary size-1.5 animate-pulse rounded-full" aria-hidden />
                    {t("run.usageLive")}
                  </p>
                )}
                <FactGrid columns={2}>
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
                  {journalLoading ? (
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
                </FactGrid>
              </div>
              {journalLoading ? (
                <div className="flex min-h-9 w-full items-center border-t px-4 py-2">
                  <Skeleton className="h-4 w-32" />
                </div>
              ) : (
                turns.length > 0 && (
                  <OverviewCardAction target={{ onClick: () => turnsParam.open() }}>
                    {t("run.viewTurnDetails")}
                  </OverviewCardAction>
                )
              )}
            </DetailSectionCard>

            <DetailSectionCard title={t("run.infoInput")} icon={FileInput}>
              <RunInputFacts
                run={run}
                files={filesQuery.data?.data ?? []}
                hasMore={filesQuery.data?.hasMore ?? false}
                isLoading={filesQuery.isLoading}
                error={filesQuery.error}
                filesDenied={filesDenied}
                canReadAgent={can("agents:read")}
                results={externalResults}
                answer={answer && <InputAnswer run={run} answer={answer} />}
                resultsLoading={journalLoading}
              />
            </DetailSectionCard>

            {connections.length > 0 && (
              <DetailSectionCard title={t("run.infoConnections")} icon={Link2}>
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
              </DetailSectionCard>
            )}

            {metadata && Object.keys(metadata).length > 0 && (
              <DetailSectionCard title={t("run.infoMetadata")} icon={Tags}>
                <FactGrid columns={3}>
                  {Object.entries(metadata).map(([key, value]) => (
                    <Fact key={key} label={key}>
                      {snapshotValue(value)}
                    </Fact>
                  ))}
                </FactGrid>
              </DetailSectionCard>
            )}

            {run.package_ephemeral && (
              <DetailSectionCard title={t("run.technicalDetails")} icon={Code2}>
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
              </DetailSectionCard>
            )}
          </div>

          <RunTreeCard run={run} below={below} mcpLaunches={mcpLaunches} className="xl:mt-6" />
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

function StatGrid({ stats, loading = false }: { stats: Stat[]; loading?: boolean }) {
  return (
    <dl className="grid grid-cols-2">
      {stats.map(([label, count, onClick, busy = loading], i) => (
        <OperationalStat
          key={label}
          className={cn(
            i % 2 === 0 && i + 1 < stats.length && "border-border border-r",
            Math.floor(i / 2) < Math.floor((stats.length - 1) / 2) && "border-border border-b",
            i % 2 === 0 && i === stats.length - 1 && "col-span-2",
          )}
          label={label}
          value={busy ? <SkeletonLine className="w-10" /> : formatNumber(count)}
          target={count > 0 ? { onClick } : undefined}
        />
      ))}
    </dl>
  );
}

/**
 * The input the run was given: the results of external tools that opened it, its values, then the
 * files it consumed. Fed an already-resolved file list, so what it says without `files:read`,
 * without `agents:read` or under a capped page is testable without a query harness.
 */
export function RunInputFacts({
  run,
  files,
  hasMore,
  isLoading,
  error,
  filesDenied,
  canReadAgent,
  results,
  answer,
  resultsLoading,
}: {
  run: EnrichedRun;
  /** The run's whole file container; its inputs are read off it here. */
  files: FileDto[];
  /** The 100-row page was capped: the container holds more rows. */
  hasMore: boolean;
  isLoading: boolean;
  error: unknown;
  /** The caller may not list files, so none were fetched. */
  filesDenied: boolean;
  /** Without it, the run carries no input value ({@link runInputWithheld}). */
  canReadAgent: boolean;
  results: readonly ClientResultItem[];
  /** The answer to a question that opened it. */
  answer?: ReactNode;
  /** The transcript holding the results, or that answer, is still being read. */
  resultsLoading: boolean;
}) {
  const { t } = useTranslation("agents");
  const spaceId = useCurrentSpaceId();
  const filesRefusal = useRoleRefusal(spaceId, FILES_READ, filesDenied);
  const inputDenied = runInputWithheld(run, canReadAgent);
  const inputRefusal = useRoleRefusal(spaceId, RUN_INPUT_READ, inputDenied);
  const inputDocuments = files.filter((file) => runFileDirection(file, run.id) === "input");
  const input = (run.input as Record<string, unknown> | null) ?? null;
  const inputEntries = input ? Object.entries(input) : [];
  const isDocumentEntry = ([, value]: [string, unknown]) => extractFileIds(value).length > 0;
  const inputValueEntries = inputEntries.filter((entry) => !isDocumentEntry(entry));
  const inputDocumentEntries = inputEntries.filter(isDocumentEntry);
  const inputFileCount = run.file_counts.input;
  const inputDocumentLabel =
    inputDocumentEntries.length === 1
      ? humanizeInputKey(inputDocumentEntries[0]![0])
      : t("run.snapshotInputFiles");
  // `hasMore` describes the whole container: the inputs are cut only when
  // fewer of them arrived than the run says it consumed.
  const inputsCut = hasMore && inputDocuments.length < inputFileCount;
  // The run already says how many input files it consumed: a run with none has no files row to wait for.
  const showFiles = inputFileCount > 0 || inputDocuments.length > 0 || Boolean(error);

  const resultsAlone = launchedOnResultsAlone(run, canReadAgent);
  const awaitsResults = resultsAlone && resultsLoading;
  const awaitsAnswer =
    !resultsAlone && !run.input && run.previous_response_id !== null && resultsLoading;
  const showFacts =
    results.length > 0 ||
    awaitsResults ||
    awaitsAnswer ||
    !!answer ||
    inputValueEntries.length > 0 ||
    showFiles;
  const notice = inputDenied
    ? roleRefusalText(t, "agents:run.snapshotInputNoAccess", inputRefusal)
    : !showFacts && t(resultsAlone ? "run.snapshotResultsUnread" : "run.snapshotNoInput");

  return (
    <div className="flex flex-col gap-4">
      {notice && <p className="text-muted-foreground text-sm">{notice}</p>}
      {showFacts && (
        <FactGrid columns={1}>
          {results.map((result) => (
            <Fact
              key={result.id}
              label={
                <>
                  {t("common:externalTool")} · <code>{result.name}</code>
                </>
              }
            >
              <div className="max-h-80 overflow-y-auto">
                {snapshotValue(externalToolResult(result))}
              </div>
            </Fact>
          ))}
          {results.length === 0 && awaitsResults && (
            <Fact label={t("common:externalTool")}>
              <SkeletonLine className="w-48" />
            </Fact>
          )}
          {(answer || awaitsAnswer) && (
            // Its words (`chat`) may still be on their way: the other facts stay meanwhile.
            <Suspense
              fallback={
                <Fact label={<SkeletonLine className="w-32" />}>
                  <SkeletonLine className="w-48" />
                </Fact>
              }
            >
              <AnswerFact>{answer ?? <SkeletonLine className="w-48" />}</AnswerFact>
            </Suspense>
          )}
          {inputValueEntries.map(([key, value]) => (
            <Fact key={key} label={humanizeInputKey(key)}>
              {snapshotValue(value)}
            </Fact>
          ))}
          {showFiles && (
            <Fact label={inputDocumentLabel}>
              <div className="min-w-0">
                <DocumentListPanel
                  documents={inputDocuments}
                  isLoading={isLoading}
                  error={error}
                  empty={{
                    message: filesDenied
                      ? roleRefusalText(t, "files:run.noAccess", filesRefusal)
                      : t("run.snapshotInputFilesUnavailable"),
                    compact: true,
                  }}
                  display="compact"
                  footer={
                    inputsCut && (
                      <p className="text-muted-foreground text-xs">
                        {t("run.truncated", { ns: "files" })}
                      </p>
                    )
                  }
                />
              </div>
            </Fact>
          )}
        </FactGrid>
      )}
    </div>
  );
}

function AnswerFact({ children }: { children: ReactNode }) {
  const { t } = useTranslation("chat");
  return <Fact label={t("transcript.question.answer")}>{children}</Fact>;
}

function InputAnswer({ run, answer }: { run: EnrichedRun; answer: QuestionOutcome }) {
  const { questions, note } = useGivenAnswerFacts(run, true);
  return (
    <TranscriptTextContext value={useTranscriptWords()}>
      <div className="flex flex-col gap-2">
        <GivenAnswer questions={questions} outcome={answer} />
        {note && <p className="text-muted-foreground text-xs">{note}</p>}
      </div>
    </TranscriptTextContext>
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

/** A scalar as text; an array or an object as the payload itself, never a summary of it. */
function snapshotValue(value: unknown): ReactNode {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value == null) return "—";
  return <JsonView data={value} />;
}

/**
 * The run's overview while it loads (`RunDetailSkeleton`), for the common case
 * — a finished run someone started: the cards of `RunSnapshotInspector` drawn by
 * the same components, labels included. A run id (`run_` + a UUID) breaks over
 * three lines in a quarter of the card.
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
    <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,2fr)_minmax(20rem,1fr)]">
      <div className="grid min-w-0 content-start gap-6 lg:grid-cols-2">
        <DetailSectionCard
          title={t("run.infoExecution")}
          icon={CirclePlay}
          className="lg:col-span-2"
        >
          <FactGrid columns={4}>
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
              <SkeletonLine className="w-full" inline="font-mono" />
              <SkeletonLine className="w-1/2" inline="font-mono" />
            </Fact>
          </FactGrid>
        </DetailSectionCard>
        <DetailSectionCard title={t("run.overview.activity")} icon={Activity} bodyClassName="p-0">
          <StatGrid
            loading
            stats={[
              [t("run.overview.logEvents"), 0, noop],
              [t("run.overview.toolCalls"), 0, noop],
              [t("run.overview.warnings"), 0, noop],
              [t("run.overview.errors"), 0, noop],
            ]}
          />
        </DetailSectionCard>
        <DetailSectionCard title={t("run.overview.results")} icon={Trophy} bodyClassName="p-0">
          <StatGrid
            loading
            stats={[
              [t("run.overview.outputFiles"), 0, noop],
              [t("run.overview.structuredFields"), 0, noop],
              [t("run.overview.memoryChanges"), 0, noop],
            ]}
          />
        </DetailSectionCard>
      </div>
      <div className="grid min-w-0 content-start gap-6">
        <DetailSectionCard
          title={t("run.infoUsage")}
          icon={ChartNoAxesCombined}
          bodyClassName="flex flex-col p-0"
        >
          <div className="flex-1 p-4">
            <FactGrid columns={2}>{fact("run.usageModel", "w-28")}</FactGrid>
          </div>
        </DetailSectionCard>
        <DetailSectionCard title={t("run.infoInput")} icon={FileInput}>
          <SkeletonLine className="w-48 text-sm" />
        </DetailSectionCard>
      </div>
    </div>
  );
}
