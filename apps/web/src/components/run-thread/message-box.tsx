// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { EnrichedRun } from "@appstrate/shared-types";
import { FieldError } from "@appstrate/ui/components/field";
import { Textarea } from "@appstrate/ui/components/textarea";
import { cn } from "@appstrate/ui/cn";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { THREAD_WIDTH_CLASS } from "@appstrate/ui/transcript/turn";
import { PendingButton } from "@/components/app-ui/pending-button";
import { useSendMessage } from "../../hooks/use-mutations";
import { usePermissions } from "../../hooks/use-permissions";
import { useRun } from "../../hooks/use-runs";
import { isAtRest, isTalkedTo } from "../../lib/exchange-message";
import { errorMessage } from "../../lib/mutation-error";
import { pendingQuestion } from "../../lib/pending-question";
import { VERSION_DRAFT } from "../../lib/version-selector";
import { authStore } from "../../stores/auth-store";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { RunsReadError } from "../runs-read-error";
import { useMessageDraft } from "./thread-drafts";
import type { Thread } from "./use-thread";

/**
 * Where the reader goes on with an exchange by a message, whichever of its runs the page is of: after
 * the last run of `thread`, at the version that run executed, when the API says they may
 * (`can_message`). It stays, out of use, while that run goes or is read; a question that waits for the
 * reader takes the message as its answer, once its run is on screen. A message that `moved` leaves by
 * the button alone, which names the run it goes after.
 */
export function MessageBox({
  run,
  thread,
  agentName,
}: {
  /** The page's own. */
  run: EnrichedRun;
  thread: Thread;
  agentName: string;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const mayLaunch = usePermissions().can("agents:run");
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const row = thread.turns[thread.turns.length - 1]!.message;
  const own = row.id === run.id;
  const query = useRun(own || !mayLaunch ? undefined : row.id);
  const read = own ? run : query.isPlaceholderData ? undefined : query.data;
  // Until the last run is read, the one read before it says whether there is a box.
  const [held, setHeld] = useState(run);
  if (read && read !== held) setHeld(read);
  const last = read ?? held;
  // A list's row does not say it: a guess off the row holds the box's place, and lets nothing be sent.
  const likely =
    mayLaunch &&
    isTalkedTo(last) &&
    last.userId === viewerId &&
    !last.root_run_id &&
    !last.origin_chat_session_id &&
    !last.message_session_id;

  const pending = pendingQuestion(last, viewerId);
  const [message, setMessage, clearMessage] = useMessageDraft();
  const { send, error, ...launcher } = useSendMessage(last, last.message_field ?? "", {
    onSent: () => clearMessage(last.id),
  });

  if (!(last.can_message ?? likely)) return null;
  const takes = isAtRest(last) || pending === "answer";
  const hidden = thread.end < thread.turns.length;
  const unseen = hidden && !!read && pending === "answer";
  const ready = !!read?.can_message && thread.known && takes && !unseen;
  const empty = !message.trim();
  const submit = () => {
    if (!empty && ready && !launcher.isPending) send(message.trim());
  };
  const note = thread.failure
    ? t("run.thread.exchangeError")
    : read && (!isTerminalRunStatus(read.status) || (thread.known && read.answered))
      ? t("run.message.wait")
      : unseen
        ? t("run.message.asks", { number: row.runNumber })
        : thread.moved
          ? t("run.message.moved")
          : hidden
            ? t("run.message.after", { number: row.runNumber })
            : last.version_ref === VERSION_DRAFT
              ? t("run.question.draft")
              : null;
  return (
    <div className={cn("mx-auto px-4 pb-4", THREAD_WIDTH_CLASS)}>
      {/* Drawn in the thread, that run says it itself. */}
      {hidden && !read && query.error && (
        <RunsReadError
          message={t("run.thread.partError")}
          error={query.error}
          retry={() => void query.refetch()}
        />
      )}
      <form
        data-testid="exchange-message"
        className="border-border bg-card focus-within:ring-ring flex flex-col gap-2 rounded-lg border p-2 focus-within:ring-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Textarea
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
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey) return;
            // The key that confirms an IME composition is the IME's (Safari: 229).
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!thread.moved) submit();
          }}
        />
        {/* As tall as its button, whatever the note says; one that names its run may go under it. */}
        <div
          className={cn("flex items-center justify-end gap-2 pl-2", thread.moved && "flex-wrap")}
        >
          <p
            className={cn(
              "text-muted-foreground mr-auto line-clamp-2 min-w-0 text-xs",
              thread.moved && "grow basis-60",
            )}
          >
            {note}
          </p>
          <PendingButton
            type="submit"
            size="sm"
            className="shrink-0 max-sm:h-10"
            pending={launcher.isPending}
            disabled={empty || !ready}
          >
            {thread.moved
              ? t("run.message.sendAfter", { number: row.runNumber })
              : t("chat:composer.send")}
          </PendingButton>
        </div>
        <FieldError className="px-2">
          {error && !launcher.isPending && !launcher.refusal ? errorMessage(error) : null}
        </FieldError>
      </form>
      {/* Outside the form: what its own forms submit would send the message. */}
      {last.packageId && <RunLaunchRecovery launcher={launcher} packageId={last.packageId} />}
    </div>
  );
}
