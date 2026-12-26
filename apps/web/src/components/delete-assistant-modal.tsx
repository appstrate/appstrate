// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useDeleteAssistant, type Assistant } from "../hooks/use-assistant";
import { ConfirmModal } from "./confirm-modal";

interface Props {
  assistant: Pick<Assistant, "id" | "spaceId"> | undefined;
  open: boolean;
  onClose: () => void;
}

/** What goes with the reader's assistant, said before it is deleted, from any page. */
export function DeleteAssistantModal({
  assistant,
  deletion,
  open,
  onClose,
}: Props & { deletion: ReturnType<typeof useDeleteAssistant> }) {
  const { t } = useTranslation(["chat", "common"]);
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      title={t("assistant.deleteTitle")}
      description={t("assistant.deleteConfirm")}
      confirmLabel={t("common:btn.delete")}
      isPending={deletion.isPending}
      onConfirm={() => assistant && deletion.mutate(assistant)}
    />
  );
}

/** For a page that reads nothing of the deletion itself. */
export function DeleteOwnAssistantModal(props: Props) {
  return <DeleteAssistantModal {...props} deletion={useDeleteAssistant()} />;
}
