// SPDX-License-Identifier: Apache-2.0

import { useRef, useState } from "react";
import {
  useMutation,
  useQueryClient,
  type MutationMeta,
  type QueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { client, type components } from "../api/client";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import type { PackageType } from "./use-packages";
import { invalidateIntegrationQueries } from "./use-integrations";
import { splitPackageRef } from "../lib/package-paths";
import { isSpaceId, runRest, type SpaceId } from "../lib/addresses";
import { scopeHeader } from "../lib/scoping-headers";
import i18n from "../i18n";
import {
  packageKeys,
  agentsKeys,
  runKeys,
  paginatedRunsKeys,
  invalidateLibraries,
  invalidatePackageFiles,
  invalidatePackageCaches,
  invalidateVersionInfo,
  invalidatePaths,
  invalidateOrgPackageSettings,
} from "../lib/query-keys";
import {
  launchFlight,
  launchRefusal,
  retryLaunch,
  runAgentRequest,
  type LaunchRefusal,
  type RunLaunch,
} from "../lib/run-launch";
import { useLaunchWarningsToast } from "./use-launch-warnings-toast";
import { useAllSpaces, useCurrentSpaceId, useStudioPath } from "./use-scope";

// Run-cache keys (["paginated-runs"], ["run"]) are PINNED legacy keys: use-global-run-sync.ts
// patches them from SSE. Package/agent keys stay legacy too (see use-packages.ts).

/**
 * Persists the editor layer of input resolution, in the page's space; both members are FULL
 * replacements (an omitted key is cleared), so always send the pair.
 */
export function useSaveInputSettings(packageId: string) {
  const qc = useQueryClient();
  const spaceId = useCurrentSpaceId();
  return useMutation({
    mutationFn: async (settings: { values: Record<string, unknown>; locked_fields: string[] }) => {
      const { data } = await client.PUT("/api/agents/{scope}/{name}/input-settings", {
        params: { path: splitPackageRef(packageId), header: scopeHeader({ spaceId }) },
        body: settings,
      });
      return data!;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: packageKeys.family("agents") });
      void invalidateOrgPackageSettings(qc);
    },
  });
}

/** Launches `packageId` in the space each launch names (`runAgentRequest`). */
function useRunAgent(packageId: string) {
  const qc = useQueryClient();
  const toastWarnings = useLaunchWarningsToast();
  return useMutation({
    mutationFn: async ({ launch, spaceId }: { launch: RunLaunch; spaceId: string | null }) => {
      const { data } = await client.POST(
        "/api/agents/{scope}/{name}/run",
        runAgentRequest(packageId, launch, spaceId),
      );
      return data!;
    },
    onSuccess: (data) => {
      // Stale, not refetched: every launch leaves for the run's own page.
      qc.invalidateQueries({ queryKey: paginatedRunsKeys.all, refetchType: "none" });
      toastWarnings({ kind: "run" }, packageId, data.warnings);
    },
  });
}

/**
 * The space a launched run's page opens in: under « Tous les espaces » none, the page staying
 * there (spec §5.1); anywhere else the run's own space, never the scope a package sheet's links
 * remember.
 */
export function launchedRunSpace(
  allSpaces: boolean,
  runSpaceId: string | null | undefined,
): SpaceId | undefined {
  return !allSpaces && isSpaceId(runSpaceId) ? runSpaceId : undefined;
}

/**
 * The one way the SPA launches a run, each launch in the space it names (`spaceId`: the run's,
 * the one an action acts in). A `409 missing_integration_connection` is a question: the launcher
 * keeps the refused launch, its space and errors for `RunLaunchRecovery`, and `retry` replays it
 * there without its own connection pick for the refused integrations (`retryLaunch`).
 *
 * `ask` raises it before any request from a held readiness verdict; `next` is what answering does.
 * The server still judges the launch: a stale verdict ends in the 409 above.
 *
 * A launch leaves for the run's page, in `launchedRunSpace`.
 */
export function useRunLauncher(packageId: string) {
  const runAgent = useRunAgent(packageId);
  const studio = useStudioPath();
  const allSpaces = useAllSpaces();
  const navigate = useNavigate();
  const [refusal, setRefusal] = useState<
    | (LaunchRefusal & {
        attempt: number;
        beforeLaunch: boolean;
        resumes: boolean;
        /** The space the refused launch was sent to, where its recovery connects. */
        spaceId: string | null;
      })
    | null
  >(null);
  const replay = useRef<{ launch: RunLaunch; spaceId: string | null }>({
    launch: {},
    spaceId: null,
  });
  const resume = useRef<(() => void) | null>(null);
  const [isPending, setIsPending] = useState(false);
  const [flight] = useState(() => launchFlight(setIsPending));

  const raise = (
    refused: LaunchRefusal,
    spaceId: string | null,
    beforeLaunch: boolean,
    resumes = false,
  ) =>
    setRefusal((previous) => ({
      ...refused,
      spaceId,
      beforeLaunch,
      resumes,
      attempt: (previous?.attempt ?? 0) + 1,
    }));

  const send = (launch: RunLaunch, spaceId: string | null) => {
    flight.run(
      () =>
        runAgent.mutateAsync({ launch, spaceId }).then((run) => {
          navigate(studio(runRest(packageId, run.id), launchedRunSpace(allSpaces, run.spaceId)));
        }),
      {
        onSuccess: () => setRefusal(null),
        // The mutation cache reports every failure; this picks up the 409.
        onError: (err) => {
          const refused = launchRefusal(err);
          if (!refused) return;
          raise(refused, spaceId, false);
          replay.current = { launch: retryLaunch(launch, refused.errors), spaceId };
        },
      },
    );
  };

  return {
    isPending,
    refusal,
    /** The answer to the pending question is a step before the launch (the input form), not the launch. */
    resumes: refusal?.resumes ?? false,
    launch: send,
    ask: (known: LaunchRefusal, next: RunLaunch | (() => void), spaceId: string | null) => {
      if (typeof next === "function") {
        resume.current = next;
      } else {
        resume.current = null;
        replay.current = { launch: retryLaunch(next, known.errors), spaceId };
      }
      raise(known, spaceId, true, typeof next === "function");
    },
    retry: () => {
      const next = resume.current;
      if (!next) {
        send(replay.current.launch, replay.current.spaceId);
        return;
      }
      resume.current = null;
      setRefusal(null);
      next();
    },
    dismiss: () => {
      // A retry still in flight must not reopen the modal.
      flight.forget();
      resume.current = null;
      setRefusal(null);
    },
  };
}

export type RunLauncher = ReturnType<typeof useRunLauncher>;

/** What every import door answers, a bundle included: the package to open (its root). */
export interface ImportedPackage {
  packageId: string;
  type: string;
  version?: string;
  warnings?: string[];
}

/** After an import: refresh every package cache and surface the non-blocking import-time warnings. */
function afterImport(qc: QueryClient, data: { type: string; warnings?: string[] }) {
  refreshPackageLists(qc, data.type);
  for (const message of data.warnings ?? []) toast.warning(message);
}

/**
 * After a package write made outside an editor (an import, the chat): refresh
 * every package cache, the integration ones when it may be an integration
 * (`type` unknown: refresh them too), and the libraries.
 */
export function refreshPackageLists(qc: QueryClient, type?: string) {
  // An import REPLACES the draft artifact: without the file caches the explorer shows the pre-import index.
  invalidatePackageCaches(qc);
  if (type === undefined || type === "integration") void invalidateIntegrationQueries(qc);
  // The library feeds the integration editor's picker, which imports in place.
  void invalidateLibraries(qc);
}

/**
 * `meta`: the import modal answers a refusal itself (overwrite and integrity prompts). Into the
 * space each import names, the one its dialog was opened for.
 */
export function useImportPackage(meta?: MutationMeta) {
  const qc = useQueryClient();
  return useMutation({
    meta,
    mutationFn: async ({
      file,
      force,
      type,
      spaceId,
    }: {
      file: File;
      force?: boolean;
      spaceId: string;
      /** The type imported for: an archive of another type is refused before anything is written. */
      type?: PackageType;
    }): Promise<ImportedPackage> => {
      const fd = new FormData();
      fd.append("file", file);
      // Multi-package bundles route to a different endpoint; the
      // single-package import endpoint can't decode them. Detect by
      // extension so users can drag both kinds into the same modal.
      if (file.name.toLowerCase().endsWith(".afps-bundle")) {
        const { data } = await client.POST("/api/packages/import-bundle", {
          params: { query: { type }, header: scopeHeader({ spaceId }) },
          // Multipart gap: the generated body types the binary part as `string`; FormData passes through the serializer.
          body: { file },
          bodySerializer: () => fd,
        });
        return {
          packageId: data!.root_package_id,
          type: data!.root_type,
          version: data!.root_version,
          warnings: data!.warnings,
        };
      }
      const { data } = await client.POST("/api/packages/import", {
        params: {
          query: { force: force || undefined, type },
          header: scopeHeader({ spaceId }),
        },
        // Multipart gap — see above.
        body: { file },
        bodySerializer: () => fd,
      });
      return data!;
    },
    onSuccess: (data) => afterImport(qc, data),
  });
}

/** Into the space each import names, the one its dialog was opened for. */
export function useImportFromGithub() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async ({
      url,
      type,
      spaceId,
    }: {
      url: string;
      type?: PackageType;
      spaceId: string;
    }) => {
      const { data } = await client.POST("/api/packages/import-github", {
        params: { query: { type }, header: scopeHeader({ spaceId }) },
        body: { url },
      });
      return data!;
    },
    onSuccess: (data) => afterImport(qc, data),
  });
}

/** Cancels a run, in `spaceId` when it is not the working space's (a conversation's run). */
export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (run: { id: string; spaceId?: string }) => {
      const { data } = await client.POST("/api/runs/{id}/cancel", {
        params: { path: { id: run.id }, header: scopeHeader({ spaceId: run.spaceId }) },
      });
      return data!;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: runKeys.all });
      qc.invalidateQueries({ queryKey: paginatedRunsKeys.all });
      void invalidatePaths(qc, ["/api/orgs/{orgId}/runs"]);
    },
  });
}

/** Deletes an agent's completed runs in `spaceId` (the route is per space). */
export function useDeleteAgentRuns(packageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (spaceId: string) => {
      const { data } = await client.DELETE("/api/agents/{scope}/{name}/runs", {
        params: { path: splitPackageRef(packageId), header: scopeHeader({ spaceId }) },
      });
      return data!;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: paginatedRunsKeys.all });
      qc.invalidateQueries({ queryKey: packageKeys.family("agents") });
      qc.invalidateQueries({ queryKey: agentsKeys.all });
    },
  });
}

// --- Memory mutations (unified persistence) ---

// --- Package (skill/tool) create/update mutations ---

/**
 * Exactly the keys the creation dialog sends: the create schemas are `.strict()`, so an unmodelled
 * key is a 400. An integration's content is optional and it alone may skip its initial version.
 */
type CreatePackageBody<T extends PackageType> = T extends "integration"
  ? { manifest: Record<string, unknown>; content?: string; publish?: false }
  : { manifest: Record<string, unknown>; content: string };

/** Creates a package of `type` in `spaceId`, the space its dialog names. */
export function useCreatePackage<T extends PackageType>(type: T, spaceId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async (
      body: CreatePackageBody<T>,
    ): Promise<{ id: string; version_count?: number }> => {
      switch (type) {
        case "agent": {
          const agentBody = body as CreatePackageBody<"agent">;
          const { data } = await client.POST("/api/packages/agents", {
            params: { header: scopeHeader({ spaceId }) },
            // Assert only the manifest across the dynamic-object → strict `AgentManifest` boundary; the server validates it.
            body: {
              ...agentBody,
              manifest: agentBody.manifest as components["schemas"]["AgentManifest"],
            },
          });
          return data!;
        }
        case "skill": {
          const { data } = await client.POST("/api/packages/skills", {
            params: { header: scopeHeader({ spaceId }) },
            body: body as CreatePackageBody<"skill">,
          });
          return data!;
        }
        case "integration": {
          const { data } = await client.POST("/api/packages/integrations", {
            params: { header: scopeHeader({ spaceId }) },
            body,
          });
          return data!;
        }
      }
    },
    onSuccess: (data, body) => {
      // The create route skips the initial version when the publish gate would refuse it; a
      // create that asked for no version expects none.
      if (data.version_count === 0 && !("publish" in body && body.publish === false))
        toast.warning(i18n.t("agents:editor.createdUnpublished"));
      invalidateCreatedPackage(qc, type);
    },
  });
}

/** What a package's creation changes: its kind's lists, and the library its sheet finds it in. */
export function invalidateCreatedPackage(qc: QueryClient, type: PackageType): void {
  qc.invalidateQueries({ queryKey: packageKeys.all });
  void invalidateLibraries(qc);
  if (type === "agent") qc.invalidateQueries({ queryKey: agentsKeys.all });
  if (type === "integration") void invalidateIntegrationQueries(qc);
}

/** Saves the draft in the page's space (under « Tous les espaces », the one its page reads in). */
export function useUpdatePackage(type: PackageType, packageId: string) {
  const qc = useQueryClient();
  const spaceId = useCurrentSpaceId();
  const segment = PACKAGE_TYPE_ROUTE_SEGMENT[type];
  return useMutation({
    // Callers build `body` via `packageUpdateBody` and never send `content`: the primary file is written as a file operation.
    meta: { errorHandledByCaller: true },
    mutationFn: async ({
      etag,
      body,
    }: {
      /** The draft version the edit is based on: sent as `If-Match`. */
      etag: string;
      body: {
        manifest: Record<string, unknown>;
        operations?: import("../lib/package-file-tree").PackageFileWriteOperation[];
      };
    }): Promise<{ id: string; etag: string | null }> => {
      const { data, response } = await client.PATCH(`/api/packages/${segment}/{scope}/{name}`, {
        params: {
          path: splitPackageRef(packageId),
          header: { "If-Match": etag, ...scopeHeader({ spaceId }) },
        },
        body,
      });
      return { id: data!.id, etag: response.headers.get("ETag") };
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: packageKeys.all });
      // The saved bytes ARE what the Files tab shows.
      invalidatePackageFiles(qc);
      if (type === "agent") qc.invalidateQueries({ queryKey: agentsKeys.all });
      // An agent's tools drive the required OAuth scopes, so agent edits change the connection
      // verdicts too (e.g. insufficient_scopes): invalidate the integrations subtree for them as well.
      if (type === "agent" || type === "integration") {
        void invalidateIntegrationQueries(qc);
      }
      void invalidateVersionInfo(qc);
      // The library rows show the draft's name and description: the sheet and the catalogue.
      void invalidateLibraries(qc);
    },
  });
}
