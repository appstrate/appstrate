// SPDX-License-Identifier: Apache-2.0

/**
 * The images and PDFs of a run's input files, handed to its model natively under the chat's limits
 * (`docs/architecture/FILES.md`): beside the run's task, and, for the images of the conversation it
 * continues, beside the task of the turn they were an input of. Every one is read from the run's
 * own storage, which holds what its launch gave it and nothing more.
 */

import { isRasterImageMime } from "@appstrate/core/mime";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import { resolveSummaryCheckpoint, type PiRunnerOptions } from "@appstrate/runner-pi";
import {
  loadAttachmentImages,
  readPromptPdfs,
  type AttachmentContent,
  type AttachmentImages,
} from "@appstrate/runner-pi/attachment-inputs";
import { fileDelivery, type FileDelivery } from "@appstrate/runner-pi/file-input";
import {
  createTurnPdfInput,
  type FileInputHost,
  type TurnPdfInput,
} from "@appstrate/runner-pi/pdf-input";
import { logger } from "../../lib/logger.ts";
import { normalizeMime } from "../mime-policy.ts";
import { readExactBytes } from "../files.ts";
import type { FileReference } from "../run-launcher/types.ts";
import { downloadRunFileStream } from "../run-workspace-storage.ts";

type History = NonNullable<PiRunnerOptions["history"]>;
type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;

const PDF_MIME = "application/pdf";

/** The message of the run itself among those of its conversation. */
const OWN_TASK = "task";

const NOT_SHOWN =
  " — its pixels are not part of this message (too many, too large or an unsupported format): " +
  "say so rather than guess its content";

const attached = (name: string, note = "") => `[Attached file: ${name}${note}]`;

const filePart = (file: FileReference) => ({
  type: "file" as const,
  uri: file.workspaceName,
  name: file.name,
  mime_type: normalizeMime(file.type),
  size: file.size,
});

/** The task of each turn of the conversation the model reads as messages, oldest first. */
function turnTasks({ entries }: History): UserEntry[] {
  const kept = entries.slice(resolveSummaryCheckpoint(entries)?.startIndex ?? 0);
  const tasks = kept.filter(
    (entry): entry is UserEntry => entry.kind === "message" && entry.role === "user",
  );
  return tasks.filter((task, at) => tasks.findIndex((e) => e.turn_id === task.turn_id) === at);
}

/** How a run's model is sent a file, whether its launch gave it or one of its calls read it. */
export interface RunFileInput {
  delivery: FileDelivery;
  /** The run's one budget of PDFs. */
  pdfInput: TurnPdfInput;
  host: FileInputHost;
}

export function runFileInput(run: {
  runId: string;
  model: PiRunnerOptions["model"];
  hasWorkspace: boolean;
}): RunFileInput {
  const delivery = fileDelivery(run.model);
  const host: FileInputHost = {
    hint: run.hasWorkspace
      ? "Read the file in your workspace instead."
      : "Say so rather than guess its content.",
    log: {
      warn: (message, data) => logger.warn(message, { runId: run.runId, ...data }),
    },
  };
  return { delivery, pdfInput: createTurnPdfInput(run.model, delivery, host), host };
}

/** What the runner is given of them; `history` is the conversation with its turns' images. */
type RunAttachments = Pick<PiRunnerOptions, "attachments" | "wireExtensionFactories" | "history">;

export async function loadRunAttachments(run: {
  runId: string;
  files: readonly FileReference[];
  history: History | undefined;
  input: RunFileInput;
  signal: AbortSignal;
}): Promise<RunAttachments> {
  const { runId, history, signal } = run;
  const { delivery, pdfInput, host } = run.input;
  const byPlace = new Map(run.files.map((file) => [file.workspaceName, file]));
  const read = async (place: string, maxBytes: number): Promise<AttachmentContent | null> => {
    const file = byPlace.get(place);
    if (!file || file.size > maxBytes) return null;
    const stream = await downloadRunFileStream(runId, place);
    const bytes = stream && (await readExactBytes(stream, file.size, signal));
    return bytes ? { mime: normalizeMime(file.type), bytes } : null;
  };

  const own = run.files.filter((file) => !file.givenBack).map(filePart);
  const partsOf = (turn: string) => run.files.filter((file) => file.inputOf === turn).map(filePart);
  const images: AttachmentImages = delivery.image
    ? await loadAttachmentImages(
        [
          ...(history ? turnTasks(history) : []).map(({ id, turn_id }) => ({
            id,
            kind: "message" as const,
            role: "user" as const,
            parts: partsOf(turn_id),
          })),
          { id: OWN_TASK, kind: "message", role: "user", parts: own },
        ],
        read,
        signal,
        host.log,
      )
    : new Map();
  // Without a way to send it, a PDF is what it is to every other tool of the run: a listed file.
  const receipts = delivery.pdf
    ? await readPromptPdfs(own, pdfInput, (uri, { maxBytes }) => read(uri, maxBytes), signal, host)
    : new Map<string, string>();

  const sent = images.get(OWN_TASK);
  const texts = own.flatMap(({ uri, name, mime_type }) => {
    if (mime_type === PDF_MIME) {
      const receipt = receipts.get(uri);
      return receipt ? [`${attached(name)}\n${receipt}`] : [];
    }
    if (!delivery.image || !isRasterImageMime(mime_type)) return [];
    return [attached(name, sent?.has(uri) ? "" : NOT_SHOWN)];
  });
  return {
    attachments: { images: [...(sent?.values() ?? [])], texts },
    wireExtensionFactories: [pdfInput.extension],
    ...(history ? { history: withImages(history, images, byPlace) } : {}),
  };
}

/** The conversation with the images of its turns, each named ahead of the task it came with. */
function withImages(
  history: History,
  images: AttachmentImages,
  byPlace: ReadonlyMap<string, FileReference>,
): History {
  return {
    ...history,
    host: {
      ...history.host,
      userContent: (entry) => {
        const sent = images.get(entry.id);
        return {
          texts: [
            ...[...(sent?.keys() ?? [])].map((place) => attached(byPlace.get(place)!.name)),
            ...entry.parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
          ],
          images: [...(sent?.values() ?? [])],
        };
      },
    },
  };
}
