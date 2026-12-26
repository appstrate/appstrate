// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { readAgentInteractionMode } from "@appstrate/core/validation";
import { agentInteractionPatch } from "../../lib/agent-meta-patch";
import { CheckboxField } from "../app-ui/checkbox-field";

/** The Conversation mark, read from and written to the manifest's `_meta`. */
export function AgentInteractionField({
  manifest,
  onChange,
}: {
  manifest: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <CheckboxField
      id="meta-conversation"
      label={t("editor.conversation")}
      description={t("editor.conversationDesc")}
      checked={readAgentInteractionMode(manifest) === "conversation"}
      onCheckedChange={(checked) =>
        onChange(agentInteractionPatch(manifest, checked ? "conversation" : null))
      }
    />
  );
}
