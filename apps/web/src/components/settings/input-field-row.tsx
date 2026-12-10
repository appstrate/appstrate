// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { SchemaWrapper } from "@appstrate/core/form";
import { LazySchemaForm as SchemaForm } from "../lazy-schema-form";
import type { useSchemaFormLabels } from "../../hooks/use-schema-form-labels";
import type { useUploadClient } from "../../hooks/use-upload";
import { subsetWrapper } from "../../lib/agent-input";

/** One input as a settings row: its field, then a `hint` (left, text) and a `control` (right, acts). */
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
  /** Read in the empty field: the value it takes when left empty. */
  placeholder?: string;
  disabled?: boolean;
  labels: ReturnType<typeof useSchemaFormLabels>;
  upload: ReturnType<typeof useUploadClient>;
  onValueChange: (next: unknown) => void;
  hint?: ReactNode;
  control?: ReactNode;
}) {
  const subset = subsetWrapper(wrapper, [fieldKey]);
  if (!subset) return null;
  // `required` is dropped exactly as the server drops it: an empty value here
  // means "not decided — ask at launch", not "invalid".
  const fieldSchema = { ...subset.schema };
  delete fieldSchema.required;
  const fieldWrapper: SchemaWrapper = {
    ...subset,
    schema: fieldSchema,
    ...(placeholder === undefined
      ? {}
      : {
          ui_hints: {
            ...subset.ui_hints,
            [fieldKey]: { ...subset.ui_hints?.[fieldKey], placeholder },
          },
        }),
  };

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
          <div className="text-muted-foreground inline-flex flex-wrap items-center gap-1.5 text-xs">
            {hint}
          </div>
        ) : (
          <span />
        )}
        {control}
      </div>
    </div>
  );
}
