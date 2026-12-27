// SPDX-License-Identifier: Apache-2.0

import { APPSTRATE_TOOL_NAMES, PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { MessageToolsAccess } from "../../../../src/services/chat-messages/open-tools.ts";
import { createTestOrg } from "../../../helpers/auth.ts";
import { seedBareUser, seedRun } from "../../../helpers/seed.ts";

/** What a message in flight holds: its run, which each call reads, and every tool of the platform. */
export async function heldTools(): Promise<
  Pick<
    MessageToolsAccess,
    | "host"
    | "specs"
    | "requiredIntegrationIds"
    | "servedWithoutConnection"
    | "sandboxWorkspace"
    | "onSandbox"
    | "launchesRuns"
  >
> {
  const userId = await seedBareUser();
  const { org, defaultSpaceId } = await createTestOrg(userId);
  const scope = { orgId: org.id, spaceId: defaultSpaceId };
  const run = await seedRun({ ...scope, packageId: null, userId, status: "running" });
  return {
    host: {
      id: run.id,
      ...scope,
      packageId: "@me/assistant",
      versionRef: "draft",
      actor: { type: "user", id: userId },
      userId,
      endUserId: null,
      apiKeyId: null,
      ofAssistant: true,
      runOrigin: "platform",
      resolvedConnections: null,
      resolvedIntegrationVersions: null,
      platformCeiling: { permissions: null, spaceIds: null, chatSessionId: null },
      messageSessionId: "chs_live",
    },
    specs: [
      {
        integrationId: PLATFORM_INTEGRATION_ID,
        namespace: "appstrate_platform",
        sourceKind: "remote",
        manifest: {
          name: PLATFORM_INTEGRATION_ID,
          version: "1.0.0",
          server: { platformEndpoint: true },
        },
        spawnEnv: {},
        toolAllowlist: [...APPSTRATE_TOOL_NAMES],
      },
    ],
    requiredIntegrationIds: new Set(),
    servedWithoutConnection: [],
    sandboxWorkspace: false,
    onSandbox: () => {},
    launchesRuns: true,
  };
}
