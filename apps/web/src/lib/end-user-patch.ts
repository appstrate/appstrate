// SPDX-License-Identifier: Apache-2.0

import { jsonText } from "@appstrate/afps-shared/json-text";
import type { paths } from "../api/client";
import type { EndUserFormValues } from "../components/end-user-fields";
import type { EndUserInfo } from "../hooks/use-end-users";
import { entriesToMetadata } from "./end-user-metadata";

type EndUserPatch = NonNullable<
  paths["/api/end-users/{id}"]["patch"]["requestBody"]
>["content"]["application/json"];

/**
 * What the edit form changed since it opened on `initial`: an untouched field is absent, an
 * emptied one is `null`, and so is the key of a removed metadata row.
 */
export function endUserPatch(initial: EndUserInfo, values: EndUserFormValues): EndUserPatch {
  const patch: EndUserPatch = {};
  for (const field of ["name", "email", "externalId"] as const) {
    if (values[field] !== (initial[field] ?? "")) patch[field] = values[field].trim() || null;
  }

  const stored = new Map(Object.entries(initial.metadata ?? {}));
  const next = new Map(Object.entries(entriesToMetadata(values.metadata)));
  const metadata: NonNullable<EndUserPatch["metadata"]> = {};
  for (const [key, value] of next) {
    const untouched = stored.has(key) && jsonText(stored.get(key) ?? null) === jsonText(value);
    if (!untouched) metadata[key] = value;
  }
  for (const key of stored.keys()) {
    if (!next.has(key)) metadata[key] = null;
  }
  if (Object.keys(metadata).length > 0) patch.metadata = metadata;
  return patch;
}
