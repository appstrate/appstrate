// SPDX-License-Identifier: Apache-2.0

/** A person's assistant, created as their first message creates it, and the doors acting for them. */

import { eq } from "drizzle-orm";
import {
  parseManifestIntegrations,
  writeManifestIntegrations,
  type ManifestIntegrationEntry,
} from "@appstrate/core/dependencies";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import {
  integrationPins,
  orgPackageSettings,
  packagePersistence,
  packages,
  packageVersions,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { internalDispatchHeader } from "../../src/lib/internal-dispatch.ts";
import { openRunBearer } from "../../src/lib/run-bearer.ts";
import { ensureAssistant, type Assistant } from "../../src/services/assistant/assistant.ts";
import { getTestApp } from "./app.ts";
import { orgOnlyHeaders, type TestContext } from "./auth.ts";
import { db } from "./db.ts";
import { everyPermission, messageHeaders } from "./message-headers.ts";

export async function assistantOf(ctx: TestContext): Promise<Assistant> {
  const assistant = await ensureAssistant(ctx.orgId, ctx.user.id);
  if (!assistant) throw new Error(`${ctx.user.id} is no member of ${ctx.orgId}`);
  return assistant;
}

/** What a run holding Appstrate's tools calls the API with, for as long as the test process lives. */
export async function runHeaders(
  ctx: TestContext,
  runId: string,
  spaceId = ctx.defaultSpaceId,
): Promise<Record<string, string>> {
  const { authorization } = await openRunBearer({
    run: { id: runId, ceiling: { permissions: null, spaceIds: null, chatSessionId: null } },
    orgId: ctx.orgId,
    spaceId,
    userId: ctx.user.id,
  });
  const [name, value] = internalDispatchHeader();
  return {
    Authorization: authorization,
    "X-Org-Id": ctx.orgId,
    "X-Space-Id": spaceId,
    [name]: value,
  };
}

/** What a message of the chat calls the API with, holding every permission. */
export function chatHeaders(
  ctx: TestContext,
  chatSessionId: string,
  spaceId = ctx.defaultSpaceId,
): Record<string, string> {
  const [name, value] = internalDispatchHeader();
  return {
    ...messageHeaders(ctx, ctx.orgId, { permissions: everyPermission(), chatSessionId }),
    "X-Space-Id": spaceId,
    [name]: value,
  };
}

/**
 * Everything stored of an agent: what a refused write must leave untouched. Each list is ordered,
 * so that two reads of the same rows are equal whatever plan Postgres picks for each.
 */
export async function storedAgent(packageId: string) {
  const [pkg, versions, placements, org, pins, notes, plans, home] = await Promise.all([
    db.select().from(packages).where(eq(packages.id, packageId)),
    db
      .select()
      .from(packageVersions)
      .where(eq(packageVersions.packageId, packageId))
      .orderBy(packageVersions.id),
    db
      .select()
      .from(spacePackages)
      .where(eq(spacePackages.packageId, packageId))
      .orderBy(spacePackages.spaceId),
    db
      .select()
      .from(orgPackageSettings)
      .where(eq(orgPackageSettings.packageId, packageId))
      .orderBy(orgPackageSettings.orgId),
    db
      .select()
      .from(integrationPins)
      .where(eq(integrationPins.packageId, packageId))
      .orderBy(integrationPins.id),
    db
      .select()
      .from(packagePersistence)
      .where(eq(packagePersistence.packageId, packageId))
      .orderBy(packagePersistence.id),
    db.select().from(schedules).where(eq(schedules.packageId, packageId)).orderBy(schedules.id),
    db.select({ id: spaces.id }).from(spaces).where(eq(spaces.assistantPackageId, packageId)),
  ]);
  return { pkg, versions, placements, org, pins, notes, plans, home };
}

/** Changes what `ctx`'s user wrote for their assistant, as its page does. */
export async function changeAssistant(
  ctx: TestContext,
  change: Record<string, unknown>,
): Promise<void> {
  const url = `/api/orgs/${ctx.orgId}/assistant`;
  const read = await getTestApp().request(url, { headers: orgOnlyHeaders(ctx) });
  const response = await getTestApp().request(url, {
    method: "PATCH",
    headers: {
      ...orgOnlyHeaders(ctx),
      "Content-Type": "application/json",
      "If-Match": read.headers.get("ETag")!,
    },
    body: JSON.stringify(change),
  });
  if (!response.ok) throw new Error(await response.text());
}

/** Ticks and unticks the platform's tools of the assistant of `ctx`'s user: `change` makes the list. */
export async function changePlatformTools(
  ctx: TestContext,
  change: (tools: string[]) => string[],
): Promise<Assistant> {
  const assistant = await assistantOf(ctx);
  const ofAssistant = eq(packages.id, assistant.packageId);
  const [row] = await db.select().from(packages).where(ofAssistant);
  const manifest = structuredClone(row!.draftManifest) as {
    integrations_configuration: Record<string, { tools: string[] }>;
  };
  const platform = manifest.integrations_configuration[PLATFORM_INTEGRATION_ID]!;
  platform.tools = change(platform.tools);
  await db.update(packages).set({ draftManifest: manifest }).where(ofAssistant);
  return assistant;
}

/** Puts the integration `id` on the list of the assistant of `ctx`'s user, as its page does. */
export async function giveIntegration(
  ctx: TestContext,
  id: string,
  { version = "^1.0.0", ...entry }: Partial<Omit<ManifestIntegrationEntry, "id">> = {},
): Promise<void> {
  const { packageId } = await assistantOf(ctx);
  const ofAssistant = eq(packages.id, packageId);
  const [row] = await db.select().from(packages).where(ofAssistant);
  const draftManifest = structuredClone(row!.draftManifest) as Record<string, unknown>;
  const others = parseManifestIntegrations(draftManifest).filter((other) => other.id !== id);
  writeManifestIntegrations(draftManifest, [...others, { id, version, ...entry }]);
  await db
    .update(packages)
    .set({ draftManifest, lockVersion: row!.lockVersion! + 1 })
    .where(ofAssistant);
}

/** A skill written by `ctx`'s user in `spaceId`, created in version 1.0.0; its package id. */
export async function writeSkill(
  ctx: TestContext,
  name: string,
  text: string,
  spaceId = ctx.defaultSpaceId,
): Promise<string> {
  const id = `@${ctx.org.slug}/${name}`;
  const response = await getTestApp().request("/api/packages/skills", {
    method: "POST",
    headers: { ...orgOnlyHeaders(ctx), "X-Space-Id": spaceId, "Content-Type": "application/json" },
    body: JSON.stringify({
      manifest: {
        name: id,
        version: "1.0.0",
        type: "skill",
        schema_version: "0.1",
        display_name: name,
        description: `What ${name} is for.`,
      },
      content: `---\nname: ${name}\ndescription: What ${name} is for.\n---\n${text}`,
    }),
  });
  if (response.status !== 201) throw new Error(await response.text());
  return id;
}
