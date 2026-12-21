// SPDX-License-Identifier: Apache-2.0

/**
 * React Query hooks backed by `/api/integrations/*`. The `X-Org-Id`/`X-Space-Id` headers ride in
 * the query key's `init`, so switching org or space refetches instead of serving another scope's page.
 */

import {
  hashKey,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type {
  AdminPinValue,
  ConsumingAgentSummary,
  IntegrationConnection,
  IntegrationManifestView,
  SpaceIntegrationDefault,
  IntegrationPin,
} from "@appstrate/shared-types";
import { $api, client, type paths } from "../api/client";
import { invalidateOrgPackageSettings, invalidatePaths } from "../lib/query-keys";
import { scopeHeader } from "../lib/scoping-headers";
import { applyCacheEffects } from "../lib/cache-effects";
import { personaInit, useViewAsHeaderFor } from "../stores/view-as-store";
import { splitPackageRef } from "../lib/package-paths";
import { connectionChoiceBody } from "../lib/integration-server-sync";
import { clientListsLoading } from "../lib/integration-client-choice";
import type { ReachAccess } from "../lib/reach-axes";
import {
  orgDefaultRead,
  orgIntegrationRequest,
  orgPinRead,
  orgPinRequest,
} from "../lib/org-integration-requests";
import { spacesResetBody, type OverridesReset, type SettingLevel } from "../lib/setting-level";
import type { AdminPinBody } from "../lib/admin-pin-payload";
import type { StoredDefault } from "../lib/connection-set";
import type { ToolAdmission } from "../lib/integration-tool-policy";
import { writeToolDecision, type ToolBatchDecision } from "../lib/tool-batch-decision";

// Spec-pinned: the generated response shape verbatim (a rename/removal of any non-`manifest`
// field breaks compilation), narrowing only the freeform AFPS `manifest` to IntegrationManifestView.
type RawIntegrationSummary = NonNullable<
  paths["/api/integrations"]["get"]["responses"]["200"]["content"]["application/json"]["data"]
>[number];
export type IntegrationSummaryWire = Omit<RawIntegrationSummary, "manifest"> &
  // `?fields=` projection makes the spec mark these optional; this hook never projects, so
  // re-require what consumers read (`active` too: a missing one would read `undefined` silently).
  Required<Pick<RawIntegrationSummary, "id" | "orgId" | "source" | "active">> & {
    manifest: IntegrationManifestView;
  };
type RawIntegrationDetail =
  paths["/api/integrations/{packageId}"]["get"]["responses"]["200"]["content"]["application/json"];
export type IntegrationDetailWire = Omit<RawIntegrationDetail, "manifest"> & {
  manifest: IntegrationManifestView;
};
/** The client a connect uses by default at a level; `inherited` when the server resolved it for a space without a pick. */
export type IntegrationClientDefault =
  paths["/api/integrations/{packageId}/auths/{authKey}/clients"]["get"]["responses"]["200"]["content"]["application/json"]["default"];
/** One OAuth client offered for an integration auth: an org or space client, own credentials or an adopted platform client. Secrets never present. */
export type IntegrationClient = NonNullable<
  paths["/api/integrations/{packageId}/auths/{authKey}/clients"]["get"]["responses"]["200"]["content"]["application/json"]["data"]
>[number];
import { useOrgOnlyScope, useOrgScope, useSpaceReadScope } from "./use-org-scope";
import { useSpacesReset } from "./use-spaces-reset";
import { usePermissions, useRowSpaceGrants } from "./use-permissions";
import { useCurrentSpaceId, useCurrentOrgId } from "./use-scope";
import { invalidateSchedules, warnSchedulesDisabled } from "./use-schedules";

// The detail READ shape is NOT re-exported from shared-types: consumers use IntegrationDetailWire.
export type {
  AgentIntegrationEntry,
  IntegrationAuthStatus,
  IntegrationCandidate,
  IntegrationConnection,
  IntegrationManifestAuth,
  IntegrationManifestView,
} from "@appstrate/shared-types";

// ─────────────────────────────────────────────
// Typed-client plumbing
// ─────────────────────────────────────────────

/**
 * Invalidate every cached integrations read plus the caller's cross-org connection list
 * (`locked_by` moves with pins and defaults), but `written`: the read a write's answer was just
 * put into. Typed keys are `[method, path, init]`, so a key-prefix invalidation can't span
 * sibling paths: match on the path element.
 */
export function invalidateIntegrationQueries(qc: QueryClient, written?: QueryKey): Promise<void> {
  const writtenHash = written && hashKey(written);
  // Through the cache's one door: a read already started for this change is joined, not restarted.
  return applyCacheEffects(qc, [
    {
      refresh: (queryKey) => {
        if (hashKey(queryKey) === writtenHash) return false;
        const path = queryKey[1];
        if (typeof path !== "string") return false;
        // The index lists the ACTIVE set, which activation changes.
        if (queryKey[0] === "packages" && path === "integrations") return true;
        return (
          path.startsWith("/api/integrations") ||
          // The organization's pin, default and tools list the spaces whose own replaces them.
          path === ORG_PIN ||
          path === ORG_DEFAULT ||
          path === TOOL_SPACE_BLOCKS ||
          path.startsWith("/api/me/connections") ||
          // A request's state is derived from its recipients' connections.
          path.startsWith("/api/connection-requests") ||
          // Lives under /api/agents but is driven entirely by connection state.
          path === "/api/agents/{scope}/{name}/connection-readiness"
        );
      },
    },
  ]);
}

export const ORG_PIN = "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}";
export const ORG_DEFAULT = "/api/org-integrations/{scope}/{name}/default";
export const TOOL_SPACE_BLOCKS = "/api/org-integrations/{scope}/{name}/tool-policy/space-blocks";

/**
 * Settles a governance write: warns about the schedules it disabled, and refreshes the integration
 * reads but `orgRead`, the organization's read its answer is (an org write, delete or reset
 * answers it), written into its cache.
 */
export function settleGovernanceWrite<View extends object>(
  qc: QueryClient,
  // A write that disables no schedule (the organization's pin PUT) answers no count.
  answer: View & { schedules_disabled_count?: number },
  orgRead?: QueryKey,
): Promise<void> {
  const { schedules_disabled_count: disabledCount = 0, ...view } = answer;
  if (disabledCount > 0) warnSchedulesDisabled(qc, disabledCount);
  if (orgRead) qc.setQueryData(orgRead, view);
  return invalidateIntegrationQueries(qc, orgRead);
}

// ─────────────────────────────────────────────
// Hooks
// ─────────────────────────────────────────────

type IntegrationNameOf = (integrationId: string) => string;

/** Resolve warned integration names in bulk, reusing scoped details that are already loaded. */
export async function loadIntegrationNames(
  qc: QueryClient,
  scope: { header: ReturnType<typeof useOrgScope>["header"]; enabled: boolean },
  integrationIds: readonly string[],
): Promise<IntegrationNameOf> {
  const names = new Map<string, string>();
  const missing: string[] = [];
  for (const packageId of new Set(integrationIds)) {
    const options = $api.queryOptions("get", "/api/integrations/{packageId}", {
      params: { path: { packageId }, header: scope.header },
    });
    const cached = qc.getQueryData<IntegrationDetailWire>(options.queryKey);
    if (cached) names.set(packageId, cached.display_name);
    else missing.push(packageId);
  }
  await Promise.all(
    integrationIdChunks(missing).map(async (chunk) => {
      const options = integrationRowsOptions(scope.header, chunk);
      const rows = scope.enabled
        ? await qc.ensureQueryData(options).catch(() => undefined)
        : qc.getQueryData<IntegrationSummaryWire[]>(options.queryKey);
      for (const row of rows ?? []) {
        if (row.manifest.display_name) names.set(row.id, row.manifest.display_name);
      }
    }),
  );
  return (integrationId) => names.get(integrationId) ?? integrationId;
}

/** {@link loadIntegrationNames} in the current org/space scope. */
export function useIntegrationNames(): (
  integrationIds: readonly string[],
) => Promise<IntegrationNameOf> {
  const qc = useQueryClient();
  const scope = useSpaceReadScope("integrations:read");
  return (integrationIds) => loadIntegrationNames(qc, scope, integrationIds);
}

/** `GET /api/integrations` answers at most this many ids per request (its `id` filter's bound). */
const IDS_PER_REQUEST = 100;
/** The answer for no id, one array so it is the same value from render to render. */
const NO_ROWS: IntegrationSummaryWire[] = [];

function integrationIdChunks(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids)].sort();
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += IDS_PER_REQUEST) {
    chunks.push(unique.slice(i, i + IDS_PER_REQUEST));
  }
  return chunks;
}

function integrationRowsOptions(header: ReturnType<typeof useOrgScope>["header"], ids: string[]) {
  return {
    queryKey: ["get", "/api/integrations", "by-id", header["X-Org-Id"], header["X-Space-Id"], ids],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const responses = await Promise.all(
        integrationIdChunks(ids).map((chunk) =>
          client.GET("/api/integrations", {
            params: { query: { id: chunk, limit: IDS_PER_REQUEST }, header },
            signal,
          }),
        ),
      );
      return responses.flatMap((response) => response.data!.data as IntegrationSummaryWire[]);
    },
  };
}

/**
 * The list rows of `ids` for the current space, chunked by {@link IDS_PER_REQUEST}. An id not placed
 * here has no row; `undefined` until every request answered. When `ids` changes, the previous set's
 * rows stand in (`isPlaceholderData`) until the new set's answer.
 */
export function useIntegrationsById(
  ids: readonly string[],
  options?: { enabled?: boolean },
): {
  data: IntegrationSummaryWire[] | undefined;
  isLoading: boolean;
  isPlaceholderData: boolean;
  error: unknown;
} {
  const scope = useSpaceReadScope("integrations:read");
  const unique = [...new Set(ids)].sort();
  const orgId = scope.header["X-Org-Id"];
  const spaceId = scope.header["X-Space-Id"];
  const query = useQuery({
    ...integrationRowsOptions(scope.header, unique),
    enabled: scope.enabled && (options?.enabled ?? true),
    // One observer retains the combined result; useQueries cannot retain changed keys.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[3] === orgId && previousQuery?.queryKey[4] === spaceId
        ? previous
        : undefined,
  });
  return {
    data: unique.length === 0 ? NO_ROWS : query.data,
    isLoading: unique.length > 0 && query.isLoading,
    isPlaceholderData: unique.length > 0 && query.isPlaceholderData,
    error: query.error,
  };
}

export function useIntegrationDetail(packageId: string | undefined, spaceId?: string) {
  const scope = useSpaceReadScope("integrations:read", spaceId);
  return $api.useQuery(
    "get",
    "/api/integrations/{packageId}",
    {
      params: { path: { packageId: packageId ?? "" }, header: scope.header },
    },
    {
      enabled: scope.enabled && !!packageId,
      // Spec-pinned (see IntegrationDetailWire): only `manifest` is narrowed.
      select: (data) => data as IntegrationDetailWire,
    },
  );
}

/** One space's read of an integration: what a list spanning spaces merges. */
export interface IntegrationDetailIn {
  spaceId: string;
  detail: IntegrationDetailWire;
}

/**
 * The integration's detail in each of `spaceIds` the reader may read it in, on the same keys as
 * {@link useIntegrationDetail} there. `sources` keeps `spaceIds`' order and holds only the answered
 * spaces; `isLoading` until every one answered; `error` the first refusal, never dropped silently.
 */
export function useIntegrationDetailsIn(
  packageId: string | undefined,
  spaceIds: readonly string[],
): { sources: IntegrationDetailIn[]; isLoading: boolean; error: unknown } {
  const orgId = useCurrentOrgId();
  const grants = useRowSpaceGrants();
  const readable = spaceIds.filter((spaceId) => grants(spaceId, "integrations:read"));
  return useQueries({
    queries: readable.map((spaceId) => ({
      ...$api.queryOptions("get", "/api/integrations/{packageId}", {
        params: {
          path: { packageId: packageId ?? "" },
          header: scopeHeader({ orgId, spaceId }),
        },
      }),
      enabled: !!orgId && !!packageId,
    })),
    combine: (results) => ({
      sources: results.flatMap((result, i) =>
        result.data
          ? [{ spaceId: readable[i]!, detail: result.data as IntegrationDetailWire }]
          : [],
      ),
      isLoading: results.some((result) => result.isLoading),
      error: results.find((result) => result.error)?.error ?? null,
    }),
  });
}

export function useIntegrationConnections(packageId: string | undefined) {
  const scope = useSpaceReadScope("integrations:read");
  return $api.useQuery(
    "get",
    "/api/integrations/{packageId}/connections",
    {
      params: { path: { packageId: packageId ?? "" }, header: scope.header },
    },
    {
      enabled: scope.enabled && !!packageId,
      select: (envelope): IntegrationConnection[] => envelope.data,
    },
  );
}

/**
 * What was decided about the integration's tools (the approvals, the blocks, the rule for new and
 * changed tools) and each tool as the platform judges it, `organization_status` its verdict for the
 * organization. Whoever decides (`org-integrations:configure`, or a writer of the package's home)
 * reads the organization's view, judged against every listing of the organization; any other
 * reader the space's, judged against the listings of the connections they may use.
 */
export function useToolPolicyView(packageId: string | undefined, decides: boolean) {
  const orgScope = useOrgOnlyScope();
  const spaceScope = useSpaceReadScope("integrations:read");
  const organization = $api.useQuery(
    "get",
    "/api/org-integrations/{scope}/{name}/tool-policy",
    { params: { path: splitPackageRef(packageId ?? ""), header: orgScope.header } },
    { enabled: decides && orgScope.enabled && !!packageId },
  );
  const space = $api.useQuery(
    "get",
    "/api/integrations/{packageId}/tool-policy",
    { params: { path: { packageId: packageId ?? "" }, header: spaceScope.header } },
    { enabled: !decides && spaceScope.enabled && !!packageId },
  );
  return decides ? organization : space;
}

export type ToolPolicyAction = "approve" | "revoke" | "block" | "unblock";

type ApprovedTool =
  paths["/api/org-integrations/{scope}/{name}/tool-policy/approvals"]["post"]["requestBody"]["content"]["application/json"]["tools"][number] & {
    /** The organization blocks the tool: lift the block once the definition is approved. */
    liftBlock: boolean;
  };

/** A tool-policy write refreshes every integrations read (the catalog's statuses) and the policy. */
function settleToolPolicyWrite(qc: QueryClient) {
  return Promise.all([
    invalidateIntegrationQueries(qc),
    invalidatePaths(qc, ["/api/org-integrations/{scope}/{name}/tool-policy"]),
  ]);
}

/**
 * The organization's four writes on the integration's tools: approve a definition, withdraw a
 * tool's approvals, block it everywhere, lift that block. A refusal is toasted by the mutation cache.
 */
export function useOrgToolPolicyActions(packageId: string) {
  const qc = useQueryClient();
  const settle = () => settleToolPolicyWrite(qc);
  const path = splitPackageRef(packageId);
  const tool = (toolName: string) => ({ ...path, toolName });
  const deleteBlock = (toolName: string) =>
    client.DELETE("/api/org-integrations/{scope}/{name}/tool-policy/blocks/{toolName}", {
      params: { path: tool(toolName) },
    });
  const approve = useMutation({
    mutationFn: async ({ name, fingerprint, liftBlock }: ApprovedTool) => {
      await client.POST("/api/org-integrations/{scope}/{name}/tool-policy/approvals", {
        params: { path },
        body: { tools: [{ name, fingerprint }] },
      });
      // Last: should it fail, the tool stays blocked, never open at a definition nobody approved.
      if (liftBlock) await deleteBlock(name);
    },
    // A failure midway leaves the approval applied.
    onSettled: settle,
  });
  const revoke = useMutation({
    mutationFn: async (toolName: string) => {
      await client.DELETE("/api/org-integrations/{scope}/{name}/tool-policy/approvals/{toolName}", {
        params: { path: tool(toolName) },
      });
    },
    onSuccess: settle,
  });
  const block = useMutation({
    mutationFn: async (name: string) => {
      await client.POST("/api/org-integrations/{scope}/{name}/tool-policy/blocks", {
        params: { path },
        body: { tools: [name] },
      });
    },
    onSuccess: settle,
  });
  const unblock = useMutation({ mutationFn: deleteBlock, onSuccess: settle });
  const byName = { revoke, block, unblock };
  const isPending = (action: ToolPolicyAction, name: string): boolean =>
    action === "approve"
      ? approve.isPending && approve.variables.name === name
      : byName[action].isPending && byName[action].variables === name;
  return {
    /** `onDone` runs once the write succeeded (a confirmation closes then, the queue moves on). */
    approve: (item: ApprovedTool, onDone?: () => void) =>
      approve.mutate(item, { onSuccess: onDone }),
    revoke: (toolName: string, onDone?: () => void) =>
      revoke.mutate(toolName, { onSuccess: onDone }),
    block: (name: string, onDone?: () => void) => block.mutate(name, { onSuccess: onDone }),
    unblock: (toolName: string, onDone?: () => void) =>
      unblock.mutate(toolName, { onSuccess: onDone }),
    /** Whether `action` is in flight for the tool `name`: a row waits on its own write only. */
    isPending,
    /** Whether any write is in flight, whatever its tool: the review queue decides one at a time. */
    isAnyPending: approve.isPending || Object.values(byName).some((write) => write.isPending),
    /** Whether any write is in flight for the tool `name`: its row is locked. */
    isBusy: (name: string): boolean =>
      isPending("approve", name) ||
      (Object.keys(byName) as (keyof typeof byName)[]).some((action) => isPending(action, name)),
  };
}

/**
 * One decision on many tools: blocks, approvals, then the rule. Resolves with the tools the server
 * refused to approve, for the caller to name; any other failure is toasted by the mutation cache.
 */
export function useDecideTools(packageId: string) {
  const qc = useQueryClient();
  const params = { path: splitPackageRef(packageId) };
  return useMutation({
    mutationFn: (decision: ToolBatchDecision) =>
      writeToolDecision(decision, {
        block: (tools) =>
          client.POST("/api/org-integrations/{scope}/{name}/tool-policy/blocks", {
            params,
            body: { tools },
          }),
        approve: (tools) =>
          client.POST("/api/org-integrations/{scope}/{name}/tool-policy/approvals", {
            params,
            body: { tools },
          }),
        setRule: (tool_admission) =>
          client.PUT("/api/org-integrations/{scope}/{name}/tool-policy/admission", {
            params,
            body: { tool_admission },
          }),
      }),
    // A failure midway leaves the earlier requests applied.
    onSettled: () => settleToolPolicyWrite(qc),
  });
}

/**
 * The working space's own restriction of the tools the organization allows: withdraw one from the
 * space (a space block), put it back. A refusal is toasted by the mutation cache.
 */
export function useSpaceToolBlocks(packageId: string) {
  const qc = useQueryClient();
  const header = scopeHeader({ spaceId: useCurrentSpaceId() });
  const onSuccess = () => invalidateIntegrationQueries(qc);
  const block = useMutation({
    mutationFn: async (name: string) => {
      await client.POST("/api/integrations/{packageId}/tool-policy/blocks", {
        params: { path: { packageId }, header },
        body: { tools: [name] },
      });
    },
    onSuccess,
  });
  const unblock = useMutation({
    mutationFn: async (toolName: string) => {
      await client.DELETE("/api/integrations/{packageId}/tool-policy/blocks/{toolName}", {
        params: { path: { packageId, toolName }, header },
      });
    },
    onSuccess,
  });
  return {
    block: (name: string) => block.mutate(name),
    unblock: (name: string) => unblock.mutate(name),
    /** Whether a write is in flight for the tool `name`: its row is locked. */
    isBusy: (name: string): boolean =>
      (block.isPending && block.variables === name) ||
      (unblock.isPending && unblock.variables === name),
  };
}

/** The organization's tool writes: what the tab's controls and the review queue call. */
export type OrgToolPolicyWrites = ReturnType<typeof useOrgToolPolicyActions>;

/** « Quand le serveur ajoute ou modifie un outil »: sets the organization's rule, at once. */
export function useSetToolAdmission(packageId: string) {
  const qc = useQueryClient();
  const mutation = $api.useMutation(
    "put",
    "/api/org-integrations/{scope}/{name}/tool-policy/admission",
    // The rule also admits tools waiting now: every view of the tools moves.
    { onSuccess: () => settleToolPolicyWrite(qc) },
  );
  return {
    isPending: mutation.isPending,
    /** The rule being written, while it is. */
    pendingValue: mutation.isPending ? mutation.variables?.body.tool_admission : undefined,
    set: (toolAdmission: ToolAdmission, onDone?: () => void) =>
      mutation.mutate(
        {
          params: { path: splitPackageRef(packageId) },
          body: { tool_admission: toolAdmission },
        },
        { onSuccess: onDone },
      ),
  };
}

/**
 * « Relire le serveur »: lists the remote server again and stores the snapshot. The refusal is
 * shown by the caller under its button, with the connection choice it may offer.
 */
export function useToolSnapshotRefresh(packageId: string) {
  const qc = useQueryClient();
  const refresh = $api.useMutation("post", "/api/integrations/{packageId}/tool-snapshot/refresh", {
    meta: { errorHandledByCaller: true },
    // A new listing moves the verdicts of the policy views too.
    onSuccess: () => settleToolPolicyWrite(qc),
  });
  const spaceId = useCurrentSpaceId();
  const request = (connectionId?: string) => ({
    params: { path: { packageId }, header: scopeHeader({ spaceId }) },
    body: connectionChoiceBody(connectionId),
  });
  return {
    isPending: refresh.isPending,
    error: refresh.error,
    run: (connectionId?: string) => refresh.mutate(request(connectionId)),
    runAsync: (connectionId?: string) => refresh.mutateAsync(request(connectionId)),
  };
}

/** Query options of an agent's connection readiness: readers of the same version share one key, so they cannot disagree. */
export function useAgentConnectionReadinessOptions(
  agentPackageId: string | undefined,
  version?: string,
  scheduleId?: string,
) {
  const orgScope = useOrgScope();
  const { can } = usePermissions();
  const { scope, name } = agentPackageId
    ? splitPackageRef(agentPackageId)
    : { scope: "", name: "" };
  // `version` rides in the key: `draft` and the published version resolve different manifests.
  return $api.queryOptions(
    "get",
    "/api/agents/{scope}/{name}/connection-readiness",
    {
      params: {
        path: { scope, name },
        ...(version || scheduleId ? { query: { version, scheduleId } } : {}),
        header: orgScope.header,
      },
    },
    { enabled: Boolean(can("integrations:read") && orgScope.enabled && agentPackageId) },
  );
}

/**
 * Bulk connection readiness for an agent: ONE call driving the launch badge and the pickers.
 * `blocks_run`/`errors` mirror the run-kickoff 409; `integrations[]` carries every declared
 * integration's management verdict plus a `run_blocking` flag.
 */
export function useAgentConnectionReadiness(
  agentPackageId: string | undefined,
  version?: string,
  scheduleId?: string,
) {
  return useQuery(useAgentConnectionReadinessOptions(agentPackageId, version, scheduleId));
}

type AgentConnectionReadiness =
  paths["/api/agents/{scope}/{name}/connection-readiness"]["get"]["responses"]["200"]["content"]["application/json"];

/** The declared integrations whose connection refuses a launch (the server's `run_blocking`). */
export function blockingIntegrationIds(data: AgentConnectionReadiness): string[] {
  return data.integrations.filter((i) => i.run_blocking).map((i) => i.integration_package_id);
}

/**
 * Reader of the readiness verdict as the cache holds it NOW, for a handler running after the
 * readiness refetch was awaited (the connect popup). Throws when that refetch failed.
 */
export function useReadIntegrationResolution(
  integrationId: string,
  agentPackageId: string,
  version?: string,
  scheduleId?: string,
) {
  const qc = useQueryClient();
  const { queryKey } = useAgentConnectionReadinessOptions(agentPackageId, version, scheduleId);
  return () => {
    const state = qc.getQueryState<AgentConnectionReadiness>(queryKey);
    if (state?.status === "error") throw state.error;
    return (
      state?.data?.integrations.find((i) => i.integration_package_id === integrationId)
        ?.resolution ?? null
    );
  };
}

/** One declared integration's readiness entry (`resolution`, `run_blocking`, `required`), selected out of the bulk query. */
export function useIntegrationReadinessEntry(
  integrationId: string | undefined,
  agentPackageId: string | undefined,
  version?: string,
  scheduleId?: string,
) {
  const options = useAgentConnectionReadinessOptions(agentPackageId, version, scheduleId);
  return useQuery({
    ...options,
    enabled: options.enabled && !!integrationId,
    select: (data) =>
      data.integrations.find((i) => i.integration_package_id === integrationId) ?? null,
  });
}

/** Mint a hosted-connect-portal session. Auth-type-agnostic: `connect_url` dispatches server-side to the OAuth screen or credential form. */
export function useInitiateIntegrationConnect() {
  return $api.useMutation("post", "/api/integrations/{packageId}/auths/{authKey}/connect/session", {
    meta: { errorHandledByCaller: true },
  });
}

// ─────────────────────────────────────────────
// OAuth clients
// ─────────────────────────────────────────────

/** `space`: the clients reaching the working space; `org`: every client of the organization. */
type IntegrationClientListLevel = "space" | "org";

const SPACE_CLIENTS = "/api/integrations/{packageId}/auths/{authKey}/clients";
const ORG_CLIENTS = "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients";

type AuthPath = { path: { packageId: string; authKey: string } };
type ClientPath = { path: { packageId: string; clientId: string } };
/** Org routes address the integration as `{scope}/{name}`; space routes by `{packageId}`. */
function orgAuthPath({ packageId, authKey }: AuthPath["path"]) {
  return { ...splitPackageRef(packageId), authKey };
}
type CreateOAuthClientBody =
  paths["/api/integrations/{packageId}/auths/{authKey}/oauth-clients"]["post"]["requestBody"]["content"]["application/json"];
type UpdateOAuthClientBody =
  paths["/api/integrations/{packageId}/oauth-clients/{clientId}"]["patch"]["requestBody"]["content"]["application/json"];
type SetSpaceDefaultClientBody =
  paths["/api/integrations/{packageId}/auths/{authKey}/default-client"]["put"]["requestBody"]["content"]["application/json"];
type SetOrgDefaultClientBody =
  paths["/api/org-integrations/{scope}/{name}/auths/{authKey}/default-client"]["put"]["requestBody"]["content"]["application/json"];

/**
 * Refreshes both lists (a change re-badges the other) and the readiness a client can unblock. No
 * toast when the table already shows the effect.
 */
function useClientMutationSuccess() {
  const qc = useQueryClient();
  return () => {
    void invalidatePaths(qc, [
      SPACE_CLIENTS,
      ORG_CLIENTS,
      "/api/integrations/{packageId}",
      "/api/agents/{scope}/{name}/connection-readiness",
    ]);
  };
}

/**
 * A write that moves OAuth clients' connections (a client's own, or its integration's move of
 * home): every integration read, the org list, the schedules.
 */
export function invalidateClientConnections(qc: QueryClient): void {
  void invalidateIntegrationQueries(qc);
  void invalidatePaths(qc, [ORG_CLIENTS]);
  invalidateSchedules(qc);
}

function useClientConnectionsChanged() {
  const qc = useQueryClient();
  return () => invalidateClientConnections(qc);
}

type ClientListEnvelope =
  paths[typeof SPACE_CLIENTS]["get"]["responses"]["200"]["content"]["application/json"];

/**
 * A level's clients, the one new connections use, the org default and whether the organization
 * enforces it, on a space list what the space resolves to without its own choice (`automatic`),
 * and on an organization list the spaces holding a choice of their own (`overrides`).
 */
export interface IntegrationClientList extends Pick<
  ClientListEnvelope,
  "default" | "automatic" | "org_default_ref" | "default_enforced" | "overrides"
> {
  clients: IntegrationClient[];
}

function toClientList(envelope: ClientListEnvelope): IntegrationClientList {
  return {
    clients: envelope.data,
    default: envelope.default,
    automatic: envelope.automatic,
    org_default_ref: envelope.org_default_ref,
    default_enforced: envelope.default_enforced,
    overrides: envelope.overrides,
  };
}

/**
 * The working space's client lists of several auths at once (the add action offers one per
 * method), keyed by auth key; an auth whose list is not read, or not loaded yet, is absent.
 * `loading` while one of them is on its way.
 */
export function useSpaceClientLists(
  packageId: string,
  authKeys: readonly string[],
): { lists: Record<string, IntegrationClientList | undefined>; loading: boolean } {
  const scope = useSpaceReadScope("integrations:read");
  const results = useQueries({
    queries: authKeys.map((authKey) =>
      $api.queryOptions(
        "get",
        SPACE_CLIENTS,
        { params: { path: { packageId, authKey }, header: scope.header } },
        { enabled: scope.enabled, select: toClientList },
      ),
    ),
  });
  return {
    lists: Object.fromEntries(authKeys.map((authKey, i) => [authKey, results[i]?.data])),
    loading: clientListsLoading(scope.enabled, results),
  };
}

/** The clients reaching a space, or every client of the organization. New connections use `default`. */
export function useIntegrationClients(
  level: IntegrationClientListLevel,
  packageId: string | undefined,
  authKey: string | undefined,
  /** Reads the list as this space does (a row's space); the working space when omitted. */
  spaceId?: string,
  /** A reconnect: the space list keeps only the clients that connection may be renewed through. */
  connectionId?: string,
) {
  const spaceScope = useSpaceReadScope("integrations:read", spaceId);
  const orgScope = useOrgOnlyScope();
  const path = { packageId: packageId ?? "", authKey: authKey ?? "" };
  const ready = !!packageId && !!authKey;
  const orgPath = orgAuthPath(path);
  // One query per level: literal paths keep the client typed.
  const space = $api.useQuery(
    "get",
    SPACE_CLIENTS,
    {
      params: {
        path,
        header: spaceScope.header,
        ...(connectionId ? { query: { connection_id: connectionId } } : {}),
      },
    },
    {
      enabled: level === "space" && spaceScope.enabled && ready,
      select: toClientList,
    },
  );
  const org = $api.useQuery(
    "get",
    ORG_CLIENTS,
    { params: { path: orgPath, header: orgScope.header } },
    {
      enabled: level === "org" && orgScope.enabled && ready,
      select: toClientList,
    },
  );
  return level === "space" ? space : org;
}

/**
 * Register a custom (BYO-app) client or adopt a platform one; its `access` in the body, its
 * integration's home alone (every space for a platform integration) when absent.
 */
export function useCreateIntegrationOAuthClient() {
  const onSuccess = useClientMutationSuccess();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    // The client form shows a refusal under its fields.
    meta: { errorHandledByCaller: true },
    mutationFn: async (vars: { params: AuthPath; body: CreateOAuthClientBody }) => {
      const { data } = await client.POST(
        "/api/integrations/{packageId}/auths/{authKey}/oauth-clients",
        { ...vars, params: { ...vars.params, header: scopeHeader({ spaceId }) } },
      );
      return data;
    },
    onSuccess,
  });
}

/** Update one custom client in place, by its id (its `client_id` is immutable). */
export function useUpdateIntegrationOAuthClient() {
  const onSuccess = useClientMutationSuccess();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async (vars: { params: ClientPath; body: UpdateOAuthClientBody }) => {
      const { data } = await client.PATCH(
        "/api/integrations/{packageId}/oauth-clients/{clientId}",
        { ...vars, params: { ...vars.params, header: scopeHeader({ spaceId }) } },
      );
      return data;
    },
    onSuccess,
  });
}

/**
 * Replaces a client's whole access. Narrowing withdraws its connections' shares from the spaces
 * left and disables the schedules naming them there.
 */
export function useSetIntegrationOAuthClientAccess() {
  const connectionsChanged = useClientConnectionsChanged();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    // The access dialog shows a refusal above its buttons.
    meta: { errorHandledByCaller: true },
    mutationFn: async ({ params, body }: { params: ClientPath; body: ReachAccess }) => {
      const { data } = await client.PUT(
        "/api/integrations/{packageId}/oauth-clients/{clientId}/access",
        { params: { ...params, header: scopeHeader({ spaceId }) }, body },
      );
      return data;
    },
    onSettled: connectionsChanged,
  });
}

/** Choose the space's default OAuth client for new connections, or `null` to inherit the organization's; existing connections keep the client that minted them. */
export function useSetSpaceDefaultIntegrationClient() {
  const onSuccess = useClientMutationSuccess();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async (vars: { params: AuthPath; body: SetSpaceDefaultClientBody }) => {
      const { data } = await client.PUT(
        "/api/integrations/{packageId}/auths/{authKey}/default-client",
        { ...vars, params: { ...vars.params, header: scopeHeader({ spaceId }) } },
      );
      return data;
    },
    onSuccess,
  });
}

/** Choose the organization's default OAuth client, one reaching every space; a space that chose none inherits it. */
export function useSetOrgDefaultIntegrationClient() {
  const onSuccess = useClientMutationSuccess();
  return useMutation({
    mutationFn: async (vars: { params: AuthPath; body: SetOrgDefaultClientBody }) => {
      const { data } = await client.PUT(
        "/api/org-integrations/{scope}/{name}/auths/{authKey}/default-client",
        { params: { path: orgAuthPath(vars.params.path) }, body: vars.body },
      );
      return data;
    },
    onSuccess,
  });
}

/** Enforce the organization's default OAuth client on every space, or release it. */
export function useSetOrgDefaultClientEnforcement() {
  const onSuccess = useClientMutationSuccess();
  return useMutation({
    mutationFn: async (vars: { params: AuthPath; body: { enforced: boolean } }) => {
      const { data } = await client.PUT(
        "/api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/enforcement",
        { params: { path: orgAuthPath(vars.params.path) }, body: vars.body },
      );
      return data;
    },
    onSuccess,
  });
}

/** Returns spaces to the organization's default client: `POST …/default-client/reset`. */
export function useResetSpaceDefaultClients(packageId: string, authKey: string): OverridesReset {
  const settle = useClientMutationSuccess();
  return useSpacesReset(
    async (spaceIds) =>
      (
        await client.POST(
          "/api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/reset",
          {
            params: { path: orgAuthPath({ packageId, authKey }) },
            body: spacesResetBody(spaceIds),
          },
        )
      ).data,
    settle,
  );
}

/** Also deletes the connections it minted, in every space. */
export function useDeleteIntegrationOAuthClient() {
  const connectionsChanged = useClientConnectionsChanged();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async (vars: { params: ClientPath }) => {
      await client.DELETE("/api/integrations/{packageId}/oauth-clients/{clientId}", {
        params: { ...vars.params, header: scopeHeader({ spaceId }) },
      });
    },
    onSuccess: connectionsChanged,
  });
}

// ─────────────────────────────────────────────
// Admin: block_user_connections + pins + connection metadata
// ─────────────────────────────────────────────

/** A pin of the space's list: a team space's own carries the organization's it replaces, else `null`. */
export type ListedIntegrationPin = IntegrationPin & { organization: AdminPinValue | null };

export function useIntegrationPins(packageId: string | undefined, spaceId?: string) {
  const scope = useSpaceReadScope("integrations:read", spaceId);
  return $api.useQuery(
    "get",
    "/api/integrations/{packageId}/pins",
    {
      params: { path: { packageId: packageId ?? "" }, header: scope.header },
    },
    {
      enabled: scope.enabled && !!packageId,
      select: (envelope): ListedIntegrationPin[] => envelope.data,
    },
  );
}

/** The space's agents that declare this integration as a dependency (feeds the "pin a new agent" picker). */
export function useAgentsConsumingIntegration(packageId: string | undefined, spaceId?: string) {
  const scope = useSpaceReadScope("integrations:read", spaceId);
  return $api.useQuery(
    "get",
    "/api/integrations/{packageId}/consuming-agents",
    {
      params: { path: { packageId: packageId ?? "" }, header: scope.header },
    },
    {
      enabled: scope.enabled && !!packageId,
      select: (envelope): ConsumingAgentSummary[] => envelope.data,
    },
  );
}

/** Either level's refusal holds, and nobody is exempt from it. */
export function refusesBroaderConnections(
  detail: Pick<IntegrationDetailWire, "refuse_broader_connections" | "organization">,
): boolean {
  return detail.refuse_broader_connections || detail.organization.refuse_broader_connections;
}

type IntegrationSettingsBody =
  paths["/api/integrations/{packageId}/settings"]["patch"]["requestBody"]["content"]["application/json"];

export function useUpdateIntegrationSettings() {
  const qc = useQueryClient();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async ({
      params,
      body,
    }: {
      params: { path: { packageId: string } };
      body: IntegrationSettingsBody;
    }) => {
      const { data } = await client.PATCH("/api/integrations/{packageId}/settings", {
        params: { ...params, header: scopeHeader({ spaceId }) },
        body,
      });
      return data;
    },
    onSuccess: () => {
      void invalidatePaths(qc, ["/api/integrations/{packageId}"]);
      void invalidateOrgPackageSettings(qc);
    },
  });
}

/** Writes an agent's admin pin of `packageId` at `level`: the working space's, or the organization's. */
export function useUpsertAdminPin(packageId: string, level: SettingLevel) {
  const qc = useQueryClient();
  const { header } = useOrgOnlyScope();
  const spaceId = useCurrentSpaceId();
  // The body is the WHOLE pin, its set and its additions flag (built by `pinDraftVerdict`): this write
  // replaces both, an absent flag closing the pin.
  return useMutation({
    // The pin form shows a refusal under its fields.
    meta: { errorHandledByCaller: true },
    mutationFn: async ({
      agentPackageId,
      body,
    }: {
      agentPackageId: string;
      body: AdminPinBody;
    }) => {
      // Admin pins top the resolver cascade: every readiness verdict moves with them.
      if (level === "space") {
        await client.PUT("/api/integrations/{packageId}/pins/{agentPackageId}", {
          params: { path: { packageId, agentPackageId }, header: scopeHeader({ spaceId }) },
          body,
        });
        return invalidateIntegrationQueries(qc);
      }
      const answer = await client.PUT(ORG_PIN, {
        ...orgPinRequest(packageId, agentPackageId),
        body,
      });
      const read = orgPinRead(packageId, agentPackageId, header);
      return settleGovernanceWrite(
        qc,
        answer.data!,
        $api.queryOptions("get", ORG_PIN, read).queryKey,
      );
    },
  });
}

/** Removes an agent's admin pin of `packageId` at `level`: the working space's, or the organization's. */
export function useDeleteAdminPin(packageId: string, level: SettingLevel) {
  const qc = useQueryClient();
  const { header } = useOrgOnlyScope();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async (agentPackageId: string) => {
      if (level === "space") {
        const answer = await client.DELETE("/api/integrations/{packageId}/pins/{agentPackageId}", {
          params: { path: { packageId, agentPackageId }, header: scopeHeader({ spaceId }) },
        });
        return settleGovernanceWrite(qc, answer.data!);
      }
      const answer = await client.DELETE(ORG_PIN, orgPinRequest(packageId, agentPackageId));
      const read = orgPinRead(packageId, agentPackageId, header);
      return settleGovernanceWrite(
        qc,
        answer.data!,
        $api.queryOptions("get", ORG_PIN, read).queryKey,
      );
    },
  });
}

// ─── Org default connection (cross-agent governance) ───────────────────────

/** The default in force in the working space: its own, or the organization's (`level`). */
export function useSpaceIntegrationDefault(packageId: string | undefined) {
  const scope = useSpaceReadScope("integrations:read");
  return $api.useQuery(
    "get",
    "/api/integrations/{packageId}/default",
    {
      params: { path: { packageId: packageId ?? "" }, header: scope.header },
    },
    {
      enabled: scope.enabled && !!packageId,
      // A 204 (no default set) maps to null.
      select: (data): SpaceIntegrationDefault | null => data ?? null,
    },
  );
}

/**
 * Writes the default of `packageId` at `level` — the WHOLE set, which replaces it — or removes it
 * (`null`): the working space's own, or the organization's.
 */
export function useSaveIntegrationDefault(packageId: string, level: SettingLevel) {
  const qc = useQueryClient();
  const { header } = useOrgOnlyScope();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    // An enforced default turned soft, or removed, disables the schedules that only narrowed it;
    // agent-page picker verdicts depend on the default.
    mutationFn: async (body: StoredDefault | null) => {
      if (level === "space") {
        const path = "/api/integrations/{packageId}/default";
        const init = { params: { path: { packageId }, header: scopeHeader({ spaceId }) } };
        const answer = await (body
          ? client.PUT(path, { ...init, body })
          : client.DELETE(path, init));
        return settleGovernanceWrite(qc, answer.data!);
      }
      const init = orgIntegrationRequest(packageId);
      const answer = await (body
        ? client.PUT(ORG_DEFAULT, { ...init, body })
        : client.DELETE(ORG_DEFAULT, init));
      const read = orgDefaultRead(packageId, header);
      return settleGovernanceWrite(
        qc,
        answer.data!,
        $api.queryOptions("get", ORG_DEFAULT, read).queryKey,
      );
    },
  });
}

/** The change feed re-reads what the new label moves (`lib/change-feed.ts`). */
export function useRenameIntegrationConnection() {
  return $api.useMutation("patch", "/api/integrations/{packageId}/connections/{connectionId}");
}

/**
 * Share a connection into a space (idempotent) or withdraw it, through a space's door or the
 * account's. Pending until the refetched sharing lands, so the share editor never re-enables on
 * stale state. Withdrawing disables other actors' schedules naming the connection.
 */
export function useConnectionShare(
  op: "share" | "unshare",
  packageId?: string,
  doorSpaceId?: string,
) {
  const pageSpaceId = useCurrentSpaceId();
  const door = doorSpaceId ?? pageSpaceId;
  return useMutation({
    mutationFn: async ({ connectionId, spaceId }: { connectionId: string; spaceId: string }) => {
      if (packageId) {
        const path = "/api/integrations/{packageId}/connections/{connectionId}/shares/{spaceId}";
        const init = {
          params: {
            path: { packageId, connectionId, spaceId },
            header: scopeHeader({ spaceId: door }),
          },
        };
        await (op === "share" ? client.PUT(path, init) : client.DELETE(path, init));
      } else {
        const path = "/api/me/connections/{connectionId}/shares/{spaceId}";
        const init = { params: { path: { connectionId, spaceId } } };
        await (op === "share" ? client.PUT(path, init) : client.DELETE(path, init));
      }
    },
  });
}

/**
 * Who a connection reaches, for its owner, through a space's door (`packageId` set, read from
 * `spaceId`) or the account's (`orgId`, the connection's organization). Read only while `enabled`.
 */
export function useConnectionAudience(
  connectionId: string,
  door: { packageId?: string; orgId: string | null; spaceId: string | null },
  enabled: boolean,
) {
  const header = scopeHeader(door);
  // The account's route names no organization: the persona rides in the init (key).
  const persona = personaInit(door.orgId, useViewAsHeaderFor(door.orgId));
  // One query per door: literal paths keep the client typed.
  const viaSpace = $api.useQuery(
    "get",
    "/api/integrations/{packageId}/connections/{connectionId}/audience",
    { params: { path: { packageId: door.packageId ?? "", connectionId }, header } },
    { enabled: enabled && !!door.packageId, staleTime: 60_000 },
  );
  const viaAccount = $api.useQuery(
    "get",
    "/api/me/connections/{connectionId}/audience",
    { params: { path: { connectionId }, header: { "X-Org-Id": header["X-Org-Id"] } }, ...persona },
    { enabled: enabled && !door.packageId, staleTime: 60_000 },
  );
  return door.packageId ? viaSpace : viaAccount;
}

/** Replaces a connection's whole access through a space's door or the account's. */
export function useSetConnectionAccess(packageId?: string, doorSpaceId?: string) {
  const pageSpaceId = useCurrentSpaceId();
  const door = doorSpaceId ?? pageSpaceId;
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async ({ connectionId, body }: { connectionId: string; body: ReachAccess }) => {
      if (packageId) {
        await client.PUT("/api/integrations/{packageId}/connections/{connectionId}/access", {
          params: { path: { packageId, connectionId }, header: scopeHeader({ spaceId: door }) },
          body,
        });
      } else {
        await client.PUT("/api/me/connections/{connectionId}/access", {
          params: { path: { connectionId } },
          body,
        });
      }
    },
  });
}
