// SPDX-License-Identifier: Apache-2.0

/**
 * The ONE audit event of a change to a package's settings, whichever door wrote it (the space's
 * `/model`, `/run-size` and `/input-settings`, the placement `PATCH`, the organization's
 * `PATCH` and its reset): `package.settings_updated`, `after.level` naming the level written and
 * `after.spaceId` the space of a space-level write. `before` / `after` carry only the fields that
 * changed; an agent's input values are its data, so the trail names the fields (`after.fields`)
 * and never a value. Nothing is recorded when nothing changed.
 */

import type { Context } from "hono";
import type { AuditPayload } from "@appstrate/core/module";
import type { AppEnv } from "../types/index.ts";
import { auditDiff, recordAuditsFromContext } from "./audit.ts";

const PACKAGE_SETTINGS_UPDATED = "package.settings_updated";

/** An integration's own event of each connection switch a space's row takes. */
export const CONNECTION_SWITCH_AUDITS = {
  blockUserConnections: {
    action: "integration.block_user_connections.updated",
    after: (value: boolean): AuditPayload => ({ blocked: value }),
  },
  refuseBroaderConnections: {
    action: "integration.refuse_broader_connections.updated",
    after: (value: boolean): AuditPayload => ({ refused: value }),
  },
} as const;

export type ConnectionSwitch = keyof typeof CONNECTION_SWITCH_AUDITS;

/** One write of a level's settings: `changes` as `auditDiff` takes them, `fields` the input fields it moved. */
export interface SettingsChange {
  packageId: string;
  level: "space" | "organization";
  /** The space written, at the space level. */
  spaceId?: string;
  changes?: Record<string, readonly [before: unknown, after: unknown]>;
  fields?: readonly string[];
}

/** The input fields whose value differs between two documents, sorted. */
export function changedInputFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => !Bun.deepEquals(before[field], after[field]))
    .sort();
}

function eventOf(change: SettingsChange) {
  const diff = auditDiff(change.changes ?? {});
  const fields = [...(change.fields ?? [])];
  if (!diff && fields.length === 0) return null;
  const after: AuditPayload = {
    level: change.level,
    ...(change.spaceId ? { spaceId: change.spaceId } : {}),
    ...diff?.after,
    ...(fields.length > 0 ? { fields } : {}),
  };
  return {
    action: PACKAGE_SETTINGS_UPDATED,
    resourceType: "package",
    resourceId: change.packageId,
    before: diff?.before ?? null,
    after,
    ...(change.spaceId ? { spaceIdOverride: change.spaceId } : {}),
  };
}

/** Record the changes that moved something, in one insert. */
export async function recordSettingsChanges(
  c: Context<AppEnv>,
  changes: readonly SettingsChange[],
): Promise<void> {
  const events = changes.map(eventOf).filter((event) => event !== null);
  if (events.length > 0) await recordAuditsFromContext(c, events);
}
