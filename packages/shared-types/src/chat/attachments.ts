// SPDX-License-Identifier: Apache-2.0

/**
 * The files a person attaches to a message. Each `upload://` or `appfile://` the composer sends is
 * resolved, before the turn starts, to the durable `appfile://` of the conversation's file
 * (`resolveChatAttachment`): the user entry stores that reference, never the bytes.
 */

import { parseFileUri, UPLOAD_URI_PREFIX } from "@appstrate/core/file-uri";
import type { QuestionOutcome } from "@appstrate/core/question";

/** An attachment resolved to its file: what the message stores, and what the model is told. */
export interface ResolvedChatAttachment {
  /** `appfile://file_x` — the durable, stable URI, always in canonical form. */
  uri: string;
  name: string;
  mime: string;
  size: number;
  /** The space the file belongs to: where it resolved. */
  spaceId: string;
}

/** One sent `upload://` URI and the file it resolved to. */
export interface UploadResolution {
  uri: string;
  file: { id: string; spaceId: string };
}

/** What the send route answers: the turn started, and where what opens it was stored. */
export interface ChatTurnAccepted {
  turn_id: string;
  /** The last entry it opens on. */
  user_entry_id: string;
  /** The stored file each `upload://` of the message became. */
  uploads: UploadResolution[];
}

/** What it answers to a question answered already: by which turn, and how. */
export interface ChatQuestionAnswered {
  turn_id: string;
  answered: QuestionOutcome;
}

/** A submitted file part: the composer's `{ url, mediaType, filename? }`. */
export interface SubmittedFilePart {
  type: "file";
  url: string;
  mediaType: string;
  filename?: string;
}

export function isSubmittedFilePart(part: unknown): part is SubmittedFilePart {
  return (
    typeof part === "object" &&
    part !== null &&
    (part as { type?: unknown }).type === "file" &&
    typeof (part as { url?: unknown }).url === "string"
  );
}

/** A resolved attachment, and what its `upload://` became when it was one. */
export async function resolveFilePart(
  part: SubmittedFilePart,
  resolve: (uri: string) => Promise<ResolvedChatAttachment>,
): Promise<{ resolved: ResolvedChatAttachment; upload?: UploadResolution }> {
  const resolved = await resolve(part.url);
  const id = parseFileUri(resolved.uri);
  return {
    resolved,
    ...(part.url.startsWith(UPLOAD_URI_PREFIX) && id
      ? { upload: { uri: part.url, file: { id, spaceId: resolved.spaceId } } }
      : {}),
  };
}
