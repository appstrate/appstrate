// SPDX-License-Identifier: Apache-2.0

import { useCallback } from "react";
import {
  useQueries,
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { stripScope } from "@appstrate/core/naming";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { estimateTokens } from "@appstrate/core/token-budget";
import { $api, client, type components } from "../api/client";
import { downloadOrToast } from "../lib/blob-download";
import { splitPackageRef } from "../lib/package-paths";
import { scopeHeader } from "../lib/scoping-headers";
import { generatedKeyPackage, isQueryInFlight, keepPreviousWithin } from "../lib/query-state";
import { useListScope, useOrgScope } from "./use-org-scope";
import { usePermissions } from "./use-permissions";
import { invalidateClientConnections, invalidateIntegrationQueries } from "./use-integrations";
import { usePackageActSpaceOf } from "./use-library";
import { useSpaces } from "./use-spaces";
import { spacesWhere } from "../lib/space-lists";
import { packagePermission, packageSightPermissions } from "@appstrate/core/permissions";
import { ApiError } from "../api/errors";
import {
  packageKeys,
  agentsKeys,
  invalidateLibraries,
  invalidatePackageCaches,
  invalidatePackageFiles,
  invalidatePaths,
  invalidateVersionCaches,
  invalidateVersionInfo,
} from "../lib/query-keys";
import type {
  IntegrationIndexItem,
  OrgPackageItem,
  OrgPackageItemDetail,
  AgentListItem,
  AgentDetail,
  PackageType,
  VersionListItem,
  VersionDetailResponse,
} from "@appstrate/shared-types";
import { useOrgPath, useCurrentSpaceId, useCurrentOrgId } from "./use-scope";

// The package and agent lists keep LEGACY query keys (["packages", ...], ["agents", ...]): the run SSE
// patcher and the mutations reach them by name. The version reads are typed.

// A list gates ITSELF on its route's permission in the space it reads: a custom role may omit it.
function useCanReadPackages(type: PackageType): boolean {
  const { can } = usePermissions();
  return can(packagePermission(type, "read"));
}

function useCanSeePackage(type: PackageType): boolean {
  const { can } = usePermissions();
  return packageSightPermissions(type).some(can);
}

/**
 * A content read (detail, versions) answers from any space where the package is placed (RBAC §6.8),
 * so it needs one of `permissions` in SOME space the reader holds a role in. A necessary condition
 * only: whether the package is placed there is the server's to answer.
 */
export function useHoldsInSomeSpace(permissions: readonly string[]): boolean {
  const { data: spaces } = useSpaces();
  return spacesWhere(spaces, (can) => permissions.some(can)).length > 0;
}

// --- Packages — one factory over the package types ---
// `PACKAGE_TYPE_ROUTE_SEGMENT` is `as const`, so the template paths stay literal for the typed client.

/** A detail plus the response's `ETag` (sent back as `If-Match`); `null` when absent. */
export type Versioned<T> = T & { etag: string | null };

type PackageDetailMap = {
  agent: Versioned<AgentDetail>;
  skill: Versioned<OrgPackageItemDetail>;
  integration: Versioned<OrgPackageItemDetail>;
};

/** Normalizes a spec AgentDetail (most fields optional on the wire) to the non-optional shape consumers use. */
function normalizeAgentDetail(d: components["schemas"]["AgentDetail"]): AgentDetail {
  return {
    ...d,
    // display_name is optional (agent editor does not force it);
    // fall back to the package id so labels never render blank.
    display_name: d.display_name || d.id,
    description: d.description ?? "",
    scope: d.scope ?? null,
    version: d.version ?? null,
    manifest: d.manifest,
    updatedAt: d.updatedAt ?? null,
    running_runs: d.running_runs,
    effective_timeout_seconds: d.effective_timeout_seconds,
    forked_from: d.forked_from,
    dependencies: d.dependencies,
    input: { ...d.input, schema: asJSONSchemaObject(d.input.schema) },
    output: d.output
      ? { ...d.output, schema: asJSONSchemaObject(d.output.schema ?? {}) }
      : undefined,
    last_run: d.last_run ?? null,
  };
}

/** Normalizes a spec OrgPackageItemDetail; `scope` / `created_by_name` / `used_by_agents` are not returned by the detail endpoints, so they are defaulted. */
function normalizePackageItemDetail(
  d: components["schemas"]["OrgPackageItemDetail"],
): OrgPackageItemDetail {
  return {
    ...d,
    name: d.name,
    description: d.description,
    scope: null,
    version: d.version,
    forked_from: d.forked_from,
    created_by: d.created_by,
    created_by_name: null,
    auto_installed: d.auto_installed,
    content: d.content,
    manifest: d.manifest,
    dependents: d.dependents,
  };
}

function fetchPackageDetail<T extends PackageType>(
  type: T,
  packageId: string,
  version?: string,
  spaceId?: string,
): Promise<PackageDetailMap[T]>;
async function fetchPackageDetail(
  type: PackageType,
  packageId: string,
  version?: string,
  /** The space to read FROM when not the current one: its per-space fields (`active`, `availability`) answer for it; the middleware leaves a caller-set header alone. */
  spaceId?: string,
): Promise<Versioned<AgentDetail | OrgPackageItemDetail>> {
  const path = splitPackageRef(packageId);
  // Omitted: the server picks the draft for a writer, else the latest version. An explicit `draft` is an author's read (`403 draft_not_writable` for others).
  const query = version ? { query: { version } } : {};
  const header = scopeHeader({ spaceId });
  if (type === "agent") {
    const { data, response } = await client.GET("/api/packages/agents/{scope}/{name}", {
      params: { path, ...query, header },
    });
    return { ...normalizeAgentDetail(data!), etag: response.headers.get("ETag") };
  }
  const { data, response } = await client.GET(
    `/api/packages/${PACKAGE_TYPE_ROUTE_SEGMENT[type]}/{scope}/{name}`,
    { params: { path, ...query, header } },
  );
  return { ...normalizePackageItemDetail(data!), etag: response.headers.get("ETag") };
}

/** The catalogue previews what the agent will run when switched on. An unpublished agent exposes its draft. */
export async function fetchAgentActivationDetail(packageId: string, spaceId: string) {
  try {
    return await fetchPackageDetail("agent", packageId, "published", spaceId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "no_published_version") throw error;
    return fetchPackageDetail("agent", packageId, undefined, spaceId);
  }
}

/** The integration index adds the `source` facts its page splits by. */
type PackageIndexItem<T extends PackageType> = T extends "integration"
  ? IntegrationIndexItem
  : OrgPackageItem;

type Segment = (typeof PACKAGE_TYPE_ROUTE_SEGMENT)[PackageType];

/**
 * One type's INDEX for the current space: the active set (placed and switched on). `spanning`:
 * every space the reader reaches, each package once with its `space_ids`.
 */
function usePackageList<T extends PackageType>(
  type: T,
  ...[spanning = false]: T extends "agent" ? [] : [spanning?: boolean]
) {
  const segment: Segment = PACKAGE_TYPE_ROUTE_SEGMENT[type];
  const scope = useListScope(spanning, useCanReadPackages(type));
  return useQuery({
    queryKey: packageKeys.list(segment, scope.orgId, scope.keySpace),
    queryFn: () => fetchPackageIndex(type, scope.acrossOrgId, scope.spaceId),
    enabled: scope.enabled,
    // No poll: an index carries nothing a run moves, and the writes that move it invalidate it.
  });
}

export async function fetchPackageIndex<T extends PackageType>(
  type: T,
  acrossOrgId: string | null,
  spaceId: string | null = null,
): Promise<PackageIndexItem<T>[]> {
  const segment: Segment = PACKAGE_TYPE_ROUTE_SEGMENT[type];
  const rows = !acrossOrgId
    ? (
        await client.GET(`/api/packages/${segment}`, {
          params: { header: scopeHeader({ spaceId }) },
        })
      ).data!.data
    : (
        await client.GET(`/api/orgs/{orgId}/packages/${segment as Exclude<Segment, "agents">}`, {
          params: { path: { orgId: acrossOrgId } },
        })
      ).data!.data;
  // Normalize the optional spec fields; `scope` is not returned by list endpoints. The spread
  // carries an integration row's own fields; `segment` is a union, so the cast ties them to `T`.
  return rows.map((item) => ({
    ...item,
    name: item.name,
    description: item.description,
    // Manifest-derived: index pages draw cards and search off this row alone.
    icon: item.icon,
    keywords: item.keywords,
    scope: null,
    version: item.version,
    forked_from: item.forked_from,
    created_by: item.created_by,
    created_by_name: item.created_by_name ?? null,
    used_by_agents: item.used_by_agents,
    auto_installed: item.auto_installed,
  })) as PackageIndexItem<T>[];
}

/** {@link usePackageDetail}'s query, for an imperative `fetchQuery` that shares its cache entry. */
export function packageDetailQueryOptions<T extends PackageType>(
  type: T,
  scope: { orgId: string | null; spaceId: string | null },
  id: string,
  version?: string,
) {
  return {
    // The default projection and an explicit `draft` are different answers: never one cache entry.
    queryKey: packageKeys.detail(
      PACKAGE_TYPE_ROUTE_SEGMENT[type],
      scope.orgId,
      scope.spaceId,
      id,
      version ?? null,
    ),
    // Read FROM the key's space: a read made before entering it must not carry the working space.
    queryFn: () => fetchPackageDetail(type, id, version, scope.spaceId ?? undefined),
  };
}

function usePackageDetail<T extends PackageType>(
  type: T,
  id: string | undefined,
  opts?: { enabled?: boolean; version?: string },
) {
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const seesSomewhere = useHoldsInSomeSpace(packageSightPermissions(type));

  return useQuery({
    ...packageDetailQueryOptions(type, { orgId, spaceId }, id!, opts?.version),
    enabled: seesSomewhere && !!orgId && !!spaceId && !!id && (opts?.enabled ?? true),
  });
}

export async function deletePackage(type: PackageType, id: string, spaceId: string | null) {
  await client.DELETE(`/api/packages/${PACKAGE_TYPE_ROUTE_SEGMENT[type]}/{scope}/{name}`, {
    params: { path: splitPackageRef(id), header: scopeHeader({ spaceId }) },
  });
}

/** Stale, not refetched: the page of the deleted package is still mounted until its reader leaves it. */
export function invalidateAfterDelete(qc: QueryClient, type: PackageType) {
  qc.invalidateQueries({
    queryKey: packageKeys.family(PACKAGE_TYPE_ROUTE_SEGMENT[type]),
    refetchType: "none",
  });
  void invalidateLibraries(qc);
  if (type === "agent") qc.invalidateQueries({ queryKey: agentsKeys.all });
  if (type === "integration") void invalidateIntegrationQueries(qc);
}

/** In the package's act space (its home whenever reached), whatever page it starts from. */
function useDeletePackage(type: PackageType) {
  const qc = useQueryClient();
  const actSpaceOf = usePackageActSpaceOf();
  const navigate = useNavigate();
  const orgPath = useOrgPath();
  const { t } = useTranslation("settings");
  return useMutation({
    mutationFn: (id: string) => deletePackage(type, id, actSpaceOf(id)),
    onSuccess: () => {
      invalidateAfterDelete(qc, type);
      toast.success(t("packages.deleted"));
      navigate(orgPath("catalogue"));
    },
  });
}

/** `keepInPreviousHome` is sent explicitly: the server defaults it to `true`. */
export async function movePackageHome(
  id: string,
  homeSpaceId: string,
  keepInPreviousHome: boolean,
  spaceId: string | null,
): Promise<void> {
  await client.PUT("/api/packages/{scope}/{name}/home", {
    params: { path: splitPackageRef(id), header: scopeHeader({ spaceId }) },
    body: { home_space_id: homeSpaceId, keep_in_previous_home: keepInPreviousHome },
  });
}

/**
 * What a home move leaves stale beyond what an activation change does (`invalidatePackageActivation`,
 * which the save that moves it runs too): the package's files, the old space's listing, an
 * integration's clients.
 */
export function invalidateAfterMove(qc: QueryClient, type: PackageType): void {
  invalidatePackageFiles(qc);
  // `keepInPreviousHome: false` withdraws the old space's placement, so its own listing is stale too.
  void invalidatePaths(qc, ["/api/spaces/{id}/packages"]);
  // An integration's OAuth clients follow its home: their reach, connections and schedules move.
  if (type === "integration") invalidateClientConnections(qc);
}

// Re-export factory hooks for direct use
export { usePackageList, usePackageDetail, useDeletePackage, type PackageType };

// --- Agents ---

/**
 * The agent index for the current space: the ACTIVE set ({@link usePackageList}), so a listed agent is a runnable one.
 * `spanning`: every space the reader reaches instead (`GET /api/orgs/{orgId}/agents`), each agent once with its `space_ids` and its counters over them, kept live by the organization stream — asked by the agent index and the dashboard in « Tous les espaces », never by a surface of one space.
 * `enabled: false` asks nothing (a surface that does not show it).
 */
export function useAgents({ spanning = false, enabled = true } = {}) {
  const scope = useListScope(spanning, useCanSeePackage("agent"));
  return useQuery({
    queryKey: agentsKeys.list(scope.orgId, scope.keySpace),
    queryFn: () => fetchAgents(scope.acrossOrgId, scope.spaceId),
    enabled: enabled && scope.enabled,
  });
}

/**
 * What a list of the reader's agents shows of {@link useAgents}: not their assistant, which has a
 * page of its own. Wherever an agent is named or picked for work it stays.
 */
export function listedAgents(agents: readonly AgentListItem[]): AgentListItem[] {
  return agents.filter((agent) => !agent.is_assistant);
}

/**
 * The agents of `agentIds` (a package's dependents, organization-wide) that the agent index lists
 * where the reader stands (`spanning` as {@link useAgents}): what a package's « Utilisé par » lists
 * and its overview counts. `data` is `undefined` until both are known; no `agentIds`, no read.
 */
export function useAgentsAmong(agentIds: readonly string[] | undefined, spanning: boolean) {
  const query = useAgents({ spanning, enabled: agentIds !== undefined });
  const ids = new Set(agentIds);
  return {
    ...query,
    data: agentIds && query.data ? query.data.filter((agent) => ids.has(agent.id)) : undefined,
  };
}

export async function fetchAgents(
  acrossOrgId: string | null,
  spaceId: string | null = null,
): Promise<AgentListItem[]> {
  const { data } = acrossOrgId
    ? await client.GET("/api/orgs/{orgId}/agents", { params: { path: { orgId: acrossOrgId } } })
    : await client.GET("/api/agents", { params: { header: scopeHeader({ spaceId }) } });
  // Manifest-derived text can be absent. Fork provenance is detail-only.
  return data!.data.map((a) => ({
    ...a,
    // Fall back to the package id when display_name is empty.
    display_name: a.display_name || a.id,
    description: a.description ?? "",
    schema_version: a.schema_version ?? "",
    author: a.author ?? "",
    forked_from: null,
  }));
}

// --- Package download ---

/** Downloads one version's `.afps`, read in `spaceId` (a space where the package is readable), the current space when absent. */
export function usePackageDownload(scope: string | undefined, name: string | undefined) {
  return useCallback(
    async (version: string, spaceId?: string) => {
      if (!scope || !name) return;
      await downloadOrToast(
        () =>
          client.GET("/api/packages/{scope}/{name}/{version}/download", {
            params: { path: { scope, name, version }, header: scopeHeader({ spaceId }) },
            parseAs: "blob",
          }),
        `${stripScope(scope)}-${name}-${version}.afps`,
      );
    },
    [scope, name],
  );
}

/**
 * Exports an agent as a multi-package `.afps-bundle` via `downloadOrToast`; `version` pins a
 * release. The export answers in a space where the agent is active: `spaceId` names it, the
 * current space when absent.
 */
export function useAgentBundleExport(scope: string | undefined, name: string | undefined) {
  return useCallback(
    async (version?: string, spaceId?: string) => {
      if (!scope || !name) return;
      await downloadOrToast(
        () =>
          client.GET("/api/agents/{scope}/{name}/bundle", {
            params: { path: { scope, name }, query: { version }, header: scopeHeader({ spaceId }) },
            parseAs: "blob",
          }),
        `${stripScope(scope)}-${name}.afps-bundle`,
      );
    },
    [scope, name],
  );
}

// --- Version queries ---

export function useVersionDetail(
  type: PackageType,
  packageId: string | undefined,
  version: string | undefined,
) {
  const scope = useOrgScope();
  const readsSomewhere = useHoldsInSomeSpace([packagePermission(type, "read")]);
  return $api.useQuery(
    "get",
    `/api/packages/${PACKAGE_TYPE_ROUTE_SEGMENT[type]}/{scope}/{name}/versions/{version}`,
    {
      params: {
        header: scope.header,
        path: { ...splitPackageRef(packageId ?? ""), version: version ?? "" },
      },
    },
    {
      select: (data): VersionDetailResponse => data,
      enabled: readsSomewhere && scope.enabled && !!packageId && !!version,
      // Another version of the same package keeps the page drawn while it loads.
      placeholderData: keepPreviousWithin(
        packageId && version ? packageId : undefined,
        generatedKeyPackage,
      ),
    },
  );
}

export function usePackageVersions(
  type: PackageType,
  packageId: string | undefined,
  spaceId?: string,
) {
  const scope = useOrgScope(spaceId);
  const readsSomewhere = useHoldsInSomeSpace([packagePermission(type, "read")]);
  return $api.useQuery(
    "get",
    `/api/packages/${PACKAGE_TYPE_ROUTE_SEGMENT[type]}/{scope}/{name}/versions`,
    { params: { header: scope.header, path: splitPackageRef(packageId ?? "") } },
    {
      select: (e): VersionListItem[] => e.data,
      enabled: readsSomewhere && scope.enabled && !!packageId,
    },
  );
}

/** The estimated tokens of a skill's `SKILL.md`. */
export type SkillWeight = number | "loading" | "unknown";

/** The weight of each skill by id, at the version its range takes, read in `spaceId` (the working space when absent). */
export function useSkillWeights(
  skills: readonly { id: string; version: string; spaceId?: string }[],
): Map<string, SkillWeight> {
  const orgId = useCurrentOrgId();
  const workingSpaceId = useCurrentSpaceId();
  const results = useQueries({
    queries: skills.map(({ id, version, spaceId = workingSpaceId }) =>
      $api.queryOptions(
        "get",
        "/api/packages/skills/{scope}/{name}/versions/{version}",
        {
          params: {
            header: scopeHeader({ orgId, spaceId }),
            path: { ...splitPackageRef(id), version },
          },
        },
        { enabled: !!orgId && !!spaceId },
      ),
    ),
  });
  return new Map(
    skills.map(({ id }, i): [string, SkillWeight] => {
      const query = results[i]!;
      if (isQueryInFlight(query)) return [id, "loading"];
      const content = query.data?.content;
      return [id, typeof content === "string" ? estimateTokens(content) : "unknown"];
    }),
  );
}

// --- Version management mutations ---

export function useCreateVersion(type: PackageType, packageId: string) {
  const qc = useQueryClient();
  const spaceId = useCurrentSpaceId();
  const segment = PACKAGE_TYPE_ROUTE_SEGMENT[type];
  return useMutation({
    meta: { errorHandledByCaller: true },
    /** `version` overrides the manifest's; `etag` refuses (412) a draft moved since it was read. */
    mutationFn: async ({
      version,
      etag,
    }: { version?: string; etag?: string | null } = {}): Promise<{
      id: number;
      version: string;
    }> => {
      // 201 → the created version resource, bare.
      const { data } = await client.POST(`/api/packages/${segment}/{scope}/{name}/versions`, {
        params: {
          path: splitPackageRef(packageId),
          header: { ...scopeHeader({ spaceId }), ...(etag ? { "If-Match": etag } : {}) },
        },
        body: version ? { version } : undefined,
      });
      return { id: data!.id, version: data!.version };
    },
    onSuccess: () => {
      invalidateVersionCaches(qc);
      // An integration's tool catalog and approvals are judged on its published version.
      if (type === "integration") void invalidateIntegrationQueries(qc);
    },
    // A refusal that moved or settled the draft (`precondition_failed`: someone
    // wrote it; `no_changes`: the server cleared its dirty marker) leaves the page stale.
    onError: (err) => {
      if (
        err instanceof ApiError &&
        (err.code === "precondition_failed" || err.code === "no_changes")
      ) {
        void invalidateVersionInfo(qc);
        invalidatePackageCaches(qc);
      }
    },
  });
}

export function useDeleteVersion(type: PackageType, packageId: string) {
  const qc = useQueryClient();
  const spaceId = useCurrentSpaceId();
  const segment = PACKAGE_TYPE_ROUTE_SEGMENT[type];
  return useMutation({
    mutationFn: async (version: string) => {
      await client.DELETE(`/api/packages/${segment}/{scope}/{name}/versions/{version}`, {
        params: {
          path: { ...splitPackageRef(packageId), version },
          header: scopeHeader({ spaceId }),
        },
      });
    },
    onSuccess: () => {
      invalidateVersionCaches(qc);
    },
  });
}

export function useRestoreVersion(type: PackageType, packageId: string) {
  const qc = useQueryClient();
  const spaceId = useCurrentSpaceId();
  const segment = PACKAGE_TYPE_ROUTE_SEGMENT[type];
  return useMutation({
    mutationFn: async (
      version: string,
    ): Promise<{ id: string; version: string | null; etag: string | null }> => {
      // 200 → the updated PACKAGE resource, bare: the restore is
      // reflected in `version`/`manifest`/`content`; its `ETag` is the new draft version.
      const { data, response } = await client.POST(
        `/api/packages/${segment}/{scope}/{name}/versions/{version}/restore`,
        {
          params: {
            path: { ...splitPackageRef(packageId), version },
            header: scopeHeader({ spaceId }),
          },
        },
      );
      return {
        id: data!.id,
        version: data!.version ?? null,
        etag: response.headers.get("ETag"),
      };
    },
    onSuccess: () => {
      // A restore overwrites the draft's name and description, which the library rows show.
      invalidatePackageCaches(qc);
      void invalidateLibraries(qc);
    },
  });
}

export function useVersionInfo(type: PackageType, packageId: string | undefined) {
  const scope = useOrgScope();
  const readsSomewhere = useHoldsInSomeSpace([packagePermission(type, "read")]);
  return $api.useQuery(
    "get",
    `/api/packages/${PACKAGE_TYPE_ROUTE_SEGMENT[type]}/{scope}/{name}/versions/info`,
    { params: { header: scope.header, path: splitPackageRef(packageId ?? "") } },
    {
      select: (data) => ({
        latest_published_version: data.latest_published_version ?? null,
        active_version: data.active_version ?? null,
      }),
      enabled: readsSomewhere && scope.enabled && !!packageId,
    },
  );
}

// --- Fork ---

export function useForkPackage() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async ({
      packageId,
      name,
      spaceId,
    }: {
      packageId: string;
      name?: string;
      spaceId: string;
    }) => {
      // 201 → the forked package resource, bare: `id` is the new
      // package ID under org scope, `forked_from` the source package ID.
      const { data } = await client.POST("/api/packages/{scope}/{name}/fork", {
        params: { path: splitPackageRef(packageId), header: scopeHeader({ spaceId }) },
        body: name ? { name } : {},
      });
      return { id: data!.id, forked_from: data!.forked_from ?? null };
    },
    onSuccess: () => {
      invalidatePackageCaches(qc);
      void invalidateLibraries(qc);
      // The copy may be an integration, whose list is keyed apart from the package family.
      void invalidateIntegrationQueries(qc);
    },
  });
}
