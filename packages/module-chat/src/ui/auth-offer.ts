// SPDX-License-Identifier: Apache-2.0

/**
 * Pure helper (no React) that pulls the connect offers out of an
 * `invoke_operation` tool result.
 *
 * Single channel: the typed `connectOffers` field the engine attaches to the
 * tool output ({@link ../connect-offer.ts}) — the only place the live URLs
 * exist in a persisted result. The payload itself is never scraped; in the
 * model channel every connect URL is replaced by the redaction placeholder, and
 * scraping it rendered that placeholder as a relative href.
 *
 * Kept React-free so it can be unit-tested without a DOM.
 */

import type { IntegrationConnectCompletion } from "@appstrate/core/connect-handshake";
import { readConnectOffers } from "../connect-offer.ts";
import {
  parseResume,
  rawResumeOf,
  type AppstrateResumeMetadata,
} from "@appstrate/core/chat-turn-metadata";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { sourceMessage } from "./turn-error-state.ts";
import { unwrapMcpResult } from "@appstrate/core/mcp-result";

export interface AuthOffer {
  authUrl: string;
  state?: string;
  /** Integration the link connects — drives the card's icon, name and resume claim. */
  packageId?: string;
  /** RFC 3339 expiry of the connect session behind `authUrl`. */
  expiresAt?: string;
  /** RFC 3339, when the chat offered the link (server clock). */
  offeredAt?: string;
}

/** Payload the connect surfaces broadcast — defined in `@appstrate/core`. */
export type CompletionDetail = IntegrationConnectCompletion;

/** What a card is: which integration it connects, and which tool call issued it. */
interface ResumeClaim {
  packageId?: string;
  /** Tool call the card was rendered from — several cards can share one. */
  toolCallId?: string;
}

/**
 * One resume append per completion burst, across every card in this tab: two
 * appends close together fork the conversation into two concurrent turns. Cards
 * fan out on two independent axes, so a card claims only if NEITHER key is held.
 *
 *  - PACKAGE. One completion signal reaches every mounted card, so two cards
 *    awaiting the same package (a retry after an abandoned attempt) would both
 *    append on the one broadcast.
 *  - TOOL CALL. A run-kickoff 409 renders one card per integration;
 *    those are different packages, so only this key covers them.
 *
 * The TTL only needs to outlive one burst while staying well under any
 * legitimate later reconnect in the same conversation.
 */
const RESUME_CLAIM_TTL_MS = 30_000;
const resumeClaims = new Map<string, number>();

export function claimResume(card: ResumeClaim, now = Date.now()): boolean {
  const keys: string[] = [];
  if (card.packageId) keys.push(`pkg:${card.packageId}`);
  if (card.toolCallId) keys.push(`call:${card.toolCallId}`);
  // A card that can identify itself on neither axis takes no completion it
  // could confuse with another card's, so there is nothing to arbitrate.
  if (keys.length === 0) return true;
  for (const key of keys) {
    const prev = resumeClaims.get(key);
    if (prev !== undefined && now - prev < RESUME_CLAIM_TTL_MS) return false;
  }
  for (const key of keys) resumeClaims.set(key, now);
  return true;
}

/**
 * The resume message the chat appends once a connection lands: the instruction the model reads,
 * and the typed `metadata.appstrate.resume` the thread reads to draw a discreet "connected" line
 * in place of a user bubble (and to tell an offer was taken). The metadata rides assistant-ui's
 * `custom` bag, which the send path lifts to the message's `appstrate` metadata
 * (`withAppstrateMetadata`, `resume-metadata.ts`); it persists with the message, so a reload agrees.
 */
export function resumeMessage(resume: AppstrateResumeMetadata, instruction: string) {
  return {
    content: [{ type: "text" as const, text: instruction }],
    metadata: { custom: { appstrate: { resume } } },
  };
}

/** A thread message, as far as a resume turn is read off it. */
interface ResumeCarrier {
  role?: string;
}

/**
 * The raw resume a thread message carries, read off the AI SDK message behind it (assistant-ui
 * keeps only its own metadata shape). A reference-stable value, so a state selector returning it
 * does not churn.
 */
export function rawResumeOfThreadMessage(message: ResumeCarrier): unknown {
  return rawResumeOf(sourceMessage(message));
}

/**
 * Whether the offer drawn in the message at `index` was taken: a resume turn for its package
 * follows it. Read from the thread, where the resume is persisted, so a reload agrees — and not
 * from the integration's readiness, which a connection made before the offer satisfies too: an
 * offer of one more connection to an integration already connected must stay open.
 */
export function offerTaken(
  messages: readonly ResumeCarrier[],
  index: number,
  packageId: string | undefined,
): boolean {
  if (!packageId) return false;
  return messages
    .slice(index + 1)
    .some((message) => parseResume(rawResumeOfThreadMessage(message))?.packageId === packageId);
}

/** A row of `GET /api/integrations/{packageId}/connections`, as far as an offer reads it. */
export interface OfferConnection {
  createdAt: string;
  /** A list of space ids on the caller's own rows only (the API's documented owner-only field). */
  shared_space_ids?: unknown;
}

/** Whether the row is the caller's own: only its owner is given `shared_space_ids`. */
function isOwnConnection(connection: OfferConnection): boolean {
  return Array.isArray(connection.shared_space_ids);
}

/**
 * Whether the caller made a connection to the integration after the offer. It covers what
 * {@link offerTaken} cannot: a connection that landed with no card on screen to append its resume
 * (the conversation closed or reloaded meanwhile, another device). A reconnection keeps its row's
 * `createdAt`, so it does not count; neither does an offer persisted before offers were dated.
 */
export function connectedSince(
  connections: readonly OfferConnection[] | undefined,
  offeredAt: string | undefined,
): boolean {
  const since = offeredAt ? Date.parse(offeredAt) : NaN;
  if (!connections || !Number.isFinite(since)) return false;
  return connections.some(
    (connection) => isOwnConnection(connection) && Date.parse(connection.createdAt) >= since,
  );
}

/** Every offer the result carries, in walk order — one connect card each. */
export function extractAuthOffers(result: unknown): AuthOffer[] {
  return readConnectOffers(result).map((offer) => ({
    authUrl: offer.connect_url,
    ...(offer.state ? { state: offer.state } : {}),
    ...(offer.packageId ? { packageId: offer.packageId } : {}),
    ...(offer.expiresAt ? { expiresAt: offer.expiresAt } : {}),
    ...(offer.offered_at ? { offeredAt: offer.offered_at } : {}),
  }));
}

/** A started run's offers are shown when it ends, so they can lapse; no valid expiry = live. */
export function isOfferExpired(expiresAt: string | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && at <= now;
}

/** Withheld while the call is in flight: a connect then would append a resume turn over it. */
export function extractRunAndWaitAuthOffers(part: {
  result?: unknown;
  isPreliminary?: boolean;
}): AuthOffer[] {
  return part.isPreliminary ? [] : extractAuthOffers(part.result);
}

/** A started run (it has an id), not a refused launch. */
export function isStartedRunResult(result: unknown): boolean {
  return typeof asRecordOrNull(unwrapMcpResult(result))?.id === "string";
}

/** The resume turn's instruction: a run that started anyway is re-run only if the user asks. */
export function resumeInstruction(label: string, runStarted: boolean): string {
  return runStarted
    ? `L'intégration ${label} est maintenant connectée. Ne relance pas l'agent : propose-le, l'utilisateur décide.`
    : `L'intégration ${label} est maintenant connectée. Continue la tâche.`;
}
