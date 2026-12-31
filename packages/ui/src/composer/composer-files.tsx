// SPDX-License-Identifier: Apache-2.0

/** The files of the message being written: where each goes, what keeps it, what its person may do. */

import { useCallback, type ReactNode } from "react";
import { formatBytes } from "@appstrate/core/format";
import { localPreviewKind } from "@appstrate/core/mime";
import { cn } from "../cn.ts";
import { Button } from "../components/button.tsx";
import { FileChip, FileChipRemove, FileThumbnail } from "../components/file-chip.tsx";
import { Spinner } from "../components/spinner.tsx";
import type { StoredFile } from "./drafts.ts";
import { readableAccept, type FileMark, type JudgedFile } from "./files.ts";
import type { Composer } from "./use-composer.ts";

export interface FileSlots {
  /** Said under a file that nothing keeps: what of it is not read. */
  noteOf?: (file: JudgedFile) => string | null;
  /** The picture of a file the platform keeps. */
  mediaOf?: (file: StoredFile) => ReactNode;
  /** Shows a file chosen here, of those a browser can. */
  onOpenFile?: (file: File) => void;
}

/** The sentence of an upload's refusal, by its code. */
const REFUSALS: ReadonlyMap<string, string> = new Map([
  ["storage_limit_exceeded", "upload.storageLimit"],
  ["upload_staging_limit_exceeded", "common:apiError.upload_staging_limit_exceeded"],
  ["rate_limited", "common:apiError.rate_limited"],
]);

/** What keeps a file, in a few words under it. */
function reasonOf(mark: FileMark, { t, locale, space }: Composer): string | undefined {
  switch (mark.kind) {
    case "unplaced":
      return t("composer.file.unplaced");
    case "untaken":
      return t("composer.file.untaken");
    case "type":
      return t("composer.file.type", { formats: readableAccept(mark.accept) });
    case "size":
      return t("composer.file.size", { max: formatBytes(mark.max, locale) });
    case "count":
      return t("settings:file.maxFiles", { count: mark.max });
    case "elsewhere":
      return "id" in space ? t("composer.file.elsewhere", { space: space.name }) : undefined;
    case "failed":
      return t(REFUSALS.get(mark.code) ?? "upload.failed");
    case "uploading":
    case "unread":
      return undefined;
  }
}

/** The image as it is on this computer, for as long as it is drawn. */
export function LocalThumbnail({ file }: { file: File }) {
  const attach = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img) return;
      const url = URL.createObjectURL(file);
      img.src = url;
      return () => URL.revokeObjectURL(url);
    },
    [file],
  );
  return <FileThumbnail ref={attach} />;
}

export function ComposerFiles({
  composer,
  noteOf,
  mediaOf,
  onOpenFile,
  onGone,
}: FileSlots & {
  composer: Composer;
  /** What was pressed is gone with the press. */
  onGone: () => void;
}) {
  const { files, places, space, t, locale } = composer;
  if (files.length === 0) return null;
  const has = (kind: FileMark["kind"]) => files.some(({ mark }) => mark?.kind === kind);
  /** A field is named when its files could be somewhere else. */
  const nameOf = (to: JudgedFile["to"]) => {
    const place = places.length > 1 && places.find(({ id }) => id === to);
    return place && place.id !== null ? place.label : undefined;
  };
  const pictureOf = ({ source }: JudgedFile) => {
    if ("uri" in source) return mediaOf?.(source);
    if (localPreviewKind(source.type) === "image") return <LocalThumbnail file={source} />;
  };
  const chipOf = (file: JudgedFile) => {
    const { id, source, mark } = file;
    const name = source.name || t("file.unnamed");
    const said = mark ? reasonOf(mark, composer) : noteOf?.(file);
    return (
      <div
        key={id}
        data-testid="message-file"
        className="flex min-w-0 flex-col items-start gap-1 text-sm md:text-xs"
      >
        <FileChip
          name={name}
          mime={source.type}
          title={name}
          media={
            mark?.kind === "uploading" ? (
              <>
                <Spinner className="mx-1 shrink-0" />
                <span className="sr-only">{t("settings:file.uploading")}</span>
              </>
            ) : (
              pictureOf(file)
            )
          }
          sizeLabel={
            "uri" in source && source.size === 0 ? undefined : formatBytes(source.size, locale)
          }
          action={
            onOpenFile && !("uri" in source) && localPreviewKind(source.type)
              ? { label: t("file.previewOf", { name }), onActivate: () => onOpenFile(source) }
              : null
          }
          remove={
            <FileChipRemove
              aria-label={t("composer.removeFile", { name })}
              disabled={composer.sending}
              onClick={() => {
                composer.remove(id);
                onGone();
              }}
            />
          }
        />
        {said && (
          <span className={cn("max-w-56", mark ? "text-destructive" : "text-muted-foreground")}>
            {said}
          </span>
        )}
      </div>
    );
  };
  const actOf = (label: string, onClick: () => void) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="desktop-pointer:h-8 h-11"
      onClick={onClick}
    >
      {label}
    </Button>
  );
  const addHere = () => {
    composer.addHere();
    onGone();
  };
  return (
    <div className="flex flex-col gap-1.5">
      {[...new Set(files.map(({ to }) => to))].map((to) => {
        const name = nameOf(to);
        return (
          <div
            key={`${typeof to} ${to}`}
            role={name && "group"}
            aria-label={name}
            className="flex flex-wrap items-start gap-1.5"
          >
            {name && (
              <span aria-hidden className="text-muted-foreground py-2 text-xs">
                {name}
              </span>
            )}
            {files.filter((file) => file.to === to).map(chipOf)}
          </div>
        );
      })}
      <div className="flex flex-wrap gap-1.5 empty:hidden">
        {has("unplaced") && actOf(t("composer.chooseField"), () => composer.setMenuOpen(true))}
        {has("elsewhere")
          ? "id" in space && actOf(t("composer.addHere", { space: space.name }), addHere)
          : has("failed") && actOf(t("common:btn.retry"), addHere)}
      </div>
    </div>
  );
}
