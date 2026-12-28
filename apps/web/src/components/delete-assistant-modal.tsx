// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useDeleteAssistant, type Assistant } from "../hooks/use-assistant";
import { ConfirmModal } from "./confirm-modal";

/** What goes with the reader's assistant, said before it is deleted, from any page. */
export function DeleteAssistantModal({
  assistant,
  open,
  onClose,
}: {
  assistant: Pick<Assistant, "id" | "spaceId"> | undefined;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const deletion = useDeleteAssistant();
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      title={t("assistant.deleteTitle")}
      description={t("assistant.deleteConfirm")}
      confirmLabel={t("common:btn.delete")}
      isPending={deletion.isPending}
      onConfirm={() => assistant && deletion.mutate(assistant, { onSuccess: onClose })}
    />
  );
}
