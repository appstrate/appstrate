// SPDX-License-Identifier: Apache-2.0

import { useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type RjsfForm from "@rjsf/core";
import { SlidersHorizontalIcon } from "lucide-react";
import { useStore } from "zustand";
import { missingRequiredFields, rawTextField } from "@appstrate/core/input-resolution";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { FieldError } from "@appstrate/ui/components/field";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { Textarea } from "@appstrate/ui/components/textarea";
import { cn } from "@appstrate/ui/cn";
import type { EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { isFocusInSidePanel, shouldAutofocusComposer } from "@appstrate/module-chat/composer-focus";
import { COMPOSER_FRAME_CLASS, THREAD_COLUMN_CLASS } from "@appstrate/ui/transcript/turn";
import { PendingButton } from "@/components/app-ui/pending-button";
import { useSendMessage } from "../../hooks/use-mutations";
import { usePackageDetail } from "../../hooks/use-packages";
import { usePermissions, useWritesInChat } from "../../hooks/use-permissions";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { useRun } from "../../hooks/use-runs";
import {
  fieldTitle,
  launchInput,
  messageFields,
  messageValues,
  takenByInput,
} from "../../lib/agent-input";
import { isAtRest, isTalkedTo } from "../../lib/exchange-message";
import { answeredUnseen } from "../../lib/run-answer";
import { errorMessage } from "../../lib/mutation-error";
import { pendingQuestion } from "../../lib/pending-question";
import { VERSION_DRAFT } from "../../lib/version-selector";
import { authStore } from "../../stores/auth-store";
import { InputFields, LockedFields } from "../agent-input-form";
import { RetryAlert } from "../retry-alert";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { SpaceReadersNote } from "../space-readers";
import { AttachButton, MessageAttachments } from "./message-attachments";
import { useAttach, useSettings } from "./message-fields";
import {
  ThreadConversationContext,
  useMessageDraft,
  useThreadDrafts,
  writesMessage,
} from "./thread-drafts";
import type { Thread } from "./use-thread";

const NONE: string[] = [];

/**
 * Where the reader goes on with an exchange by a message: after the last run of `thread`, at the
 * version that run executed, when the API says they may (`can_message`). It stays, out of use, while
 * that run goes or is read; a question that waits for the reader takes the message as its answer. A
 * message that `moved` leaves by the button alone, which names the run it goes after. It takes what
 * the agent's input declares at that version: nothing leaves before that is read.
 */
export function MessageBox({ thread, agentName }: { thread: Thread; agentName: string }) {
  const { t } = useTranslation(["agents", "chat"]);
  const { can } = usePermissions();
  const inChat = useContext(ThreadConversationContext) !== null;
  const writesInChat = useWritesInChat();
  const mayLaunch = can("agents:run") && (!inChat || writesInChat);
  const runPage = useRunPageLink();
  const launched = useStore(useThreadDrafts(), (held) => held.launched);
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const { last: row, known } = thread;
  const query = useRun(mayLaunch ? row.id : undefined);
  // A list's row may stand in for the run, without what is asked here.
  const read = query.isPlaceholderData ? undefined : query.data;
  const last = read ?? row;
  // Until the last run is read, the one read before it holds the box's place, else a guess off its row.
  const [held, setHeld] = useState(
    () =>
      isTalkedTo(row) &&
      row.userId === viewerId &&
      !row.root_run_id &&
      !row.origin_chat_session_id &&
      !row.message_session_id,
  );
  const may = read?.can_message ?? held;
  if (may !== held) setHeld(may);

  const agent = usePackageDetail("agent", last.packageId ?? undefined, {
    version: last.version_ref,
    enabled: !!read?.can_message,
  });
  const input = agent.data && launchInput(agent.data.input);
  const textField = (input && rawTextField(input)) ?? last.message_field ?? "";
  const fields = useMemo(() => input && messageFields(input, textField), [input, textField]);

  const pending = read ? pendingQuestion(read, viewerId) : null;
  const { message, change, clear, ...prepared } = useMessageDraft();
  const { files, settings } = takenByInput(fields, prepared);
  const writes = writesMessage({ message, files, settings });
  const { filled, values, set, refill } = useSettings(input);
  const attach = useAttach(input);
  const [dropped, setDropped] = useState<File[] | null>(null);
  const [over, setOver] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  // As the assistant's composer, when a conversation opens; what follows takes the focus from no one.
  const onOpen = useEffectEvent(() => {
    if (inChat && shouldAutofocusComposer() && !isFocusInSidePanel()) {
      area.current?.focus({ preventScroll: true });
    }
  });
  useEffect(() => onOpen(), []);
  const askedForm = useRef<RjsfForm>(null);
  const settingsForm = useRef<RjsfForm>(null);
  const { send, error, ...launcher } = useSendMessage(last, {
    onSent: clear,
  });
  // The run it launches may be drawn before its launch is answered.
  const moved = thread.moved && !launcher.isPending;

  if (!mayLaunch || !may) return null;
  const fileFields = fields?.files ?? NONE;
  const asked = fields?.asked ?? NONE;
  const changed = fields?.settings.filter((key) => key in settings).length ?? 0;
  const sent =
    input && messageValues(input, { text: textField, asked }, { message, files, filled, settings });

  const takes = isAtRest(last) || pending === "answer";
  const ready = !!read?.can_message && known && takes;
  const uploading = files.some(({ uri, error: refused }) => !uri && !refused);
  // The message itself is not named while nothing is written.
  const missing = (sent ? missingRequiredFields(input, sent).open : NONE).filter(
    (key) => writes || key !== textField,
  );
  const sendable = !!sent && ready && writes && !uploading && missing.length === 0;
  const submit = () => {
    if (!sendable || launcher.isPending) return;
    const asksRight = askedForm.current?.validateForm() ?? true;
    const setRight = settingsForm.current?.validateForm() ?? true;
    if (!setRight) setSettingsOpen(true);
    if (asksRight && setRight) send(sent);
  };
  const takesFiles = fileFields.length > 0 && !launcher.isPending;
  /** Files dropped or pasted: whether the message takes them. */
  const take = (given: File[]) => {
    if (given.length === 0 || !takesFiles) return false;
    if (fileFields.length === 1) attach(fileFields[0]!, given);
    else setDropped(given);
    return true;
  };

  /** Where the question of `run` has its answer; the run this page launched for it is about to be drawn. */
  const answeredElsewhere = (run: EnrichedRun) => {
    if (!run.answered_by_run_id) return answeredUnseen(run, t);
    const by = thread.runs.find(({ id }) => id === run.answered_by_run_id);
    const href = by && by.id !== launched && runPage(by);
    if (!href) return t("run.message.wait");
    return (
      <Link to={href} className="underline underline-offset-2">
        {t("run.answer.inRun", { number: by.runNumber })}
      </Link>
    );
  };
  const waits = thread.failure
    ? t("run.thread.exchangeError")
    : read && !isTerminalRunStatus(read.status)
      ? t("run.message.wait")
      : known && read?.answered
        ? answeredElsewhere(read)
        : null;
  const says = [
    moved && t("run.message.moved"),
    missing.length > 0 &&
      t("run.message.missing", {
        fields: missing.map((key) => fieldTitle(input, key)).join(", "),
      }),
  ].filter(Boolean);
  const note =
    waits ??
    (says.join(" ") || (last.version_ref === VERSION_DRAFT ? t("run.question.draft") : null));
  const drawn = {
    wrapper: fields?.form,
    value: values,
    onChange: set,
    disabled: launcher.isPending,
    // A re-run's form may ask for the same fields on the same page.
    idPrefix: "message",
    // An empty list no one chose is no value.
    experimental_defaultFormStateBehavior: { emptyObjectFields: "skipEmptyDefaults" },
  } as const;
  return (
    <div className={cn("pb-4", THREAD_COLUMN_CLASS)}>
      <form
        data-testid="exchange-message"
        noValidate
        className={cn(COMPOSER_FRAME_CLASS, "gap-2", over && "border-primary bg-primary/5")}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        // Of its fields, and those of « Paramètres », which React has in it too.
        onBlur={refill}
        onKeyDown={(event) => {
          const { target } = event;
          if (moved && event.key === "Enter" && (target as Element).tagName === "INPUT")
            event.preventDefault();
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (!takesFiles) event.dataTransfer.dropEffect = "none";
          setOver(takesFiles);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setOver(false);
          take(Array.from(event.dataTransfer.files));
        }}
        onPaste={(event) => {
          if (take(Array.from(event.clipboardData.files))) event.preventDefault();
        }}
      >
        <MessageAttachments input={input} fields={fields?.files} disabled={launcher.isPending} />
        <Textarea
          ref={area}
          aria-label={t("run.message.label", { agent: agentName })}
          placeholder={
            pending === "answer"
              ? t("chat:composer.placeholderAnswer")
              : t("run.message.label", { agent: agentName })
          }
          rows={2}
          enterKeyHint="send"
          className="field-sizing-content max-h-60 min-h-14 resize-none border-0 bg-transparent px-2 focus-visible:ring-0 focus-visible:ring-offset-0"
          value={message}
          readOnly={launcher.isPending}
          onChange={(event) => change(() => ({ message: event.target.value }))}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) return;
            // The key that confirms an IME composition is the IME's (Safari: 229).
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!moved) submit();
          }}
        />
        {asked.length > 0 && (
          <div className="max-h-60 overflow-y-auto px-2 py-1" data-testid="message-asked-fields">
            <InputFields {...drawn} ref={askedForm} keys={asked} />
          </div>
        )}
        {/* As tall whatever it holds: its buttons come once the agent is read, and its note comes and
            goes. One that names its run may go under it. */}
        <div
          className={cn(
            "desktop-pointer:min-h-9 flex min-h-12 items-center gap-2",
            moved && "flex-wrap",
          )}
        >
          {input && fileFields.length > 0 && (
            <AttachButton
              input={input}
              fields={fileFields}
              attach={attach}
              dropped={dropped}
              onAsked={() => setDropped(null)}
              disabled={launcher.isPending}
            />
          )}
          {input && fields && fields.settings.length + input.locked_fields.length > 0 && (
            <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    // The name replaces the content, badge included.
                    aria-label={
                      changed > 0
                        ? `${t("run.message.settings")} (${changed})`
                        : t("run.message.settings")
                    }
                    className="text-muted-foreground desktop-pointer:h-9 h-11 shrink-0 max-sm:min-w-11 max-sm:px-2"
                  />
                }
              >
                <SlidersHorizontalIcon aria-hidden />
                <span className="max-sm:hidden">{t("run.message.settings")}</span>
                {changed > 0 && (
                  <Badge variant="secondary" className="rounded-sm px-1 font-normal">
                    {changed}
                  </Badge>
                )}
              </PopoverTrigger>
              <PopoverContent
                align="start"
                // Validated with the message, closed or not.
                keepMounted={Object.keys(settings).length > 0}
                className="flex max-h-(--available-height) w-96 flex-col gap-4 overflow-y-auto"
              >
                <LockedFields wrapper={input} settings={input} />
                <InputFields {...drawn} ref={settingsForm} keys={fields.settings} />
              </PopoverContent>
            </Popover>
          )}
          <p
            role="status"
            className={cn(
              "text-muted-foreground mr-auto line-clamp-2 min-w-0 pl-2 text-xs max-sm:line-clamp-3",
              moved && "grow basis-60",
            )}
          >
            {note}
          </p>
          <PendingButton
            type="submit"
            size="sm"
            className="shrink-0 max-sm:h-10"
            pending={launcher.isPending}
            disabled={!sendable}
          >
            {moved
              ? t("run.message.sendAfter", { number: row.runNumber })
              : t("chat:composer.send")}
          </PendingButton>
        </div>
        <FieldError className="px-2">
          {error && !launcher.isPending && !launcher.refusal ? errorMessage(error) : null}
        </FieldError>
      </form>
      {/* Not `error`, which is empty while a run's event has the agent read again. */}
      {!input && agent.errorUpdateCount > 0 && (
        <RetryAlert
          className="mt-2"
          message={t("run.message.fieldsUnread")}
          onRetry={() => void agent.refetch()}
        />
      )}
      <SpaceReadersNote spaceId={last.spaceId} />
      {/* Outside the form: what its own forms submit would send the message. */}
      {last.packageId && <RunLaunchRecovery launcher={launcher} packageId={last.packageId} />}
    </div>
  );
}
