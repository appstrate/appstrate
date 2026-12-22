// SPDX-License-Identifier: Apache-2.0

import { MessageSquareIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ArtifactAction } from "@appstrate/ui/components/artifact";

/** "See in the thread", in a page's band. */
export function ShowInThreadAction({ onShowInThread }: { onShowInThread: () => void }) {
  const { t } = useTranslation("chat");
  return (
    <ArtifactAction
      icon={MessageSquareIcon}
      label={t("context.showInThread")}
      onClick={onShowInThread}
    />
  );
}

/** What that action says once it found no line in the thread, first in the page's body. */
export function NotInThreadNote({ label }: { label: string }) {
  return (
    <p role="status" className="text-muted-foreground px-4 pt-3 text-xs">
      {label}
    </p>
  );
}
