// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Link2 } from "lucide-react";
import { toast } from "sonner";
import { useCopyToClipboard } from "@appstrate/ui/use-copy-to-clipboard";
import type { MenuAction } from "../lib/menu-action";
import type { NotificationRow } from "../lib/notification-row";

/** « Copier le lien » of what a notification is about, hidden where only its recipient could use it. */
export function useCopyNotificationLink(): (row: Pick<NotificationRow, "link">) => MenuAction {
  const { t } = useTranslation("common");
  const { copy } = useCopyToClipboard();
  return ({ link }) => ({
    id: "copy-link",
    label: t("btn.copyLink"),
    icon: Link2,
    hidden: link === null,
    onSelect: () =>
      // Nothing on screen shows the clipboard changed; a refused copy says so itself.
      void copy(`${window.location.origin}${link}`).then((copied) => {
        if (copied) toast.success(t("notifications.linkCopied"));
      }),
  });
}
