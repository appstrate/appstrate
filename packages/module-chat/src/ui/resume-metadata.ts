// SPDX-License-Identifier: Apache-2.0

import {
  appstrateResumeSchema,
  type AppstrateResumeMetadata,
} from "@appstrate/core/chat-turn-metadata";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import type { UserPart } from "@appstrate/ui/transcript/rows";
import { chatSourceOf } from "./chat-thread.ts";

type ResumedPart = Extract<UserPart, { type: "integration_resumed" }>;

/** An `integration_resumed` part as the resume it names; `null` when it is none. */
export function parseResume(raw: unknown): AppstrateResumeMetadata | null {
  const part = asRecordOrNull(raw);
  if (part?.type !== "integration_resumed") return null;
  const parsed = appstrateResumeSchema.safeParse({
    ...(part.packageId !== undefined ? { packageId: part.packageId } : {}),
    ...(part.name !== undefined ? { name: part.name } : {}),
    ...(part.icon !== undefined ? { icon: part.icon } : {}),
  });
  return parsed.success ? parsed.data : null;
}

/**
 * The `integration_resumed` part of a user message (the turn a connect card sent), read off the
 * thread message behind it. Reference-stable, for state selectors.
 */
export function rawResumeOf(message: unknown): ResumedPart | undefined {
  const source = chatSourceOf(message);
  if (source?.role !== "user") return undefined;
  return source.parts.find((part): part is ResumedPart => part.type === "integration_resumed");
}

/** The resume a connect card's message carries, as the part its stored entry holds. */
export function resumedPartOf(resume: AppstrateResumeMetadata): ResumedPart {
  return {
    type: "integration_resumed",
    ...(resume.packageId ? { packageId: resume.packageId } : {}),
    ...(resume.name ? { name: resume.name } : {}),
    ...(resume.icon ? { icon: resume.icon } : {}),
  };
}
