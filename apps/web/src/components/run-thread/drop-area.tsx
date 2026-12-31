// SPDX-License-Identifier: Apache-2.0

import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ComposerDropArea } from "@appstrate/ui/composer/drop-area";
import type { Composer } from "@appstrate/ui/composer/use-composer";
import { DropAreaContext } from "./use-takes-drops";

/**
 * A whole conversation, whose dropped files go to the box somewhere in it. That box says where
 * (`useTakesDrops`), at each character: nothing else in it is drawn again for that.
 */
export function ConversationDropArea({
  className,
  children,
}: {
  className: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const [attach, setAttach] = useState<Composer["attach"]>(null);
  const offer = useCallback((next: Composer["attach"]) => setAttach(() => next), []);
  return (
    <DropAreaContext value={offer}>
      <ComposerDropArea attach={attach} label={t("composer.dropHere")} className={className}>
        {children}
      </ComposerDropArea>
    </DropAreaContext>
  );
}
