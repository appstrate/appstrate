// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation adds to the shared projection of a transcript (`buildTranscriptHistory`):
 * how its user messages read (attachments, launches, directives), which preset wrote each message,
 * the notices of the runs it launched, and the connect offers a stored result must not repeat.
 * The transcript is the only durable history: every turn rebuilds its session from it, and no Pi
 * JSONL is written.
 */

import { platformOwnName } from "@appstrate/core/integration";
import { platformPartText, type TranscriptEntry } from "@appstrate/core/transcript";
import { isImageMime, isRasterImageMime } from "@appstrate/core/mime";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import type { SummaryCheckpoint, TranscriptHost } from "@appstrate/runner-pi";
import type { FileDelivery } from "@appstrate/runner-pi/file-input";
import { offerScopeOf, splitJsonText } from "@appstrate/core/connect-offer";
import { readableDirectives } from "@appstrate/shared-types/chat/directives";
import { formatBytes } from "@appstrate/core/format";
import {
  runNoticeModelText,
  runNoticeSchema,
  UNNAMED_FILE,
} from "@appstrate/shared-types/chat/run-notice";
import type { AttachmentImages } from "@appstrate/runner-pi/attachment-inputs";
import { AGENT_LAUNCH_REPLAY_BUDGET_CHARS, droppedLaunchText } from "./agent-launch.ts";

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;
type UserPart = UserEntry["parts"][number];

/** How the model reads the files of a user entry and the images riding the request. */
export interface UserTextContext {
  fileDelivery: FileDelivery;
  /** Image parts whose pixels ride this request, by user entry id then URI. */
  sent: AttachmentImages;
  /** What the turn's own PDFs became (`readPromptPdfs`), by URI: the prompt entry only. */
  pdfReceipts?: ReadonlyMap<string, string>;
}

type FilePart = Extract<UserPart, { type: "file" }>;

/** What the model is told of an image whose pixels are not in the request. */
function absentImageNote(
  key: string,
  part: FilePart,
  { fileDelivery, sent }: UserTextContext,
): string | undefined {
  if (!isImageMime(part.mime_type)) return undefined;
  if (!fileDelivery.image) {
    // A conversation can change models. Told only that it cannot view images, the new one calls
    // what the previous one read from this one an invention: the note says where that came from.
    return "only a model that views images can read it, and you now run as one that cannot. What your earlier answers say of it was read from the image and stands: repeat it as such. For the rest, say you cannot view it rather than guess";
  }
  if (sent.get(key)?.has(part.uri)) return undefined;
  // What a request may carry, `read_resource` returns too: the image was sent and has expired, or
  // its own message had no room for it. A model told only that it is absent takes back what it
  // answered when it saw it.
  if (isRasterImageMime(part.mime_type) && (part.size ?? 0) <= RESOURCE_BLOB_MAX_BYTES) {
    return "not in this request, which holds only the latest images: your earlier answers about it stand. To see it, call `read_resource` with this URI";
  }
  return "never sent to you: too large or an unsupported format. Say so rather than guess its content";
}

function attachmentLine(key: string, part: FilePart, context: UserTextContext): string {
  const absent = absentImageNote(key, part, context);
  const note = absent ? ` — ${absent}` : "";
  const size = part.size !== undefined ? `, ${formatBytes(part.size)}` : "";
  const line = `[Attached file: ${part.name ?? UNNAMED_FILE} — ${part.uri} — ${part.mime_type}${size}${note}]`;
  const receipt =
    part.mime_type === "application/pdf" ? context.pdfReceipts?.get(part.uri) : undefined;
  return receipt ? `${line}\n${receipt}` : line;
}

/**
 * A user entry as the model reads it: a launched agent's instructions in place of the typed text
 * (they embed it), the directives read as `/label`, each file as its pointer line. The one place a
 * user turn becomes model text, on the turn itself and on every replay.
 */
export function userModelText(
  entry: Pick<UserEntry, "id" | "parts">,
  context: UserTextContext,
  /** What a replay reads in place of the launch's instructions (the replay budget). */
  launchText?: string,
): string[] {
  const launch = entry.parts.find((part) => part.type === "agent_launch");
  return entry.parts.flatMap((part): string[] => {
    switch (part.type) {
      case "text": {
        if (launch) return [];
        const text = readableDirectives(part.content).trim();
        return text ? [text] : [];
      }
      case "agent_launch": {
        const text = launchText ?? part.instructions;
        return text ? [text] : [];
      }
      case "file":
        return [attachmentLine(entry.id, part, context)];
      case "platform":
        return [platformPartText(part)];
      case "integration_resumed":
        return [];
    }
  });
}

export interface ConversationHostOptions {
  userText: Omit<UserTextContext, "pdfReceipts">;
  /** The summary the turn opens on: what it replaced takes none of the launches' budget. */
  checkpoint?: Pick<SummaryCheckpoint, "startIndex">;
  /**
   * The model now running, as earlier turns recorded it. A message is handed back as the
   * session's own model (Pi then keeps its reasoning) only when both match: the preset alone
   * cannot tell a model repointed under it, the model name alone two presets of one model behind
   * different keys, whose encrypted reasoning neither can read. Absent for an alias, whose backing
   * may have been repointed to another provider since.
   */
  running?: {
    /** The preset id its turns' `turn_end` records (`model_id`). */
    presetId: string;
    /**
     * The `model` its assistant entries record (`TranscriptDriverOptions.model`), which names the
     * model apart from the id the session addresses it by (often the preset, when proxied).
     */
    model: string;
  };
}

/**
 * The preset each assistant entry's turn ran on: the `model_id` of the `turn_end` closing it. A
 * turn closed by none (cut off) names no preset.
 */
function turnPresets(entries: readonly TranscriptEntry[]): Map<string, string | undefined> {
  const presets = new Map<string, string | undefined>();
  let open: string[] = [];
  const close = (preset: string | undefined) => {
    for (const id of open) presets.set(id, preset);
    open = [];
  };
  for (const entry of entries) {
    if (entry.kind === "step") {
      if (entry.type !== "turn_end") continue;
      const preset = entry.data.model_id;
      close(typeof preset === "string" ? preset : undefined);
    } else if (entry.role === "user") {
      // A turn's user entry opens it: whatever the previous one left open was never closed.
      close(undefined);
    } else if (entry.role === "assistant") {
      open.push(entry.id);
    }
  }
  close(undefined);
  return presets;
}

/**
 * The launches whose instructions the replay replaces by a stub, by entry id: they are handed back
 * most recent first within the budget; once one does not fit, every older one is a stub.
 */
function droppedLaunches(entries: readonly TranscriptEntry[]): Map<string, string> {
  const dropped = new Map<string, string>();
  let budget = AGENT_LAUNCH_REPLAY_BUDGET_CHARS;
  for (const entry of entries.toReversed()) {
    if (entry.kind !== "message" || entry.role !== "user") continue;
    const launch = entry.parts.find((part) => part.type === "agent_launch");
    if (!launch) continue;
    if (launch.instructions.length <= budget) {
      budget -= launch.instructions.length;
    } else {
      budget = 0;
      dropped.set(entry.id, droppedLaunchText(launch.name, launch.title));
    }
  }
  return dropped;
}

/** A stored response without the connect offers it carries: each turn makes its own. */
const withoutOffers: NonNullable<TranscriptHost["toolResponse"]> = (call, response) => {
  const { content, relayed } = (response ?? {}) as { content?: unknown; relayed?: unknown };
  const scope = offerScopeOf(platformOwnName(call.name), {
    arguments: call.arguments,
    relayed: relayed === true,
  });
  if (!Array.isArray(content)) return scope(response).redacted;
  return {
    content: content.map((block) =>
      block?.type === "text"
        ? { ...block, text: splitJsonText(String(block.text ?? ""), scope).text }
        : block,
    ),
  };
};

/** How the loop reads the stored `entries` (the turn's own user entry excluded: it is the prompt). */
export function conversationHost(
  entries: readonly TranscriptEntry[],
  { userText, running, checkpoint }: ConversationHostOptions,
): TranscriptHost {
  const launchTexts = droppedLaunches(entries.slice(checkpoint?.startIndex ?? 0));
  const presets = running ? turnPresets(entries) : undefined;
  return {
    byRunningModel: (entry) =>
      running !== undefined &&
      entry.model === running.model &&
      presets?.get(entry.id) === running.presetId,
    userContent: (entry) => ({
      texts: userModelText(entry, userText, launchTexts.get(entry.id)),
      images: [...(userText.sent.get(entry.id)?.values() ?? [])],
    }),
    // A run's notice is a turn no model wrote: the model reads it as its own earlier message. That
    // of an accepted change says nothing here: the next message tells the change itself.
    ownWords: (step) => {
      if (step.type !== "turn_end") return undefined;
      const notice = runNoticeSchema.safeParse(step.data.run_notice);
      return notice.success ? runNoticeModelText(notice.data) : undefined;
    },
    toolResponse: withoutOffers,
  };
}
