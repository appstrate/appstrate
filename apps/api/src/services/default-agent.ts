// SPDX-License-Identifier: Apache-2.0

import { PLATFORM_INTEGRATION_ID, PLATFORM_INTEGRATION_RANGE } from "@appstrate/core/integration";
import { AFPS_SCHEMA_VERSION } from "@appstrate/core/validation";
import { createOrgItem } from "./package-items/crud.ts";
import { CONFIG_BY_TYPE } from "./package-items/config.ts";
import { activatePackage } from "./space-packages.ts";
import { createVersionFromDraft } from "./package-versions.ts";
import { recordAudit } from "./audit.ts";
import { logger } from "../lib/logger.ts";

const HELLO_WORLD_MANIFEST = {
  version: "1.0.0",
  type: "agent",
  schema_version: AFPS_SCHEMA_VERSION,
  display_name: "Hello World",
  author: "Appstrate",
  description: "Un agent de démonstration pour découvrir les capacités de la plateforme Appstrate.",
  keywords: ["demo", "example", "getting-started"],
};

const HELLO_WORLD_PROMPT = `# Hello World

Welcome to Appstrate! You are an AI agent run by the Appstrate platform, acting only through the tools it grants you.

## Your mission

1. **Introduce yourself**: Briefly explain what you are — an autonomous AI agent that carries out a task through the tools the platform grants it.

2. **Showcase platform capabilities**:
   - Connect to external services (Gmail, ClickUp, Google Sheets, etc.) to read and write data
   - Execute complex automated tasks autonomously
   - Produce structured, actionable results

3. **Encourage the user** to create their own agents to automate their daily tasks.

Be concise, enthusiastic, and professional.
`;

/**
 * Provision a default "Hello World" agent for a newly created organization.
 * Its 1.0.0 is published, so surfaces running the latest version can run it.
 * Non-fatal: logs a warning on failure (e.g. if the agent already exists).
 */
export async function provisionDefaultAgentForOrg(
  orgId: string,
  orgSlug: string,
  createdBy: string,
  defaultSpaceId: string,
): Promise<void> {
  try {
    const packageId = `@${orgSlug}/hello-world`;

    // The demo agent needs only its prompt and the platform run tools.
    const manifest = {
      ...HELLO_WORLD_MANIFEST,
      name: packageId,
      dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: PLATFORM_INTEGRATION_RANGE } },
    };

    await createOrgItem(
      orgId,
      {
        id: packageId,
        name: "Hello World",
        description: HELLO_WORLD_MANIFEST.description,
        content: HELLO_WORLD_PROMPT,
        createdBy,
        homeSpaceId: defaultSpaceId,
      },
      CONFIG_BY_TYPE.agent,
      manifest,
    );

    // Activate it in the default space so it runs immediately
    await activatePackage({ orgId, spaceId: defaultSpaceId }, packageId).catch((e: unknown) =>
      logger.warn("Failed to auto-activate hello-world in default space", {
        packageId,
        defaultSpaceId,
        err: String(e),
      }),
    );

    const published = await createVersionFromDraft({ packageId, orgId, userId: createdBy });
    if (!published.ok) {
      logger.warn("Failed to publish the default hello-world agent", {
        orgId,
        packageId,
        error: published.error,
      });
      return;
    }
    await recordAudit({
      orgId,
      spaceId: defaultSpaceId,
      actorType: "system",
      action: "package.version_created",
      resourceType: "package",
      resourceId: packageId,
      after: { type: "agent", version: published.version },
    });

    logger.info("Provisioned default hello-world agent", { orgId, packageId });
  } catch (err) {
    logger.warn("Failed to provision default hello-world agent", {
      orgId,
      err,
    });
  }
}
