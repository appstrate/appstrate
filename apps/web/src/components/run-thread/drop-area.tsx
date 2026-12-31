// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { ComposerDropArea } from "@appstrate/ui/composer/drop-area";
import { useThreadDrafts } from "./thread-drafts";

/**
 * A whole conversation, whose dropped files go to the box somewhere in it. That box says where, at
 * each character: nothing else in it is drawn again for that.
 */
export function ConversationDropArea({
  className,
  children,
}: {
  className: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const attach = useStore(useThreadDrafts(), (held) => held.attach);
  return (
    <ComposerDropArea attach={attach} label={t("composer.dropHere")} className={className}>
      {children}
    </ComposerDropArea>
  );
}
