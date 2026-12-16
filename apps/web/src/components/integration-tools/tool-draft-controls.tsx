// SPDX-License-Identifier: Apache-2.0

/**
 * What the draft's writer edits on the « Outils » tab: a tool's required scopes (one modal per
 * tool, or a tool added by name), saved and published with the draft.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { FormItem } from "@/components/app-ui/form-item";
import { RequiredScopesField } from "../integration-editor/required-scopes-field";
import { type ToolPolicyState } from "../integration-editor/utils";

/** A tool's required scopes, or a new tool's name and scopes; applied to the draft. */
export function ToolPolicyForm({
  authKeys,
  initial,
  isNew,
  takenNames,
  onApply,
}: {
  authKeys: string[];
  initial: ToolPolicyState;
  isNew: boolean;
  takenNames: string[];
  onApply: (policy: ToolPolicyState) => void;
}) {
  const { t } = useTranslation("agents");
  const [policy, setPolicy] = useState(initial);
  const name = policy.name.trim();
  const nameError = !isNew
    ? null
    : !name
      ? t("integrationEditor.toolsPolicy.nameRequired")
      : takenNames.includes(name)
        ? t("integrationEditor.toolsPolicy.nameTaken")
        : null;
  return (
    <div className="flex flex-col gap-5">
      {isNew && (
        <FormItem
          id="tool-policy-name"
          label={t("integrationEditor.toolsPolicy.toolName")}
          error={policy.name ? nameError : undefined}
        >
          <Input
            value={policy.name}
            onChange={(event) => setPolicy((prev) => ({ ...prev, name: event.target.value }))}
            placeholder="list_issues"
            className="font-mono"
          />
        </FormItem>
      )}
      <RequiredScopesField
        authKeys={authKeys}
        value={policy.requiredScopes}
        onChange={(requiredScopes) => setPolicy((prev) => ({ ...prev, requiredScopes }))}
      />
      <div className="flex justify-end">
        <Button
          type="button"
          disabled={nameError !== null}
          onClick={() => onApply({ ...policy, name })}
        >
          {t("editor.apply")}
        </Button>
      </div>
    </div>
  );
}
