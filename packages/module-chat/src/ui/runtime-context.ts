// SPDX-License-Identifier: Apache-2.0

/**
 * The host→module injection seam. Everything the chat UI needs from the shell —
 * scoping headers, navigation, file services, translation — arrives through
 * `ChatPage`'s props and is published from there.
 *
 * This is the ONLY direction the dependency runs: the module never imports the
 * web shell (nor the shell's API client, router, or i18n), and the shell never
 * imports module internals. A service the shell already owns (authenticated
 * authenticated image preview, staged upload) is injected rather than
 * reimplemented here — one implementation, one set of error semantics.
 *
 * FOUR contexts, no more:
 *  - `ChatTransport` — `getHeaders` (the scoping headers: the card-local SSE stream
 *    to `/api/realtime` needs the caller's `X-Org-Id` / `X-Space-Id`, which only the
 *    host knows), `request`, the ONE function every REST call of the chat goes
 *    through, `followRuns`, the run updates of the stream the host already holds, and the
 *    organization and space filter the chat's routes are read through.
 *  - `selectConversation` — navigation, see below.
 *  - `ChatHost` — ONE bag of host services, memoized by `ChatPage` from its
 *    props. Deliberately not one context per service: every member is
 *    `useCallback`-stable in the host that mounts this UI, so a single memoized
 *    object is exactly as re-render-stable as N contexts would be, and it needs
 *    ONE missing-provider guard instead of N hand-tuned defaults that the single
 *    call site (all props required) can never reach anyway.
 *  - `ReplyTrace` — the one service whose value moves with the host's panel (the reply its Trace
 *    is open on): in the bag, opening it would re-render every line of the thread.
 *
 * `uploadFile` is NOT in the bag: its only consumer is the composer's attachment
 * adapter, which the conversation builds from the prop `ChatPage` passes down — a
 * context hop for a value that never leaves the file would be pure ceremony.
 */

import {
  createContext,
  useContext,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import type { PickerConfig, PickerCredential } from "@appstrate/ui/components/model-picker-groups";
import type { PackageType } from "@appstrate/core/validation";
import type { OrgSettingsSection } from "@appstrate/core/dashboard-addresses";
import type { RunUpdate } from "./run-events.ts";
import type { ModelSizing } from "./model-fit.ts";
import type { FileDelivery } from "@appstrate/runner-pi/file-input";
import type { NewMessage } from "./composer-draft.ts";
import type { AgentConversationRow } from "./sessions.ts";

/**
 * The organization pages the chat points a reader to: a settings page, or their own models.
 * @typeContract
 */
export type ChatOrgRest = `settings/${OrgSettingsSection}` | "me/models";

export type ChatOrgHref = (rest: ChatOrgRest) => string;

export type GetHeaders = () => Record<string, string>;

/**
 * The host's `fetch` for the platform API: same-origin, credentialed, scoping headers added,
 * and a non-2xx answer THROWN as the host's own error (RFC 9457 problem details: `status`,
 * `code`, the server's `detail`), so the shell's global error handling renders a failure in the
 * user's language instead of a bare "HTTP 500". Streaming bodies stay readable on the response.
 */
export type ChatRequest = (path: string, init?: RequestInit) => Promise<Response>;

export interface RunFollower {
  /** An update of any run the caller reads, whatever its space. */
  onUpdate: (update: RunUpdate) => void;
  /** The stream opened: what moved before is not replayed, so a followed run is read again. */
  onOpen: () => void;
}

/** Hears the run updates of the host's one organization stream; returns what stops it. */
export type FollowRuns = (follower: RunFollower) => () => void;

/**
 * What the chat page reads. A conversation belongs to the organization and its author, so every
 * chat call goes to `/api/orgs/{orgId}/chat/*`; `spaceId` is the conversation list's filter
 * (`?spaceId=`): the space the host is looking at, `null` in « Tous les espaces », where the list
 * holds every conversation. It is also the origin of a new conversation, when the chat acts there.
 */
export interface ChatTransport {
  getHeaders: GetHeaders;
  request: ChatRequest;
  followRuns: FollowRuns;
  orgId: string;
  spaceId: string | null;
  /** Every response a stream request got that was not a stream (the host's: a refused persona). */
  onStreamRejected?: (res: Response) => unknown;
}

/**
 * The host's rendering of spaces by id: a space's tile and name, several stacked with the first
 * one named and the others counted. The module names the spaces a conversation touched, and the
 * space of a tool call, through it.
 */
export type RenderSpaces = (
  spaceIds: readonly string[],
  /** `tilesOnly`: the tiles alone, no name (three at most, then « +N »), for a line with no room for it. */
  options?: { tilesOnly?: boolean },
) => ReactNode;

/**
 * The host's line naming whom a new conversation is for, drawn at the head of the box its first
 * message is written in. `take` reads what the box holds, for the one of another recipient.
 */
export type RecipientSlot = (box: { take: () => NewMessage; disabled?: boolean }) => ReactNode;

/** One view of the host's context panel (its tab), as a conversation's « … » names it. */
export interface ConversationContextView {
  id: string;
  label: string;
  Icon: ComponentType<{ className?: string }>;
}

/**
 * The host's context panel, reached from a conversation's « … »: each view opens that conversation
 * with the panel on it. The host lists only the views the caller may read.
 */
export interface ConversationContextViews {
  views: readonly ConversationContextView[];
  open: (sessionId: string, viewId: string) => void;
}

/** What the host says of a conversation with an agent, whose runs it alone reads. */
export interface AgentConversations {
  /** Its name, else what tells it from the others. */
  nameOf: (conversation: AgentConversationRow) => string;
  /** The host's own link to its last run; `null` when that page does not open. */
  runLink: (conversation: AgentConversationRow) => ReactElement | null;
}

/** The host's rename dialog. A rejected `onSave` leaves it open. */
export type RenameModal = ComponentType<{
  open: boolean;
  onClose: () => void;
  title: string;
  value: string;
  placeholder: string;
  maxLength: number;
  onSave: (next: string) => Promise<void>;
}>;

const ChatTransportContext = createContext<ChatTransport | null>(null);

export const ChatTransportProvider = ChatTransportContext.Provider;

export function useChatTransport(): ChatTransport | null {
  return useContext(ChatTransportContext);
}

/** The HTTP status a thrown request error carries (`ApiError.status`), when it carries one. */
export function errorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

/** A JSON write: the body serialized, the content type set. */
export function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/**
 * Selecting a conversation = changing the host URL (the single source of truth).
 * The list (`thread-list.tsx`) calls this on click; the host navigates and the
 * keyed `<Conversation>` remounts on the new id. `null` means "new conversation". Carried
 * through context so module-chat never imports a router.
 */
export type SelectConversation = (id: string | null) => void;

const SelectConversationContext = createContext<SelectConversation | null>(null);

export const SelectConversationProvider = SelectConversationContext.Provider;

export function useSelectConversation(): SelectConversation | null {
  return useContext(SelectConversationContext);
}

/**
 * Presents a file through the host's in-app viewer, in the conversation context panel, when the
 * reader clicks one of the chat's files. The chat never calls it on its own: a run's produced
 * files are listed, and the reader picks.
 *
 * The module owns no preview component — dependency direction is web →
 * module-chat, so the host injects an opener and the chat delegates to it.
 *
 * `spaceId` names the file's space when known (the space of the call of the conversation that
 * produced it): the host reads it there, and reads in the working space when it is the same one.
 * The image hook below takes it the same way.
 *
 * `{ local }` is a file picked in the composer and not yet sent: the host shows the browser's own
 * copy in the same panel. The composer offers it only for a `localPreviewKind`
 * (`@appstrate/core/mime`), the kinds such a copy can be shown as.
 */
export type OpenFile = (file: OpenFileTarget) => void;

/** What {@link OpenFile} presents: a stored file, or a picked one not yet sent. */
export type OpenFileTarget = ConversationFile | { local: File };

/** A stored file as the chat opens it. */
export interface ConversationFile {
  id: string;
  name: string;
  spaceId?: string;
}

/**
 * The host's list of a conversation's files, newest first: the very one its Files tab shows, so a
 * reply opens what that tab lists. A HOOK, as {@link UseFileImageSrc}; it requests nothing until
 * `active`. `null` for a reader who reads files in no space. The array keeps its identity while the
 * list is unchanged: every reply reads it.
 */
export type UseConversationFiles = (
  conversationId: string,
  active: boolean,
) => readonly ConversationFile[] | null;

/**
 * What the thread names and the host's context panel details: a tool call, by its item's id, or a
 * run a conversation launched, by its run id. The panel locates it back in the thread by the same
 * shape (`reveal-tool-call.ts`).
 */
export interface ThreadItem {
  kind: "call" | "run";
  id: string;
}

/**
 * Shows a thread item in the host's context panel, open on its line: a call's input and output, a
 * run's result, files and log, followed live. The thread's call lines and run lines open theirs on
 * a click: the module owns no detail of its own, as it owns no file viewer.
 */
export type OpenThreadItem = (item: ThreadItem) => void;

/** The Trace the host's panel holds of each reply, opened from under it. */
export interface ReplyTrace {
  /** The reply the panel is open on, by its message's id; `null` for none. */
  shown: string | null;
  open: (replyId: string) => void;
}

const ReplyTraceContext = createContext<ReplyTrace | null>(null);

export const ReplyTraceProvider = ReplyTraceContext.Provider;

export function useReplyTrace(): ReplyTrace | null {
  return useContext(ReplyTraceContext);
}

/**
 * The host's authenticated image-preview hook: a stored file id → an object
 * URL for an `<img src>`, `undefined` while loading, `null` when there is none (callers fall
 * back to the file type's icon). A HOOK is injected — not a fetcher — so the shell keeps
 * ownership of the request, its scoping headers and the object-URL lifecycle.
 *
 * Call it like any hook: unconditionally, at the top of a component (see
 * `StoredImageMedia` in `file-attachment.tsx`, which exists precisely so the call site is stable).
 */
export type UseFileImageSrc = (id: string, spaceId?: string) => string | null | undefined;

/**
 * The host's staged upload (`POST /api/uploads` descriptor + PUT to the sink) into `spaceId`,
 * returning the `upload://upl_x` URI the server materializes into a durable file there. The
 * module adds only its staged-image preview cache on top (`upload.ts`). Travels as a `ChatPage`
 * prop, not through context (see the file header).
 */
export type UploadFile = (file: File, spaceId: string, signal?: AbortSignal) => Promise<string>;

/**
 * The host's i18next `t`, scoped to the chat namespace. The seam exists so the
 * module never imports the shell's i18n framework: the shell resolves the key
 * and the chat renders whatever comes back, in the same language as the answers
 * (`X-Chat-Locale`). Keys are FLAT dotted strings, matching the locale JSONs
 * verbatim, and may carry an explicit `<namespace>:` prefix — the host `t`
 * must resolve those against its loaded boot namespaces (`model-select.tsx`
 * passes `settings:models.generation.*`, shared with the web settings page).
 */
export type ChatTranslate = (key: string, params?: Record<string, string | number>) => string;

/**
 * The host services the chat UI consumes but does not implement. One object,
 * one provider, one guard — see the file header for why this is not split.
 */
export interface ChatHost {
  openFile: OpenFile;
  openThreadItem: OpenThreadItem;
  useFileImageSrc: UseFileImageSrc;
  useConversationFiles: UseConversationFiles;
  t: ChatTranslate;
  can: ChatCan;
  /**
   * The caller's grant in one NAMED space, for what a call of a conversation did there (its run,
   * its files): `can` answers for the chat as a whole.
   */
  canIn: ChatCanIn;
  /**
   * The spaces the chat acts in (the host's acting set), `null` until the host's listing has
   * answered: what needs it then waits, and gives no reason. The skills picker lists them, and a
   * new conversation takes the selected space (`ChatTransport.spaceId`) as its origin only when it
   * is one of them.
   */
  actingSpaceIds: readonly string[] | null;
  /**
   * Where a file attached from the computer goes: the caller's personal space (« Mon espace »),
   * or why there is none yet (the listing is loading or failed, or a role preview holds none).
   */
  attachTarget: AttachTarget;
  /**
   * The organization's model configurations (`GET /api/model-configs`), `undefined` until they
   * load. They name the model picker's groups and say whether members may bring their own
   * connection: when none allows it, a refusal that a personal connection would fix names no
   * link to add one; until they load, such a refusal names neither the link nor the policy.
   */
  modelConfigs: readonly PickerConfig[] | undefined;
  /**
   * The caller's own connections, which name the personal groups of the model picker and tell
   * a dead key from none. Each carries the models it serves: the server's `serves_model_ids`
   * (organization models, by id). Never the organization's, never another member's; empty until
   * they load.
   */
  modelCredentials: readonly PickerCredential[];
  /** A byte count in the language the host renders (`2,0 Ko` in French). */
  formatBytes: (bytes: number) => string;
  /** The host's UI language (BCP 47), for the numbers the module formats itself (`Intl`). */
  lang: string;
  /**
   * The assistant created or imported a package: the host refreshes what lists
   * packages, as its own editor and import dialog do after a write.
   */
  onPackagesChanged: () => void;
  /**
   * Erases a memory of the assistant (one already gone too); rejects once the host said why it
   * could not. `null` for a reader who may not (a role preview).
   */
  deleteMemory: ((id: number) => Promise<void>) | null;
  /** A change of its settings the assistant proposed: the host reads it, draws it and answers it. */
  ProposalCard: ComponentType<{ proposalId: string }>;
  /** The selected model's id, and its display name from the current organization’s catalog. */
  modelId?: string | null;
  modelLabel?: string | null;
  /** The files the selected model is sent (see `SelectedModel`). */
  modelSends: FileDelivery;
  /** The selected model's window and threshold, `null` when the browser cannot know them (an alias). */
  modelSizing?: ModelSizing | null;
  /** The instance summarizes a history that nears its model's window (`MODEL_COMPACTION_ENABLED`). */
  modelCompaction: boolean;
  /** The signed-in user's first name, greeted on a new conversation; the host derives it as its dashboard does. */
  firstName?: string | null;
  /** Names spaces. */
  renderSpaces: RenderSpaces;
  /**
   * A run's page in the space its call named (`spaceId`; the host's scope when unknown). The host
   * owns the address grammar. `undefined` when the host would not open it for this reader: no link.
   */
  runHref: (packageId: string, runId: string, spaceId: string | undefined) => string | undefined;
  /** A package's page, in the space of the call that created it; `undefined` as {@link runHref}. */
  packageHref: (
    type: PackageType,
    packageId: string,
    spaceId: string | undefined,
  ) => string | undefined;
  /** A page of the organization (an administrator's fix). */
  orgHref: ChatOrgHref;
  /** The router link, without content, to the settings of the reader's assistant; `null` where they open none. */
  assistantSettings: ReactElement | null;
  /**
   * A hook returning a space's plain name by id (`undefined` for one the caller does not reach),
   * for the accessible names that carry a space's name where `renderSpaces`' node would not.
   */
  useSpaceLabelOf: () => (spaceId: string | null | undefined) => string | undefined;
}

/** Why nothing can be attached: still loading, the listing failed, or a role preview (no personal space for good). */
export type AttachUnavailable = "loading" | "error" | "preview";

/** See `ChatHost.attachTarget`. */
export type AttachTarget = { spaceId: string } | { unavailable: AttachUnavailable };

/** Whether the chat acts in `spaceId` (one of the host's acting set). */
export function actsIn(
  actingSpaceIds: readonly string[] | null,
  spaceId: string | null | undefined,
): boolean {
  return !!spaceId && !!actingSpaceIds?.includes(spaceId);
}

/**
 * The caller's grants, resolved by the shell. The chat asks for the exact
 * permission each endpoint it calls guards on and holds no RBAC of its own. The shell answers
 * "some space where the chat may act grants it".
 */
export type ChatCan = (permission: string) => boolean;

/** {@link ChatCan} in one named space. */
export type ChatCanIn = (spaceId: string, permission: string) => boolean;

const ChatHostContext = createContext<ChatHost | null>(null);

export const ChatHostProvider = ChatHostContext.Provider;

/**
 * The injected host services. Throws when rendered outside `<ChatPage>`: every
 * member is a REQUIRED prop there, so an absent provider is a wiring bug, and
 * failing loudly beats a silent no-op download or an echoed translation key.
 */
export function useChatHost(): ChatHost {
  const host = useContext(ChatHostContext);
  if (!host) {
    throw new Error("module-chat: no host services injected (render inside <ChatPage>)");
  }
  return host;
}

/**
 * The grant a card judges where its call acted: in `spaceId` when the call named one, else the
 * chat's own. Judging a run or a file read in the working space would refuse what the call's
 * space grants, and grant what it refuses.
 */
export function useCanIn(): (spaceId: string | undefined, permission: string) => boolean {
  const { can, canIn } = useChatHost();
  return (spaceId, permission) => (spaceId ? canIn(spaceId, permission) : can(permission));
}
