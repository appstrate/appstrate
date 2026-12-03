// SPDX-License-Identifier: Apache-2.0

import type { paths } from "../api/client";
import type { ScopeChoice } from "../components/integration-detail/connect-scope-choice";

type CreateBody =
  paths["/api/org-integrations/{scope}/{name}/auths/{authKey}/scope-sets"]["post"]["requestBody"]["content"]["application/json"];
type UpdateBody =
  paths["/api/org-integrations/{scope}/{name}/scope-sets/{scopeSetId}"]["patch"]["requestBody"]["content"]["application/json"];

/** What the permission set editor holds when it is submitted. */
export interface ScopeSetDraft {
  name: string;
  description: string;
  /** Everything ticked: only what `choice` offers is kept, in catalog order. */
  ticked: readonly string[];
}

function fields(choice: ScopeChoice, draft: ScopeSetDraft) {
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    scopes: choice.selectable.filter((e) => draft.ticked.includes(e.value)).map((e) => e.value),
  };
}

/** POST body: an empty description is left out. */
export function scopeSetCreateBody(choice: ScopeChoice, draft: ScopeSetDraft): CreateBody {
  const { name, description, scopes } = fields(choice, draft);
  return { name, ...(description ? { description } : {}), scopes };
}

/** PATCH body: the whole editor, an emptied description sent as `null` so it clears. */
export function scopeSetUpdateBody(choice: ScopeChoice, draft: ScopeSetDraft): UpdateBody {
  const { name, description, scopes } = fields(choice, draft);
  return { name, description: description || null, scopes };
}
