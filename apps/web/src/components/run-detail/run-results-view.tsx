// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { BrainCircuit, Braces, FileOutput, LoaderCircle, MessageSquareText } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { PendingButton } from "@/components/app-ui/pending-button";
import { StructuredOutput } from "@appstrate/ui/components/structured-output";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { useFile, useFilesPaged, type FileDto } from "../../hooks/use-files";
import { usePermissions } from "../../hooks/use-permissions";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { useTraceLink } from "../../hooks/use-run-page-href";
import { FILES_READ, roleRefusalText } from "../../lib/role-refusal";
import { usePackageDetail } from "../../hooks/use-packages";
import { classifyRunResults } from "../../lib/run-results";
import { SettingsHeading } from "../settings/settings-heading";
import { DocumentListPanel } from "../document-list-panel";
import { Markdown } from "../markdown";
import { EmptyState } from "../page-states";
import { RunResultsSkeleton } from "../loading-skeletons";
import { MemoryPanel } from "../persistence/memory-panel";
import { featuredRunFile, producedRunFiles } from "../../lib/files";
import { CONTROL_ACTIVE } from "../../lib/toolbar-button";
import { FileArtifact } from "../file-artifact";
import type { OpenFile } from "../side-panel/file-page";
import { PANEL_TEXT_CLASS } from "../side-panel/panel-page";

type ResultsSectionId = "production" | "answer" | "structured" | "memory";

interface RunResultsProps {
  run: EnrichedRun;
  /** `null` once its agent is deleted. */
  packageId: string | null;
  output: Record<string, unknown> | null;
  /** The call that recorded it, when the transcript holds one. */
  outputCall: ToolCallItem | undefined;
  hasRunMemory: boolean;
  isRunning: boolean;
  /** The run ended on the call of an external tool. */
  handedOver: boolean;
  /** The transcript (the structured output rides in it) is still being read. */
  outputLoading: boolean;
  /** The run's memory rows are still being read. */
  memoryLoading: boolean;
  /** Opens one of the files beside the run. */
  onOpenFile: OpenFile;
  /** Opens the page of the call that recorded the output. Default: a link to it, in the run's Trace. */
  onOpenLine?: ((id: string) => void) | undefined;
}

function RunDeliverable({ fileId }: { fileId: string }) {
  const { t } = useTranslation("agents");
  const { data, isLoading, error } = useFile(fileId);

  return (
    <section aria-label={t("run.deliverableLabel")} className="min-w-0">
      <FileArtifact
        fileId={fileId}
        file={data}
        isLoading={isLoading}
        error={error}
        className="h-[max(28rem,calc(100dvh-20rem))]"
      />
    </section>
  );
}

/** Fetches the run's file container and hands it to the view. */
export function RunResultsView(props: RunResultsProps) {
  const { data, isLoading, error, hasNextPage, isFetchingNextPage, fetchNextPage } = useFilesPaged({
    runId: props.run.id,
    limit: 100,
  });
  const { can } = usePermissions();
  return (
    <RunResultsContent
      {...props}
      files={data?.pages.flatMap((page) => page.data) ?? []}
      hasMore={hasNextPage}
      loadingMore={isFetchingNextPage}
      onLoadMore={() => void fetchNextPage()}
      isLoading={isLoading}
      error={error}
      filesDenied={!can("files:read")}
    />
  );
}

/** The results, fed an already-resolved file list: testable without a query harness. */
export function RunResultsContent({
  run,
  packageId,
  output,
  outputCall,
  hasRunMemory,
  isRunning,
  handedOver,
  outputLoading,
  memoryLoading,
  onOpenFile,
  onOpenLine,
  files,
  hasMore,
  loadingMore = false,
  onLoadMore,
  isLoading,
  error,
  filesDenied,
}: RunResultsProps & {
  files: FileDto[];
  /** The run's file container holds more rows than the pages read so far. */
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  isLoading: boolean;
  error: unknown;
  /** The caller may not list files (`files:read`), so none were fetched. */
  filesDenied: boolean;
}) {
  const { t } = useTranslation("agents");
  const filesRefusal = useRoleRefusal(useCurrentSpaceId(), FILES_READ, filesDenied);
  const [requestedSection, setRequestedSection] = useState<ResultsSectionId>("production");
  // The labels of the structured output: an inline run carries its manifest,
  // an agent run reads its package (the same query the page already made, so
  // this is a cache hit, and skipped for inline shadows, which would 404).
  const isInline = !!packageId?.startsWith("@inline/");
  const { data: agent } = usePackageDetail(
    "agent",
    isInline ? undefined : (packageId ?? undefined),
  );
  const outputSchema = isInline
    ? (run.inline_manifest?.output as { schema?: unknown } | undefined)?.schema
    : agent?.output?.schema;
  // What the run PRODUCED: the query answers the run's whole container, so a
  // file chained in from an earlier run arrives carrying `agent_output` and is
  // told apart only by its own `runId` (`producedRunFiles`).
  const outputDocuments = useMemo(() => producedRunFiles(files, run.id), [files, run.id]);
  // `hasMore` describes the whole container, inputs included: the produced list
  // is unfinished only while fewer produced rows arrived than the run's own count.
  const producedUnfinished = hasMore && outputDocuments.length < run.file_counts.output;
  const finalMessage = run.final_message ?? null;
  const { hasStructuredOutput, hasFinalMessage, shouldRenderDocuments, hasProduction, isPartial } =
    classifyRunResults({
      status: run.status,
      output,
      finalMessage,
      expectedDocumentCount: run.file_counts.output,
      loadedDocumentCount: outputDocuments.length,
      hasRunMemory,
      // The featured file is DERIVED: a run that produced exactly one file
      // features it, zero or several feature none.
      hasPrimaryDocument: Boolean(featuredRunFile(files, run.id)),
    });
  const sections = [
    ...(shouldRenderDocuments
      ? [
          {
            id: "production" as const,
            icon: FileOutput,
            label: t("run.resultsProduction"),
            description: t("run.resultsProductionDescription"),
          },
        ]
      : []),
    ...(hasFinalMessage
      ? [
          {
            id: "answer" as const,
            icon: MessageSquareText,
            label: t("run.resultsAnswer"),
            description: t("run.resultsAnswerDescription"),
          },
        ]
      : []),
    ...(hasStructuredOutput
      ? [
          {
            id: "structured" as const,
            icon: Braces,
            label: t("run.resultsStructuredOutput"),
            description: t("run.resultsStructuredOutputDescription"),
          },
        ]
      : []),
    ...(hasRunMemory
      ? [
          {
            id: "memory" as const,
            icon: BrainCircuit,
            label: t("run.resultsMemoryChanges"),
            description: t("run.resultsMemoryChangesDescription"),
          },
        ]
      : []),
  ];
  const activeSection =
    sections.find((section) => section.id === requestedSection) ?? sections[0] ?? null;

  // The sections are told by the transcript, the memory and the file container:
  // until those that decide them answer, the frame is drawn and waits.
  if (outputLoading || memoryLoading || (isLoading && !activeSection)) {
    return <RunResultsSkeleton />;
  }

  if (!hasProduction && !isLoading) {
    const [message, hint] = isRunning
      ? [t("run.resultsPending"), t("run.resultsPendingHint")]
      : run.status === "input_required"
        ? [t("run.resultsAsks"), t("run.resultsAsksHint")]
        : handedOver
          ? [t("run.resultsHandedOver"), t("run.resultsHandedOverHint")]
          : [t("run.resultsEmpty"), t("run.resultsEmptyHint")];
    return (
      <div className="p-4">
        <EmptyState icon={isRunning ? LoaderCircle : FileOutput} message={message} hint={hint} />
      </div>
    );
  }

  if (!activeSection) return null;

  const sectionBody = (() => {
    if (activeSection.id === "production") {
      // The single produced file leads in its viewer; its row stays below it,
      // where its download, keep and delete live.
      const featured = outputDocuments.length === 1 && !error ? outputDocuments[0] : undefined;
      return (
        <>
          {featured && <RunDeliverable fileId={featured.id} />}
          <DocumentListPanel
            documents={outputDocuments}
            onOpen={onOpenFile}
            isLoading={isLoading}
            error={error}
            empty={{
              message: filesDenied
                ? roleRefusalText(t, "files:run.noAccess", filesRefusal)
                : t("run.resultsNoFiles"),
              compact: true,
            }}
            footer={
              producedUnfinished && (
                <PendingButton
                  variant="outline"
                  size="sm"
                  className="self-start"
                  pending={loadingMore}
                  onClick={onLoadMore}
                >
                  {t("pagination.loadMore", { ns: "common" })}
                </PendingButton>
              )
            }
          />
        </>
      );
    }
    if (activeSection.id === "answer") {
      return finalMessage ? (
        <div className={PANEL_TEXT_CLASS}>
          <Markdown noRemoteImages>{finalMessage}</Markdown>
        </div>
      ) : null;
    }
    if (activeSection.id === "structured") {
      return output ? (
        <div className={PANEL_TEXT_CLASS}>
          <StructuredOutputBody
            run={run}
            output={output}
            schema={outputSchema}
            call={outputCall}
            onOpenLine={onOpenLine}
          />
        </div>
      ) : null;
    }
    return packageId ? <MemoryPanel packageId={packageId} runId={run.id} /> : null;
  })();

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4">
      <nav className="flex flex-wrap gap-1.5" aria-label={t("run.tabResults")}>
        {sections.map(({ id, icon: Icon, label }) => {
          const active = activeSection.id === id;
          return (
            <Button
              key={id}
              variant="outline"
              size="sm"
              className={cn(
                "desktop-pointer:h-7 h-11 gap-1.5 rounded-full px-3 text-xs",
                active ? CONTROL_ACTIVE : "text-muted-foreground bg-transparent",
              )}
              aria-current={active || undefined}
              onClick={() => setRequestedSection(id)}
            >
              <Icon />
              {label}
            </Button>
          );
        })}
      </nav>
      <section className="min-w-0">
        <SettingsHeading title={activeSection.label} description={activeSection.description} />
        <div className="flex flex-col gap-4">
          {isPartial && (
            <Alert icon={FileOutput}>
              <AlertTitle>{t("run.resultsPartial")}</AlertTitle>
              <AlertDescription>{t("run.resultsPartialHint")}</AlertDescription>
            </Alert>
          )}
          {sectionBody}
        </div>
      </section>
    </div>
  );
}

/** The output as labelled facts, then the way to the call that recorded it, which has its JSON. */
function StructuredOutputBody({
  run,
  output,
  schema,
  call,
  onOpenLine,
}: {
  run: EnrichedRun;
  output: Record<string, unknown>;
  schema: unknown;
  call: ToolCallItem | undefined;
  onOpenLine: ((id: string) => void) | undefined;
}) {
  const { t } = useTranslation("agents");
  const trace = useTraceLink();
  const href = call && trace(run, call);
  const target =
    call && onOpenLine
      ? { onClick: () => onOpenLine(call.id) }
      : href && { render: <Link to={href} /> };
  return (
    <div className="flex flex-col gap-4">
      <StructuredOutput value={output} schema={schema} />
      {target && (
        <Button variant="outline" size="sm" className="self-start" {...target}>
          <Braces />
          {t("run.outputShowJson")}
        </Button>
      )}
    </div>
  );
}
