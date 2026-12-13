// SPDX-License-Identifier: Apache-2.0

import { agentSchema, skillSchema, integrationSchema } from "@appstrate/core/schemas";
import { AFPS_SCHEMA_URLS, type PackageType } from "@appstrate/core/validation";
import { JsonEditor } from "../json-editor";

const PACKAGE_SCHEMAS: Record<PackageType, object> = {
  agent: agentSchema,
  skill: skillSchema,
  integration: integrationSchema,
};

/**
 * The AFPS manifest, edited raw, in the explorer's modal: `manifest.json` in Fichiers, Actions ›
 * Modifier, like every other file. Every form of the definition writes into the same manifest, but
 * it also holds fields no form covers; what is applied joins the explorer's staged edits, saved by
 * its save bar.
 */
export function ManifestFileEditor({
  type,
  value,
  onApply,
}: {
  type: PackageType;
  value: Record<string, unknown>;
  onApply: (value: Record<string, unknown>) => void;
}) {
  return (
    <JsonEditor
      value={value}
      schema={{ uri: AFPS_SCHEMA_URLS[type], schema: PACKAGE_SCHEMAS[type] }}
      onApply={onApply}
    />
  );
}
