// SPDX-License-Identifier: Apache-2.0

/**
 * What the person can do with what they said, beside it: change it, say it again as it was, and see
 * its other versions. A message is changed in `message-edit.tsx`, an answer on its question's card.
 */

import * as React from "react";
import { PencilIcon, RotateCcwIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import { useConversationPath } from "./conversation-path.ts";
import { IconButton } from "./icon-button.tsx";
import { MessageVersions } from "./message-versions.tsx";
import { NOTE_TEXT_CLASS } from "./phone-text.ts";
import { useChatHost } from "./runtime-context.ts";
import { useFocusWhenDrawn } from "./use-focus-when-drawn.ts";

/** Said before a gesture that goes back, when something was done since: nothing undoes it. */
export function DoneStaysNote({ turnId }: { turnId: string }) {
  const { t } = useChatHost();
  const { didSince } = useConversationPath();
  if (!didSince(turnId)) return null;
  return (
    <p className={cn("text-muted-foreground", NOTE_TEXT_CLASS)} data-testid="done-stays">
      {t("version.doneStays")}
    </p>
  );
}

export function OwnMessageActions({
  turnId,
  final = false,
  editLabel,
  editRef,
  onEdit,
  copy,
  className,
  rowClassName,
}: {
  turnId: string;
  /** What was said can change no more: its versions alone are offered. */
  final?: boolean;
  editLabel: string;
  editRef: React.Ref<HTMLButtonElement>;
  onEdit: () => void;
  copy?: React.ReactNode;
  className: string;
  rowClassName?: string;
}) {
  const { t } = useChatHost();
  const { locked, didSince, tryAgain } = useConversationPath();
  const offered = !locked && !final;
  const [confirming, setConfirming] = React.useState(false);
  const confirm = useFocusWhenDrawn<HTMLButtonElement>();
  const again = useFocusWhenDrawn<HTMLButtonElement>();
  return (
    <>
      <div className={cn("flex max-w-full items-center justify-end", rowClassName)}>
        <div className={className}>
          {copy}
          {offered && (
            <>
              <IconButton ref={editRef} label={editLabel} onClick={onEdit}>
                <PencilIcon />
              </IconButton>
              <IconButton
                ref={again.attach}
                label={t("version.tryAgain")}
                aria-expanded={confirming}
                onClick={() => {
                  if (!didSince(turnId)) return tryAgain(turnId);
                  confirm.ask();
                  setConfirming(true);
                }}
              >
                <RotateCcwIcon />
              </IconButton>
            </>
          )}
        </div>
        <MessageVersions turnId={turnId} />
      </div>
      {confirming && offered && (
        <div
          role="group"
          aria-label={t("version.tryAgain")}
          className="mt-1 flex w-full flex-wrap items-center justify-end gap-2"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            setConfirming(false);
            again.ask();
          }}
        >
          <DoneStaysNote turnId={turnId} />
          <Button
            ref={confirm.attach}
            type="button"
            size="sm"
            className="max-sm:h-10"
            onClick={() => {
              setConfirming(false);
              tryAgain(turnId);
            }}
          >
            {t("version.tryAgainConfirm")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-sm:h-10"
            onClick={() => {
              setConfirming(false);
              again.ask();
            }}
          >
            {t("common:btn.cancel")}
          </Button>
        </div>
      )}
    </>
  );
}
