// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useRenameConversation } from "../hooks/use-mutations";
import { scopeHeader } from "../lib/scoping-headers";
import { RenameModal } from "./rename-modal";

/** The rename of a conversation with an agent, by its person. `name`: what it goes by without a title. */
export function RenameConversationModal({
  id,
  spaceId,
  title,
  name,
  open,
  onClose,
}: {
  id: string;
  spaceId: string | null;
  title: string | null;
  name: string;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation("agents");
  const rename = useRenameConversation();
  return (
    <RenameModal
      open={open}
      onClose={onClose}
      title={t("conversation.rename")}
      value={title ?? ""}
      placeholder={name}
      maxLength={200}
      onSave={async (next) => {
        await rename.mutateAsync({
          params: { path: { id }, header: scopeHeader({ spaceId }) },
          body: { title: next },
        });
      }}
    />
  );
}
