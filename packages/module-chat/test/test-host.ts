// SPDX-License-Identifier: Apache-2.0

/** The `ChatHost` and `ConversationScope` seams, faked for a render. */

import type { ConversationScope } from "../src/ui/conversation-scope.ts";
import type { ChatHost } from "../src/ui/runtime-context.ts";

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
