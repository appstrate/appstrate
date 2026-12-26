// SPDX-License-Identifier: Apache-2.0

/**
 * Chat contract: the framework-neutral types the chat module, the platform (apps/api) and the engine
 * package (`@appstrate/runner-pi`) agree on through core alone. A conversation's messages are runs of
 * its author's assistant, on the one engine every run uses.
 */

import type { TokenUsageTier } from "@appstrate/afps-shared/token-usage";
// Type-only imports (erased at emit), so the `module.ts` ↔ `chat-contract.ts`
// pair carries no runtime cycle. Both symbols are the canonical, already
// published ones — re-declaring them here is what let the chat surface drift
// from the model-provider surface it mirrors.
import type { ModelCost, ModelInputModality } from "./module.ts";
import type { ModelApiShape } from "./sidecar-types.ts";
import type { ModelGenerationSettings } from "./model-generation.ts";
import type { SubmittedChatMessage } from "./chat-message.ts";
import type { QuestionReply } from "./question.ts";

/**
 * A subscription (oauth2) model resolved for one chat turn: the real upstream
 * binding + a fresh access token. Everything the Pi SDK needs to build its
 * `Model<Api>` + `AuthStorage` server-side, with the real subscription token
 * injected in-process (never persisted, never handed to the client).
 */
export interface SubscriptionChatModel {
  /** Real upstream model id (e.g. `claude-haiku-4-5`) — NOT the preset id. */
  modelId: string;
  /** Pi `MODEL_API` shape (`anthropic-messages`, `openai-codex-responses`, …). */
  apiShape: ModelApiShape;
  /** Provider upstream base URL (`https://api.anthropic.com`, `https://chatgpt.com/backend-api`). */
  baseUrl: string;
  /** Per-1M-token catalog rates, or `null` when the catalog has none. */
  cost: ModelCost | null;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoning: boolean;
  /** Modality flags (`["text","image"]`), or `null` when not known; each consumer picks its default. */
  input: ModelInputModality[] | null;
  /**
   * The personal `model_provider_credentials` row this token belongs to — the
   * ledger attributes the turn to it (`llm_usage.credential_id`).
   */
  credentialId: string;
  /**
   * Fresh subscription access token — pi-ai emits the OAuth request shape
   * from it natively, including any account routing header (codex decodes
   * `chatgpt_account_id` from the token itself), so no separate account id
   * rides this contract.
   */
  accessToken: string;
}

/** The credential of a subscription's model requests. */
export interface ModelRequestAuth {
  /** The credential for the next request. */
  current(): Promise<string>;
  /** A new credential, after the provider refused the last one with HTTP 401. */
  renewed(): Promise<string>;
  /** Whether a failure of {@link current} or {@link renewed} means the credential is dead. */
  isDead(error: unknown): boolean;
}

/** The two bounds of a model stream. */
export interface ModelStreamBounds {
  /** From the request to the provider's response headers. */
  firstResponseMs: number;
  /** Between two chunks of the provider's response body. */
  idleMs: number;
}

/**
 * How the model requests of a loop this process hosts reach a subscription's provider: a run's
 * and a chat turn's alike. The token is read on each request, so a loop that outlives it goes on.
 */
export interface SubscriptionModelRequests {
  fetch: typeof fetch;
  auth: ModelRequestAuth;
  bounds: ModelStreamBounds;
}

/**
 * Outcome of resolving the chosen model row for a chat turn.
 *   - `{ subscription: false }` — an API-key / unknown provider → the same
 *     engine runs the turn, bound to the platform llm-proxy with an inert key.
 *   - `{ subscription: true, needsReconnection: true }` — a model whose stored
 *     credential is dead (oauth flagged needs-reconnection, or a stored secret
 *     that no longer decrypts) → the chat surfaces a reconnect prompt. Nothing
 *     is resolvable either way, so this is purely which error the user sees.
 *   - `{ subscription: true, model, requests }` — an oauth2 model with a fresh token → the
 *     engine talks to the provider directly, as `requests` says, instead of the llm-proxy.
 *
 * `connectionLabel` names the model connection that serves the turn, for the transcript;
 * absent when none does, and for a built-in or aliased model, whose backing is not shown.
 */
export type ChatModelResolution =
  | { subscription: false; connectionLabel?: string }
  | { subscription: true; needsReconnection: true }
  | {
      subscription: true;
      model: SubscriptionChatModel;
      requests: SubscriptionModelRequests;
      connectionLabel?: string;
    };

/**
 * A chat composer file attachment to resolve to a durable file. The chat module
 * does not resolve files itself: it hands these plain fields across `ctx.services`
 * and the platform builds the scope/actor + materializes/validates server-side.
 */
export interface ChatAttachmentRequest {
  orgId: string;
  /** The chat session owner (chat sessions are per dashboard user). */
  userId: string;
  /** Container the materialized file is anchored to (session-scoped ACL). */
  chatSessionId: string;
  /**
   * `upload://upl_x` (materialize) or `appfile://file_x` (validate access).
   */
  uri: string;
  /**
   * The spaces the attachment may resolve in, each with the caller's effective
   * permission set there: the turn's spaces. A stored file resolves in the space it belongs
   * to, which must be one of these unless the conversation already holds it in
   * `personalSpaceId`; an `upload://` must be staged in `personalSpaceId` and resolves there. A
   * permission set decides how wide a container ACL reads there — with
   * `runs:read-all` an `appfile://` anchored to a colleague's run resolves,
   * which is what the file gallery the user picked it from already shows;
   * without it only the session owner's own runs.
   */
  spaces: readonly { id: string; permissions: ReadonlySet<string> }[];
  /**
   * The caller's personal space when the caller reaches it (none under a role preview): where an
   * upload is staged, and where the files this conversation holds are read, under `files:read`
   * alone, whether or not the turn acts there.
   */
  personalSpaceId: string | null;
  /**
   * Called with the space the attachment belongs to, once it is one of `spaces` and BEFORE
   * anything is read in it: a rejection refuses the attachment. The conversation records the
   * space as touched here. A file the conversation holds in `personalSpaceId` touches none.
   */
  beforeResolve: (spaceId: string) => Promise<void>;
}

/**
 * A chat attachment resolved to its stable `appfile://` URI + metadata. An
 * `upload://` was materialized into a chat-session-scoped file; an existing
 * `appfile://` was validated as readable by the session owner. The URI is what the message persists (stable for the session's
 * lifetime) and what the model is told the attached file is addressed by.
 */
export interface ResolvedChatAttachment {
  /** `appfile://file_x` — the durable, stable URI, always in canonical form. */
  uri: string;
  name: string;
  mime: string;
  size: number;
  /** The space the file belongs to: where it resolved. */
  spaceId: string;
}

/**
 * Read bytes for one model input under the current turn's file ACL. Unlike a materialization, a
 * read needs no conversation: `chatSessionId` is null on an unpersisted turn, whose reads reach
 * no conversation's files.
 */
export interface ChatAttachmentRead extends Omit<ChatAttachmentRequest, "chatSessionId"> {
  chatSessionId: string | null;
  kind: "image" | "pdf";
  signal?: AbortSignal;
  /** Reject a larger file before reading or allocating its bytes. */
  maxBytes: number;
}

export interface ChatAttachmentContent {
  mime: string;
  bytes: Uint8Array;
}

/** One chat turn's metered usage — inserted as an `llm_usage` row (runId null). */
export interface ChatUsageRecord {
  orgId: string;
  userId: string;
  /**
   * Chat session the turn belongs to — stored as `llm_usage.chat_session_id`.
   * Null for an ephemeral turn with no persisted session (the row is then
   * un-attributed to any context).
   */
  chatSessionId: string | null;
  /** Appstrate preset id (org model row id) — stored as `llm_usage.model`. */
  presetId: string;
  /** Real upstream model id — stored as `llm_usage.real_model`. */
  modelId: string;
  /** Pi `MODEL_API` shape — stored as `llm_usage.api`. */
  apiShape: ModelApiShape;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  /** The turn's tier bands (`TokenUsage.tiers`): its summed counters lose which call hit a tier. */
  tiers?: TokenUsageTier[];
  /**
   * Model's catalog per-1M-token rates, or null when the catalog has none. The
   * platform seam computes the equivalent USD cost from this + the token counts
   * using the SAME shared formula as the proxy/runner paths — the caller
   * passes rates, not a pre-computed dollar figure, so all three producers
   * can't drift.
   */
  cost: ModelCost | null;
  /** The credential that served the turn (`llm_usage.credential_id`), or null. */
  credentialId: string | null;
  durationMs: number;
}

/** What `POST /api/orgs/:orgId/chat` takes, parsed: the conversation, and what the person says. */
export interface ChatSendBody {
  /** The conversation, created on its first message. */
  id: string;
  message?: SubmittedChatMessage | undefined;
  /** In place of `message`: what they answer on the card of a question. */
  answer?: QuestionReply | undefined;
  /**
   * The message this one is another version of: it goes on from the same one. With neither `message`
   * nor `answer`, it says the same thing again.
   */
  replaces_turn_id?: string | undefined;
  /**
   * The last message on the person's screen. Required with `replaces_turn_id`, and then still the
   * last one; otherwise only on the current path.
   */
  head_turn_id?: string | undefined;
  /** Kept by the conversation, with its settings, for the messages after it. */
  modelId?: string | undefined;
  generation?: ModelGenerationSettings | undefined;
  /** The origin space of a conversation this message creates; ignored on an existing one. */
  spaceId?: string | undefined;
  /** Limit a conversation this message creates to its origin space. */
  restricted?: boolean | undefined;
  /** Launch this message's inline runs on its own model. */
  inline_runs_use_chat_model?: boolean | undefined;
  /** Detail every space the message may act in, not only the conversation's own. */
  context_all_spaces?: boolean | undefined;
  pins?: string[] | undefined;
  skill_discovery?: boolean | undefined;
}

/** The path of a conversation on screen: one version of each of its messages, up to its head. */
export interface ChatPath {
  /** Its last message; the run replied to while a reply has none; `null` before the first one. */
  head_turn_id: string | null;
  /** Its messages that have several versions, in order. */
  versions: MessageVersions[];
}

/** The versions of a message that has several. */
export interface MessageVersions {
  /** The one on screen. */
  turn_id: string;
  /** All of them, the oldest first. */
  turn_ids: string[];
}

/** What a conversation's messages and runs say of it. */
export interface ChatConversationState {
  /** Its last message is being answered. */
  generating: boolean;
  /** The runs it launched that are not over. */
  activeRuns: number;
  /** What its last message made of each pinned skill, by its id. */
  pins: Readonly<Record<string, { status: string; chars?: number | null }>>;
}

/**
 * Markdown heading the MCP server emits before the cached operation index in
 * its server instructions, and the cut point of {@link applyOperationIndexPolicy}. Shared so the
 * emitter (`apps/api` MCP router) and the cut use the same literal — a drift would silently leave
 * the index in place, costing cache.
 */
export const OPERATION_INDEX_HEADING = "## Operation index";

/**
 * The MCP server's `instructions` as a loop's system prompt takes them. The trailing operation index
 * is dropped for the providers without a prompt cache, where the multi-KB index would be re-sent
 * uncached on every step: Mistral, and codex (the chatgpt.com backend is not prompt-cached the way
 * Anthropic/OpenAI are). The tools are unaffected: search finds an operation all the same.
 */
export function applyOperationIndexPolicy(instructions: string, apiShape: string): string {
  const drop = apiShape === "mistral-conversations" || apiShape === "openai-codex-responses";
  const index = drop ? instructions.indexOf(OPERATION_INDEX_HEADING) : -1;
  return index < 0 ? instructions : instructions.slice(0, index).trimEnd();
}

/**
 * What a conversation's turn needs in a space to act in it: the turn is the caller's to
 * run (`chat:write`), the conversation stays openable once the space is touched (`chat:read`), and the
 * tools can name the space (`mcp:read`). Read through {@link chatActsIn} alone.
 */
const CHAT_ACTING_PERMISSIONS = ["chat:write", "chat:read", "mcp:read"] as const;

/**
 * Whether a space's effective permissions let a conversation act in it: the one definition behind
 * the chat's acting set (`actingSpaces`) and the web shell's judgement.
 */
export function chatActsIn(permissions: readonly string[]): boolean {
  return CHAT_ACTING_PERMISSIONS.every((permission) => permissions.includes(permission));
}

/**
 * The `_meta` key of an MCP tool result under which the platform states, in one sentence for the
 * model, what its text left out (a body cut at a byte limit). A loop keeps that sentence beside
 * the link when the text itself is kept out of the model's context.
 */
export const RESULT_NOTE_META_KEY = "dev.appstrate/result-note";

/**
 * The skills a chat turn injected, as served: a published version, or the draft
 * at the `lockVersion` it had. Each is bound to `spaceId`, the space its own
 * `skill://<spaceId>/…` URI names, and `resources/read` honours it in that space
 * only.
 */
export interface InjectedSkills {
  skills: Record<
    string,
    | { definition: "published"; version: string | null; spaceId: string }
    | { definition: "draft"; lockVersion: number; spaceId: string }
  >;
}

/** One skill of {@link InjectedSkills}. */
export type InjectedSkill = InjectedSkills["skills"][string];
