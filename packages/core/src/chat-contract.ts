// SPDX-License-Identifier: Apache-2.0

/**
 * Chat contract: the framework-neutral types the chat module and the platform (apps/api) agree on
 * through core alone. A conversation's messages are runs of its author's assistant, on the one
 * engine every run uses.
 */

import type { ModelGenerationSettings } from "./model-generation.ts";
import type { SubmittedChatMessage } from "./chat-message.ts";
import type { ChatQuestionReply } from "./question.ts";

/** What `POST /api/orgs/:orgId/chat` takes, parsed: the conversation, and what the person says. */
export interface ChatSendBody {
  /** The conversation, created on its first message. */
  id: string;
  message?: SubmittedChatMessage | undefined;
  /** In place of `message`: what they answer on the card of a question, the assistant's or an agent's. */
  answer?: ChatQuestionReply | undefined;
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

/** What the runs of an exchange with an agent say of the conversation that names it. */
export interface NamedConversationState {
  /** The last run its person sent in it, on whichever branch. */
  runId: string;
  runNumber: number | null;
  /** That run is not over. */
  generating: boolean;
  /** Its person has an unread run in it, on any branch. */
  unread: boolean;
  /** `packageId` is null once the agent is deleted; `display_name` is then the name it had. */
  agent: {
    packageId: string | null;
    display_name: string | null;
    icon: string | null;
    color: string | null;
  };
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
