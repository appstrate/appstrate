// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SPACE_ROLE_PRESETS, type OrgRole } from "@appstrate/core/permissions";
import { $api, type components } from "../api/client";
import { useInvalidatePaths } from "./use-invalidate-paths";
import { useOrgOnlyScope } from "./use-org-scope";
import { usePermissions, useSpaceGrant } from "./use-permissions";

export type RoleObject = components["schemas"]["RoleObject"];
/** Preset key a space membership may carry (`SpaceAssignment.preset_role`). */
export type SpaceRolePreset = NonNullable<components["schemas"]["SpaceAssignment"]["preset_role"]>;

/** Presets + the org's own bundles, in the order the API returns them. */
export function useRoles(enabled = true) {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    "/api/roles",
    { params: { header: scope.header } },
    { enabled: scope.enabled && enabled, select: (e) => e.data },
  );
}

export function useRoleVocabulary() {
  const scope = useOrgOnlyScope();
  return $api.useQuery(
    "get",
    "/api/roles/vocabulary",
    { params: { header: scope.header } },
    { enabled: scope.enabled, select: (e) => e.data },
  );
}

/** Role and membership writes refresh the catalogs, the spaces' `permissions` (which carry the caller's own effective set) and the member lists' role names. */
export const useInvalidateRoles = () =>
  useInvalidatePaths(
    "/api/roles",
    "/api/spaces/{id}/roles",
    "/api/spaces",
    "/api/spaces/{id}/members",
    // Each org member carries the spaces they reach and their role there.
    "/api/orgs/{orgId}",
  );

export function useCreateRole() {
  const invalidate = useInvalidateRoles();
  return $api.useMutation("post", "/api/roles", {
    meta: { errorHandledByCaller: true },
    onSuccess: invalidate,
  });
}

export function useUpdateRole() {
  const invalidate = useInvalidateRoles();
  return $api.useMutation("patch", "/api/roles/{id}", {
    meta: { errorHandledByCaller: true },
    onSuccess: invalidate,
  });
}

export function useDeleteRole() {
  const invalidate = useInvalidateRoles();
  return $api.useMutation("delete", "/api/roles/{id}", {
    meta: { errorHandledByCaller: true },
    onSuccess: invalidate,
  });
}

/** `value` folds the wire's `preset_role` / `custom_role_id` into the one string a `<Select>` carries. */
export interface SpaceRoleOption {
  value: string;
  label: string;
}

/** Fold the wire's `preset_role` / `custom_role_id` pair into that one string. */
export function spaceRoleValue(role: {
  preset_role?: string | null;
  custom_role_id?: string | null;
}): string {
  return role.preset_role ? `preset:${role.preset_role}` : `custom:${role.custom_role_id}`;
}

/** A preset's slug is translated; a custom bundle renders its author's name. `t` is a parameter (hence the namespace-qualified key) so paths holding another namespace's `t` reuse it. */
export function spaceRoleLabel(
  role: SpaceRoleReference & { name: string },
  t: (key: string) => string,
): string;
export function spaceRoleLabel(
  role: (SpaceRoleReference & { name: string }) | null | undefined,
  t: (key: string) => string,
): string | null;
export function spaceRoleLabel(
  role: (SpaceRoleReference & { name: string }) | null | undefined,
  t: (key: string) => string,
): string | null {
  if (!role) return null;
  return "preset_role" in role ? t(`settings:roles.preset.${role.preset_role}`) : role.name;
}

/** Same rule for an entry of the role catalog (`GET /api/roles`). */
export function catalogRoleLabel(role: RoleObject, t: (key: string) => string): string {
  return role.kind === "preset" ? t(`settings:roles.preset.${role.key}`) : role.name;
}

/** The select value of a catalog entry. */
export const catalogRoleValue = (role: Pick<RoleObject, "kind" | "key" | "id">): string =>
  spaceRoleValue({
    preset_role: role.kind === "preset" ? role.key : null,
    custom_role_id: role.id,
  });

/** Same rule for the one-line description shown on the roles page. */
export function spaceRoleDescription(role: RoleObject, t: (key: string) => string): string | null {
  return role.kind === "preset" ? t(`settings:roles.presetDesc.${role.key}`) : role.description;
}

/** Never the head of the list — that is `admin`. */
export const DEFAULT_SPACE_ROLE_VALUE = spaceRoleValue({ preset_role: "operator" });

/** A role on the wire: exactly one of the two fields. */
export type SpaceRoleReference = components["schemas"]["OrgSettings"]["personal_space_role"];

/** Turn a select value back into the request body's role half. */
export function spaceRoleAssignment(value: string): SpaceRoleReference {
  const [kind, ...rest] = value.split(":");
  const key = rest.join(":");
  return kind === "preset" ? { preset_role: key as SpaceRolePreset } : { custom_role_id: key };
}

/**
 * Space pickers use the caller's grantable catalog; org invitations use the org catalog.
 * `enabled: false` fetches NEITHER. The space arm is gated on THAT space's grant, not on `can`
 * (which answers for the current space; « Voir en tant que » asks about the space it picks).
 */
export function useSpaceRoleOptions(spaceId?: string, enabled = true) {
  const { t } = useTranslation("settings");
  const { can } = usePermissions();
  const grant = useSpaceGrant(spaceId);
  const scope = useOrgOnlyScope();
  const orgQuery = useRoles(enabled && !spaceId && can("roles:read"));
  const spaceQuery = $api.useQuery(
    "get",
    "/api/spaces/{id}/roles",
    { params: { path: { id: spaceId ?? "" }, header: scope.header } },
    {
      enabled:
        enabled &&
        scope.enabled &&
        !!spaceId &&
        (grant?.permissions ?? []).some(
          (permission) =>
            permission === "space-members:invite" ||
            permission === "space-members:change-role" ||
            permission === "space-settings:write",
        ),
      select: (e) => e.data,
    },
  );
  const query = spaceId ? spaceQuery : orgQuery;
  const roles = query.data;

  const options = useMemo<SpaceRoleOption[]>(() => {
    if (roles) {
      return roles.map((r) => ({
        value: catalogRoleValue(r),
        label: catalogRoleLabel(r, t),
      }));
    }
    if (spaceId) return [];
    return SPACE_ROLE_PRESETS.map((preset) => ({
      value: spaceRoleValue({ preset_role: preset }),
      label: t(`settings:roles.preset.${preset}`),
    }));
  }, [roles, spaceId, t]);

  return {
    options,
    roles,
    rolesKnown: !!roles,
    isLoading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  };
}

/**
 * What each organization role grants (`GET /api/org-roles`, module contributions included), as
 * `role → permissions`; `undefined` until it answers, and with `error` when it failed. The same
 * for every caller.
 */
export function useOrgRoleGrants(): {
  grants: Map<OrgRole, Set<string>> | undefined;
  error: unknown;
} {
  const scope = useOrgOnlyScope();
  const { data, error } = $api.useQuery(
    "get",
    "/api/org-roles",
    { params: { header: scope.header } },
    { enabled: scope.enabled, staleTime: Infinity },
  );
  return {
    grants: data
      ? new Map(data.data.map((entry) => [entry.role, new Set(entry.permissions)]))
      : undefined,
    error,
  };
}
