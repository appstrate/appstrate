// SPDX-License-Identifier: Apache-2.0

/**
 * Connect-offer redaction + extraction — the single walk a loop uses on the platform's own tool
 * results that may carry a connect/authorize URL (a chat turn's, a run's).
 *
 * A connect URL exists in exactly one place per channel: never in the MODEL
 * channel (every `connect_url`/`auth_url` string is replaced by
 * {@link REDACTED_CONNECT_LINK}), and for the UI only in the typed
 * `connectOffers` field the splitters attach to the tool output — the connect
 * cards read that field, never the payload. Redaction and
 * extraction are the SAME pass (`splitValue`), so the two cannot drift apart.
 *
 * A payload may carry SEVERAL connect URLs — a readiness error lists one per
 * unconnected integration — so the walk captures every one, in walk order,
 * deduped by normalized URL.
 *
 * The chat's `ui/auth-offer.ts` (bundled into the SPA) imports from here, so this module
 * may only pull in client-safe leaf imports — never server-only ones (MCP
 * client, logger).
 */

import { z } from "zod";
import { normalizeHttpUrl } from "./url.ts";
import { scopedNameRegex } from "./validation.ts";

/**
 * Placeholder that replaces a connect/authorize URL in the MODEL-visible tool
 * output. The model can't paste a link it never receives; the UI renders the
 * native connect cards from the typed `connectOffers` field instead.
 */
export const REDACTED_CONNECT_LINK = "[connect link hidden — the chat renders the connect card]";

/** {@link REDACTED_CONNECT_LINK} for a run, which shows nobody a card. */
export const RUN_REDACTED_CONNECT_LINK =
  "[connect link hidden — a run cannot give it: name the integration to connect in your result]";

/**
 * Field names carrying a connect/authorize URL. Exactly the two the platform
 * emits — `auth_url` (Porte B, the headless OAuth2 start) and `connect_url`
 * (Porte A, the hosted Connect portal), both in `routes/integrations.ts`.
 *
 * Two, and no camelCase twin, because an offer is only ever read from
 * Appstrate's own wire: the platform's org-scoped MCP endpoint
 * (`apps/api/src/services/chat-messages/platform-connection.ts`), dispatched in-process through
 * the REST pipeline. What an integration's own tool answers comes marked relayed, and offers
 * none. Not all of what the endpoint sends is the platform's own words either: a run's result is
 * its agent's, a file its author's. A card comes only from the tools and the
 * subtrees the platform writes to carry its links ({@link offerScopeOf}),
 * closed by default, so a stranger's `connect_url` key never becomes one. A
 * spelling-based denylist could not be that safety net anyway: a stranger is
 * as free to call the field `url` or `href`.
 *
 * What pins the spelling is the endpoints themselves, not a casing gate:
 * `bun run check` has no HTTP-response casing check at all. The two spellings
 * above are what `apps/api/src/routes/integrations.ts` returns, and
 * `verify:openapi` does NOT diff the declared keys against what the handler
 * emits — so the route and its OpenAPI declaration are the pair to re-read if
 * this set ever looks wrong.
 */
const CONNECT_URL_KEYS = new Set(["connect_url", "auth_url"]);

/** Depth bound for the redaction walk — MCP payloads are shallow. */
const MAX_REDACT_DEPTH = 16;

/**
 * The optional fields of a connect offer, read off a wire payload and off a stored
 * `connectOffers` (`expiresAt` / `packageId`: casing carve-out 4b). A malformed one is dropped
 * alone, never the offer.
 */
const offerFieldsSchema = z.object({
  /** The headless OAuth2 start pairs its link with a correlation `state`. */
  state: z.string().optional().catch(undefined),
  /** RFC 3339. */
  expiresAt: z.string().optional().catch(undefined),
  /** Integration the link connects (`@scope/name`). */
  packageId: z.string().optional().catch(undefined),
  /** RFC 3339, when the chat offered the link (server clock). */
  offeredAt: z.string().optional().catch(undefined),
});

/** A connect link the chat offers as a card. */
export type ConnectOffer = z.infer<typeof offerFieldsSchema> & {
  /** Absolute http(s) URL, validated at capture time. */
  connect_url: string;
};

interface SplitResult {
  /** Redacted value; the ORIGINAL reference when nothing changed (prompt-cache friendly). */
  value: unknown;
  changed: boolean;
}

/**
 * Where one walk pushes its offers, in walk order and undeduped — dedupe lives
 * in {@link mergeConnectOffers} alone. `null` inside a subtree whose links are
 * redacted but never offered.
 */
type OfferSink = ConnectOffer[] | null;

/** A subtree of a payload: object keys, `"*"` for every element of an array. */
type Path = readonly string[];

/**
 * The subtrees of a payload the platform did not write, which no connect card may come from
 * ({@link OfferScope}):
 *
 * - `verbatim` — relayed from a third party as is (an upstream API's body, a remote MCP server's
 *   schemas): passed on untouched, its keys the stranger's to name;
 * - `unoffered` — stored by the platform but written by someone else (an agent's output, a file):
 *   its links are redacted all the same, never offered.
 */
interface Untrusted {
  verbatim: readonly Path[];
  unoffered: readonly Path[];
}

const TRUSTED: Untrusted = { verbatim: [], unoffered: [] };

/** `untrusted` as seen from the child under `key`. */
function under(untrusted: Untrusted, key: string): Untrusted {
  if (untrusted.verbatim.length === 0 && untrusted.unoffered.length === 0) return untrusted;
  const step = (paths: readonly Path[]) =>
    paths.filter((path) => path[0] === key).map((path) => path.slice(1));
  return { verbatim: step(untrusted.verbatim), unoffered: step(untrusted.unoffered) };
}

const reached = (paths: readonly Path[]) => paths.some((path) => path.length === 0);

/** A tool result's `connectOffers`, each dated `at`; anything else is passed on as it is. */
export function datedConnectOffers(offers: unknown, at: Date): unknown {
  if (!Array.isArray(offers)) return offers;
  const offeredAt = at.toISOString();
  return offers.map((offer: unknown) =>
    offer !== null && typeof offer === "object" ? { ...offer, offeredAt } : offer,
  );
}

/**
 * Deep-walk `value`, replacing every `connect_url`/`auth_url` string with the
 * placeholder and capturing each absolute-URL offer into `sink`, except in the
 * `untrusted` subtrees. When nothing changed the original reference is returned
 * so callers can keep text byte-identical (prompt caching).
 */
function splitValue(
  value: unknown,
  depth: number,
  sink: OfferSink,
  untrusted: Untrusted,
  placeholder: string,
): SplitResult {
  if (reached(untrusted.verbatim)) return { value, changed: false };
  if (reached(untrusted.unoffered)) {
    sink = null;
    untrusted = { verbatim: untrusted.verbatim, unoffered: [] };
  }
  if (depth > MAX_REDACT_DEPTH || value == null || typeof value !== "object") {
    return { value, changed: false };
  }

  if (Array.isArray(value)) {
    const items = under(untrusted, "*");
    let changed = false;
    const out = value.map((item) => {
      const r = splitValue(item, depth + 1, sink, items, placeholder);
      if (r.changed) changed = true;
      return r.value;
    });
    return changed ? { value: out, changed: true } : { value, changed: false };
  }

  const obj = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(obj)) {
    const child = under(untrusted, key);
    if (CONNECT_URL_KEYS.has(key) && typeof v === "string" && !reached(child.verbatim)) {
      out[key] = placeholder;
      changed = true;
      // Capture only parsed absolute HTTP(S) URLs — an already-redacted
      // placeholder, malformed value or other scheme is scrubbed but never
      // offered. Persist the same normalized href the browser will navigate.
      const connectUrl = normalizeHttpUrl(v);
      if (connectUrl && sink && !reached(child.unoffered)) {
        sink.push({ connect_url: connectUrl, ...offerFieldsSchema.parse(obj) });
      }
      continue;
    }
    const r = splitValue(v, depth + 1, sink, child, placeholder);
    if (r.changed) changed = true;
    out[key] = r.value;
  }
  return changed ? { value: out, changed: true } : { value, changed: false };
}

/**
 * A tool payload split into its redacted copy and the connect offers it carries. A connect card
 * is a platform-trusted surface: its link must come from a payload the platform wrote to carry
 * one, never from content it relays or stores ({@link offerScopeOf}).
 */
export type OfferScope = (
  payload: unknown,
  /** What stands for a link. Default: {@link REDACTED_CONNECT_LINK}. */
  placeholder?: string,
) => { redacted: unknown; offers: ConnectOffer[] };

function scopeOf(untrusted: Untrusted): OfferScope {
  return (payload, placeholder = REDACTED_CONNECT_LINK) => {
    const sink: ConnectOffer[] = [];
    const r = splitValue(payload, 0, sink, untrusted, placeholder);
    return { redacted: r.value, offers: mergeConnectOffers([sink]) };
  };
}

/**
 * Split a payload the platform wrote whole: redacted copy + every offer it carried, in walk
 * order. `redacted` is the same reference when nothing changed.
 */
export const splitConnectPayload: OfferScope = scopeOf(TRUSTED);

/**
 * Split a text block that may hold a JSON payload under `scope` ({@link offerScopeOf}): parses,
 * redacts, and re-stringifies ONLY when something changed — non-JSON text passes through
 * byte-identical, never regex-mangled.
 */
export function splitJsonText(
  text: string,
  scope: OfferScope,
  placeholder?: string,
): { text: string; offers: ConnectOffer[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text, offers: [] };
  }
  const split = scope(parsed, placeholder);
  return {
    text: split.redacted === parsed ? text : JSON.stringify(split.redacted),
    offers: split.offers,
  };
}

/** Relayed whole: passed on verbatim, no card. */
const RELAYED = scopeOf({ verbatim: [[]], unoffered: [] });

/** Not written to carry an offer: every link redacted, none offered. */
const UNOFFERED = scopeOf({ verbatim: [], unoffered: [[]] });

/**
 * The operations whose response IS one of the platform's connect links: the hosted connect
 * portal (`connect_url`) and the headless OAuth start (`auth_url`). `invoke_operation` sends no
 * `X-Appstrate-Connect-Offers`, so no other operation answers it with a link the platform minted
 * for the chat; what else might hold one (a run's result, its logs, a file) someone else wrote.
 */
const CONNECT_OPERATIONS: ReadonlySet<string> = new Set([
  "initiateIntegrationConnect",
  "initiateIntegrationOAuth",
]);

/**
 * True when `operationId` names an `invoke_operation` whose result is a connect link the chat
 * offers as a card.
 */
export function isConnectOperation(operationId: unknown): operationId is string {
  return typeof operationId === "string" && CONNECT_OPERATIONS.has(operationId);
}

/** The integration a connect operation acts on: its `packageId` path parameter. */
export function connectPackageIdOf(args: unknown): string | undefined {
  const params = (args as { path_params?: { packageId?: unknown } } | null | undefined)
    ?.path_params;
  const id = params?.packageId;
  return typeof id === "string" && scopedNameRegex.test(id) ? id : undefined;
}

/** `describe`: an item (the payload carries its `kind`) is what members and servers wrote, so none is offered; any other payload is a refusal. */
const describeScope: OfferScope = (payload, placeholder) =>
  typeof payload === "object" && payload !== null && "kind" in payload
    ? UNOFFERED(payload, placeholder)
    : splitConnectPayload(payload, placeholder);

/** A run tool: the launch's own refusal may carry an offer, never what the agent answered. */
const runScope = scopeOf({ verbatim: [], unoffered: [["result"]] });

/**
 * The tools whose result the platform writes to carry its connect links, each with the subtrees
 * that are not its own: what a member, a server or an upstream wrote. A remote server's own
 * result comes marked relayed (see {@link offerScopeOf}).
 */
const OFFER_SOURCES: Readonly<Record<string, OfferScope>> = {
  start_run: runScope,
  continue_run: runScope,
  search: scopeOf({
    verbatim: [["operations"], ["integration_tools", "items"]],
    unoffered: [["agents"], ["skills"]],
  }),
  describe: describeScope,
  // No agent is offered it: a stored conversation holds calls of it, replayed under this scope.
  call_integration_tool: scopeOf({
    verbatim: [
      ["results", "*", "body"],
      ["results", "*", "headers"],
    ],
    unoffered: [],
  }),
};

/**
 * The offer scope of one platform MCP tool call, by the tool's (unprefixed) name, its arguments
 * and whether its result came marked relayed (`_meta["dev.appstrate/relayed"]`, set by the
 * platform on a result a third party wrote whole). Closed by default: a tool not written to carry
 * a connect link offers none, and its links are redacted.
 */
export function offerScopeOf(
  toolName: string,
  call: { arguments?: unknown; relayed?: boolean },
): OfferScope {
  if (call.relayed) return RELAYED;
  if (toolName === "invoke_operation") {
    const operationId = (call.arguments as { operation_id?: unknown } | undefined)?.operation_id;
    return isConnectOperation(operationId) ? splitConnectPayload : UNOFFERED;
  }
  return OFFER_SOURCES[toolName] ?? UNOFFERED;
}

/**
 * Concatenate offer lists in order, keeping the first entry per normalized
 * `connect_url`. The ONE dedupe rule: a single walk's offers pass through here
 * too ({@link scopeOf}), and {@link redactMcpResult} uses
 * it to merge across a result's text blocks.
 */
export function mergeConnectOffers(lists: readonly ConnectOffer[][]): ConnectOffer[] {
  const seen = new Set<string>();
  const out: ConnectOffer[] = [];
  for (const list of lists) {
    for (const offer of list) {
      if (seen.has(offer.connect_url)) continue;
      seen.add(offer.connect_url);
      out.push(offer);
    }
  }
  return out;
}

/** An MCP tool result, as {@link redactMcpResult} walks it. */
interface McpResult {
  content: ReadonlyArray<{ type: string }>;
  structuredContent?: unknown;
}

/** A tool result with its connect links taken out of the model's channel ({@link redactMcpResult}). */
export interface RedactedMcpResult<R extends McpResult> {
  /** The result, connect links scrubbed from every block the model reads. */
  result: R;
  /** The scrubbed links, as the typed offers the connect cards read. */
  offers: ConnectOffer[];
  /** `structuredContent`, redacted, when the result has one: the UI channel's payload. */
  structured?: { redacted: unknown };
}

/**
 * Take the connect links out of a result before anything else reads it: the model, the
 * large-result store, a chunked read of it later. A text block's JSON is redacted and
 * re-stringified only when something changed (non-JSON text passes through byte-identical); any
 * other block but an image is redacted as an object. The scrubbed URLs become the typed offers.
 */
export function redactMcpResult<R extends McpResult>(
  result: R,
  scope: OfferScope,
  placeholder?: string,
): RedactedMcpResult<R> {
  // One list per text block, merged below — a result may split a readiness
  // error across blocks, and each block's connect links must all reach the UI.
  const blockOffers: ConnectOffer[][] = [];
  const content = result.content.map((block) => {
    if (block.type === "text") {
      const text = "text" in block ? String(block.text ?? "") : "";
      const split = splitJsonText(text, scope, placeholder);
      blockOffers.push(split.offers);
      return split.text === text ? block : { ...block, text: split.text };
    }
    if (block.type === "image") return block;
    return scope(block, placeholder).redacted;
  });
  const redacted = { ...result, content } as R;
  const offers = mergeConnectOffers(blockOffers);
  if (result.structuredContent === undefined) return { result: redacted, offers };
  const sc = scope(result.structuredContent, placeholder);
  return {
    result: redacted,
    // structuredContent is the canonical payload — its offers replace the
    // text-derived ones wholesale, rather than merging with a text block that
    // may be a partial rendering of the same thing.
    offers: sc.offers.length > 0 ? sc.offers : offers,
    structured: { redacted: sc.redacted },
  };
}

/**
 * Read the typed `connectOffers` off a tool output. Shape-checked — this is the ONLY
 * sanctioned way for the UI to obtain connect URLs from a tool result.
 */
export function readConnectOffers(result: unknown): ConnectOffer[] {
  if (result == null || typeof result !== "object") return [];
  return asConnectOffers((result as Record<string, unknown>).connectOffers);
}

function asConnectOffers(value: unknown): ConnectOffer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const connectUrl = normalizeHttpUrl((item as { connect_url?: unknown } | null)?.connect_url);
    return connectUrl ? [{ connect_url: connectUrl, ...offerFieldsSchema.parse(item) }] : [];
  });
}
