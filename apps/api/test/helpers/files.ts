// SPDX-License-Identifier: Apache-2.0

import type { Actor } from "@appstrate/connect";
import { downloadFile } from "@appstrate/db/storage";
import { listFilesForActor, type ListFilesFilters } from "../../src/services/files.ts";
import {
  RUN_WORKSPACE_BUCKET,
  parseRunFilesManifest,
  runWorkspaceManifestKey,
  type RunFilesManifest,
} from "../../src/services/run-workspace-manifest.ts";

/** The one-space gallery, as `GET /api/files` calls it, reaching that space alone. */
export function listFilesIn(
  scope: { orgId: string; spaceId: string },
  actor: Actor,
  filters: ListFilesFilters,
  permissions: ReadonlySet<string>,
) {
  const grants = [{ spaceId: scope.spaceId, permissions }];
  return listFilesForActor(scope.orgId, grants, actor, filters, { fileAccess: { grants } });
}

/** A run's files manifest as stored, read through the deletion worker's parser; null when none. */
export async function readRunFilesManifest(runId: string): Promise<RunFilesManifest | null> {
  const key = runWorkspaceManifestKey(runId);
  const data = await downloadFile(RUN_WORKSPACE_BUCKET, key);
  return data ? parseRunFilesManifest(data, key) : null;
}
