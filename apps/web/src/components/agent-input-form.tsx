// SPDX-License-Identifier: Apache-2.0

import { useCallback, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useTranslation } from "react-i18next";
import type RjsfForm from "@rjsf/core";
import { Lock } from "lucide-react";
import { isMultipleFileField, type SchemaWrapper } from "@appstrate/core/form";
import type { SchemaFormProps, UploadFn } from "@appstrate/ui/schema-form";
import { AdvancedSection } from "./advanced-section";
import { LazySchemaForm as SchemaForm } from "./lazy-schema-form";
import { useSchemaFormLabels } from "../hooks/use-schema-form-labels";
import { useUploadClient } from "../hooks/use-upload";
import {
  partitionInputFields,
  resolvedInputDefaults,
  type AgentInputSettings,
} from "@appstrate/core/input-resolution";
import { fieldTitle, formatInputValue, hasInputFields, subsetWrapper } from "../lib/agent-input";

/** For a caller whose own `<form>` submits the values: it asks first whether they are valid. */
export interface AgentInputFormHandle {
  /** Validates every rendered field, shows the errors, unfolds Avancé when one is there, and focuses the first. */
  validate: () => boolean;
}

export interface AgentInputFormProps extends Pick<
  InputFieldsProps,
  "onChange" | "fileNames" | "onUploads" | "disabled"
> {
  /** The agent's single parameter schema (AFPS wrapper). */
  wrapper: SchemaWrapper | undefined;
  /** Stored values + locks for this space — the platform layers. */
  settings: AgentInputSettings;
  /** Current caller-editable values (locked fields are never part of this). */
  value: Record<string, unknown>;
  /** The first control asked for takes the focus: the form loads after the dialog has placed its own. */
  autoFocus?: boolean;
  ref?: Ref<AgentInputFormHandle>;
}

/**
 * The launch-time input form, in the platform's three display states.
 *
 * | state | source | rendering |
 * |---|---|---|
 * | locked | `locked_fields` | read-only value, not submitted |
 * | pre-filled | author `default` or a stored value | folded into "Avancé", collapsed |
 * | prompted | nothing decides it yet | asked at the top level |
 *
 * A locked field is DISPLAYED, never hidden (the run will use that value), as a value
 * with a lock rather than a greyed-out input: "imposed" and "disabled" must not look alike.
 */
export function AgentInputForm({
  wrapper,
  settings,
  autoFocus,
  ref,
  ...fields
}: AgentInputFormProps) {
  const { t } = useTranslation(["agents"]);
  const promptedRef = useRef<RjsfForm>(null);
  const advancedRef = useRef<RjsfForm>(null);
  const root = useRef<HTMLDivElement>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const partition = useMemo(() => partitionInputFields(wrapper, settings), [wrapper, settings]);

  useImperativeHandle(ref, () => ({
    validate: () => {
      // The advanced fields are collapsed, so a validation error there would be
      // invisible: check them first and unfold on failure.
      const advancedValid = advancedRef.current?.validateForm() ?? true;
      if (!advancedValid) setAdvancedOpen(true);
      return (promptedRef.current?.validateForm() ?? true) && advancedValid;
    },
  }));

  if (!hasInputFields(wrapper)) return null;

  const drawn = {
    ...fields,
    wrapper,
    focusOnFirstError: ({ property = "" }: { property?: string }) => {
      const id = ["root", ...property.split(".").filter(Boolean)].join("_");
      root.current?.querySelector<HTMLElement>(`[id="${id}"]`)?.focus();
    },
  };

  return (
    <div ref={root} className="flex flex-col gap-3" data-testid="agent-input-form">
      <LockedFields wrapper={wrapper} settings={settings} />

      {partition.prompted.length > 0 && (
        <div data-testid="prompted-input-fields">
          <InputFields
            {...drawn}
            ref={promptedRef}
            autoFocus={autoFocus}
            keys={partition.prompted}
          />
        </div>
      )}

      {partition.prefilled.length > 0 && (
        <AdvancedSection
          title={t("input.advancedTitle")}
          open={advancedOpen}
          onOpenChange={setAdvancedOpen}
          triggerTestId="advanced-input-toggle"
          contentTestId="advanced-input-fields"
          contentClassName="flex flex-col gap-2"
        >
          <p className="text-muted-foreground text-xs">{t("input.advancedHint")}</p>
          <InputFields {...drawn} ref={advancedRef} keys={partition.prefilled} />
        </AdvancedSection>
      )}
    </div>
  );
}

/** The fields the space decides, with the value a run will use; nothing when it locks none. */
export function LockedFields({
  wrapper,
  settings,
}: Pick<AgentInputFormProps, "wrapper" | "settings">) {
  const { t } = useTranslation(["agents"]);
  const { locked } = useMemo(() => partitionInputFields(wrapper, settings), [wrapper, settings]);
  const values = useMemo(() => resolvedInputDefaults(wrapper, settings), [wrapper, settings]);
  if (locked.length === 0) return null;
  return (
    <div
      className="border-border bg-muted/40 flex flex-col gap-2 rounded-lg border p-3"
      data-testid="locked-input-fields"
    >
      <div className="text-foreground flex items-center gap-1.5 text-xs font-medium">
        <Lock className="size-3.5" aria-hidden />
        {t("input.lockedTitle")}
      </div>
      <p className="text-muted-foreground text-xs">{t("input.lockedHint")}</p>
      <dl className="flex flex-col gap-1.5">
        {locked.map((key) => (
          <div
            key={key}
            className="flex items-baseline justify-between gap-3"
            data-testid={`locked-input-${key}`}
          >
            <dt className="text-muted-foreground text-xs">
              {fieldTitle(wrapper, key)}
              <span className="sr-only"> — {t("input.lockedBadge")}</span>
            </dt>
            <dd className="text-foreground truncate font-mono text-xs">
              {formatInputValue(values[key])}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export interface InputFieldsProps extends Omit<
  SchemaFormProps,
  "wrapper" | "formData" | "upload" | "labels" | "tagName" | "onChange"
> {
  wrapper: SchemaWrapper | undefined;
  /** The fields of `wrapper` it draws. */
  keys: string[];
  /** The values, those of the fields drawn elsewhere included. */
  value: Record<string, unknown>;
  /** `byPerson` is false for what the form fills in by itself (a `const`, a nested default). */
  onChange: (next: Record<string, unknown>, byPerson: boolean) => void;
  /** One more upload is on its way (1), or no longer (-1): its field holds no file until it lands. */
  onUploads?: (by: 1 | -1) => void;
  ref?: Ref<RjsfForm>;
}

/** Some fields of an agent's input, to fill in, inside a caller's own `<form>`. */
export function InputFields({
  wrapper,
  keys,
  value,
  onChange,
  onUploads,
  ...form
}: InputFieldsProps) {
  const labels = useSchemaFormLabels();
  const stage = useUploadClient();
  const upload = useCallback<UploadFn>(
    async (file, signal) => {
      onUploads?.(1);
      try {
        return await stage(file, signal);
      } finally {
        onUploads?.(-1);
      }
    },
    [stage, onUploads],
  );
  const drawn = useMemo(() => subsetWrapper(wrapper, keys), [wrapper, keys]);
  if (!drawn) return null;
  // The form writes an empty list where none was given, which `required` takes for a value.
  const needsFiles: SchemaFormProps["customValidate"] = (data, errors) => {
    for (const key of drawn.schema.required ?? []) {
      if (isMultipleFileField(drawn.schema.properties[key]!) && data?.[key]?.length === 0)
        errors[key]?.addError(labels.validationError("required", {})!);
    }
    return errors;
  };
  return (
    <SchemaForm
      {...form}
      wrapper={drawn}
      formData={pick(value, keys)}
      upload={upload}
      labels={labels}
      customValidate={needsFiles}
      experimental_defaultFormStateBehavior={{
        // Padded up to its `minItems`, a list of files is refused on items it does not draw.
        arrayMinItems: { computeSkipPopulate: (_, schema) => isMultipleFileField(schema) },
        ...form.experimental_defaultFormStateBehavior,
      }}
      tagName="div"
      // RJSF names a field, if only as `undefined`, for a person's change alone.
      onChange={(event, ...field) => {
        const next = { ...value };
        for (const key of keys) delete next[key];
        onChange({ ...next, ...(event.formData as Record<string, unknown>) }, field.length > 0);
      }}
    />
  );
}

function pick(values: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (values[key] !== undefined) out[key] = values[key];
  return out;
}
