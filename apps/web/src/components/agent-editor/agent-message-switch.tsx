// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { readAgentMessage, type AgentMessageDeclaration } from "@appstrate/core/agent-message";
import { Label } from "@appstrate/ui/components/label";
import { Switch } from "@appstrate/ui/components/switch";
import { agentMessagePatch } from "../../lib/agent-meta-patch";
import { CheckboxField } from "../app-ui/checkbox-field";
import { SettingRow } from "../settings/setting-row";

/** Whether the agent takes a message, and what it may be. The manifest's `_meta` is the only state. */
export function AgentMessageSwitch({
  manifest,
  onChange,
}: {
  manifest: Record<string, unknown>;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation("agents");
  const id = useId();
  const message = readAgentMessage(manifest);
  const declare = (next: AgentMessageDeclaration | null) =>
    onChange(agentMessagePatch(manifest, next));
  return (
    <div className="flex flex-col gap-3">
      <SettingRow
        variant="toggle"
        label={
          <Label htmlFor={id} className="cursor-pointer">
            {t("editor.message")}
          </Label>
        }
        description={t("editor.messageDesc")}
        className="pb-0"
      >
        <Switch
          id={id}
          checked={message !== null}
          onCheckedChange={(on) => declare(on ? { required: false, attachments: false } : null)}
        />
      </SettingRow>
      {message && (
        <div className="flex flex-col gap-3 pl-6">
          <CheckboxField
            id={`${id}-required`}
            label={t("editor.messageRequired")}
            description={t("editor.messageRequiredDesc")}
            checked={message.required}
            onCheckedChange={(required) => declare({ ...message, required })}
          />
          <CheckboxField
            id={`${id}-attachments`}
            label={t("editor.messageAttachments")}
            description={t("editor.messageAttachmentsDesc")}
            checked={message.attachments}
            onCheckedChange={(attachments) => declare({ ...message, attachments })}
          />
        </div>
      )}
    </div>
  );
}
