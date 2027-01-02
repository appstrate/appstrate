// SPDX-License-Identifier: Apache-2.0

/**
 * The boxes of a form, and the form drawn in them from its schema alone, with nothing filled in. It
 * stands until the code of the form arrives: nothing it imports may reach RJSF or AJV.
 */

import type { ComponentProps, ReactNode } from "react";
import { Plus } from "lucide-react";
import {
  getOrderedKeys,
  mapAfpsToRjsf,
  type FileFieldLimits,
  type JSONSchema7,
  type JSONSchemaObject,
  type RjsfUiSchema,
  type RjsfUiSchemaField,
} from "@appstrate/core/form";
import { Button } from "../components/button.tsx";
import { Checkbox } from "../components/checkbox.tsx";
import { Input } from "../components/input.tsx";
import { Label } from "../components/label.tsx";
import { Textarea } from "../components/textarea.tsx";
import { limitsText } from "../files/refusals.ts";
import type { SchemaFormProps } from "./index.tsx";

export const FORM_CLASS = "flex flex-col gap-6";
export const FORM_GROUP_CLASS = "flex flex-col gap-4";
export const FORM_LIST_CLASS = "space-y-3";
export const FORM_FIELD_CLASS = "flex flex-col gap-1.5";
export const FORM_FILE_ZONE_CLASS =
  "text-muted-foreground focus-visible:ring-ring flex flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 text-center text-sm font-normal transition-colors focus-visible:ring-2 focus-visible:outline-none";

/** A check box, with its label beside it. */
export function CheckLine({ children, ...box }: ComponentProps<typeof Checkbox>) {
  return (
    <div className="flex items-center gap-2">
      <Checkbox {...box} />
      <Label htmlFor={box.id} className="cursor-pointer font-normal">
        {children}
      </Label>
    </div>
  );
}

export function SchemaFormOutline({ wrapper, files, labels }: SchemaFormProps) {
  const mapped = mapAfpsToRjsf(wrapper);

  const control = (kind: unknown, field: JSONSchema7, name: string, limits: FileFieldLimits) => {
    switch (kind) {
      case "object":
        return fields(field as JSONSchemaObject);
      case "array":
        return (
          <Button type="button" variant="outline" size="sm">
            <Plus className="mr-1 size-4" />
            {labels?.addItem}
          </Button>
        );
      case "boolean":
        return <CheckLine>{name}</CheckLine>;
      case "multiselect":
        return (
          <div className="flex flex-col gap-2">
            {([field.items].flat()[0] as JSONSchema7).enum!.map((option, index) => (
              <CheckLine key={index}>{String(option)}</CheckLine>
            ))}
          </div>
        );
      case "file":
        return (
          <div className={FORM_FIELD_CLASS}>
            <button type="button" className={FORM_FILE_ZONE_CLASS}>
              {files.t("settings:file.dragDrop")}
              {limitsText(limits, files).map((line) => (
                <span key={line} className="mt-1 text-xs">
                  {line}
                </span>
              ))}
            </button>
          </div>
        );
      case "textarea":
        return <Textarea rows={5} />;
      default:
        if (!(field.enum ?? field.oneOf ?? field.anyOf)) return <Input className="h-9" />;
        // The button of a `Combobox`.
        return (
          <Button type="button" variant="outline" className="w-full justify-between font-normal" />
        );
    }
  };

  /** Without a `uiSchema`, those of a group: the form gives them none either. */
  const fields = (schema: JSONSchemaObject, uiSchema: RjsfUiSchema = {}): ReactNode =>
    getOrderedKeys(schema, uiSchema["ui:order"]).map((key) => {
      const field = schema.properties[key]!;
      const ui = uiSchema[key] as RjsfUiSchemaField | undefined;
      const kind = ui?.["ui:widget"] ?? [field.type].flat()[0];
      const box = kind === "object" ? FORM_GROUP_CLASS : kind === "array" && FORM_LIST_CLASS;
      const name = (field.title || key) + (schema.required?.includes(key) && !box ? " *" : "");
      const title = box ? <h3 className="text-sm font-medium">{name}</h3> : <Label>{name}</Label>;
      const content = (
        <>
          {kind !== "boolean" && title}
          {field.description && (
            <p className="text-muted-foreground text-xs">{field.description}</p>
          )}
          {control(kind, field, name, ui?.["ui:options"] ?? {})}
        </>
      );
      return (
        <div key={key} className={FORM_FIELD_CLASS}>
          {box ? <div className={box}>{content}</div> : content}
        </div>
      );
    });

  return <div className={FORM_CLASS}>{fields(mapped.schema, mapped.uiSchema)}</div>;
}
