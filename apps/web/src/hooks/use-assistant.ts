// SPDX-License-Identifier: Apache-2.0

/**
 * The reader's personal assistant: its settings, its memory, the changes it proposed. Every route
 * finds it from the session, so no call names it. Nothing pushes another tab's writes: the reads
 * refresh when the window comes back.
 */

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { client, type components, type paths } from "../api/client";
import { ApiError, nullOn404 } from "../api/errors";
import {
  agentsKeys,
  invalidateLibraries,
  invalidatePackageFiles,
  invalidatePaths,
  packageKeys,
  persistenceKeys,
} from "../lib/query-keys";
import { onMutationError } from "../lib/mutation-error";
import { grantedInSomeActingSpace } from "../lib/space-lists";
import { useViewAs } from "../stores/view-as-store";
import { useAppConfig } from "./use-app-config";
import { invalidateIntegrationQueries } from "./use-integrations";
import { deletePackage, invalidateAfterDelete } from "./use-packages";
import { invalidateSchedules } from "./use-schedules";
import { useChatPath, useCurrentOrgId } from "./use-scope";
import { useSpaces } from "./use-spaces";

type Schemas = components["schemas"];
export type Assistant = Schemas["Assistant"] & { etag: string | null };
export type AssistantMemory = Schemas["AssistantMemory"];
export type AssistantProposal = Schemas["AssistantProposal"];
export type AssistantUpdate =
  paths["/api/orgs/{orgId}/assistant"]["patch"]["requestBody"]["content"]["application/json"];

const ASSISTANT = "/api/orgs/{orgId}/assistant";
const MEMORIES = "/api/orgs/{orgId}/assistant/memories";
const PROPOSAL = "/api/orgs/{orgId}/assistant/proposals/{id}";

const pathOf = (orgId: string | null) => ({ params: { path: { orgId: orgId ?? "" } } });
export const assistantKey = (orgId: string | null) => ["get", ASSISTANT, pathOf(orgId)] as const;
export const assistantMemoriesKey = (orgId: string | null) =>
  ["get", MEMORIES, pathOf(orgId)] as const;
const assistantProposalKey = (orgId: string | null, id: string) =>
  ["get", PROPOSAL, { params: { path: { orgId: orgId ?? "", id } } }] as const;

const isStatus = (error: unknown, ...statuses: number[]) =>
  error instanceof ApiError && statuses.includes(error.status);

/**
 * Whether the reader has an assistant to open: `preview` while a role is previewed, which shows no
 * one's assistant; `refused` for who may not write in the chat; `undefined` until it is known.
 */
export type AssistantAccess = "granted" | "preview" | "refused";

export function useAssistantAccess(): AssistantAccess | undefined {
  const { features } = useAppConfig();
  const previewing = useViewAs() !== null;
  const { data: spaces, isError } = useSpaces();
  if (!features.chat) return "refused";
  if (previewing) return "preview";
  if (!spaces) return isError ? "refused" : undefined;
  return grantedInSomeActingSpace(spaces, "chat:write") ? "granted" : "refused";
}

const withEtag = ({
  data,
  response,
}: {
  data?: Schemas["Assistant"];
  response: Response;
}): Assistant => ({ ...data!, etag: response.headers.get("ETag") });

/** `null` (404) while the reader has none: a read creates nothing. */
export function useAssistant() {
  const orgId = useCurrentOrgId();
  const access = useAssistantAccess();
  return useQuery({
    queryKey: assistantKey(orgId),
    queryFn: () => nullOn404(async () => withEtag(await client.GET(ASSISTANT, pathOf(orgId)))),
    enabled: !!orgId && access === "granted",
    refetchOnWindowFocus: true,
  });
}

/** Creates it, or answers the one made meanwhile by a first message or another tab. */
export function useOpenAssistant() {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async () => withEtag(await client.POST(ASSISTANT, pathOf(orgId))),
    onSuccess: (assistant) => {
      storeAssistant(qc, orgId, assistant);
      // Its agent's pages recognize it by its library row.
      void invalidateLibraries(qc);
    },
  });
}

/**
 * The model of a conversation that chose none: `undefined` while it is read, `null` when no
 * assistant names one (none yet, a role preview, a failed read).
 */
export function useAssistantModel(): Pick<Assistant, "model_id" | "generation"> | null | undefined {
  const access = useAssistantAccess();
  const { data, isPending } = useAssistant();
  const model_id = data?.model_id;
  const generation = data?.generation;
  return useMemo(() => {
    if (model_id !== undefined && generation !== undefined) return { model_id, generation };
    return access === undefined || (access === "granted" && isPending) ? undefined : null;
  }, [model_id, generation, access, isPending]);
}

/** Its agent's own pages show the same settings: stale, reread when they are opened. */
function staleAgentPages(qc: QueryClient) {
  for (const queryKey of [agentsKeys.all, packageKeys.all]) {
    void qc.invalidateQueries({ queryKey, refetchType: "none" });
  }
  invalidatePackageFiles(qc);
}

function storeAssistant(qc: QueryClient, orgId: string | null, assistant: Assistant) {
  qc.setQueryData(assistantKey(orgId), assistant);
  staleAgentPages(qc);
}

/** One write at a time, each over the version the one before it left. */
export function useUpdateAssistant() {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const key = assistantKey(orgId);
  const { t } = useTranslation("chat");
  return useMutation({
    meta: { errorHandledByCaller: true },
    scope: { id: `assistant:${orgId}` },
    mutationFn: async (body: AssistantUpdate) =>
      withEtag(
        await client.PATCH(ASSISTANT, {
          params: {
            ...pathOf(orgId).params,
            header: { "If-Match": qc.getQueryData<Assistant>(key)?.etag ?? "" },
          },
          body,
        }),
      ),
    onSuccess: (assistant) => storeAssistant(qc, orgId, assistant),
    onError: (error) => {
      if (isStatus(error, 412)) toast.error(t("assistant.changedMeanwhile"));
      // Deleted elsewhere: My assistant says it.
      else if (!isStatus(error, 404)) onMutationError(error);
      // Changed elsewhere since it was read: show what it is now.
      if (isStatus(error, 404, 409, 412)) return qc.invalidateQueries({ queryKey: key });
    },
  });
}

/** As any agent, warned of what goes with it. The next message, or My assistant, starts an empty one. */
export function useDeleteAssistant() {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const chat = useChatPath();
  const navigate = useNavigate();
  const { t } = useTranslation("chat");
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: ({ id, spaceId }: Pick<Assistant, "id" | "spaceId">) =>
      deletePackage("agent", id, spaceId),
    onSuccess: () => {
      navigate(chat());
      qc.removeQueries({ queryKey: assistantMemoriesKey(orgId) });
      // Not refetched: My assistant is still mounted, and would make another.
      void qc.invalidateQueries({ queryKey: assistantKey(orgId), refetchType: "none" });
      invalidateAfterDelete(qc, "agent");
      invalidateSchedules(qc);
      toast.success(t("assistant.deleted"));
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "agent_in_use") {
        toast.error(t("assistant.deleteWhileAnswering"));
      } else onMutationError(error);
    },
  });
}

/** Read again each time the list opens: the assistant writes to it from the chat. */
export function useAssistantMemories() {
  const orgId = useCurrentOrgId();
  return useQuery({
    queryKey: assistantMemoriesKey(orgId),
    queryFn: async () => (await client.GET(MEMORIES, pathOf(orgId))).data!,
    enabled: !!orgId,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}

function useMemoriesChanged() {
  const qc = useQueryClient();
  return () => {
    // The assistant's own Memory tab lists the same rows.
    void qc.invalidateQueries({ queryKey: persistenceKeys.all, refetchType: "none" });
    return invalidatePaths(qc, [MEMORIES]);
  };
}

export function useCorrectAssistantMemory() {
  const orgId = useCurrentOrgId();
  const changed = useMemoriesChanged();
  return useMutation({
    meta: { errorHandledByCaller: true },
    mutationFn: async ({ id, content }: { id: number; content: string }) => {
      await client.PATCH(`${MEMORIES}/{id}`, {
        params: { path: { orgId: orgId!, id } },
        body: { content },
      });
    },
    onSettled: changed,
  });
}

/** One already gone counts as deleted. */
export function useDeleteAssistantMemory() {
  const orgId = useCurrentOrgId();
  const changed = useMemoriesChanged();
  return useMutation({
    mutationFn: async (id: number) => {
      try {
        await client.DELETE(`${MEMORIES}/{id}`, { params: { path: { orgId: orgId!, id } } });
      } catch (error) {
        if (!isStatus(error, 404)) throw error;
      }
    },
    onSettled: changed,
  });
}

export function useClearAssistantMemories() {
  const orgId = useCurrentOrgId();
  const changed = useMemoriesChanged();
  return useMutation({
    mutationFn: async () => {
      await client.DELETE(MEMORIES, pathOf(orgId));
    },
    onSettled: changed,
  });
}

/** Answered once and for all: only an open one is read again. */
export function useAssistantProposal(id: string) {
  const orgId = useCurrentOrgId();
  const access = useAssistantAccess();
  return useQuery({
    queryKey: assistantProposalKey(orgId, id),
    queryFn: async () =>
      (await client.GET(PROPOSAL, { params: { path: { orgId: orgId!, id } } })).data!,
    enabled: !!orgId && access === "granted",
    staleTime: (query) => (query.state.data && query.state.data.status !== "open" ? Infinity : 0),
    // A card scrolled back into view keeps what it shows; the window coming back rereads it.
    refetchOnMount: false,
    refetchOnWindowFocus: true,
  });
}

/** The proposal as it stands after the answer, which another tab may have given first. */
export function useAnswerProposal(id: string) {
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  return useMutation({
    mutationFn: async (answer: "accept" | "refuse") => {
      const init = { params: { path: { orgId: orgId!, id } } };
      const { data } =
        answer === "accept"
          ? await client.POST(`${PROPOSAL}/accept`, init)
          : await client.POST(`${PROPOSAL}/refuse`, init);
      return data!;
    },
    onSuccess: (proposal) => {
      qc.setQueryData(assistantProposalKey(orgId, id), proposal);
      if (proposal.status !== "applied") return;
      void invalidatePaths(qc, [ASSISTANT]);
      staleAgentPages(qc);
      // Its list, its accounts, and what accepting switched on.
      void invalidateIntegrationQueries(qc);
      invalidateSchedules(qc);
    },
  });
}
