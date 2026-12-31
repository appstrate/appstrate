// SPDX-License-Identifier: Apache-2.0

import { useContext, useLayoutEffect, useRef, useState } from "react";
import {
  useMutation,
  useMutationState,
  useQueryClient,
  type MutationMeta,
  type QueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { useStore } from "zustand";
import type { QuestionReply } from "@appstrate/core/question";
import type { EnrichedRun } from "@appstrate/shared-types";
import { client, type components, type paths } from "../api/client";
import { ApiError } from "../api/errors";
import { PACKAGE_TYPE_ROUTE_SEGMENT } from "@appstrate/core/package-files";
import { renewed } from "@appstrate/ui/composer/uploads";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { PackageType } from "./use-packages";
import { invalidateIntegrationQueries } from "./use-integrations";
import { toastError } from "../lib/mutation-error";
import { splitPackageRef } from "../lib/package-paths";
import { isForbidden } from "../lib/query-client";
import { isSpaceId, runRest, type SpaceId } from "../lib/addresses";
import { exchangeKey } from "../lib/run-exchange";
import { followRunUpdates } from "../lib/run-updates";
import { namedTab } from "../lib/run-panel";
import { scopeHeader } from "../lib/scoping-headers";
import i18n from "../i18n";
import {
  packageKeys,
  agentsKeys,
  runKeys,
  paginatedRunsKeys,
  runExchangeKeys,
  runTreeKeys,
  invalidateLibraries,
  invalidatePackageFiles,
  invalidatePackageCaches,
  invalidateVersionInfo,
  invalidatePaths,
  invalidateOrgPackageSettings,
  invalidateRunDetails,
} from "../lib/query-keys";
import {
  launchDraftKey,
  launchFlight,
  launchRefusal,
  rerunDraftKey,
  retryLaunch,
  runAgentRequest,
  type ConnectionPicks,
  type LaunchRefusal,
  type LaunchContent,
  type RunLaunch,
} from "../lib/run-launch";
import { drafts, uploads } from "../stores/composer-drafts";
import { ThreadConversationContext, useThreadDrafts } from "../components/run-thread/thread-drafts";
import { useLaunchWarningsToast } from "./use-launch-warnings-toast";
import { useRunPageLink, type RunPageState } from "./use-run-page-href";
import type { MessageRun } from "./use-run-exchange";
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
      void invalidateRunDetails(qc);
    },
  });
}

const LAUNCH_KEY = ["launch-agent"] as const;

interface SentLaunch {
  launch: RunLaunch;
  spaceId: string | null;
  /** The draft it leaves with, if any. */
  draftKey?: string;
}

/** Whether the draft `draftKey` is on its way, whichever page sent it. */
export function useIsLaunching(draftKey: string): boolean {
  return useMutationState({
    filters: { mutationKey: LAUNCH_KEY, status: "pending" },
    select: ({ state }) => (state.variables as SentLaunch).draftKey,
  }).includes(draftKey);
}

function useRunAgent(packageId: string, meta?: MutationMeta) {
  const qc = useQueryClient();
  const toastWarnings = useLaunchWarningsToast();
  return useMutation({
    mutationKey: LAUNCH_KEY,
    meta,
    mutationFn: async ({ launch, spaceId }: SentLaunch) => {
      const { data } = await client.POST(
        "/api/agents/{scope}/{name}/run",
        runAgentRequest(packageId, await renewed(launch, uploads.live), spaceId),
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
 * question: the refused launch is kept for `RunLaunchRecovery`, and `retry` replays it there under
 * the connections chosen (`retryLaunch`).
 *
 * `ask` raises it before any request from a held readiness verdict; `next` is what answering does.
 * The server still judges the launch: a stale verdict ends in the 409 above.
 */
function useLauncher<L extends Pick<RunLaunch, "connectionOverrides">>(
  start: (launch: L, spaceId: string | null) => Promise<unknown>,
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
  const refused = useRef<{ launch: L; errors: LaunchRefusal["errors"]; spaceId: string | null }>(
    null,
  );
  const resume = useRef<(() => void) | null>(null);
  const [isPending, setIsPending] = useState(false);
  const [flight] = useState(() => launchFlight(setIsPending));

  const raise = (
    known: LaunchRefusal,
    spaceId: string | null,
    beforeLaunch: boolean,
    resumes = false,
  ) =>
    setRefusal((previous) => ({
      ...known,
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
        const known = launchRefusal(err);
        if (!known) return;
        raise(known, spaceId, false);
        refused.current = { launch, errors: known.errors, spaceId };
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
        resume.current = next;
      } else {
        resume.current = null;
        refused.current = { launch: next, errors: known.errors, spaceId };
      }
      raise(known, spaceId, true, typeof next === "function");
    },
    retry: (chosen: ConnectionPicks) => {
      const next = resume.current;
      if (!next) {
        if (!refused.current) return;
        const { launch, errors, spaceId } = refused.current;
        send(retryLaunch(launch, errors, chosen), spaceId);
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

/**
 * Launches a saved agent, and leaves for the run's page, which may take a moment to load: `onLaunched`
 * closes the dialog it was launched from.
 */
export function useRunLauncher(packageId: string, onLaunched?: () => void) {
  const runAgent = useRunAgent(packageId);
  const studio = useStudioPath();
  const allSpaces = useAllSpaces();
  const navigate = useNavigate();
  return useLauncher<RunLaunch>((launch, spaceId) => {
    const draftKey = launch.rerun_from
      ? rerunDraftKey(launch.rerun_from)
      : launchDraftKey(packageId, spaceId);
    return runAgent.mutateAsync({ launch, spaceId, draftKey }).then((run) => {
      // One that a version takes none of keeps waiting.
      if (launch.message || launch.rerun_from) drafts.end(draftKey);
      onLaunched?.();
      navigate(studio(runRest(packageId, run.id), launchedRunSpace(allSpaces, run.spaceId)));
    });
  });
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

/**
 * Cancels a run, or abandons the question it ended on, in `spaceId` when it is not the working space's
 * (a conversation's run). A refusal reads the run again too: something else may have ended it.
 */
export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (run: { id: string; spaceId?: string }) => {
      const { data } = await client.POST("/api/runs/{id}/cancel", {
        params: { path: { id: run.id }, header: scopeHeader({ spaceId: run.spaceId }) },
      });
      return data!;
    },
    onSettled: () => refreshRuns(qc),
  });
}

/** What a run a member settles moves; settled once what is on screen has read it. */
function refreshRuns(qc: QueryClient): Promise<unknown> {
  return Promise.all([
    ...[runKeys.all, paginatedRunsKeys.all, runTreeKeys.all, runExchangeKeys.all].map((queryKey) =>
      qc.invalidateQueries({ queryKey }),
    ),
    invalidatePaths(qc, ["/api/orgs/{orgId}/runs"]),
  ]);
}

type ExchangeRun = Pick<EnrichedRun, "id" | "packageId" | "spaceId">;

/**
 * What `launch` answers, and whether its run may have ended before that answer came (`outdated`): the
 * stream says an end once, and none that came while it was closed.
 */
async function launchWatched<R extends { id: string }>(launch: () => Promise<R>) {
  const ended = new Set<string>();
  let reopened = false;
  const stop = followRunUpdates({
    onUpdate: ({ id, status }) => {
      if (isTerminalRunStatus(status)) ended.add(id);
    },
    onOpen: () => {
      reopened = true;
    },
  });
  try {
    const launched = await launch();
    return { launched, outdated: reopened || ended.has(launched.id) };
  } finally {
    stop();
  }
}

type Launched = Awaited<ReturnType<typeof launchWatched<EnrichedRun>>>;

/**
 * Shows the run just launched under the one it continues, from what the launch answered, nothing on
 * screen waiting for it: whether a message may follow is said as of the run it continues, and one
 * that continues none was let through as a message. From a run's page (`sentFrom`, its path) its own
 * opens in place of that one, on the tab its panel shows, unless the reader left it; a conversation
 * of the chat is told.
 */
function useOpenNextRun() {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const navigate = useNavigate();
  const pageHref = useRunPageLink();
  const drafts = useThreadDrafts();
  const conversation = useContext(ThreadConversationContext);
  return ({ launched, outdated }: Launched, sentFrom: string) => {
    drafts.setState({ launched: launched.id });
    const exchange = exchangeKey(launched);
    const detail = (id: string | null) => runKeys.detail(orgId, launched.spaceId, id);
    const continued = qc.getQueryData<EnrichedRun>(detail(launched.previous_response_id));
    qc.setQueryData<EnrichedRun>(detail(launched.id), {
      ...launched,
      can_message: launched.previous_response_id === null || continued?.can_message,
      agent_conversation_id: conversation?.id ?? continued?.agent_conversation_id,
    });
    // Only a reply to the last message of a conversation is one of it: its page reads which it is.
    if (outdated || (!conversation && continued?.agent_conversation_id)) {
      void qc.invalidateQueries({ queryKey: detail(launched.id) });
    }
    qc.setQueryData<MessageRun[]>(
      runExchangeKeys.of(orgId, exchange),
      (runs) => runs && [launched, ...runs.filter(({ id }) => id !== launched.id)],
    );
    // Read live: the reader may have changed tab, or page, while the launch was on its way.
    const href = pageHref(launched, namedTab(window.location) ?? "overview");
    if (conversation) conversation.onSent(launched);
    else if (href && window.location.pathname === sentFrom) {
      // The frame of its end may come before its page and forget that detail: the page on screen
      // waits for it, told that it is of its exchange.
      navigate(href, {
        replace: true,
        state: { exchange } satisfies RunPageState,
      });
    }
    // The lists follow the run as it goes (`useGlobalRunSync`). The one it continues may have asked:
    // its detail says that it was answered.
    return Promise.all([
      qc.invalidateQueries({ queryKey: runExchangeKeys.of(orgId, exchange) }),
      qc.invalidateQueries({ queryKey: detail(launched.previous_response_id) }),
    ]);
  };
}

/** The conversation of the chat ends on another run than the one the message was to follow. */
const isHeadMoved = (error: Error) => error instanceof ApiError && error.code === "chat_head_moved";

interface RunAnswer {
  reply: QuestionReply;
  connectionOverrides?: ConnectionPicks;
}

/** Answers the question `run` asks, then opens the run the answer launched. */
export function useAnswerRun(run: ExchangeRun) {
  const qc = useQueryClient();
  const conversation = useContext(ThreadConversationContext);
  const open = useOpenNextRun();
  const toastWarnings = useLaunchWarningsToast();
  const { mutateAsync, error } = useMutation({
    mutationFn: ({ reply, connectionOverrides }: RunAnswer) =>
      launchWatched(async () => {
        const { data } = await client.POST("/api/runs/{id}/answer", {
          params: { path: { id: run.id }, header: scopeHeader({ spaceId: run.spaceId }) },
          body: {
            ...reply,
            connection_overrides: connectionOverrides,
            agent_conversation_id: conversation?.id,
          },
        });
        return data!;
      }),
    onMutate: () => {
      conversation?.onSending();
      return window.location.pathname;
    },
    onSuccess: (answered, _answer, sentFrom) => {
      if (run.packageId) {
        toastWarnings({ kind: "run" }, run.packageId, answered.launched.warnings, run.spaceId);
      }
      // Stale, not refetched: the change feed moves the list on screen.
      void qc.invalidateQueries({ queryKey: paginatedRunsKeys.all, refetchType: "none" });
      return open(answered, sentFrom);
    },
    // Settled first elsewhere, or by this answer when its response was lost: the page reads that it is.
    onError: () => {
      conversation?.onFailed();
      void refreshRuns(qc);
    },
  });
  const launcher = useLauncher<RunAnswer>((answer) => mutateAsync(answer));
  return {
    ...launcher,
    error,
    reply: (reply: QuestionReply) => launcher.launch({ reply }, run.spaceId),
  };
}

/** Launches a saved agent, its run shown in the thread: in the chat, it is a message of the conversation. */
export function useThreadLauncher(
  packageId: string,
  {
    meta,
    onSent,
    onRefused,
  }: {
    meta?: MutationMeta;
    onSent?: (launched: EnrichedRun) => void;
    onRefused?: (why: Error, launch: RunLaunch) => void;
  } = {},
) {
  const qc = useQueryClient();
  const conversation = useContext(ThreadConversationContext);
  const thread = useThreadDrafts();
  const open = useOpenNextRun();
  const { mutateAsync, variables, error } = useRunAgent(packageId, meta);
  const launcher = useLauncher<RunLaunch>(async (launch, spaceId) => {
    const sentFrom = window.location.pathname;
    conversation?.onSending();
    // Not a callback given to the mutation: none is called once its box is gone.
    const answered = await launchWatched(() =>
      mutateAsync({
        launch: { ...launch, agent_conversation_id: conversation?.id },
        spaceId,
        // Launched again, a run brings its own message.
        draftKey: launch.rerun_from ? undefined : thread.getState().draftKey,
      }),
    ).catch((refusal: Error) => {
      conversation?.onFailed();
      if (isHeadMoved(refusal)) void refreshRuns(qc);
      onRefused?.(refusal, launch);
      throw refusal;
    });
    onSent?.(answered.launched);
    await open(answered, sentFrom);
  });
  return { ...launcher, sent: variables?.launch, error };
}

/**
 * Sends a message to an agent, at the version `version_ref`: it goes on with the exchange the run
 * `after` ends, or opens the conversation of the chat it is sent in (`null`).
 */
export function useSendMessage(
  {
    packageId,
    spaceId,
    version_ref,
    after,
  }: Pick<EnrichedRun, "packageId" | "spaceId"> & {
    version_ref: string | undefined;
    after: string | null;
  },
  { onSent }: { onSent: (launched: EnrichedRun) => void },
) {
  /** The run its box is under; `undefined` once the box is gone. */
  const shown = useRef<string | null>(undefined);
  useLayoutEffect(() => {
    shown.current = after;
    return () => {
      shown.current = undefined;
    };
  }, [after]);
  const { sent, error, ...launcher } = useThreadLauncher(packageId ?? "", {
    meta: { errorHandledByCaller: true },
    onSent,
    // A `forbidden` is said by the mutation cache already.
    onRefused: (why, launch) => {
      const isSaidHere = shown.current === (launch.previous_response_id ?? null);
      if (!isSaidHere && !isForbidden(why)) toastError(why);
    },
  });
  const draftKey = useStore(useThreadDrafts(), (held) => held.draftKey);
  const isLaunching = useIsLaunching(draftKey);
  // The page holds it from one run to the next: what it was refused is said under the run it was for.
  const here = (sent?.previous_response_id ?? null) === after;
  return {
    ...launcher,
    isPending: launcher.isPending || isLaunching,
    refusal: here ? launcher.refusal : null,
    error: here ? error : null,
    version: version_ref,
    send: (said: LaunchContent) =>
      launcher.launch(
        { ...said, previous_response_id: after ?? undefined, version: version_ref },
        spaceId,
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
      qc.invalidateQueries({ queryKey: runExchangeKeys.all });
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
