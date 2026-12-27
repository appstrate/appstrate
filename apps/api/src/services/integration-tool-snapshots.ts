// SPDX-License-Identifier: Apache-2.0

/**
 * What an integration's tool catalog looked like when last listed: one row per (organization,
 * integration, connection or none), written by every listing of a remote server and by a chat
 * message's of a local one, and read by whoever needs the tools a server offered, not only the
 * ones it offers right now.
 */

import { and, eq, isNull } from "drizzle-orm";
import { OBSERVED_TOOLS_MAX_COUNT } from "@appstrate/core/sidecar-types";
import {
  sanitiseToolDescriptor,
  toolDefinitionFingerprint,
  type AppstrateTool,
} from "@appstrate/mcp-transport";
import { db } from "@appstrate/db/client";
import {
  integrationToolSnapshots,
  type ToolDefinition,
  type ToolSnapshotEntry,
} from "@appstrate/db/schema";
import { trackAudit } from "./audit.ts";
import { admitListedTools } from "./integration-tool-admission.ts";
import { scheduleToolReviewNotifications, settleToolReviews } from "./integration-tool-review.ts";

/** Past this many serialised bytes of definitions in one snapshot, the rest keep only their identity. */
const MAX_DEFINITION_BYTES = 512 * 1024;

interface SnapshotTarget {
  orgId: string;
  packageId: string;
  connectionId: string | null;
}

const targetMatches = ({ orgId, packageId, connectionId }: SnapshotTarget) =>
  and(
    eq(integrationToolSnapshots.orgId, orgId),
    eq(integrationToolSnapshots.packageId, packageId),
    connectionId === null
      ? isNull(integrationToolSnapshots.connectionId)
      : eq(integrationToolSnapshots.connectionId, connectionId),
  );

/**
 * Records a listing of `tools` (as the server returned them) as the target's snapshot. A tool
 * seen before keeps its `first_seen_at`; one whose definition changed gets `changed_at`. A
 * truncated listing keeps the tools it did not return, a complete one replaces the set. Answers
 * the names that appeared and the names whose definition changed.
 *
 * The previous row is read under a row lock, so two listings of one target merge one after the
 * other, never over each other. Once recorded, the listing's tools are offered to the
 * organization's admission ({@link admitListedTools}), then the organization is asked to review
 * what is new or changed and still waits for a decision, and, when the snapshot or the approvals
 * changed, the notices of a review with nothing left to decide are read.
 */
export async function recordToolSnapshot(
  input: SnapshotTarget & {
    tools: readonly AppstrateTool[];
    truncated: boolean;
    /** The identity of each tool by name, where `tools` are no longer what the server returned. */
    fingerprints?: ReadonlyMap<string, string>;
  },
): Promise<{ added: string[]; changed: string[] }> {
  const now = new Date();
  const listed = new Map<string, { fingerprint: string; definition: ToolDefinition }>();
  for (const tool of input.tools) {
    if (listed.has(tool.name)) continue;
    listed.set(tool.name, {
      fingerprint: input.fingerprints?.get(tool.name) ?? toolDefinitionFingerprint(tool),
      definition: sanitiseToolDescriptor(tool).tool as ToolDefinition,
    });
  }

  const result = await db.transaction(async (tx) => {
    // The row to lock exists before it is read: a first listing of a target has none yet.
    await tx
      .insert(integrationToolSnapshots)
      .values({
        orgId: input.orgId,
        packageId: input.packageId,
        connectionId: input.connectionId,
      })
      .onConflictDoNothing();
    const [previous] = await tx
      .select({
        tools: integrationToolSnapshots.tools,
        truncated: integrationToolSnapshots.truncated,
      })
      .from(integrationToolSnapshots)
      .where(targetMatches(input))
      .for("update");
    const before = new Map((previous?.tools ?? []).map((entry) => [entry.name, entry]));

    const added: string[] = [];
    const changed: string[] = [];
    const merged: ToolSnapshotEntry[] = [];
    for (const [name, { fingerprint, definition }] of listed) {
      const known = before.get(name);
      if (!known) added.push(name);
      else if (known.fingerprint !== fingerprint) changed.push(name);
      merged.push({
        name,
        fingerprint,
        first_seen_at: known?.first_seen_at ?? now.toISOString(),
        changed_at:
          known && known.fingerprint !== fingerprint
            ? now.toISOString()
            : (known?.changed_at ?? null),
        definition,
      });
    }
    if (input.truncated) {
      // The tools this listing did not return stay, the most recently seen first, within the cap.
      const unlisted = [...before.values()]
        .filter((entry) => !listed.has(entry.name))
        .sort((a, b) =>
          (b.changed_at ?? b.first_seen_at).localeCompare(a.changed_at ?? a.first_seen_at),
        );
      merged.push(...unlisted.slice(0, Math.max(0, OBSERVED_TOOLS_MAX_COUNT - merged.length)));
    }

    const encoder = new TextEncoder();
    let bytes = 0;
    const tools = merged.map((entry) => {
      if (entry.definition === null) return entry;
      bytes += encoder.encode(JSON.stringify(entry.definition)).byteLength;
      return bytes > MAX_DEFINITION_BYTES ? { ...entry, definition: null } : entry;
    });

    // The same tools at the same definitions: only the listing time moved. A definition now in
    // hand for an entry stored without one (past the cap before) is a change: it is rewritten.
    const sameSet =
      previous !== undefined &&
      previous.truncated === input.truncated &&
      tools.length === before.size &&
      tools.every((entry) => {
        const known = before.get(entry.name);
        return (
          known?.fingerprint === entry.fingerprint &&
          !(known.definition === null && entry.definition !== null)
        );
      });
    // What this listing returned, as stored (a definition past the size cap is kept as null).
    const shown = tools.filter((entry) => listed.has(entry.name));
    if (sameSet) {
      await tx.update(integrationToolSnapshots).set({ listedAt: now }).where(targetMatches(input));
      return { added, changed, shown, stored: false };
    }

    await tx
      .update(integrationToolSnapshots)
      .set({ listedAt: now, truncated: input.truncated, tools })
      .where(targetMatches(input));
    return { added, changed, shown, stored: true };
  });
  const { orgId, packageId } = input;
  const admitted = await admitListedTools({ orgId, packageId, tools: result.shown });
  const names = [...result.added, ...result.changed];
  // Off the listing's path: the fan-out reads policies and reach of every space, and logs its own
  // failures. Tracked so shutdown (and a test) can flush it.
  void trackAudit(
    (async () => {
      if (names.length > 0) await scheduleToolReviewNotifications({ orgId, packageId, names });
      // Every run lists: one that changed nothing has nothing to settle.
      if (result.stored || admitted) await settleToolReviews({ orgId, packageId });
    })(),
  );
  return { added: result.added, changed: result.changed };
}
