// SPDX-License-Identifier: Apache-2.0

/**
 * Styled chat thread built on assistant-ui primitives. Assistant text renders as markdown; each MCP tool
 * call renders as its own card. The server is the sole writer: the thread shows one version of each
 * message, and editing or trying again asks the server for another (`conversation-path.ts`), never
 * assistant-ui's own branches.
 */

import * as React from "react";
import { ThreadPrimitive, MessagePrimitive, AuiIf, useAui, useAuiState } from "@assistant-ui/react";
import {
  ArrowDownIcon,
  ListPlusIcon,
  PencilIcon,
  RepeatIcon,
  SendHorizontalIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { ChatReply } from "./chat-reply.tsx";
import { parseResume, rawResumeOf } from "./resume-metadata.ts";
import { resumeOf } from "./chat-route.ts";
import { ActivityLabel, ActivityLead } from "@appstrate/ui/transcript/activity-line";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import { ConnectedLine } from "@appstrate/ui/transcript/connected-line";
import { connectedSentence } from "@appstrate/ui/transcript/sentence-with-name";
import { stepText, transcriptBlocks, type StepEntry } from "@appstrate/ui/transcript/rows";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import {
  AgentTurn,
  AgentTurnBody,
  THREAD_WIDTH_CLASS,
  UserBubble,
  UserTurn,
  UserTurnFiles,
} from "@appstrate/ui/transcript/turn";
import {
  TurnFooter,
  TurnSignature,
  UserTurnFooter,
  WorkingStatus,
} from "@appstrate/ui/transcript/turn-footer";
import { FileChip } from "@appstrate/ui/components/file-chip";
import { shouldAutofocusComposer } from "@appstrate/ui/composer/composer-focus";
import { COMPOSER_HEAD_CLASS } from "@appstrate/ui/composer/composer-skeleton";
import { resolveAttachmentContent, UNNAMED_FILE } from "./run-events.ts";
import { resolvedUploadsSnapshot, subscribeResolvedUploads } from "./upload.ts";
import {
  actsIn,
  useChatHost,
  useChatTransport,
  useReplyTrace,
  type NewMessage,
  type RecipientSlot,
} from "./runtime-context.ts";
import { useConversationTurnCan } from "./conversation-scope.ts";
import { ContextIndicator } from "./context-gauge.tsx";
import { ComposerPanelProvider } from "./composer-panel.ts";
import { draftCrossesThreshold, estimateDraftTokens } from "./model-fit.ts";
import { ConversationContextProvider, useConversationContext } from "./use-conversation-context.ts";
import {
  signsForBoth,
  turnConnectionLabel,
  turnModelFailed,
  turnModelLabel,
} from "./turn-model.ts";
import { turnStartOf } from "./turn-status.ts";
import { DraftFileMedia, FileAttachment } from "./file-attachment.tsx";
import { isImageMime } from "@appstrate/core/mime";
import { COMPOSER_BUTTON_CLASS } from "./touch-targets.ts";
import {
  DISCLAIMER_CLASS,
  READING_TEXT_CLASS,
  THREAD_FOOTER_CLASS,
  THREAD_SIDE_PADDING_CLASS,
  THREAD_VIEWPORT_CLASS,
} from "./phone-text.ts";
import type { MessageQueue, QueuedMessage, QueueSnapshot } from "./message-queue.ts";
import { sendQueued, useQueueFlush } from "./use-queue-flush.ts";
import { hasBubbleContent } from "./agent-prompt-part.ts";
import { AnswerEdit } from "./answer-edit.tsx";
import {
  answerIn,
  chatSourceOf,
  replyItems,
  resumedBy,
  turnEndOf,
  type AssistantThreadMessage,
} from "./chat-thread.ts";
import { AssistantComposer } from "./assistant-composer.tsx";
import { useConversationPath } from "./conversation-path.ts";
import { focusThreadComposer } from "./focus-composer.ts";
import { IconButton } from "./icon-button.tsx";
import { MessageEdit } from "./message-edit.tsx";
import { useMessageEdit } from "./use-message-edit.ts";
import { MessageError, RefusalAlert } from "./message-error.tsx";
import { OwnMessageActions } from "./own-message-actions.tsx";
import { useChangeAnnouncement } from "./use-change-announcement.ts";
import { useFocusWhenDrawn } from "./use-focus-when-drawn.ts";
import { PlaceProvider, turnAnchor, useThreadPlace } from "./version-place.ts";
import { DirectiveText } from "./directive-chip.tsx";
import { plainDirectives, readableDirectives } from "@appstrate/shared-types/chat/directives";
import { ThreadDraftProvider } from "./thread-draft-provider.tsx";
import { useThreadDraft } from "./thread-draft.ts";
import { NEW_DRAFT_KEY } from "./use-conversation-runtime.ts";

export function Thread({
  composerTools,
  composerBand,
  activeRuns = 0,
  recipient,
  draftKey,
  messageQueue,
}: {
  /** Left of the composer's bottom row: the attach button, the tools panel's opener and the chips. */
  composerTools?: React.ReactNode;
  /** The host's band standing on the composer, if any. */
  composerBand?: React.ReactNode;
  /** The runs the conversation launched that go (`SessionSummary.active_runs`). */
  activeRuns?: number;
  /** See `ChatPageProps`. */
  recipient?: RecipientSlot;
  /** The page's draft of the message being written here. */
  draftKey: string;
  /** Messages typed while the agent answers; created by the conversation, which also marks Stop on it. */
  messageQueue: MessageQueue;
}) {
  useQueueFlush(messageQueue);
  const { viewport, keeping, thread } = useThreadPlace();
  const { t, lang } = useChatHost();
  const text = React.useMemo(() => ({ t, locale: lang }), [t, lang]);
  const can = useConversationTurnCan();
  const canWrite = can("chat:write");
  return (
    <ConversationContextProvider>
      <PlaceProvider value={thread}>
        <ThreadDraftProvider draftKey={draftKey} queue={messageQueue}>
          <ThreadPrimitive.Root
            // `canvas`, not `background`: a full-page thread is a PAGE, and pages in
            // this shell are grey with white cards on top (the composer, the tool
            // cards). `background` is shadcn's component surface, which would make
            // the chat the one flat white screen in the product.
            className="bg-canvas flex h-full flex-col"
            // Lets a control inside find this thread's own composer (`ScrollToBottom`).
            data-chat-thread=""
          >
            {/* Empty: composer centered mid-screen for a strong first impression.
          Non-empty: classic scrollable transcript with a sticky footer. */}
            <AuiIf condition={(s) => s.thread.isEmpty}>
              <ThreadWelcome
                composerTools={composerTools}
                recipient={recipient}
                queue={messageQueue}
              />
            </AuiIf>

            <AuiIf condition={(s) => !s.thread.isEmpty}>
              {/* No `scroll-smooth`: the auto-follow scroll during streaming must be
            instant — smoothing turns every content append into a visible glide
            and amplifies any residual layout shift. `relative` makes the
            viewport the containing block of its absolutely positioned
            descendants (the `sr-only` labels): placed against an ancestor
            outside this scroller, they overflow the page into a second
            scrollbar. */}
              <ThreadPrimitive.Viewport
                ref={viewport}
                className={THREAD_VIEWPORT_CLASS}
                data-thread-viewport=""
                autoScroll={keeping ? false : undefined}
              >
                <TranscriptTextContext value={text}>
                  <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
                </TranscriptTextContext>
                {/* The wake answers as the author: a reader's conversation gets none. */}
                {canWrite && activeRuns > 0 ? (
                  <AuiIf condition={(s) => !s.thread.isRunning}>
                    <AwaitingAgentsLine count={activeRuns} />
                  </AuiIf>
                ) : null}

                <div className="min-h-6 flex-grow" />

                <ThreadPrimitive.ViewportFooter className={THREAD_FOOTER_CLASS}>
                  <ScrollToBottom />
                  <div className="flex w-full flex-col">
                    {composerBand}
                    <Composer tools={composerTools} queue={messageQueue} />
                  </div>
                  <Disclaimer />
                </ThreadPrimitive.ViewportFooter>
              </ThreadPrimitive.Viewport>
            </AuiIf>
          </ThreadPrimitive.Root>
        </ThreadDraftProvider>
      </PlaceProvider>
    </ConversationContextProvider>
  );
}

/**
 * Under the last reply while no turn runs and agents go: what the conversation waits for. Drawn as
 * the row of the reply to come, which takes its place.
 */
function AwaitingAgentsLine({ count }: { count: number }) {
  const { t } = useChatHost();
  return (
    <AgentTurn role="status" data-testid="chat-awaiting-agents">
      <TurnFooter>
        <span className="text-muted-foreground text-sm">
          {t("thread.awaitingAgents", { count })}
        </span>
      </TurnFooter>
    </AgentTurn>
  );
}

function ThreadWelcome({
  composerTools,
  recipient,
  queue,
}: {
  composerTools?: React.ReactNode;
  recipient: RecipientSlot | undefined;
  queue: MessageQueue;
}) {
  const { t, firstName: name, actingSpaceIds, drafts } = useChatHost();
  /** What is written, for a box that knows no `/`. */
  const take = (): NewMessage => {
    const { text, files } = drafts.get(NEW_DRAFT_KEY);
    return {
      text: plainDirectives(text),
      files: files.flatMap(({ source }) => ("uri" in source ? [] : [source])),
    };
  };
  const can = useConversationTurnCan();
  const canWrite = can("chat:write");
  // The host is looking at a space where the chat does not act (a viewer there): the conversation
  // still runs, in the caller's other spaces, and touches none of this one. Unsaid until known.
  const spaceId = useChatTransport()?.spaceId;
  const outsideActingSet =
    canWrite && !!spaceId && actingSpaceIds !== null && !actsIn(actingSpaceIds, spaceId);
  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col items-center overflow-y-auto md:justify-center-safe",
        THREAD_SIDE_PADDING_CLASS,
      )}
    >
      <div
        className={cn(
          "duration-base ease-surface motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 flex flex-1 flex-col items-stretch gap-6 max-md:pb-4 md:flex-none",
          THREAD_WIDTH_CLASS,
        )}
      >
        {/* A phone keeps the composer at the bottom, where the thumb is, as every messenger does;
            the greeting takes the room above. From `md` up both sit mid-screen. */}
        <div className="flex flex-1 flex-col justify-center text-center md:flex-none">
          <h1 className="text-2xl font-semibold tracking-tight">
            {name ? t("welcome.greeting", { name }) : t("welcome.greetingAnonymous")}
          </h1>
          <p className={cn("text-muted-foreground mt-1", READING_TEXT_CLASS)}>
            {/* A reader asks nothing: what there is to do is reread. */}
            {t(canWrite ? "welcome.hint" : "welcome.readOnly")}
          </p>
          {outsideActingSet && (
            <p className={cn("text-muted-foreground mt-1", READING_TEXT_CLASS)}>
              {t("welcome.spaceNotActing")}
            </p>
          )}
        </div>
        <Composer head={recipient?.({ take })} tools={composerTools} queue={queue} />
      </div>
    </div>
  );
}

/**
 * Honest, action-aware disclaimer — the chat triggers real runs. A reader
 * triggers none, so it is not said to them.
 */
function Disclaimer() {
  const { t } = useChatHost();
  const can = useConversationTurnCan();
  if (!can("chat:write")) return null;
  return <p className={DISCLAIMER_CLASS}>{t("thread.disclaimer")}</p>;
}

function ScrollToBottom() {
  const { t } = useChatHost();
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <Button
        // Where the composer auto-focuses, it takes the focus back when the thread scrolls down:
        // this thread's composer, found from the button, not the first one in the document.
        onClick={(event) => {
          focusThreadComposer(event.currentTarget);
        }}
        type="button"
        variant="outline"
        size="icon"
        className="absolute -top-13 rounded-full disabled:invisible"
        aria-label={t("thread.scrollToBottom")}
      >
        <ArrowDownIcon />
      </Button>
    </ThreadPrimitive.ScrollToBottom>
  );
}

/**
 * One sent attachment on a user message, as the composer's chip. An `appfile://`
 * (server-persisted, or a reloaded conversation) can be previewed. So can a just-sent optimistic `upload://` once the turn's stream
 * named the file it became. Before that instant, or for an unparseable URI, the
 * chip is inert, its media the staged local copy when it was an image — the
 * content route serves files only.
 */
function SentAttachmentChip() {
  const { uploads } = useChatHost();
  const name = useAuiState((s) => s.attachment.name);
  const contentType = useAuiState((s) => s.attachment.contentType) ?? "";
  // The content array reference is stable for a settled attachment, so this
  // selector doesn't churn re-renders; memo keeps the resolved ref stable too.
  const content = useAuiState((s) => s.attachment.content);
  // Re-resolves when the stream reports what a sent `upload://` became.
  const resolutions = React.useSyncExternalStore(subscribeResolvedUploads, resolvedUploadsSnapshot);
  const resolved = React.useMemo(
    () => resolveAttachmentContent(content, resolutions),
    [content, resolutions],
  );

  if (resolved.kind !== "file") {
    // Just sent (`upload://`), and the stream has not named the file it became: the page still
    // holds the picked one. Not interactive for that instant — there is no file id yet.
    const { uri } = resolved;
    return (
      <FileChip
        name={name || UNNAMED_FILE}
        mime={contentType}
        media={
          uri && isImageMime(contentType) && uploads.fileOf(uri) ? (
            <DraftFileMedia file={{ uri, type: contentType }} />
          ) : undefined
        }
      />
    );
  }

  // A resolved `appfile://` is interactive: the unified renderer's chip, resolving
  // the preview action.
  return (
    <FileAttachment
      file={{ id: resolved.id, name, mime: contentType, spaceId: resolved.spaceId }}
    />
  );
}

/** The draft would take the conversation past the summarizing threshold (`draftCrossesThreshold`). */
function useDraftCrossesThreshold(): boolean {
  const reading = useConversationContext();
  const { composer } = useThreadDraft();
  const { modelSends, modelCompaction } = useChatHost();
  const { image: readsImages, pdf: readsPdf } = modelSends;
  // By an approximation, against the last measure.
  const draftTokens = estimateDraftTokens(
    {
      textLength: composer.text.length,
      files: composer.files.map(({ source: { name, type, size } }) => ({ name, mime: type, size })),
    },
    { readsImages, readsPdf },
  );
  // Without a threshold the window is what is crossed, which an assumed one is never said to be.
  if (!reading || (!modelCompaction && reading.context.windowAssumed)) return false;
  return draftCrossesThreshold(reading.context, draftTokens);
}

/** What the queue shows of a message: its text, its files' names, or the connection it reports. */
function QueuedLabel({ item: { text, append } }: { item: QueuedMessage }) {
  const { t } = useChatHost();
  const resume = append && resumeOf(append);
  const files = (append?.attachments ?? []).map((file) => file.name).join(", ");
  return (
    <span
      className="min-w-0 flex-1 truncate"
      title={resume ? undefined : `${readableDirectives(text)} ${files}`.trim()}
    >
      {resume ? (
        connectedSentence(t, resume)
      ) : (
        <>
          <DirectiveText text={text} /> {files}
        </>
      )}
    </span>
  );
}

/** The queued messages, as a compact list at the top of the composer card. */
function QueuedMessages({
  queue,
  running,
  composerEmpty,
  onEdit,
}: {
  queue: MessageQueue;
  running: boolean;
  composerEmpty: boolean;
  onEdit: (text: string) => void;
}) {
  const { t } = useChatHost();
  const aui = useAui();
  const { items }: QueueSnapshot = React.useSyncExternalStore(
    queue.subscribe,
    queue.getSnapshot,
    queue.getSnapshot,
  );
  if (items.length === 0) return null;
  return (
    <div className="mb-1 flex flex-col gap-1 border-b pb-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground text-xs font-medium">
          {t(running ? "composer.queue.title" : "composer.queue.titleHeld")}
        </p>
        {!running && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => sendQueued(aui, queue)}
          >
            {t("composer.queue.sendNow")}
          </Button>
        )}
      </div>
      <ul className="flex flex-col gap-0.5">
        {items.map((item, index) => (
          // Texts may repeat and a row holds no state: the index is the identity.
          <li key={index} className="text-muted-foreground flex items-center gap-1 text-xs">
            <QueuedLabel item={item} />
            <IconButton
              label={t("composer.queue.edit")}
              className="desktop-pointer:size-6"
              // The composer would take its text alone.
              disabled={!composerEmpty || item.append !== undefined}
              onClick={(event) => {
                focusThreadComposer(event.currentTarget, { asked: true });
                queue.remove(index);
                onEdit(item.text);
              }}
            >
              <PencilIcon />
            </IconButton>
            <IconButton
              label={t("composer.queue.remove")}
              className="desktop-pointer:size-6"
              onClick={() => queue.remove(index)}
            >
              <XIcon />
            </IconButton>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Composer({
  head,
  tools,
  queue,
}: {
  /** Over all it holds. */
  head?: React.ReactNode;
  tools?: React.ReactNode;
  queue: MessageQueue;
}) {
  const { t, modelLabel, modelCompaction } = useChatHost();
  const aui = useAui();
  const can = useConversationTurnCan();
  const { composer, message } = useThreadDraft();
  const running = useAuiState((s) => s.thread.isRunning);
  const draftCrosses = useDraftCrossesThreshold();
  const { draftKept, asked } = useConversationPath();
  const answering = asked > 0;
  // A question that waits: that a message answers it. Else the model it goes to.
  const named = answering ? null : modelLabel;
  const placeholder = answering
    ? t("composer.placeholderAnswer")
    : named
      ? t("composer.placeholderModel", { model: named })
      : t("composer.placeholder");
  // Said here: a card drawn with its question brings no region a screen reader already follows.
  const arrived = useChangeAnnouncement(
    answering ? t("question.title", { count: asked }) : "",
    true,
  );
  const crossed = modelCompaction ? "composer.draftPastThreshold" : "composer.draftPastWindow";
  const stop = () => aui.thread().cancelRun();
  // Sending, stopping and attaching all guard on `chat:write`.
  if (!can("chat:write")) {
    return (
      <p className="text-muted-foreground bg-card w-full rounded-xl border px-3 py-3 text-center text-sm">
        {t("composer.readOnly")}
      </p>
    );
  }
  return (
    <ComposerPanelProvider>
      <AssistantComposer
        composer={composer}
        message={message}
        label={t("composer.placeholder")}
        placeholder={placeholder}
        shortPlaceholder={named}
        // A phone would open its keyboard on arrival, before anything was asked for.
        autofocus={shouldAutofocusComposer()}
        inThread
        escape={running ? stop : undefined}
        head={
          <>
            <div className={COMPOSER_HEAD_CLASS}>{head}</div>
            <QueuedMessages
              queue={queue}
              running={running}
              composerEmpty={composer.text.trim() === ""}
              onEdit={composer.write}
            />
            <p role="status" className="sr-only">
              {arrived}
            </p>
          </>
        }
        attach={tools}
        actions={<ContextIndicator draftCrosses={draftCrosses} />}
        action={
          running
            ? { label: t("composer.queue.add"), icon: <ListPlusIcon />, variant: "outline" }
            : { label: t("composer.send"), icon: <SendHorizontalIcon /> }
        }
        stop={
          running && (
            <Button
              type="button"
              size="icon-sm"
              variant="secondary"
              className={COMPOSER_BUTTON_CLASS}
              aria-label={t("composer.stop")}
              onClick={stop}
            >
              <SquareIcon className="fill-current" />
            </Button>
          )
        }
        note={draftKept ? t("version.draftKept") : draftCrosses && t(crossed)}
      />
    </ComposerPanelProvider>
  );
}

// ─── User message ────────────────────────────────────────────────────────────

/** What a copy of the message holds, read at the click; `undefined` while it says nothing. */
function useCopyText(): (() => string) | undefined {
  const aui = useAui();
  const speaks = useAuiState(({ message }) =>
    message.content.some((part) => part.type === "text" && part.text !== ""),
  );
  return speaks ? () => aui.message().getCopyText() : undefined;
}

/** Module-level: assistant-ui memoizes each part on these members' identity. */
const USER_PART_COMPONENTS = {
  // The user's text, with the skills and agents it names as chips.
  Text: DirectiveText,
} satisfies React.ComponentProps<typeof MessagePrimitive.Parts>["components"];

export function UserMessage() {
  // The OAuth auto-resume turn drives the model but is noise as a bubble: a message carrying the
  // resume metadata renders a discreet "connected" line. The selector returns the stored value
  // (reference-stable); it is parsed in render.
  const { t } = useChatHost();
  const rawResume = useAuiState((s) => rawResumeOf(s.message));
  const resume = React.useMemo(() => parseResume(rawResume), [rawResume]);
  // Plain values from the selectors, never a derived object. See `turn-error-state.ts`.
  const hasBubble = useAuiState(({ message }) => hasBubbleContent(message));
  const source = useAuiState((s) => chatSourceOf(s.message));
  const said = source?.role === "user" ? source : undefined;
  const turnId = said?.turnId ?? null;
  const given = said && answerIn(said.parts);
  // No `turn_end` closes a run the conversation replies to: what was asked of it stays as it is.
  const closed = useAuiState((s) => turnEndOf(s.thread.messages[s.message.index + 1]) !== null);
  const refused = said?.refused;
  const edit = useMessageEdit(said);
  const editButton = useFocusWhenDrawn<HTMLButtonElement>();
  const { resend } = useConversationPath();
  const copyText = useCopyText();

  if (resume) {
    return (
      // The user's act, so on the user's side; an activity line like the connect line it answers,
      // not a surface of its own.
      <MessagePrimitive.Root className={cn("flex justify-end", THREAD_WIDTH_CLASS)}>
        <ConnectedLine resume={resume} />
      </MessagePrimitive.Root>
    );
  }

  if (edit.editing && turnId !== null) {
    return (
      <MessagePrimitive.Root className={cn("flex flex-col py-2", THREAD_WIDTH_CLASS)}>
        {given ? (
          <AnswerEdit
            turnId={turnId}
            given={given}
            refused={edit.refusedEdit}
            onClosed={editButton.ask}
          />
        ) : (
          <MessageEdit turnId={turnId} refused={edit.refusedEdit} onClosed={editButton.ask} />
        )}
      </MessagePrimitive.Root>
    );
  }

  return (
    <MessagePrimitive.Root asChild>
      <UserTurn {...turnAnchor(turnId)}>
        {/* Sent attachments render ABOVE the bubble, in their own right-aligned
            wrap-row. They live on `message.attachments` (the converter's file-part
            routing), not in the bubble's Parts. Guarded so an attachment-less
            message renders exactly as before. */}
        <MessagePrimitive.If hasAttachments>
          <UserTurnFiles>
            <MessagePrimitive.Attachments components={{ Attachment: SentAttachmentChip }} />
          </UserTurnFiles>
        </MessagePrimitive.If>
        {/* The text bubble. Guarded on content so an attachment-only or agent-only message (no
            text part) doesn't paint an empty grey pill. A white card, like the thread's other surfaces. */}
        {(hasBubble || given) && (
          <UserBubble>
            {given ? (
              <GivenAnswer questions={given.questions} outcome={given.reply} />
            ) : (
              <MessagePrimitive.Parts components={USER_PART_COMPONENTS} />
            )}
          </UserBubble>
        )}
        {/* Always there on touch, on hover under a mouse. */}
        {turnId === null ? (
          <UserTurnFooter said={copyText} />
        ) : (
          <OwnMessageActions
            turnId={turnId}
            // The agent has it as soon as it is given: what it went on from is read, never changed.
            final={!closed || !!given?.agent}
            said={copyText}
            editLabel={t(given ? "question.change" : "version.edit")}
            editRef={editButton.attach}
            onEdit={edit.open}
          />
        )}
        {refused && !edit.refusedEdit && (
          <RefusalAlert refusal={refused.refusal} onRetry={() => resend(refused.localId)} />
        )}
      </UserTurn>
    </MessagePrimitive.Root>
  );
}

// ─── Assistant message (markdown + tools, copy only) ─────────────────────────
// Going back is offered on the person's own messages and answers, never on a reply.

function ReplyStatus({ reply }: { reply: AssistantThreadMessage }) {
  const startedAt = useAuiState((s) => turnStartOf(s.thread.messages, s.message.index));
  const blocks = React.useMemo(() => transcriptBlocks(replyItems(reply)), [reply]);
  return <WorkingStatus startedAt={startedAt} blocks={blocks} />;
}

/** Between two replies with no word of the person: why the assistant went on by itself. */
function ResumeLine({ step }: { step: StepEntry }) {
  const { t } = useChatHost();
  return (
    <span
      className="text-muted-foreground flex min-w-0 items-center gap-2 text-sm"
      data-testid="chat-resumed"
    >
      <ActivityLead>
        <RepeatIcon aria-hidden />
      </ActivityLead>
      <ActivityLabel>{t("thread.resumed", { cause: stepText(step, t).label })}</ActivityLabel>
    </span>
  );
}

/**
 * That the turn works when its lines do not say it, then what signed it and its actions: one row,
 * the same height all along. When the assistant goes on by itself the row says so, in place of the
 * model: the two replies read as one, which the last one signs.
 */
function ReplyFooter() {
  const source = useAuiState((s) => chatSourceOf(s.message));
  const resumed = useAuiState((s) => resumedBy(s.thread.messages[s.message.index + 1]));
  const signedBelow = useAuiState((s) =>
    signsForBoth(s.message, s.thread.messages[s.message.index + 1]),
  );
  // Plain string selectors, never a derived object. See `turn-error-state.ts`.
  const model = useAuiState((s) => turnModelLabel(s.message));
  const connection = useAuiState((s) => turnConnectionLabel(s.message));
  const failed = useAuiState((s) => turnModelFailed(s.message));
  const copyText = useCopyText();
  const trace = useReplyTrace();
  return (
    <TurnFooter>
      {source?.role === "assistant" && source.running ? (
        <ReplyStatus reply={source} />
      ) : (
        <>
          {resumed && <ResumeLine step={resumed} />}
          <TurnSignature
            model={resumed && signedBelow ? null : model}
            connection={connection}
            failed={failed}
            said={copyText}
            trace={
              trace && source?.role === "assistant" && !source.refused
                ? { current: trace.shown === source.id, onClick: () => trace.open(source.id) }
                : undefined
            }
          />
        </>
      )}
    </TurnFooter>
  );
}

function AssistantMessage() {
  return (
    <MessagePrimitive.Root asChild>
      <AgentTurn>
        <AgentTurnBody>
          <ChatReply />
          <MessageError />
        </AgentTurnBody>
        <ReplyFooter />
      </AgentTurn>
    </MessagePrimitive.Root>
  );
}
