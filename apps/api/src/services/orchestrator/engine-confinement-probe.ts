// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the Docker engine confines an archive to its destination: the
 * Docker sandbox backend's requirement on its engine, asked of the engine
 * itself rather than read off its version.
 *
 * The workspace gateway writes a run's files with the engine's archive API on
 * the workspace holder, and the runner can change the workspace between the
 * gateway's checks and the write. An engine that confines resolves a link the
 * runner planted in the volume against the volume. An engine older than
 * Docker Engine 29.7 writes an archive entry through a link out of its
 * destination, into the holder's own filesystem, outside the workspace; 29.7.0
 * refuses that write instead of resolving it. The backend needs 29.7.1 or
 * newer and refuses to initialise on any other engine.
 *
 * The probe does what a write does, on a volume and a holder of its own, with
 * no container started: it plants a link to `/` in the volume through the
 * archive API, extracts a file through that link, and reads where the bytes
 * landed. "Confines" is positive evidence only: the write succeeded, the file
 * is a regular file of the bytes written at the volume's root (where a
 * confining engine resolves the link, measured on 29.7.1 and 29.10.2),
 * and nothing changed outside the mount point. A change outside it "escapes".
 * Anything else (the write refused or failed, the file nowhere) proves
 * nothing and is "unproven".
 */

import { RUNNER_USER } from "@appstrate/core/sidecar-types";
import { buildUstar, type ArchivePathStat } from "@appstrate/core/ustar";
import { getErrorMessage } from "@appstrate/core/errors";
import * as docker from "../docker.ts";
import { logger } from "../../lib/logger.ts";
import { WORKSPACE_MOUNT_PATH, runVolumeName } from "./docker-run-resources.ts";

/** The engine calls the probe makes; {@link dockerProbeEngine} in production. */
export interface ConfinementProbeEngine {
  /** The engine's release, for the error that names it. */
  readVersion(): Promise<string>;
  createVolume(name: string, labels: Record<string, string>): Promise<void>;
  /** A workspace holder on `volumeName`, as a sandbox's is made. Returns its id. */
  createHolder(probeId: string, volumeName: string, mountPath: string): Promise<string>;
  /** Extract a tar at `path` of the container; throws when the engine refuses. */
  putArchive(containerId: string, path: string, archive: Uint8Array): Promise<void>;
  /** What is at `path`, its last component not followed; `null` for nothing. */
  statPath(containerId: string, path: string): Promise<ArchivePathStat | null>;
  /** The paths of the container's filesystem changes. */
  listChanges(containerId: string): Promise<string[]>;
  removeContainer(containerId: string): Promise<void>;
  removeVolume(name: string): Promise<void>;
}

export const dockerProbeEngine: ConfinementProbeEngine = {
  readVersion: docker.readEngineVersion,
  createVolume: async (name, labels) => {
    await docker.createVolume(name, { labels });
  },
  createHolder: (probeId, volumeName, mountPath) =>
    docker.createWorkspaceHolder(probeId, volumeName, mountPath),
  putArchive: docker.putContainerArchive,
  statPath: docker.readContainerPathStat,
  listChanges: docker.listContainerChanges,
  removeContainer: docker.removeContainer,
  removeVolume: docker.removeVolume,
};

/** The link the probe plants in its volume, and the file it then writes through it. */
const PROBE_LINK = "appstrate-engine-probe";
const PROBE_FILE = "appstrate-engine-probe.txt";
const PROBE_BYTES = new TextEncoder().encode("probe\n");

/** What the engine did with a write through a link planted in the volume. */
export type ArchiveConfinement =
  /** Written inside the volume, at the link's target resolved against it, and nowhere else. */
  | { verdict: "confines" }
  /** These paths outside the mount point changed. */
  | { verdict: "escapes"; escaped: string[] }
  /** Neither: the write was refused or failed, or its file is not where it belongs. */
  | { verdict: "unproven"; reason: string };

/**
 * Ask the engine whether it confines an archive to its destination. Throws,
 * naming the engine check, when the probe cannot run (its volume or holder,
 * the link, a stat or the changes cannot be made or read). The probe's holder
 * and volume are removed whatever happens; a removal that fails is logged,
 * never thrown: both carry the labels of a sandbox's resources, so the orphan
 * sweep takes what is left.
 *
 * The volume is disk-backed whatever `WORKSPACE_TMPFS_SIZE_MB` says: a tmpfs
 * volume that no running container holds is mounted afresh, empty, for each
 * archive call, so the link would be gone before the write.
 */
export async function probeArchiveConfinement(
  engine: ConfinementProbeEngine = dockerProbeEngine,
): Promise<ArchiveConfinement> {
  const probeId = `engine-probe-${crypto.randomUUID().slice(0, 8)}`;
  const volumeName = runVolumeName(probeId);
  let holderId: string | null = null;
  try {
    await engine.createVolume(volumeName, { "appstrate.run": probeId });
    const holder = await engine.createHolder(probeId, volumeName, WORKSPACE_MOUNT_PATH);
    holderId = holder;
    return await judge(engine, holder);
  } catch (err) {
    throw new Error(
      `The Docker sandbox backend's engine check could not run: ${getErrorMessage(err)}`,
      { cause: err },
    );
  } finally {
    const remove = (step: () => Promise<void>) =>
      step().catch((err: unknown) => {
        logger.warn("Could not remove the engine probe's resources; the orphan sweep takes them", {
          probeId,
          error: getErrorMessage(err),
        });
      });
    if (holderId !== null) {
      const id = holderId;
      await remove(() => engine.removeContainer(id));
    }
    await remove(() => engine.removeVolume(volumeName));
  }
}

/** Plant the link, write through it, and read where the bytes landed. */
async function judge(engine: ConfinementProbeEngine, holder: string): Promise<ArchiveConfinement> {
  const before = new Set(await engine.listChanges(holder));

  await engine.putArchive(
    holder,
    WORKSPACE_MOUNT_PATH,
    buildUstar([
      { path: PROBE_LINK, type: "symlink", linkTarget: "/", mode: 0o777, uid: 0, gid: 0 },
    ]),
  );
  const link = await engine.statPath(holder, `${WORKSPACE_MOUNT_PATH}/${PROBE_LINK}`);
  if (link?.kind !== "symlink" || link.linkTarget !== "/") {
    throw new Error(
      `the link planted in the probe's volume reads ${link === null ? "nothing" : `a ${link.kind} to ${JSON.stringify(link.linkTarget)}`}, not a link to "/"`,
    );
  }

  // The write a run's file takes, through the link.
  const written = await engine
    .putArchive(
      holder,
      WORKSPACE_MOUNT_PATH,
      buildUstar([
        {
          path: `${PROBE_LINK}/${PROBE_FILE}`,
          type: "file",
          content: PROBE_BYTES,
          mode: 0o644,
          uid: RUNNER_USER.uid,
          gid: RUNNER_USER.gid,
        },
      ]),
    )
    .then(
      () => null,
      (err: unknown) => getErrorMessage(err),
    );

  const escaped = (await engine.listChanges(holder)).filter(
    (path) =>
      !before.has(path) &&
      path !== WORKSPACE_MOUNT_PATH &&
      !path.startsWith(`${WORKSPACE_MOUNT_PATH}/`),
  );
  if (escaped.length > 0) return { verdict: "escapes", escaped };
  if (written !== null)
    return { verdict: "unproven", reason: `the engine answered: ${written.trim()}` };

  const file = await engine.statPath(holder, `${WORKSPACE_MOUNT_PATH}/${PROBE_FILE}`);
  if (file?.kind !== "file" || file.size !== PROBE_BYTES.length) {
    return {
      verdict: "unproven",
      reason:
        file === null
          ? `its file is not at ${WORKSPACE_MOUNT_PATH}/${PROBE_FILE}`
          : `${WORKSPACE_MOUNT_PATH}/${PROBE_FILE} is a ${file.kind} of ${file.size} bytes`,
    };
  }
  return { verdict: "confines" };
}
