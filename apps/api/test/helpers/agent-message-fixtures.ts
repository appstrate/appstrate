// SPDX-License-Identifier: Apache-2.0

/** Agents that declare what they are told, and runs of them that a scripted model answers. */

import { beforeEach } from "bun:test";
import { setDefaultModel } from "../../src/services/org-models.ts";
import { createTestContext, type TestContext } from "./auth.ts";
import { truncateAll } from "./db.ts";
import { inlineAgentManifest } from "./run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "./runtime-bound-system-packages.ts";
import { seedSchedulableAgent } from "./schedule-fixtures.ts";
import { scriptedRuns, scriptModel, seedScriptedModel } from "./scripted-model.ts";

/** What an agent declares: its message, and its parameters. */
export interface Declared {
  message?: { required?: boolean; attachments?: boolean };
  properties?: Record<string, unknown>;
  required?: string[];
}

export const declaring = ({ message, ...schema }: Declared) => ({
  ...inlineAgentManifest(),
  ...(schema.properties ? { input: { schema: { type: "object", ...schema } } } : {}),
  ...(message ? { _meta: { "dev.appstrate/interaction": { message } } } : {}),
});

/** A published agent of the context's space, of `manifest`. Answers its id. */
export async function seedAgentOf(ctx: TestContext, manifest: object, name = "agent") {
  const id = `@${ctx.org.slug}/${name}`;
  await seedSchedulableAgent({
    id,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    manifest: { ...manifest, name: id, version: "1.0.0", author: "tester" },
  });
  return id;
}

/** In a `describe`: before each test, an organization whose runs a scripted model answers. */
export function scriptedOrg(orgSlug: string, ready: (ctx: TestContext) => void) {
  let restore: () => void;
  scriptedRuns(() => restore());
  beforeEach(async () => {
    await truncateAll();
    restore = await installRuntimeBoundSystemPackages();
    const ctx = await createTestContext({ orgSlug });
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    scriptModel(async () => "Done.");
    ready(ctx);
  });
}
