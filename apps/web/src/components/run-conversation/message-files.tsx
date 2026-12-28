// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { FileChip, StoredFileThumbnail } from "@appstrate/ui/components/file-chip";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import {
  useFileDownload,
  useFileImageSrc,
  type FileDto,
  type useFiles,
} from "../../hooks/use-files";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { useCurrentOrgId, useCurrentSpaceId, useStudioScope } from "../../hooks/use-scope";
import { fileReaderPath, ownFileContext } from "../../lib/file-link";
import { hasListThumbnail, runFileDirection, type RunFileDirection } from "../../lib/files";
import { FILES_READ, roleRefusalText } from "../../lib/role-refusal";
import { RunsReadError } from "../runs-read-error";

const NOTE_CLASS = "text-muted-foreground text-sm";

/** The files run `runId` was given or published, `count` of them by its own row. */
export function MessageFiles({
  runId,
  direction,
  count,
  order,
  query,
}: {
  runId: string;
  direction: RunFileDirection;
  count: number;
  /** The ids of its files in the order to draw them; the others keep the API's, latest first. */
  order?: readonly string[];
  /** The run's whole file container. */
  query: ReturnType<typeof useFiles>;
}) {
  const { t } = useTranslation("agents");
  const denied = !usePermissions().can("files:read");
  const refusal = useRoleRefusal(useCurrentSpaceId(), FILES_READ, denied && count > 0);
  if (count === 0) return null;
  if (denied) {
    return <p className={NOTE_CLASS}>{roleRefusalText(t, "files:run.noAccess", refusal)}</p>;
  }
  if (!query.data) {
    return query.error ? (
      <RunsReadError
        message={t("run.conversation.filesError")}
        error={query.error}
        retry={() => void query.refetch()}
      />
    ) : (
      Array.from({ length: Math.min(count, 3) }, (_, index) => (
        <Skeleton key={index} className="h-8 w-36 rounded-lg" />
      ))
    );
  }
  const files = query.data.data.filter((file) => runFileDirection(file, runId) === direction);
  if (order) files.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  if (files.length === 0) {
    const gone = direction === "input" ? "run.snapshotInputFilesUnavailable" : "run.resultsNoFiles";
    return <p className={NOTE_CLASS}>{t(gone)}</p>;
  }
  return (
    <>
      {files.map((file) => (
        <MessageFile key={file.id} file={file} />
      ))}
      {query.data.hasMore && files.length < count && (
        <p className="text-muted-foreground w-full text-xs">
          {t("run.truncated", { ns: "files" })}
        </p>
      )}
    </>
  );
}

/** Opens the file's page, or downloads a file that has no preview, as the file lists do. */
function MessageFile({ file }: { file: FileDto }) {
  const { t } = useTranslation(["files", "common"]);
  const navigate = useNavigate();
  const scope = useStudioScope();
  const orgId = useCurrentOrgId();
  const download = useFileDownload(ownFileContext(file.spaceId, orgId));
  const { preview, download: downloads } = file.capabilities;
  const action =
    preview && scope
      ? {
          label: `${t("row.open")}: ${file.name}`,
          onActivate: () => void navigate(fileReaderPath(scope, file.id)),
        }
      : downloads
        ? {
            label: `${t("common:btn.download")}: ${file.name}`,
            onActivate: () => void download(file.id, file.name),
          }
        : null;
  return (
    <FileChip
      name={file.name}
      mime={file.mime}
      title={file.name}
      media={hasListThumbnail(file) ? <Thumbnail file={file} /> : undefined}
      action={action}
    />
  );
}

/** Mounted for an image alone: no other file's content is read. */
function Thumbnail({ file }: { file: FileDto }) {
  return <StoredFileThumbnail src={useFileImageSrc(file.id, file.spaceId)} mime={file.mime} />;
}
