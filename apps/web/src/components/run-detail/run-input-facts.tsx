// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { extractFileIds } from "@appstrate/core/file-uri";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Fact, FactGrid } from "@appstrate/ui/components/fact-grid";
import { externalToolResult, type ClientResultItem } from "@appstrate/ui/transcript/rows";
import type { FileDto } from "../../hooks/use-files";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { humanizeInputKey } from "../../lib/agent-input";
import { runFileDirection } from "../../lib/files";
import { FILES_READ, roleRefusalText, RUN_INPUT_READ } from "../../lib/role-refusal";
import { launchedOnResultsAlone, runInputWithheld } from "../../lib/run-external-tools";
import { DocumentListPanel } from "../document-list-panel";
import { JsonView } from "../json-view";
import { SentFiles } from "../run-thread/message-files";
import type { OpenFile } from "../side-panel/file-page";
import { SkeletonLine } from "../skeleton-line";

/**
 * What the run was given: the results of external tools that opened it, its message, then its
 * parameters, apart from the message whatever they are called, with their files and those given for
 * context. Fed an already-resolved file list, so what it says without `files:read`, without
 * `agents:read` or under a capped page is testable without a query harness.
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
  resultsLoading,
  onOpenFile,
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
  /** Without it, the run may carry only part of its input ({@link runInputWithheld}). */
  canReadAgent: boolean;
  results: readonly ClientResultItem[];
  /** The transcript holding the results is still being read. */
  resultsLoading: boolean;
  /** Opens one of the files beside the run. */
  onOpenFile: OpenFile;
}) {
  const { t } = useTranslation("agents");
  const { spaceId, message } = run;
  const filesRefusal = useRoleRefusal(spaceId, FILES_READ, filesDenied);
  const inputDenied = runInputWithheld(run, canReadAgent);
  const inputRefusal = useRoleRefusal(spaceId, RUN_INPUT_READ, inputDenied);
  const input = (run.input as Record<string, unknown> | null) ?? null;
  // A file given both ways is among the parameters too.
  const inInput = extractFileIds([input, run.context_files]);
  const sent = extractFileIds(message?.files).filter((id) => !inInput.includes(id));
  const inputDocuments = files.filter(
    (file) => runFileDirection(file, run.id) === "input" && !sent.includes(file.id),
  );
  const inputEntries = input ? Object.entries(input) : [];
  const isDocumentEntry = ([, value]: [string, unknown]) => extractFileIds(value).length > 0;
  const inputValueEntries = inputEntries.filter((entry) => !isDocumentEntry(entry));
  const inputDocumentEntries = inputEntries.filter(isDocumentEntry);
  const inputFileCount = run.file_counts.input - sent.length;
  const inputDocumentLabel =
    inputDocumentEntries.length === 1 && !run.context_files
      ? humanizeInputKey(inputDocumentEntries[0]![0])
      : t("run.snapshotInputFiles");
  // `hasMore` describes the whole container: the inputs are cut only when
  // fewer of them arrived than the run says it consumed.
  const inputsCut = hasMore && inputDocuments.length < inputFileCount;
  // The run already says how many input files it consumed: a run with none has no files row to wait for.
  const showFiles = inputFileCount > 0 || inputDocuments.length > 0 || Boolean(error);
  const showParameters = inputValueEntries.length > 0 || showFiles;

  const awaitsResults = launchedOnResultsAlone(run, canReadAgent) && resultsLoading;
  const showFacts = results.length > 0 || awaitsResults || !!message || showParameters;
  const notice = inputDenied
    ? roleRefusalText(t, "agents:run.snapshotInputNoAccess", inputRefusal)
    : !showFacts &&
      // An answer, or results that could not be read: the Journal shows either.
      t(run.previous_response_id !== null ? "run.snapshotContinues" : "run.snapshotNoInput");

  const parameters = (
    <>
      <ParameterFacts entries={inputValueEntries} />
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
              onOpen={onOpenFile}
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
    </>
  );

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
                <SnapshotValue value={externalToolResult(result)} />
              </div>
            </Fact>
          ))}
          {results.length === 0 && awaitsResults && (
            <Fact label={t("common:externalTool")}>
              <SkeletonLine className="w-48" />
            </Fact>
          )}
          <ToldFacts
            message={message}
            files={
              message &&
              message.files.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  <SentFiles
                    sent={message.files}
                    listed={isLoading || error || filesDenied ? undefined : files}
                    cut={hasMore}
                    spaceId={spaceId}
                    onOpen={onOpenFile}
                  />
                </div>
              )
            }
            parameters={showParameters && parameters}
          />
        </FactGrid>
      )}
    </div>
  );
}

/** The message, then the parameters that go with it, apart from it whatever they are called. */
export function ToldFacts({
  message,
  files,
  parameters,
}: {
  message: { text: string } | null;
  /** Those of the message, drawn. */
  files?: ReactNode;
  /** Their facts; nothing without any. */
  parameters: ReactNode;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  if (!message) return parameters;
  return (
    <>
      <Fact label={t("chat:composer.message")}>
        <div className="flex flex-col gap-2">
          {message.text.trim() && <p>{message.text}</p>}
          {files}
        </div>
      </Fact>
      {parameters && (
        <Fact label={t("run.message.settings")}>
          <FactGrid columns={1} className="border-l pl-3">
            {parameters}
          </FactGrid>
        </Fact>
      )}
    </>
  );
}

/** Each parameter under its name, as it is. */
export function ParameterFacts({ entries }: { entries: [string, unknown][] }) {
  return entries.map(([key, value]) => (
    <Fact key={key} label={humanizeInputKey(key)}>
      <SnapshotValue value={value} />
    </Fact>
  ));
}

/** A scalar as text; an array or an object as the payload itself, never a summary of it. */
export function SnapshotValue({ value }: { value: unknown }) {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value == null) return "—";
  return <JsonView data={value} />;
}
