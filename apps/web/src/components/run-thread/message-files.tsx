// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { parseFileUri } from "@appstrate/core/file-uri";
import { FileChip, StoredFileThumbnail } from "@appstrate/ui/components/file-chip";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import {
  useFileDownload,
  useFileImageSrc,
  type FileDto,
  type useFiles,
} from "../../hooks/use-files";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { useCurrentOrgId, useCurrentSpaceId } from "../../hooks/use-scope";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { ownFileContext } from "../../lib/file-link";
import { hasListThumbnail, runFileDirection, type RunFileDirection } from "../../lib/files";
import { FILES_READ, roleRefusalText } from "../../lib/role-refusal";
import { RunsReadError } from "../runs-read-error";
import type { OpenFile } from "../side-panel/file-page";

const NOTE_CLASS = "text-muted-foreground text-sm";

/** The files run `runId` was given or published, `count` of them by its own row. */
export function MessageFiles({
  runId,
  direction,
  count,
  order,
  spaceId,
  query,
  onOpen,
}: {
  runId: string;
  direction: RunFileDirection;
  count: number;
  /** The ids of its files in the order to draw them; the others keep the API's, latest first. */
  order?: readonly string[];
  /** The space they are read in, when it is not the current one. */
  spaceId?: string;
  /** The run's files, every one of `direction` at least. */
  query: ReturnType<typeof useFiles>;
  onOpen: OpenFile | undefined;
}) {
  const { t } = useTranslation("agents");
  const readable = useRowSpaceGrants()(spaceId, "files:read");
  if (count === 0) return null;
  if (!readable) return <FilesRefusal spaceId={spaceId} />;
  if (!query.data) {
    return query.error ? (
      <RunsReadError
        message={t("run.thread.filesError")}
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
        <MessageFile key={file.id} file={file} onOpen={onOpen} />
      ))}
      {query.data.hasMore && files.length < count && (
        <p className="text-muted-foreground w-full text-xs">
          {t("run.truncated", { ns: "files" })}
        </p>
      )}
    </>
  );
}

/** Why the files of `spaceId`, the current space by default, are not the reader's to see. */
export function FilesRefusal({ spaceId }: { spaceId?: string | undefined }) {
  const { t } = useTranslation("agents");
  const current = useCurrentSpaceId();
  const refusal = useRoleRefusal(spaceId ?? current, FILES_READ);
  return <p className={NOTE_CLASS}>{roleRefusalText(t, "files:run.noAccess", refusal)}</p>;
}

/** Opens the file, or downloads one that cannot open (no preview, or no `onOpen`). */
function MessageFile({ file, onOpen }: { file: FileDto; onOpen: OpenFile | undefined }) {
  const { t } = useTranslation(["files", "common"]);
  const orgId = useCurrentOrgId();
  const download = useFileDownload(ownFileContext(file.spaceId, orgId));
  const { preview, download: downloads } = file.capabilities;
  const action =
    preview && onOpen
      ? {
          label: `${t("row.open")}: ${file.name}`,
          onActivate: () => onOpen({ id: file.id, name: file.name, spaceId: file.spaceId }),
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

/** A file of a chat message, by what its transcript says of it: its run lists none. */
export function SentFile({
  file,
  onOpen,
}: {
  file: Extract<UserPart, { type: "file" }>;
  onOpen: OpenFile | undefined;
}) {
  const { t } = useTranslation(["files", "chat"]);
  const readable = useRowSpaceGrants()(file.spaceId, "files:read");
  const space = useSpaceLabelOf()(file.spaceId);
  const noAccess = space ? t("chat:file.noAccessIn", { name: space }) : t("chat:file.noAccess");
  const { mime_type: mime, name = file.uri, size = 0, spaceId } = file;
  const id = readable ? parseFileUri(file.uri) : null;
  return (
    <FileChip
      name={name}
      mime={mime}
      title={readable ? name : noAccess}
      media={
        id && hasListThumbnail({ mime, size, capabilities: { download: true } }) ? (
          <Thumbnail file={{ id, mime, spaceId }} />
        ) : undefined
      }
      action={
        id && onOpen
          ? { label: `${t("row.open")}: ${name}`, onActivate: () => onOpen({ id, name, spaceId }) }
          : null
      }
    />
  );
}

/** Mounted for an image alone: no other file's content is read. */
function Thumbnail({ file }: { file: { id: string; mime: string; spaceId?: string } }) {
  return <StoredFileThumbnail src={useFileImageSrc(file.id, file.spaceId)} mime={file.mime} />;
}
