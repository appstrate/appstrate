// SPDX-License-Identifier: Apache-2.0

/** An agent's limit on `api_call`, as the editor edits it and the agent's page reads it. */

import { API_METHODS, apiAccessSchema, type ApiAccess } from "@appstrate/core/api-access";
import {
  getApiCallConfigs,
  resolveEffectiveToolSelection,
  selectedApiCallConfigs,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";

type ApiMethod = (typeof API_METHODS)[number];

export const READ_ONLY_METHODS: readonly ApiMethod[] = ["GET", "HEAD"];

export type ApiAccessMode = "full" | "readOnly" | "custom";

export interface ApiAccessForm {
  mode: ApiAccessMode;
  methods: ApiMethod[];
  uris: string[];
}

const isReadOnlyShape = ({ methods, uris }: ApiAccess) =>
  uris === undefined &&
  methods?.length === READ_ONLY_METHODS.length &&
  READ_ONLY_METHODS.every((method) => methods.includes(method));

/** An absent axis is shown as what it allows: every method, no URL restriction. */
export function toApiAccessForm(access: ApiAccess | undefined): ApiAccessForm {
  return {
    mode: access === undefined ? "full" : isReadOnlyShape(access) ? "readOnly" : "custom",
    methods: [...(access?.methods ?? API_METHODS)],
    uris: [...(access?.uris ?? [])],
  };
}

/**
 * What the form sets. No method checked stays `methods: []`, which the schema refuses: dropping
 * the key instead would allow every method.
 */
export function fromApiAccessForm({ mode, methods, uris }: ApiAccessForm): ApiAccess | undefined {
  if (mode === "full") return undefined;
  if (mode === "readOnly") return { methods: [...READ_ONLY_METHODS] };
  const picked = API_METHODS.filter((method) => methods.includes(method));
  const typed = uris.map((uri) => uri.trim()).filter(Boolean);
  const access: ApiAccess = {
    ...(picked.length < API_METHODS.length && { methods: picked }),
    ...(typed.length > 0 && { uris: typed }),
  };
  return access.methods || access.uris ? access : undefined;
}

export type ApiAccessProblem =
  | { kind: "unreadable" }
  | { kind: "noMethod" }
  | { kind: "invalidUrl"; url: string }
  | { kind: "repeatedUrl" };

/** Why the limit cannot be saved, judged by the schema the server applies. */
export function apiAccessProblem(access: ApiAccess | undefined): ApiAccessProblem | null {
  if (access === undefined) return null;
  // How a stored value nothing can read arrives: allowing nothing on both axes.
  if (access.methods?.length === 0 && access.uris?.length === 0) return { kind: "unreadable" };
  if (access.methods?.length === 0) return { kind: "noMethod" };
  const issue = apiAccessSchema.safeParse(access).error?.issues[0];
  if (!issue) return null;
  const index = issue.path[1];
  return typeof index === "number"
    ? { kind: "invalidUrl", url: access.uris?.[index] ?? "" }
    : { kind: "repeatedUrl" };
}

/** The first integration whose limit cannot be saved as the agent's manifest holds it. */
export function invalidApiAccessIntegration(manifest: Record<string, unknown>): string | undefined {
  return parseManifestIntegrations(manifest).find((entry) => apiAccessProblem(entry.api_access))
    ?.id;
}

export function apiAccessLevel(access: ApiAccess): "unreadable" | "readOnly" | "limited" {
  if (access.methods?.length === 0 || access.uris?.length === 0) return "unreadable";
  const readOnly =
    access.uris === undefined &&
    access.methods?.every((method) => READ_ONLY_METHODS.includes(method));
  return readOnly ? "readOnly" : "limited";
}

/** The short label of each level, in the `agents` namespace. */
export const API_ACCESS_LABEL_KEYS = {
  readOnly: "detail.apiAccessReadOnly",
  limited: "detail.apiAccessLimited",
  unreadable: "detail.apiAccessUnreadable",
} as const;

/** Drops the limit of an entry whose tools leave out the `api_call` the integration declares. */
export function withoutUnusedApiAccess<
  T extends { tools?: string[] | "*"; api_access?: ApiAccess },
>(entry: T, manifest: IntegrationManifest): T {
  // A manifest declaring no `api_call` may not be the pinned version's: the limit stays.
  if (!entry.api_access || getApiCallConfigs(manifest).length === 0) return entry;
  const effective = resolveEffectiveToolSelection(entry.tools, manifest);
  if (selectedApiCallConfigs(manifest, effective).length > 0) return entry;
  const next = { ...entry };
  delete next.api_access;
  return next;
}
