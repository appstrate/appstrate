// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { SchemaWrapper } from "@appstrate/core/form";
import { LazySchemaForm as SchemaForm } from "../lazy-schema-form";
import type { useSchemaFormLabels } from "../../hooks/use-schema-form-labels";
import type { useUploadClient } from "../../hooks/use-upload";
import { settingFieldWrapper } from "../../lib/agent-input";

/**
 * One input as a settings row: its field, then a `hint` (left, text) and a `control` (right, acts).
 * `placeholder` is what the field shows while empty (the value it takes from the level above).
 */
export function InputFieldRow({
  fieldKey,
  wrapper,
  value,
  placeholder,
  disabled,
  labels,
  upload,
  onValueChange,
  hint,
  control,
}: {
  fieldKey: string;
  wrapper: SchemaWrapper;
  value: unknown;
  placeholder?: string;
  disabled?: boolean;
  labels: ReturnType<typeof useSchemaFormLabels>;
  upload: ReturnType<typeof useUploadClient>;
  onValueChange: (next: unknown) => void;
  hint?: ReactNode;
  control?: ReactNode;
}) {
  const fieldWrapper = settingFieldWrapper(wrapper, fieldKey, placeholder);
  if (!fieldWrapper) return null;

  return (
    <div className="flex flex-col gap-1.5" data-testid={`input-setting-${fieldKey}`}>
      <SchemaForm
        wrapper={fieldWrapper}
        formData={value === undefined ? {} : { [fieldKey]: value }}
        // Author defaults stay on their own layer; mounting or resetting never stages them.
        experimental_defaultFormStateBehavior={{
          emptyObjectFields: "skipDefaults",
          constAsDefaults: "never",
          arrayMinItems: { populate: "never" },
        }}
        upload={upload}
        labels={labels}
        disabled={disabled}
        onChange={(e) => onValueChange((e.formData as Record<string, unknown>)[fieldKey])}
      />
      <div className="flex items-center justify-between gap-3">
        {hint ? (
          <p className="text-muted-foreground inline-flex items-center gap-1.5 text-xs">{hint}</p>
        ) : (
          <span />
        )}
        {control}
      </div>
    </div>
  );
}
