// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@appstrate/ui/components/card";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { isImageMime } from "@appstrate/core/mime";
import { useFileImageSrc, type FileDto } from "../hooks/use-files";
import { formatBytes } from "../lib/format-bytes";
import { hasListThumbnail } from "../lib/files";
import { formatDateField } from "../lib/format-date";
import { DocumentRowActions } from "./document-row-actions";
import { MimeIcon } from "@appstrate/ui/components/mime-icon";
import { ExpiryBadge } from "./file-badges";
import { SkeletonLine } from "./skeleton-line";
import { SpaceNameOf } from "./space-name";

function MimePlaceholder({ file }: { file: FileDto }) {
  return (
    <div className="flex size-full items-center justify-center">
      <MimeIcon mime={file.mime} name={file.name} className="text-muted-foreground size-10" />
    </div>
  );
}

/**
 * A file's image, read once for the grid and the list (`useFileImageSrc`'s cache): `loading` until
 * it arrives, `fallback` when it cannot be read. Mounted only for an image the caller may download,
 * so no other file is ever read.
 */
function FileImage({
  file,
  loading,
  fallback,
}: {
  file: FileDto;
  loading: ReactNode;
  fallback: ReactNode;
}) {
  const src = useFileImageSrc(file.id, file.spaceId);
  if (src === undefined) return loading;
  if (!src) return fallback;
  return <img src={src} alt="" decoding="async" className="size-full object-cover" />;
}

/** The size and radius of a list row's file media ({@link FileRowMedia}), its placeholder's too. */
export const FILE_ROW_MEDIA = "size-8 rounded-md";

/**
 * A file in a list row: its type icon, or its image as a thumbnail (`hasListThumbnail`); the icon
 * while the image loads or when it cannot be read, never a skeleton. The exact type on hover.
 */
export function FileRowMedia({ file }: { file: FileDto }) {
  const icon = (
    <MimeIcon mime={file.mime} name={file.name} className="text-muted-foreground size-4" />
  );
  return (
    <span
      className={cn(
        "bg-muted flex shrink-0 items-center justify-center overflow-hidden",
        FILE_ROW_MEDIA,
      )}
      title={file.mime}
    >
      {hasListThumbnail(file) ? <FileImage file={file} loading={icon} fallback={icon} /> : icon}
    </span>
  );
}

const TILE_TARGET =
  "bg-muted/40 hover:bg-muted/50 focus-visible:ring-ring relative block aspect-square w-full outline-none focus-visible:ring-2 focus-visible:ring-inset";

export function FileTile({
  file,
  isKeepPending,
  onDownload,
  onDelete,
  onKeep,
  href,
  showRunLink,
  showSpace = false,
}: {
  file: FileDto;
  isKeepPending: boolean;
  onDownload: (file: FileDto) => void;
  onDelete: (file: FileDto) => void;
  onKeep: (file: FileDto) => void;
  /** The file's page (the reader), when the caller may read it there. */
  href?: string;
  showRunLink?: boolean;
  /** Name the space it lives in: a list spanning spaces. */
  showSpace?: boolean;
}) {
  const { t } = useTranslation(["files", "common"]);
  const { download } = file.capabilities;
  const media =
    download && isImageMime(file.mime) ? (
      <FileImage
        file={file}
        loading={<Skeleton className="size-full rounded-none" />}
        fallback={<MimePlaceholder file={file} />}
      />
    ) : (
      <MimePlaceholder file={file} />
    );

  return (
    <Card className="flex flex-col overflow-hidden">
      <CardContent className="p-0">
        {href ? (
          <Link to={href} aria-label={`${t("row.open")}: ${file.name}`} className={TILE_TARGET}>
            {media}
          </Link>
        ) : download ? (
          <button
            type="button"
            onClick={() => onDownload(file)}
            aria-label={`${t("common:btn.download")}: ${file.name}`}
            className={TILE_TARGET}
          >
            {media}
          </button>
        ) : (
          <div className="bg-muted aspect-square w-full">{media}</div>
        )}
      </CardContent>
      <CardHeader>
        <div className="flex min-w-0 items-center gap-1">
          <CardTitle className="min-w-0 flex-1 truncate" title={file.name}>
            {file.name}
          </CardTitle>
          <DocumentRowActions
            doc={file}
            isPending={isKeepPending}
            showRunLink={showRunLink}
            readerHref={href}
            onDownload={onDownload}
            onKeep={onKeep}
            onDelete={onDelete}
          />
        </div>
        <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="tabular-nums">{formatBytes(file.size)}</span>
          <span aria-hidden>·</span>
          <span>{formatDateField(file.createdAt, "datetime")}</span>
          <ExpiryBadge expiresAt={file.expiresAt} />
          {showSpace && (
            <>
              <span aria-hidden>·</span>
              <SpaceNameOf spaceId={file.spaceId} />
            </>
          )}
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

/**
 * `FileTile` while the files load: the square preview, then the header — a title
 * row as tall as its `size-7` actions button, then the size and date line.
 */
export function FileTileSkeleton() {
  return (
    <Card className="flex flex-col overflow-hidden">
      <CardContent className="p-0">
        <Skeleton className="aspect-square w-full rounded-none" />
      </CardContent>
      <CardHeader>
        <div className="flex min-h-7 min-w-0 items-center gap-1">
          <SkeletonLine className="w-3/4 text-sm leading-none font-semibold" />
        </div>
        <SkeletonLine className="w-2/3 text-sm" />
      </CardHeader>
    </Card>
  );
}
