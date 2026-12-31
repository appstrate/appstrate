// SPDX-License-Identifier: Apache-2.0

/**
 * A file in the chat, on the shared chip (`FileChip`): a stored one, a sent attachment (`thread.tsx`)
 * or a run's output (`chat-run.tsx`). The preview action and its label come from `fileActivation`,
 * so every surface behaves identically.
 *
 * What a stored file needs (the preview opener, the authenticated image hook, the translator) is
 * read from the host injection seam, so callers pass a file and nothing else.
 */

import { parseFileUri } from "@appstrate/core/file-uri";
import { isImageMime } from "@appstrate/core/mime";
import { FileChip, StoredFileThumbnail } from "@appstrate/ui/components/file-chip";
import { LocalThumbnail } from "@appstrate/ui/composer/composer-files";
import type { StoredFile } from "@appstrate/ui/composer/drafts";
import { fileActivation } from "./file-activation.ts";
import { UNNAMED_FILE } from "./run-events.ts";
import { useCanIn, useChatHost } from "./runtime-context.ts";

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

/** The picture of an image a draft or a message on its way holds: this computer's copy, else the platform's. */
export function DraftFileMedia({
  file: { uri, type },
}: {
  file: Pick<StoredFile, "uri" | "type">;
}) {
  const { uploads, attachTarget } = useChatHost();
  const local = uploads.fileOf(uri)?.file;
  if (local) return <LocalThumbnail file={local} />;
  const id = parseFileUri(uri);
  // Where every file of the composer goes.
  const spaceId = "spaceId" in attachTarget ? attachTarget.spaceId : undefined;
  return id && <StoredImageMedia id={id} mime={type} spaceId={spaceId} />;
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
