// SPDX-License-Identifier: Apache-2.0

/** The `ChatHost` and `ConversationScope` seams, faked for a render, and a row of the list. */

import { createDrafts } from "@appstrate/ui/composer/drafts";
import { createUploads, type Upload } from "@appstrate/ui/composer/uploads";
import type { ConversationScope } from "../src/ui/conversation-scope.ts";
import type { AgentConversations, ChatHost } from "../src/ui/runtime-context.ts";
import type { AgentConversationRow, SessionSummary } from "../src/ui/sessions.ts";

const noUpload: Upload = () => Promise.reject(new Error("not uploaded here"));

/** The drafts and the uploads of a page. */
export function testDrafts(upload = noUpload, lifeMs = 3_600_000) {
  const uploads = createUploads({ upload, lifeMs });
  return { uploads, drafts: createDrafts(uploads) };
}

/** A host granting everything, acting nowhere, keys echoed: `overrides` set what a test reads. */
export function testHost(overrides: Partial<ChatHost> = {}): ChatHost {
  return {
    openFile: () => {},
    openThreadItem: () => {},
    useFileImageSrc: () => null,
    useConversationFiles: () => [],
    t: (key) => key,
    can: () => true,
    canIn: () => true,
    actingSpaceIds: [],
    attachTarget: { unavailable: "loading" },
    modelConfigs: [
      {
        id: "cfg_test",
        label: "Anthropic",
        provided_by: "organization",
        org_connection: "active",
      },
    ],
    modelCredentials: [],
    modelSends: { image: true, pdf: true },
    modelCompaction: true,
    formatBytes: String,
    lang: "en",
    onPackagesChanged: () => {},
    deleteMemory: async () => {},
    ProposalCard: () => null,
    renderSpaces: (spaceIds) => spaceIds.join(", "),
    runHref: (packageId, runId) => `/o/acme/s/all/agents/${packageId}/runs/${runId}`,
    packageHref: (type, packageId) => `/o/acme/s/all/${type}s/${packageId}`,
    orgHref: (rest) => `/o/acme/${rest}`,
    assistantSettings: null,
    useSpaceLabelOf: () => () => undefined,
    ...testDrafts(),
    ...overrides,
  };
}

/** An idle, unlimited conversation without an origin: `overrides` set what a test reads. */
export function conversationScope(overrides: Partial<ConversationScope> = {}): ConversationScope {
  return {
    originSpaceId: null,
    restricted: false,
    generating: false,
    pending: false,
    limitTo: () => {},
    lift: () => {},
    ...overrides,
  };
}

/** An idle, read conversation of `spc_a`, untitled: `overrides` set what a test reads. */
export function sessionRow(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    object: "chat_session",
    id: "chs_1",
    title: null,
    generating: false,
    active_runs: 0,
    model_id: null,
    generation: null,
    unread: false,
    updatedAt: "",
    spaceId: "spc_a",
    restricted: false,
    space_ids: ["spc_a"],
    ...overrides,
  };
}

/** A conversation with an agent, in `spc_a`: `overrides` set what a test reads. */
export function agentConversationRow(
  overrides: Partial<AgentConversationRow> = {},
): AgentConversationRow {
  return {
    object: "agent_conversation",
    id: "chs_9",
    title: "Contrat Dupont",
    agent: { packageId: "@acme/reporter", display_name: "Reporter", icon: null, color: null },
    spaceId: "spc_a",
    runId: "run_3",
    runNumber: 3,
    generating: false,
    unread: false,
    updatedAt: "",
    ...overrides,
  };
}

/** What the host says of conversations with agents, whose runs open nowhere here. */
export const agentConversations: AgentConversations = {
  nameOf: ({ title, runNumber }) => title ?? `run ${runNumber}`,
  runLink: () => null,
};
