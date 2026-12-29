// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { useRenameConversation } from "../hooks/use-mutations";
import { scopeHeader } from "../lib/scoping-headers";
import { RenameModal } from "./rename-modal";
import { TableRowActions } from "./table-row-actions";

/** The « … » menu of a conversation's line: for its person alone, whom the API gives its id. */
export function ConversationRowActions({
  run: { conversation, spaceId },
  name,
}: {
  run: Pick<EnrichedRun, "conversation" | "spaceId">;
  /** What the line calls it. */
  name: string;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const [renaming, setRenaming] = useState(false);
  const rename = useRenameConversation();
  const id = conversation?.id;
  if (!id) return null;
  return (
    <>
      <TableRowActions
        menuLabel={t("conversation.moreActions", { name })}
        actions={[
          {
            id: "rename",
            label: t("common:btn.rename"),
            icon: Pencil,
            onSelect: () => setRenaming(true),
          },
        ]}
      />
      <RenameModal
        open={renaming}
        onClose={() => setRenaming(false)}
        title={t("conversation.rename")}
        value={conversation.title ?? ""}
        placeholder={name}
        maxLength={200}
        onSave={async (title) => {
          await rename.mutateAsync({
            params: { path: { id }, header: scopeHeader({ spaceId }) },
            body: { title },
          });
        }}
      />
    </>
  );
}
