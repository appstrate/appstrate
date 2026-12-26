// SPDX-License-Identifier: Apache-2.0

/**
 * A file in the chat, on the shared chip (`FileChip`): a stored one, a sent attachment (`thread.tsx`)
 * or a run's output (`chat-run.tsx`), and the composer's staged uploads. The preview action and its
 * label come from `fileActivation`, so every surface behaves identically.
 *
 * What a stored file needs (the preview opener, the authenticated image hook, the translator) is
 * read from the host injection seam, so callers pass a file and nothing else.
 */

import * as React from "react";
import type { ReactNode } from "react";
import { isImageMime } from "@appstrate/core/mime";
import { FileChip, FileThumbnail, StoredFileThumbnail } from "@appstrate/ui/components/file-chip";
import { fileActivation } from "./file-activation.ts";
import { UNNAMED_FILE } from "./run-events.ts";
import { useCanIn, useChatHost } from "./runtime-context.ts";

/**
 * A staged image's thumbnail, in the chip's media square. The object URL lives
 * exactly as long as the element (React 19 ref cleanup), with no state
 * round-trip. Not the staged cache of `upload.ts`: that one is filled at send
 * time, after the chip is gone.
 */
function LocalImageMedia({ file }: { file: File }) {
  const attach = React.useCallback(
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

/**
 * A pending composer file: the chip, its media an image's own thumbnail (from
 * the picked File) or the mime's icon. `preview` (the host's panel on the
 * picked file) makes the media, name and size its button.
 */
export function PendingAttachmentChip({
  name,
  file,
  mime = file?.type,
  stored,
  preview,
  sizeLabel,
  remove,
}: {
  name: string;
  mime?: string;
  /** The picked file; without one, the attachment is a file the server holds. */
  file: File | undefined;
  stored?: { id: string; spaceId?: string };
  preview: { label: string; onActivate: () => void } | null;
  sizeLabel?: string;
  remove: ReactNode;
}) {
  return (
    <FileChip
      name={name || UNNAMED_FILE}
      mime={mime}
      media={
        !mime || !isImageMime(mime) ? undefined : file ? (
          <LocalImageMedia file={file} />
        ) : stored ? (
          <StoredImageMedia {...stored} mime={mime} />
        ) : undefined
      }
      action={preview}
      sizeLabel={sizeLabel}
      remove={remove}
    />
  );
}

/**
 * A stored image's thumbnail, through the host's authenticated preview. Its own component so the
 * injected hook only runs for images (hooks can't be called conditionally).
 */
function StoredImageMedia({ id, mime, spaceId }: { id: string; mime: string; spaceId?: string }) {
  // Destructured out of the host bag, then called at this component's top level
  // — a stable, unconditional hook call position.
  const { useFileImageSrc } = useChatHost();
  return <StoredFileThumbnail src={useFileImageSrc(id, spaceId)} mime={mime} />;
}

/**
 * The unified file attachment: the chip, an image's thumbnail (read in the
 * file's space) or the type's icon leading. Clicking opens the host's file viewer.
 */
export function FileAttachment({
  file,
}: {
  /** `spaceId`: the file's space when known (the space of the call that produced it). */
  file: { id: string; name: string; mime?: string | null; spaceId?: string };
}) {
  const { openFile, t, useSpaceLabelOf } = useChatHost();
  const canIn = useCanIn();
  const spaceName = useSpaceLabelOf()(file.spaceId);
  const name = file.name || UNNAMED_FILE;
  // Preview and thumbnail read the file's content (`files:read`), in its space.
  if (!canIn(file.spaceId, "files:read")) {
    const title = spaceName ? t("file.noAccessIn", { name: spaceName }) : t("file.noAccess");
    return <FileChip name={name} mime={file.mime} title={title} />;
  }
  const { onActivate, label } = fileActivation(file, openFile, t);
  return (
    <FileChip
      name={name}
      mime={file.mime}
      media={
        file.mime && isImageMime(file.mime) ? (
          <StoredImageMedia id={file.id} mime={file.mime} spaceId={file.spaceId} />
        ) : undefined
      }
      action={{ label, onActivate }}
    />
  );
}
