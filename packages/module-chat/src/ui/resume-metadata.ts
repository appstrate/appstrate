// SPDX-License-Identifier: Apache-2.0

import {
  appstrateResumeSchema,
  type AppstrateResumeMetadata,
} from "@appstrate/core/chat-turn-metadata";
import { asRecordOrNull } from "@appstrate/core/safe-json";

/** A raw `appstrate.resume` value as the resume it is; `null` when it is none. */
export function parseResume(raw: unknown): AppstrateResumeMetadata | null {
  const parsed = appstrateResumeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The raw `metadata.appstrate.resume` value of a user message (reference-stable, for state selectors). */
export function rawResumeOf(message: unknown): unknown {
  const record = asRecordOrNull(message);
  if (record?.role !== "user") return undefined;
  return asRecordOrNull(asRecordOrNull(record.metadata)?.appstrate)?.resume;
}

/**
 * A send lifts assistant-ui's `metadata.custom.appstrate` to the AI SDK message's
 * `metadata.appstrate`; the message's metadata is `{ appstrate? }`, never a `custom` bag.
 */
export function withAppstrateMetadata<M>(message: M): M {
  const metadata = (message as { metadata?: { custom?: { appstrate?: unknown } } } | undefined)
    ?.metadata;
  const appstrate = metadata?.custom?.appstrate;
  return {
    ...(message as object),
    metadata: appstrate === undefined ? {} : { appstrate },
  } as M;
}
