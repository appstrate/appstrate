// SPDX-License-Identifier: Apache-2.0

import { useRef, useState } from "react";
import {
  useMutation,
  useQueryClient,
  type MutationMeta,
  type QueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import type { QuestionReply } from "@appstrate/core/question";
import type { EnrichedRun } from "@appstrate/shared-types";
import { client, type components, type paths } from "../api/client";
import { ApiError, isTransientError } from "../api/errors";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import type { PackageType } from "./use-packages";
import { invalidateIntegrationQueries } from "./use-integrations";
import { splitPackageRef } from "../lib/package-paths";
import { isSpaceId, RUN_THREAD_HASH, runRest, type SpaceId } from "../lib/addresses";
import { isTalkedTo } from "../lib/exchange-message";
import { conversationKey } from "../lib/run-conversation";
import { scopeHeader } from "../lib/scoping-headers";
import i18n from "../i18n";
import {
  packageKeys,
  agentsKeys,
  runKeys,
  paginatedRunsKeys,
  runConversationKeys,
  runTreeKeys,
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
import { useRunThreadLink } from "./use-run-page-href";
import { useAllSpaces, useCurrentOrgId, useCurrentSpaceId, useStudioPath } from "./use-scope";

// The positional families of `lib/query-keys.ts`: use-global-run-sync.ts writes run events into
// ["run"] alone, and invalidates the others by prefix, as these mutations do.

/** Both members are FULL replacements (an omitted key is cleared): always send the pair. */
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

function useRunAgent(packageId: string, meta?: MutationMeta) {
  const qc = useQueryClient();
  const toastWarnings = useLaunchWarningsToast();
  return useMutation({
    meta,
    mutationFn: async ({ launch, spaceId }: { launch: RunLaunch; spaceId: string | null }) => {
      const { data } = await client.POST(
        "/api/agents/{scope}/{name}/run",
        runAgentRequest(packageId, launch, spaceId),
      );
      return data!;
    },
    onSuccess: (data, { spaceId }) => {
      // Stale, not refetched: every launch leaves for the run's own page.
      qc.invalidateQueries({ queryKey: paginatedRunsKeys.all, refetchType: "none" });
      toastWarnings({ kind: "run" }, packageId, data.warnings, spaceId);
    },
  });
}

/** Under « Tous les espaces » none (the page stays there); else the run's own space. */
export function launchedRunSpace(
  allSpaces: boolean,
  runSpaceId: string | null | undefined,
): SpaceId | undefined {
  return !allSpaces && isSpaceId(runSpaceId) ? runSpaceId : undefined;
}

/**
 * The one way the SPA launches a run, in the space each launch names, one at a time: `start` sends
 * the launch, and the slot is held until it settles. A `409 missing_integration_connection` is a
 * question: the refused launch is kept for `RunLaunchRecovery`, and `retry` replays it there, as
 * `again` makes it.
 *
 * `ask` raises it before any request from a held readiness verdict; `next` is what answering does.
 * The server still judges the launch: a stale verdict ends in the 409 above.
 */
function useLauncher<L>(
  start: (launch: L, spaceId: string | null) => Promise<unknown>,
  again: (launch: L, errors: LaunchRefusal["errors"]) => L,
) {
  const [refusal, setRefusal] = useState<
    | (LaunchRefusal & {
        attempt: number;
        beforeLaunch: boolean;
        resumes: boolean;
        spaceId: string | null;
      })
    | null
  >(null);
  const replay = useRef<{ launch: L; spaceId: string | null } | null>(null);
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

  const send = (launch: L, spaceId: string | null) => {
    flight.run(() => start(launch, spaceId), {
      onSuccess: () => setRefusal(null),
      // The mutation cache reports every failure; this picks up the 409.
      onError: (err) => {
        const refused = launchRefusal(err);
        if (!refused) return;
        raise(refused, spaceId, false);
        replay.current = { launch: again(launch, refused.errors), spaceId };
      },
    });
  };

  return {
    isPending,
    refusal,
    /** The answer to the pending question is a step before the launch (the input form), not the launch. */
    resumes: refusal?.resumes ?? false,
    launch: send,
    ask: (known: LaunchRefusal, next: L | (() => void), spaceId: string | null) => {
      if (typeof next === "function") {
        resume.current = next as () => void;
      } else {
        resume.current = null;
        replay.current = { launch: again(next, known.errors), spaceId };
      }
      raise(known, spaceId, true, typeof next === "function");
    },
    retry: () => {
      const next = resume.current;
      if (!next) {
        if (replay.current) send(replay.current.launch, replay.current.spaceId);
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

/** Launches a saved agent, and leaves for the run's page: its Journal, for an agent made to be talked to. */
export function useRunLauncher(packageId: string) {
  const runAgent = useRunAgent(packageId);
  const studio = useStudioPath();
  const allSpaces = useAllSpaces();
  const navigate = useNavigate();
  return useLauncher<RunLaunch>(
    (launch, spaceId) =>
      runAgent.mutateAsync({ launch, spaceId }).then((run) => {
        const page = studio(runRest(packageId, run.id), launchedRunSpace(allSpaces, run.spaceId));
        navigate(isTalkedTo(run) ? page + RUN_THREAD_HASH : page);
      }),
    retryLaunch,
  );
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

/** `meta`: the import modal answers a refusal itself (overwrite and integrity prompts). */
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
    onSuccess: () => void refreshRuns(qc),
  });
}

/** What a run a member settles moves; settled once what is on screen has read it. */
function refreshRuns(qc: QueryClient): Promise<unknown> {
  return Promise.all([
    ...[runKeys.all, paginatedRunsKeys.all, runTreeKeys.all, runConversationKeys.all].map(
      (queryKey) => qc.invalidateQueries({ queryKey }),
    ),
    invalidatePaths(qc, ["/api/orgs/{orgId}/runs"]),
  ]);
}

type ExchangeRun = Pick<EnrichedRun, "id" | "packageId" | "spaceId">;

/**
 * Opens the Journal of the run just launched, in place of the one it continues, unless the reader left
 * the page they sent it from (`sentFrom`, its path). Its page starts from what the launch answered:
 * nothing on screen waits for it.
 */
function useOpenNextRun() {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const navigate = useNavigate();
  const threadHref = useRunThreadLink();
  return (launched: EnrichedRun, sentFrom: string) => {
    qc.setQueryData(runKeys.detail(orgId, launched.spaceId, launched.id), launched);
    const href = threadHref(launched);
    if (href && window.location.pathname === sentFrom) navigate(href, { replace: true });
    // The lists follow the run as it goes (`useGlobalRunSync`).
    return qc.invalidateQueries({
      queryKey: runConversationKeys.of(orgId, conversationKey(launched)),
    });
  };
}

/**
 * Where what settles a question stands: on its way, taken (though the page may not have read it yet),
 * or refused. Of one that failed without a refusal, only the run read again tells: it is still on its
 * way. Told even once the question has left the screen.
 */
export type SettleState = "sending" | "taken" | "refused";
type OnSettle<Sent> = { onSettle: (state: SettleState, sent: Sent) => void };

/** `settle` a question, then what follows from it on the page it was sent from (`sentFrom`, its path). */
function useSettleQuestion<Sent, Settled>({
  onSettle,
  settle,
  then,
  meta,
}: OnSettle<Sent> & {
  settle: (sent: Sent) => Promise<Settled>;
  then: (settled: Settled, sentFrom: string) => Promise<unknown>;
  meta?: MutationMeta;
}) {
  const qc = useQueryClient();
  return useMutation({
    meta,
    mutationFn: settle,
    onMutate: (sent) => {
      onSettle("sending", sent);
      return window.location.pathname;
    },
    onSuccess: (settled, sent, sentFrom) => {
      onSettle("taken", sent);
      // Stale, not refetched: the change feed moves the list on screen.
      void qc.invalidateQueries({ queryKey: paginatedRunsKeys.all, refetchType: "none" });
      return then(settled, sentFrom);
    },
    onError: (err, sent) => {
      const uncertain = isTransientError(err);
      if (!uncertain) onSettle("refused", sent);
      // Settled first elsewhere, or perhaps by this: the page reads how.
      if (uncertain || (err instanceof ApiError && SETTLED_CODES.has(err.code))) {
        void refreshRuns(qc);
      }
    },
  });
}
const SETTLED_CODES: ReadonlySet<string> = new Set([
  "run_already_answered",
  "run_not_awaiting_answer",
]);

export function useAnswerRun(run: ExchangeRun, { onSettle }: OnSettle<QuestionReply>) {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const open = useOpenNextRun();
  const toastWarnings = useLaunchWarningsToast();
  const { mutateAsync, error } = useSettleQuestion({
    onSettle,
    // Said where the question is.
    meta: { errorHandledByCaller: true },
    settle: async (reply: QuestionReply) => {
      const { data } = await client.POST("/api/runs/{id}/answer", {
        params: { path: { id: run.id }, header: scopeHeader({ spaceId: run.spaceId }) },
        body: reply,
      });
      return data!;
    },
    then: (launched, sentFrom) => {
      if (run.packageId) {
        toastWarnings({ kind: "run" }, run.packageId, launched.warnings, run.spaceId);
      }
      return Promise.all([
        open(launched, sentFrom),
        qc.invalidateQueries({ queryKey: runKeys.detail(orgId, run.spaceId, run.id) }),
      ]);
    },
  });
  const launcher = useLauncher<QuestionReply>(
    (reply) => mutateAsync(reply),
    (reply) => reply,
  );
  return { ...launcher, error };
}

export function useAbandonRun({ onSettle }: OnSettle<ExchangeRun>) {
  const qc = useQueryClient();
  return useSettleQuestion({
    onSettle,
    settle: async (run: ExchangeRun) => {
      const { data } = await client.POST("/api/runs/{id}/abandon", {
        params: { path: { id: run.id }, header: scopeHeader({ spaceId: run.spaceId }) },
      });
      return data!;
    },
    then: () => refreshRuns(qc),
  });
}

/** Goes on with the exchange `run` ends by a message in `field`, at the version `run` executed. */
export function useSendMessage(
  run: Pick<EnrichedRun, "id" | "packageId" | "spaceId" | "version_ref">,
  field: string,
  { onSent }: { onSent: () => void },
) {
  const open = useOpenNextRun();
  const runAgent = useRunAgent(run.packageId ?? "", { errorHandledByCaller: true });
  const launcher = useLauncher<RunLaunch>(async (launch, spaceId) => {
    const sentFrom = window.location.pathname;
    const launched = await runAgent.mutateAsync({ launch, spaceId });
    onSent();
    await open(launched, sentFrom);
  }, retryLaunch);
  // The page holds it from one run to the next: what it was refused is said under the run it was for.
  const here = runAgent.variables?.launch.previous_response_id === run.id;
  return {
    ...launcher,
    refusal: here ? launcher.refusal : null,
    error: here ? runAgent.error : null,
    send: (message: string) =>
      launcher.launch(
        { input: { [field]: message }, previous_response_id: run.id, version: run.version_ref },
        run.spaceId,
      ),
  };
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
    onSuccess: ({ messages_kept }) => {
      if (messages_kept > 0) {
        toast.success(i18n.t("agents:detail.clearRunsKept", { count: messages_kept }));
      }
      qc.invalidateQueries({ queryKey: paginatedRunsKeys.all });
      qc.invalidateQueries({ queryKey: runTreeKeys.all });
      qc.invalidateQueries({ queryKey: runConversationKeys.all });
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
            // Assert only the manifest across the dynamic-object → strict manifest boundary, here
            // and in the two cases below; the server validates it.
            body: {
              ...agentBody,
              manifest: agentBody.manifest as components["schemas"]["AgentManifest"],
            },
          });
          return data!;
        }
        case "skill": {
          const skillBody = body as CreatePackageBody<"skill">;
          const { data } = await client.POST("/api/packages/skills", {
            params: { header: scopeHeader({ spaceId }) },
            body: {
              ...skillBody,
              manifest: skillBody.manifest as components["schemas"]["SkillManifest"],
            },
          });
          return data!;
        }
        case "integration": {
          const { data } = await client.POST("/api/packages/integrations", {
            params: { header: scopeHeader({ spaceId }) },
            body: {
              ...body,
              manifest: body.manifest as components["schemas"]["IntegrationManifest"],
            },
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

/** Its kind's lists, and the library its sheet finds it in. */
export function invalidateCreatedPackage(qc: QueryClient, type: PackageType): void {
  qc.invalidateQueries({ queryKey: packageKeys.all });
  void invalidateLibraries(qc);
  if (type === "agent") qc.invalidateQueries({ queryKey: agentsKeys.all });
  if (type === "integration") void invalidateIntegrationQueries(qc);
}

type UpdatePackageBody = NonNullable<
  paths[`/api/packages/${(typeof PACKAGE_TYPE_ROUTE_SEGMENT)[PackageType]}/{scope}/{name}`]["patch"]["requestBody"]
>["content"]["application/json"];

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
        // The same boundary as a creation: the editor holds a dynamic object, the server validates it.
        body: body as UpdatePackageBody,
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
