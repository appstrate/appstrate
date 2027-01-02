// SPDX-License-Identifier: Apache-2.0

/**
 * The one chip of a file, sent, produced or being chosen, in a conversation or a form: a leading media
 * square (an image's thumbnail, else the file type's icon), the name, then what trails it.
 */

import * as React from "react";
import { XIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { MimeIcon } from "./mime-icon.tsx";
import { Skeleton } from "./skeleton.tsx";

/** One 32px height (the toolbar's) whatever it carries. */
const CHIP_CLASS =
  "bg-background text-foreground inline-flex h-8 max-w-56 items-center gap-1.5 rounded-lg border pr-2 pl-1 text-xs";

const MEDIA_CLASS = "size-6 shrink-0 rounded-md";

/** Every non-image, and an image without a thumbnail. */
function MimeMedia({ mime, name }: { mime?: string | null | undefined; name?: string }) {
  return (
    <span className={cn(MEDIA_CLASS, "bg-muted flex items-center justify-center")}>
      <MimeIcon mime={mime ?? ""} name={name} className="text-muted-foreground size-3.5" />
    </span>
  );
}

/** An image's own pixels in the media square, cover-cropped. */
export function FileThumbnail(props: Pick<React.ComponentProps<"img">, "src" | "ref">) {
  return <img {...props} alt="" className={cn(MEDIA_CLASS, "border object-cover")} />;
}

/**
 * A stored image's media square, from the URL its host reads: a skeleton of the square while it
 * loads (`undefined`), the type's icon when there is none (`null`).
 */
export function StoredFileThumbnail({
  src,
  mime,
}: {
  src: string | null | undefined;
  mime: string;
}) {
  if (src === undefined) return <Skeleton className={MEDIA_CLASS} />;
  return src ? <FileThumbnail src={src} /> : <MimeMedia mime={mime} />;
}

/** `action` owns the media, the name and the size; `remove` is its sibling, never inside it. */
export function FileChip({
  name,
  mime,
  media,
  title,
  action,
  sizeLabel,
  remove,
}: {
  name: string;
  mime?: string | null | undefined;
  /** Replaces the file type's icon ({@link FileThumbnail}, {@link StoredFileThumbnail}). */
  media?: React.ReactNode;
  title?: string | undefined;
  action?: { label: string; onActivate: () => void } | null;
  sizeLabel?: string | undefined;
  remove?: React.ReactNode;
}) {
  const content = (
    <>
      {media ?? <MimeMedia mime={mime} name={name} />}
      <span className="text-foreground truncate text-xs font-medium">{name}</span>
      {sizeLabel && <span className="text-muted-foreground shrink-0">{sizeLabel}</span>}
    </>
  );
  const bodyClass = remove
    ? "inline-flex min-w-0 flex-1 items-center gap-1.5 self-stretch rounded-l-lg px-1 text-xs"
    : CHIP_CLASS;
  const body = action ? (
    <button
      type="button"
      title={action.label}
      aria-label={action.label}
      onClick={(event) => {
        // Run cards have their own click action.
        event.stopPropagation();
        action.onActivate();
      }}
      className={cn(bodyClass, "hover:bg-muted/50 cursor-pointer")}
    >
      {content}
    </button>
  ) : (
    <div className={bodyClass} title={title}>
      {content}
    </div>
  );
  if (!remove) return body;
  return (
    <div className={cn(CHIP_CLASS, "desktop-pointer:h-8 h-10 gap-0 px-0")}>
      {body}
      {remove}
    </div>
  );
}

/** Takes a file away: a `FileChip`'s `remove`. Its box is the button's own, so a tap never reaches the chip. */
export function FileChipRemove(props: Omit<React.ComponentProps<"button">, "className">) {
  return (
    <button
      type="button"
      {...props}
      className="text-muted-foreground hover:text-foreground desktop-pointer:size-3.5 flex size-10 shrink-0 items-center justify-center disabled:opacity-50"
    >
      <XIcon className="size-3.5" />
    </button>
  );
}
