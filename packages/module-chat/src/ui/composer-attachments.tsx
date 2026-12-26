// SPDX-License-Identifier: Apache-2.0

/** The files of a composer, the thread's or the one a sent message is edited in. */

import * as React from "react";
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  useAuiEvent,
  useAuiState,
} from "@assistant-ui/react";
import { XIcon } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { isImageMime, localPreviewKind } from "@appstrate/core/mime";
import { PendingAttachmentChip } from "./file-attachment.tsx";
import { NOTE_TEXT_CLASS } from "./phone-text.ts";
import { resolveAttachmentContent } from "./run-events.ts";
import { useChatHost } from "./runtime-context.ts";
import { CHIP_REMOVE_CLASS } from "./touch-targets.ts";

/**
 * A pending composer attachment: the one chip (an image's thumbnail or the file type's icon,
 * name, size, remove button). Its media and name open the host's panel on the picked file when
 * the browser can show its own copy (`localPreviewKind`); the remove button never does.
 */
function ComposerAttachmentChip() {
  const name = useAuiState((s) => s.attachment.name);
  const file = useAuiState((s) => s.attachment.file);
  const contentType = useAuiState((s) => s.attachment.contentType);
  const content = useAuiState((s) => s.attachment.content);
  const status = useAuiState((s) => s.attachment.status);
  const mime = file?.type ?? contentType;
  // A file of the message being edited is stored already.
  const stored = React.useMemo(() => resolveAttachmentContent(content), [content]);
  const size = file?.size ?? 0;
  const { formatBytes, modelSends, openFile, t } = useChatHost();
  // A file the selected model is declared unable to take only gets its pointer: say so under the chip.
  const notice =
    isImageMime(mime) && !modelSends.image
      ? t("composer.imageNotSent")
      : mime === "application/pdf" && !modelSends.pdf
        ? t("composer.pdfNotSent")
        : undefined;
  const preview =
    file && localPreviewKind(file.type)
      ? {
          label: t("file.previewOf", { name: name || t("file.unnamed") }),
          onActivate: () => openFile({ local: file }),
        }
      : null;
  return (
    <AttachmentPrimitive.Root
      className="inline-flex min-w-0 flex-col items-start gap-1"
      title={notice}
    >
      <PendingAttachmentChip
        name={name}
        mime={mime}
        file={file}
        stored={stored.kind === "file" ? stored : undefined}
        preview={preview}
        sizeLabel={size > 0 ? formatBytes(size) : undefined}
        remove={
          <AttachmentPrimitive.Remove asChild>
            <button
              type="button"
              aria-label={t("composer.removeAttachment")}
              className={cn(
                "text-muted-foreground hover:text-foreground desktop-pointer:size-3.5",
                CHIP_REMOVE_CLASS,
              )}
            >
              <XIcon className="size-3.5" />
            </button>
          </AttachmentPrimitive.Remove>
        }
      />
      {notice && (
        <span role="status" className={cn("text-muted-foreground max-w-56", NOTE_TEXT_CLASS)}>
          {notice}
        </span>
      )}
      {status.type === "incomplete" && status.reason === "error" && status.message && (
        <span role="alert" className={cn("text-destructive", NOTE_TEXT_CLASS)}>
          <span className="sr-only">{name}. </span>
          {status.message}
        </span>
      )}
    </AttachmentPrimitive.Root>
  );
}

/** Why a picked file did not become a chip: a refused file has no attachment to carry the error. */
function ComposerAttachmentError() {
  const [message, setMessage] = React.useState<string | null>(null);
  useAuiEvent("composer.attachmentAddError", (event) => setMessage(event.message));
  useAuiEvent("composer.attachmentAdd", () => setMessage(null));
  useAuiEvent("composer.send", () => setMessage(null));
  if (!message) return null;
  return (
    <p role="alert" className={cn("text-destructive", NOTE_TEXT_CLASS)}>
      {message}
    </p>
  );
}

/** The attached files, and why one was not taken. The row takes no room while there is none. */
export function ComposerAttachments() {
  return (
    <>
      <div className="flex flex-wrap gap-1.5 empty:hidden">
        <ComposerPrimitive.Attachments components={{ Attachment: ComposerAttachmentChip }} />
      </div>
      <ComposerAttachmentError />
    </>
  );
}
