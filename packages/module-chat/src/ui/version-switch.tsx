// SPDX-License-Identifier: Apache-2.0

/**
 * « 1 / 2 » under a message that has several versions: the one before, the one after. The thread
 * then shows that version and what followed it, the message staying where it was on screen and the
 * focus on the button that was pressed.
 */

import * as React from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { useConversationPath } from "./conversation-path.ts";
import { NOTE_TEXT_CLASS } from "./phone-text.ts";
import { useChatHost } from "./runtime-context.ts";
import { ANCHOR, offsetIn, PlaceContext, type Direction } from "./version-place.ts";

export function VersionSwitch({ turnId }: { turnId: string }) {
  const { t } = useChatHost();
  const { versions, locked, switchingTo, failedSwitch, show } = useConversationPath();
  const { keep } = React.useContext(PlaceContext);
  const ids = versions.find(({ turn_ids }) => turn_ids.includes(turnId))?.turn_ids;
  if (!ids) return null;
  const at = ids.indexOf(turnId);
  const step = (direction: Direction, to: string | undefined) => (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="desktop-pointer:size-7 size-11"
      data-version={direction}
      aria-label={t(direction === "previous" ? "version.previous" : "version.next")}
      // On its way, the button keeps the focus it was pressed with.
      disabled={to === undefined || (locked && switchingTo === null)}
      aria-disabled={switchingTo !== null || undefined}
      onClick={(event) => {
        const message = event.currentTarget.closest(ANCHOR);
        const viewport = message?.closest("[data-thread-viewport]");
        if (to === undefined || locked || !message || !viewport) return;
        keep({ turnId: to, offset: offsetIn(viewport, message), direction });
        show(to);
      }}
    >
      {direction === "previous" ? <ChevronLeftIcon /> : <ChevronRightIcon />}
    </Button>
  );
  return (
    <div className="flex flex-col items-end">
      <div
        role="group"
        aria-label={t("version.position", { at: at + 1, total: ids.length })}
        data-testid="version-switch"
        className="text-muted-foreground flex shrink-0 items-center text-xs"
      >
        {step("previous", ids[at - 1])}
        <span className="tabular-nums" aria-hidden>{`${at + 1} / ${ids.length}`}</span>
        {step("next", ids[at + 1])}
      </div>
      {failedSwitch !== null && ids.includes(failedSwitch) && (
        <p role="alert" className={`text-destructive ${NOTE_TEXT_CLASS}`}>
          {t("version.failed")}
        </p>
      )}
    </div>
  );
}
