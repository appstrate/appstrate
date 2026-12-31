// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { RecordedMessageFile } from "@appstrate/core/agent-message";
import { parseFileUri } from "@appstrate/core/file-uri";
import { isImageMime } from "@appstrate/core/mime";
import { FileChip, StoredFileThumbnail } from "@appstrate/ui/components/file-chip";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { UserTurnFiles } from "@appstrate/ui/transcript/turn";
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
import { humanizeInputKey } from "../../lib/agent-input";
import { ownFileContext } from "../../lib/file-link";
import { hasListThumbnail, producedRunFiles } from "../../lib/files";
import { FILES_READ, roleRefusalText } from "../../lib/role-refusal";
import type { FieldFiles } from "../../lib/run-said";
import { RunsReadError } from "../runs-read-error";
import type { OpenFile } from "../side-panel/file-page";

const NOTE_CLASS = "text-muted-foreground text-sm";

type RunFiles = ReturnType<typeof useFiles>;

/** The files run `runId` published, `count` of them by its own row. */
export function MessageFiles({
  runId,
  count,
  spaceId,
  query,
  onOpen,
}: {
  runId: string;
  count: number;
  /** The space they are read in, when it is not the current one. */
  spaceId?: string;
  /** The run's files, every one it published at least. */
  query: RunFiles;
  onOpen: OpenFile | undefined;
}) {
  const { t } = useTranslation("agents");
  const readable = useRowSpaceGrants()(spaceId, "files:read");
  if (count === 0) return null;
  if (!readable) return <FilesRefusal spaceId={spaceId} />;
  if (query.error && !query.data) return <FilesError query={query} />;
  if (!query.data) {
    return Array.from({ length: Math.min(count, 3) }, (_, index) => <FileSkeleton key={index} />);
  }
  const files = producedRunFiles(query.data.data, runId);
  if (files.length === 0) return <p className={NOTE_CLASS}>{t("run.resultsNoFiles")}</p>;
  return (
    <>
      {files.map((file) => (
        <MessageFile key={file.id} file={file} onOpen={onOpen} />
      ))}
      {query.data.hasMore && files.length < count && <FilesCut />}
    </>
  );
}

/**
 * The files `sent` with a run's message, by the run's own list (`listed`) and, until it is read, by
 * what the message recorded of them.
 */
export function SentFiles({
  sent,
  listed,
  cut,
  spaceId,
  onOpen,
}: {
  sent: readonly RecordedMessageFile[];
  listed: readonly FileDto[] | undefined;
  /** The list holds more than was read. */
  cut: boolean;
  /** The run's. */
  spaceId: string;
  onOpen: OpenFile | undefined;
}) {
  return sent.map(({ uri, name, mime_type }, index) => {
    const id = parseFileUri(uri);
    const file = listed?.find((each) => each.id === id);
    if (file) return <MessageFile key={index} file={file} onOpen={onOpen} />;
    const part = { type: "file", uri, name, mime_type, spaceId } as const;
    // What the whole list lacks is gone, or not the reader's to open.
    return <SentFile key={index} file={part} onOpen={listed && !cut ? undefined : onOpen} />;
  });
}

/**
 * The files a person gave a run: those `sent` with its message, then those of its `fields`, each
 * group after its field's name.
 */
export function GivenFiles({
  spaceId,
  sent,
  fields,
  query,
  onOpen,
}: {
  /** The run's own. */
  spaceId: string;
  sent: readonly RecordedMessageFile[];
  fields: readonly FieldFiles[];
  /** The run's files. */
  query: RunFiles;
  onOpen: OpenFile | undefined;
}) {
  const { t } = useTranslation("agents");
  const readable = useRowSpaceGrants()(spaceId, "files:read");
  if (sent.length === 0 && fields.length === 0) return null;
  const listed = query.data?.data;
  const cut = query.data?.hasMore ?? false;
  const failed = !listed && !!query.error;
  const stored = fields.flatMap(({ ids }) => ids);
  const missing = listed ? stored.filter((id) => !listed.some((file) => file.id === id)).length : 0;
  const chipOf = (id: string) => {
    const file = listed?.find((each) => each.id === id);
    if (file) return [<MessageFile key={id} file={file} onOpen={onOpen} />];
    return readable && !listed && !failed ? [<FileSkeleton key={id} />] : [];
  };
  return (
    <UserTurnFiles>
      <SentFiles sent={sent} listed={listed} cut={cut} spaceId={spaceId} onOpen={onOpen} />
      {fields.map(({ field, ids, inlineNames }) => {
        const chips = [
          ...ids.flatMap(chipOf),
          ...inlineNames.map((name, at) => <FileChip key={at} name={name} title={name} />),
        ];
        if (chips.length === 0) return null;
        return (
          <div key={field} className="flex flex-wrap items-center justify-end gap-1.5">
            <span className="text-muted-foreground text-xs">
              {field === "context_files" ? t("run.contextFiles") : humanizeInputKey(field)}
            </span>
            {chips}
          </div>
        );
      })}
      {stored.length > 0 && !readable && <FilesRefusal spaceId={spaceId} />}
      {stored.length > 0 && readable && failed && <FilesError query={query} />}
      {missing > 0 && cut && <FilesCut />}
      {missing > 0 && missing === stored.length && !cut && (
        <p className={NOTE_CLASS}>{t("run.snapshotInputFilesUnavailable")}</p>
      )}
    </UserTurnFiles>
  );
}

const FileSkeleton = () => <Skeleton className="h-8 w-36 rounded-lg" />;

function FilesError({ query }: { query: RunFiles }) {
  const { t } = useTranslation("agents");
  return (
    <RunsReadError
      message={t("run.thread.filesError")}
      error={query.error}
      retry={() => void query.refetch()}
    />
  );
}

function FilesCut() {
  const { t } = useTranslation("files");
  return <p className="text-muted-foreground w-full text-xs">{t("run.truncated")}</p>;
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

/** A file of a message, by what its transcript or its run recorded of it, where no list has it. */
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
  const { mime_type: mime, name = file.uri, spaceId } = file;
  const id = readable ? parseFileUri(file.uri) : null;
  return (
    <FileChip
      name={name}
      mime={mime}
      title={readable ? name : noAccess}
      media={id && isImageMime(mime) ? <Thumbnail file={{ id, mime, spaceId }} /> : undefined}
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
