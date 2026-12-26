// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { readAgentMessageField } from "@appstrate/core/validation";
import { agentMessageFieldPatch } from "../../lib/agent-meta-patch";
import { FormItem } from "../app-ui/form-item";
import { OptionSelect } from "../app-ui/option-select";
import { manifestToSchemaFields } from "./utils";

const NONE = "__none";

/** Which input field holds what a person says to the agent, read from and written to the manifest's `_meta`. */
export function AgentMessageField({
  manifest,
  onChange,
}: {
  manifest: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation("agents");
  const fields = manifestToSchemaFields(manifest).input ?? [];
  return (
    <FormItem
      id="meta-message-field"
      label={t("editor.messageField")}
      hint={t(fields.length > 0 ? "editor.messageFieldDesc" : "editor.messageFieldNoInput")}
    >
      <OptionSelect
        value={readAgentMessageField(manifest) ?? NONE}
        onValueChange={(name) =>
          onChange(agentMessageFieldPatch(manifest, name === NONE ? null : name))
        }
        disabled={fields.length === 0}
        leading={[{ value: NONE, label: t("editor.messageFieldNone") }]}
        options={fields.map(({ key, prop }) => ({
          value: key,
          label: prop.title && prop.title !== key ? `${prop.title} (${key})` : key,
        }))}
      />
    </FormItem>
  );
}
