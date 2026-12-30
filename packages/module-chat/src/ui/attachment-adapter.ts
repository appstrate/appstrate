// SPDX-License-Identifier: Apache-2.0

/**
 * assistant-ui `AttachmentAdapter` for the chat composer (pinned
 * `@assistant-ui/react`). Its three methods:
 *
 *  - `add({file})` — register a picked file as a pending attachment (a chip). The client-side
 *    size guard rejects an over-cap file here, before any upload; a file added while the
 *    personal space is not known yet is refused.
 *  - `send(pending)` — on composer submit, stage the bytes through the host's uploader into the
 *    caller's personal space, whatever space the conversation reads, and return a complete
 *    attachment whose `file` content part carries the `upload://upl_x` URI. The send maps it to
 *    the message's file part (`url: upload://…`, `chat-route.ts`); the server then materializes
 *    it into a durable `appfile://` file of the conversation.
 *  - `remove()` — no server round-trip (staging only happens in `send`; an
 *    abandoned upload record is swept by the upload GC).
 *
 * The uploader and the translator come from the host injection seam
 * (`runtime-context.ts`) — the adapter owns no transport and no literal text.
 * The size cap does NOT: `UPLOAD_MAX_BYTES` is a shared CONSTANT of the upload
 * contract (deliberately not an env knob — see `@appstrate/core/storage`), the
 * same value the create-upload route and the signed sink token encode. Reading
 * it straight from core is one import; threading it through a prop, a provider
 * and a context would only add ways for the browser to guard a stale number.
 */

import type { AttachmentAdapter, CompleteAttachment, PendingAttachment } from "@assistant-ui/react";
import { UPLOAD_MAX_BYTES } from "@appstrate/core/storage";
import type {
  AttachTarget,
  AttachUnavailable,
  ChatTranslate,
  UploadFile,
} from "./runtime-context.ts";
import { stageComposerFile } from "./upload.ts";

/**
 * Map an upload rejection to its composer message key. The org storage quota
 * and the staging budget are the only two the user can act on (free space, or
 * wait for staged uploads to be consumed); everything else stays generic.
 */
function uploadFailureKey(err: unknown): string {
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  if (code === "storage_limit_exceeded") return "upload.storageLimit";
  if (code === "upload_staging_limit_exceeded") return "upload.stagingLimit";
  return "upload.failed";
}

const ATTACH_UNAVAILABLE_KEY: Record<AttachUnavailable, string> = {
  loading: "composer.attachUnavailable",
  error: "composer.attachError",
  preview: "composer.attachPreview",
};

/** The message saying why nothing can be attached. */
export function attachUnavailableKey(reason: AttachUnavailable): string {
  return ATTACH_UNAVAILABLE_KEY[reason];
}

/** Over the size any upload takes. */
export const isTooLarge = (file: File) => file.size > UPLOAD_MAX_BYTES;

export function createChatAttachmentAdapter(deps: {
  upload: UploadFile;
  t: ChatTranslate;
  /** Where every file goes (the caller's personal space), or why it cannot. */
  attachTarget: () => AttachTarget;
}): AttachmentAdapter {
  const { upload, t, attachTarget } = deps;
  const tooLarge = () =>
    new Error(t("upload.tooLarge", { max: Math.round(UPLOAD_MAX_BYTES / 1024 / 1024) }));
  return {
    // Any file type — the composer accepts arbitrary files (the agent's
    // input schema, not the composer, decides what a run will accept).
    accept: "*",
    add({ file }): Promise<PendingAttachment> {
      if (isTooLarge(file)) return Promise.reject(tooLarge());
      const target = attachTarget();
      if ("unavailable" in target) {
        return Promise.reject(new Error(t(attachUnavailableKey(target.unavailable))));
      }
      return Promise.resolve({
        id: crypto.randomUUID(),
        type: "file",
        name: file.name,
        contentType: file.type || "application/octet-stream",
        file,
        status: { type: "requires-action", reason: "composer-send" },
      });
    },
    async send(attachment): Promise<CompleteAttachment> {
      if (isTooLarge(attachment.file)) throw tooLarge();
      const target = attachTarget();
      if ("unavailable" in target) throw new Error(t(attachUnavailableKey(target.unavailable)));
      let uri: string;
      try {
        uri = await stageComposerFile(upload, attachment.file, target.spaceId);
      } catch (err) {
        // The host uploader's message is technical (status codes, English) and
        // ends up in the composer chip — surface the translated one instead.
        // Two rejections ARE actionable by the user, so they keep their own
        // wording; `code` is read structurally to avoid depending on the host's
        // error class.
        // The chip shows the translated text only; the host uploader's
        // technical message rides along as `cause` so it is still in the
        // browser console instead of gone.
        throw new Error(t(uploadFailureKey(err)), { cause: err });
      }
      return {
        ...attachment,
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data: uri,
            mimeType: attachment.contentType ?? "application/octet-stream",
            filename: attachment.name,
          },
        ],
      };
    },
    remove(): Promise<void> {
      return Promise.resolve();
    },
  };
}
