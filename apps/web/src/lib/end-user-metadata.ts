// SPDX-License-Identifier: Apache-2.0
/** Form-state model of an end-user's `metadata`, shared by the create and edit forms. */

import { jsonText } from "@appstrate/afps-shared/json-text";

type MetadataValue = string | number | boolean | null;

export interface MetadataEntry {
  key: string;
  value: string;
  /** Server-loaded typed value, so an untouched number/boolean/null round-trips (`30` must not become `"30"`). */
  original?: MetadataValue;
  /** The key as the server holds it: kept verbatim while untouched, where a typed key is trimmed. */
  storedKey?: string;
}

export function metadataToEntries(metadata: Record<string, unknown> | null): MetadataEntry[] {
  if (!metadata) return [];
  return Object.entries(metadata).map(([key, value]) => ({
    key,
    value: jsonText(value ?? null),
    original: isMetadataValue(value) ? value : undefined,
    storedKey: key,
  }));
}

function isMetadataValue(value: unknown): value is MetadataValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

// Untouched non-string originals return verbatim; edited ones re-parse to a scalar, else keep the raw text.
// A typed `null` stays text: on the wire it would remove the key.
function coerceEntryValue(entry: MetadataEntry): MetadataValue {
  if (entry.original === undefined || typeof entry.original === "string") {
    return entry.value;
  }
  if (JSON.stringify(entry.original) === entry.value) return entry.original;
  try {
    const parsed: unknown = JSON.parse(entry.value);
    return parsed !== null && isMetadataValue(parsed) ? parsed : entry.value;
  } catch {
    return entry.value;
  }
}

export function entriesToMetadata(entries: MetadataEntry[]): Record<string, MetadataValue> {
  const result: Record<string, MetadataValue> = {};
  for (const entry of entries) {
    const untouched = entry.key === entry.storedKey;
    const key = untouched ? entry.key : entry.key.trim();
    if (untouched || key) result[key] = coerceEntryValue(entry);
  }
  return result;
}
