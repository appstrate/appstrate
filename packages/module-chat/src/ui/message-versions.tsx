// SPDX-License-Identifier: Apache-2.0

/** The versions of what the person said, under it: {@link VersionSwitch} on the conversation's path. */

import * as React from "react";
import { VersionSwitch } from "@appstrate/ui/transcript/version-switch";
import { useConversationPath } from "./conversation-path.ts";
import { NOTE_TEXT_CLASS } from "./phone-text.ts";
import { useChatHost } from "./runtime-context.ts";
import { ANCHOR, offsetIn, PlaceContext } from "./version-place.ts";

export function MessageVersions({ turnId }: { turnId: string }) {
  const { t } = useChatHost();
  const { versions, locked, switchingTo, failedSwitch, show } = useConversationPath();
  const { keep } = React.useContext(PlaceContext);
  const ids = versions.find(({ turn_ids }) => turn_ids.includes(turnId))?.turn_ids;
  if (!ids) return null;
  return (
    <div className="flex flex-col items-end">
      <VersionSwitch
        ids={ids}
        shown={turnId}
        labels={{
          previous: t("version.previous"),
          next: t("version.next"),
          position: (at, total) => t("version.position", { at, total }),
        }}
        disabled={locked && switchingTo === null}
        busy={switchingTo !== null}
        onShow={(to, step, button) => {
          const message = button.closest(ANCHOR);
          const viewport = message?.closest("[data-thread-viewport]");
          if (!message || !viewport) return;
          keep({ turnId: to, offset: offsetIn(viewport, message), step });
          show(to);
        }}
      />
      {failedSwitch !== null && ids.includes(failedSwitch) && (
        <p role="alert" className={`text-destructive ${NOTE_TEXT_CLASS}`}>
          {t("version.failed")}
        </p>
      )}
    </div>
  );
}
