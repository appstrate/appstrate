// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * Thin RJSF wrapper integrated with the Appstrate dark theme. Ships in
 * `@appstrate/ui/schema-form` so every Appstrate surface renders AFPS
 * input/config/output schemas identically.
 *
 *   <SchemaForm
 *     wrapper={manifest.input}
 *     formData={…}
 *     onChange={…}
 *     onSubmit={…}
 *     files={files}
 *   >
 *     {/* host-owned controls submit through the forwarded ref *\/}
 *   </SchemaForm>
 *
 * The AFPS `SchemaWrapper` (schema + file_constraints + ui_hints + property_order)
 * is mapped to RJSF's `schema` + `uiSchema` by `@appstrate/core/form`. JSON
 * Schema 2020-12 is used via `customizeValidator({ AjvClass: Ajv2020 })`.
 */

import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef } from "react";
import type { FormProps as RjsfFormProps } from "@rjsf/core";
import RjsfForm from "@rjsf/core";
import { mapAfpsToRjsf, type SchemaWrapper } from "@appstrate/core/form";
import { schemaFormValidator } from "./validator.ts";
import {
  BaseInputTemplate,
  FieldTemplate,
  TitleFieldTemplate,
  DescriptionFieldTemplate,
  ArrayFieldTemplate,
  ArrayFieldItemTemplate,
  ObjectFieldTemplate,
  MultiSchemaFieldTemplate,
} from "./templates.tsx";
import {
  FileWidget,
  TextareaWidget,
  CheckboxWidget,
  SelectWidget,
  MultiSelectWidget,
} from "./widgets.tsx";
import { FileHostContext, type FileHost, type SchemaFormLabels } from "./context.ts";

export type { SchemaWrapper } from "@appstrate/core/form";
export type { FileHost, SchemaFormLabels } from "./context.ts";

const widgets = {
  file: FileWidget,
  TextareaWidget,
  CheckboxWidget,
  SelectWidget,
  multiselect: MultiSelectWidget,
};

const templates = {
  BaseInputTemplate,
  FieldTemplate,
  TitleFieldTemplate,
  DescriptionFieldTemplate,
  ArrayFieldTemplate,
  ArrayFieldItemTemplate,
  ObjectFieldTemplate,
  MultiSchemaFieldTemplate,
};

export interface SchemaFormProps extends Omit<
  RjsfFormProps,
  "schema" | "uiSchema" | "validator" | "widgets" | "templates" | "children" | "formContext"
> {
  wrapper: SchemaWrapper;
  /** Extra uiSchema merged on top of the AFPS-derived one. */
  uiSchema?: Record<string, unknown>;
  /** What its file fields have of this page: uploads, the files it knows, its words. */
  files: FileHost;
  /** Translated strings for the form's chrome and validation messages. Defaults are English. */
  labels?: SchemaFormLabels;
  /** The first control that takes a value has the focus when the form arrives. */
  autoFocus?: boolean;
}

/** Neither the button that takes a file away, nor the zone of a field that takes none. */
const CONTROL =
  'input:not([readonly]), textarea:not([readonly]), button:not([data-remove-file], [aria-disabled="true"])';

/**
 * The submit button never renders: `ui:submitButtonOptions.norender` is set
 * unconditionally. Every caller drives submission from its own chrome via the
 * forwarded ref, so RJSF's built-in button would only ever be a duplicate.
 */
export const SchemaForm = forwardRef<RjsfForm, SchemaFormProps>(function SchemaForm(
  { wrapper, uiSchema: extraUi, files, labels, autoFocus, ...rest },
  ref,
) {
  const mapped = mapAfpsToRjsf(wrapper);
  const uiSchema: Record<string, unknown> = {
    ...mapped.uiSchema,
    ...(extraUi ?? {}),
    "ui:submitButtonOptions": { norender: true },
  };
  const form = useRef<RjsfForm>(null);
  useImperativeHandle(ref, () => form.current!);
  // As it is laid out, like the attribute: a dialog that opens on it leaves the focus there.
  useLayoutEffect(() => {
    if (autoFocus) form.current?.formElement.current?.querySelector(CONTROL)?.focus();
  }, [autoFocus]);

  const validationError = labels?.validationError;
  const transformErrors = useMemo<RjsfFormProps["transformErrors"]>(
    () =>
      validationError &&
      ((errors) =>
        errors.map((error) => {
          const message = error.name && validationError(error.name, error.params ?? {});
          return message ? { ...error, message } : error;
        })),
    [validationError],
  );

  return (
    <FileHostContext value={files}>
      <RjsfForm
        ref={form}
        schema={mapped.schema as unknown as Record<string, unknown>}
        uiSchema={uiSchema}
        validator={schemaFormValidator}
        widgets={widgets}
        templates={templates}
        formContext={{ labels }}
        // Each message already renders under its field; the top list repeats them in English.
        showErrorList={false}
        transformErrors={transformErrors}
        {...rest}
      />
    </FileHostContext>
  );
});
