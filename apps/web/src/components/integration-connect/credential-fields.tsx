// SPDX-License-Identifier: Apache-2.0
import { useTranslation } from "react-i18next";
import { isSecretField } from "@appstrate/core/form";
import { Input } from "@appstrate/ui/components/input";
import { cn } from "@appstrate/ui/cn";
import { FormItem } from "../app-ui/form-item";
import { Textarea } from "@appstrate/ui/components/textarea";
import type { IntegrationManifestAuth } from "../../hooks/use-integrations";
import { credentialFieldLabels, deriveFieldNames, fieldSchemas } from "./credential-schema";

// Multi-line by nature (PEM certs/keys), detected by name. No generic `*_key` suffix: it would
// also match single-line secrets like `api_key`. Masking is the manifest's to say.
const MULTILINE_FIELD_PATTERN = /cert|private_key|public_key|^(?:client_key|key)$/i;

interface CredentialFieldsProps {
  auth: IntegrationManifestAuth;
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  /** Per-field refusal, already a sentence, shown under its input. */
  errors?: Record<string, string>;
}

export function CredentialFields({ auth, values, onChange, errors }: CredentialFieldsProps) {
  const { t } = useTranslation("settings");
  const fields = deriveFieldNames(auth);
  const schemas = fieldSchemas(auth);
  const labels = credentialFieldLabels(auth, t);

  return (
    <>
      {fields.map((field) => {
        const isMultiline = MULTILINE_FIELD_PATTERN.test(field);
        const schema = schemas[field];
        const labelText = labels[field] ?? field;
        const description = schema?.description;
        const error =
          errors && Object.prototype.hasOwnProperty.call(errors, field) ? errors[field] : undefined;
        // Defaults reach the input through `initialCredentialValues`, which also submits them.
        const value = values[field] ?? "";
        return (
          <FormItem
            key={field}
            id={`field-${field}`}
            className={cn("gap-1 [&_label]:text-xs", labelText === field && "[&_label]:font-mono")}
            label={labelText}
            hint={
              description ? (
                <span className="leading-snug" data-testid={`field-description-${field}`}>
                  {description}
                </span>
              ) : undefined
            }
            error={error ? <span data-testid={`field-error-${field}`}>{error}</span> : undefined}
          >
            {isMultiline ? (
              <Textarea
                value={value}
                onChange={(e) => onChange({ ...values, [field]: e.target.value })}
                autoComplete="off"
                rows={6}
                className="font-mono text-xs"
                data-testid={`field-input-${field}`}
              />
            ) : (
              <Input
                type={schema && isSecretField(schema) ? "password" : "text"}
                value={value}
                onChange={(e) => onChange({ ...values, [field]: e.target.value })}
                autoComplete="off"
                data-testid={`field-input-${field}`}
              />
            )}
          </FormItem>
        );
      })}
    </>
  );
}
