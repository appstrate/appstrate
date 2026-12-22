// SPDX-License-Identifier: Apache-2.0

/** The agent's limit on an integration's `api_call`: one for the integration, whatever its rows. */

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { API_METHODS, type ApiAccess } from "@appstrate/core/api-access";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Input } from "@appstrate/ui/components/input";
import { RadioGroup, RadioGroupItem } from "@appstrate/ui/components/radio-group";
import { RowsEditor } from "../rows-editor";
import {
  apiAccessProblem,
  fromApiAccessForm,
  toApiAccessForm,
  type ApiAccessForm,
  type ApiAccessMode,
} from "../../lib/api-access";
import { toggleValue } from "../../lib/toggle-value";

const MODES: ApiAccessMode[] = ["full", "readOnly", "custom"];

export function ApiAccessField({
  value,
  onChange,
}: {
  value: ApiAccess | undefined;
  onChange: (next: ApiAccess | undefined) => void;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  // Held here: « Custom » with everything allowed sets no limit, and must stay « Custom » on screen.
  const [form, setForm] = useState(() => toApiAccessForm(value));
  const update = (next: ApiAccessForm) => {
    setForm(next);
    onChange(fromApiAccessForm(next));
  };
  const problem = apiAccessProblem(value);
  const errorId = problem ? `${id}-error` : undefined;

  return (
    <div className="flex flex-col gap-2" data-testid="api-access">
      <span id={`${id}-label`} className="text-xs font-semibold">
        {t("agentEditor.integrations.apiAccess.label")}
      </span>
      <RadioGroup
        aria-labelledby={`${id}-label`}
        aria-describedby={errorId}
        value={form.mode}
        onValueChange={(mode) => {
          // Starts from what is shown now, not from what an earlier visit left behind.
          update({ ...toApiAccessForm(value), mode: mode as ApiAccessMode });
        }}
      >
        {MODES.map((mode) => (
          <div key={mode} className="flex items-start gap-2">
            <RadioGroupItem
              value={mode}
              id={`${id}-${mode}`}
              className="mt-0.5 shrink-0"
              aria-describedby={mode === "readOnly" ? `${id}-readOnly-hint` : undefined}
              data-testid={`api-access-${mode}`}
            />
            <div className="flex flex-col">
              <label htmlFor={`${id}-${mode}`} className="cursor-pointer text-xs font-medium">
                {t(`agentEditor.integrations.apiAccess.${mode}`)}
              </label>
              {mode === "readOnly" && (
                <span id={`${id}-readOnly-hint`} className="text-muted-foreground text-[11px]">
                  {t("agentEditor.integrations.apiAccess.readOnlyHint")}
                </span>
              )}
            </div>
          </div>
        ))}
      </RadioGroup>
      {form.mode === "custom" && (
        <div className="flex flex-col gap-3 pl-6">
          <fieldset aria-describedby={errorId} className="flex flex-wrap gap-x-3 gap-y-1.5">
            <legend className="mb-1 text-xs font-medium">
              {t("agentEditor.integrations.apiAccess.methods")}
            </legend>
            {API_METHODS.map((method) => (
              <label key={method} className="flex cursor-pointer items-center gap-1.5 text-xs">
                <Checkbox
                  checked={form.methods.includes(method)}
                  onCheckedChange={() =>
                    update({
                      ...form,
                      methods: toggleValue(form.methods, method) as ApiAccessForm["methods"],
                    })
                  }
                />
                <span className="font-mono">{method}</span>
              </label>
            ))}
          </fieldset>
          {/* Matches the legend above: a bare `label` is larger and muted (styles.css). */}
          <div className="[&_label]:text-foreground [&_label]:text-xs">
            <RowsEditor
              label={t("agentEditor.integrations.apiAccess.uris")}
              hint={t("agentEditor.integrations.apiAccess.urisHint")}
              rows={form.uris}
              onChange={(uris) => update({ ...form, uris })}
              newRow=""
              addLabel={t("agentEditor.integrations.apiAccess.addUri")}
              renderRow={(uri, set, index) => (
                <Input
                  className="h-8 font-mono text-xs"
                  value={uri}
                  onChange={(e) => set(e.target.value)}
                  placeholder="https://api.example.com/v1/**"
                  aria-label={t("agentEditor.integrations.apiAccess.uri", { number: index + 1 })}
                  aria-invalid={problem?.kind === "invalidUrl" && problem.url === uri.trim()}
                  aria-describedby={errorId}
                />
              )}
            />
          </div>
        </div>
      )}
      {problem && (
        <p id={errorId} role="alert" className="text-destructive text-[11px]">
          {t(`agentEditor.integrations.apiAccess.error.${problem.kind}`, { ...problem })}
        </p>
      )}
    </div>
  );
}
