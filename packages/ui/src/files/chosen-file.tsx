// SPDX-License-Identifier: Apache-2.0

/** A file its person chose, as every place that takes one draws it. */

import { useCallback, useId, type ComponentProps, type ReactNode } from "react";
import { formatBytes } from "@appstrate/core/format";
import { localPreviewKind } from "@appstrate/core/mime";
import { FieldError } from "../components/field.tsx";
import { FileChip, FileChipRemove, FileThumbnail } from "../components/file-chip.tsx";
import { Spinner } from "../components/spinner.tsx";
import type { Words } from "../words.ts";
import type { StoredFile } from "./uploads.ts";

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

export function ChosenFile({
  source,
  name = source.name,
  media,
  action,
  going,
  reason,
  note,
  disabled,
  onRemove,
  "data-testid": testId,
  t,
  locale,
}: Words & {
  source: File | StoredFile;
  name?: string;
  /** The picture of a file the platform keeps. */
  media?: ReactNode;
  action?: ComponentProps<typeof FileChip>["action"];
  /** It is on its way up. */
  going?: boolean;
  /** What keeps it, in a few words under it. */
  reason?: string;
  /** What else is said of it. */
  note?: string | null;
  disabled?: boolean;
  onRemove: () => void;
  "data-testid"?: string;
}) {
  const reasonId = useId();
  const stored = "uri" in source;
  const picture =
    !stored && localPreviewKind(source.type) === "image" ? <LocalThumbnail file={source} /> : media;
  return (
    <div
      data-testid={testId}
      className="flex min-w-0 flex-col items-start gap-1 text-sm md:text-xs"
    >
      <FileChip
        name={name}
        mime={source.type}
        title={name}
        media={
          going ? (
            <>
              <Spinner className="mx-1 shrink-0" />
              <span className="sr-only">{t("settings:file.uploading")}</span>
            </>
          ) : (
            picture
          )
        }
        sizeLabel={stored && source.size === 0 ? undefined : formatBytes(source.size, locale)}
        action={action}
        remove={
          <FileChipRemove
            data-remove-file=""
            aria-label={t("settings:file.remove", { name })}
            aria-describedby={reason ? reasonId : undefined}
            disabled={disabled}
            onClick={onRemove}
          />
        }
      />
      {reason && (
        <FieldError className="max-w-56 md:text-xs">
          {/* Read out on its own, it says of which file. */}
          <span className="sr-only">{name}. </span>
          <span id={reasonId}>{reason}</span>
        </FieldError>
      )}
      {note && (
        <span role="status" className="text-muted-foreground max-w-56">
          {note}
        </span>
      )}
    </div>
  );
}
