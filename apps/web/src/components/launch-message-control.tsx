// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { AgentMessageDeclaration, LaunchMessage } from "@appstrate/core/agent-message";
import type { SchemaWrapper } from "@appstrate/core/form";
import { FieldError } from "@appstrate/ui/components/field";
import { Textarea } from "@appstrate/ui/components/textarea";
import { FormItem } from "@/components/app-ui/form-item";
import { InputFields, type InputFieldsProps } from "./agent-input-form";

const FILES = ["files"];

/**
 * What is said to an agent, over its parameters in a caller's own `<form>`: a text and, when the agent
 * takes any, files. Those of an agent that takes none stay with the caller, and are said not to leave.
 */
export function LaunchMessageControl({
  takes,
  agentName,
  value,
  onChange,
  error,
  autoFocus = true,
  ...uploads
}: {
  takes: AgentMessageDeclaration;
  agentName: string;
  value: LaunchMessage;
  onChange: (next: LaunchMessage) => void;
  /** Why a launch waits, besides a required message that is not there. */
  error?: string | false;
  autoFocus?: boolean;
} & Pick<InputFieldsProps, "fileNames" | "onUploads">) {
  const { t } = useTranslation(["agents", "common"]);
  const label = t("run.message.label", { agent: agentName });
  const attach = t("run.message.attach");
  const files = useMemo<SchemaWrapper>(() => {
    const file = {
      type: "string",
      format: "uri",
      contentMediaType: "application/octet-stream",
    } as const;
    const properties = { files: { type: "array", title: attach, items: file } } as const;
    return { schema: { type: "object", properties } };
  }, [attach]);
  const left = takes.attachments ? 0 : (value.files?.length ?? 0);
  return (
    <div className="flex flex-col gap-3">
      <FormItem
        id="launch-message"
        label={takes.required ? `${label} *` : label}
        hint={takes.required && t("common:apiError.message_required")}
        error={error}
      >
        <Textarea
          rows={4}
          autoFocus={autoFocus}
          value={value.text ?? ""}
          onChange={(event) => onChange({ ...value, text: event.target.value })}
        />
      </FormItem>
      {takes.attachments && (
        <InputFields
          {...uploads}
          idPrefix="launch-message"
          wrapper={files}
          keys={FILES}
          value={{ ...value }}
          onChange={(next) => onChange({ ...value, files: next.files as string[] | undefined })}
        />
      )}
      {left > 0 && <FieldError>{t("run.message.noFiles", { count: left })}</FieldError>}
    </div>
  );
}
