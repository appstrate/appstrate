// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import type { ClientResultItem } from "@appstrate/ui/transcript/rows";
import type { useFiles } from "../../hooks/use-files";
import { usePermissions } from "../../hooks/use-permissions";
import type { OpenFile } from "../side-panel/file-page";
import { RunInputFacts } from "./run-input-facts";

const NO_RESULTS: readonly ClientResultItem[] = [];

/** {@link RunInputFacts} for the reader, off the files of `run` as they are read. */
export function RunInput({
  run,
  files,
  results = NO_RESULTS,
  resultsLoading = false,
  onOpenFile,
}: {
  run: EnrichedRun;
  files: ReturnType<typeof useFiles>;
  /** Left out where the transcript beside it draws them. */
  results?: readonly ClientResultItem[];
  resultsLoading?: boolean;
  onOpenFile: OpenFile;
}) {
  const { can } = usePermissions();
  return (
    <RunInputFacts
      run={run}
      files={files.data?.data ?? []}
      hasMore={files.data?.hasMore ?? false}
      isLoading={files.isLoading}
      error={files.error}
      filesDenied={!can("files:read")}
      canReadAgent={can("agents:read")}
      results={results}
      resultsLoading={resultsLoading}
      onOpenFile={onOpenFile}
    />
  );
}
