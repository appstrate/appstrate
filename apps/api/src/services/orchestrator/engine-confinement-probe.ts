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
 * destination, into the holder's own filesystem, outside the workspace. The
 * backend refuses to initialise on such an engine.
 *
 * The probe does what a write does, on a volume and a holder of its own, with
 * no container started: it plants a link to `/` in the volume through the
 * archive API, extracts a file through that link, and reads where the bytes
 * landed in the holder's filesystem changes. An engine that refuses the second
 * extraction confines as well as one that writes inside the volume: the
 * verdict is where the bytes landed, never the status of that write.
 */

import { RUNNER_USER } from "@appstrate/core/sidecar-types";
import { buildUstar } from "@appstrate/core/ustar";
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
  /** The target of the link at `path`, `""` for another kind of entry, `null` for nothing. */
  readLinkTarget(containerId: string, path: string): Promise<string | null>;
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
  readLinkTarget: docker.readContainerLinkTarget,
  listChanges: docker.listContainerChanges,
  removeContainer: docker.removeContainer,
  removeVolume: docker.removeVolume,
};

/** The link the probe plants in its volume, and the file it then writes through it. */
const PROBE_LINK = "appstrate-engine-probe";
const PROBE_FILE = "appstrate-engine-probe.txt";

/** The verdict, and the paths outside the mount point the probe's write changed. */
export interface ArchiveConfinement {
  confines: boolean;
  escaped: string[];
}

/**
 * Ask the engine whether it confines an archive to its destination. Throws
 * when the probe cannot answer (planting the link, or reading the changes,
 * fails). The probe's holder and volume are removed whatever happens; a
 * removal that fails is logged, never thrown: both carry the labels of a
 * sandbox's resources, so the orphan sweep takes what is left.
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
    holderId = await engine.createHolder(probeId, volumeName, WORKSPACE_MOUNT_PATH);
    const before = new Set(await engine.listChanges(holderId));

    await engine.putArchive(
      holderId,
      WORKSPACE_MOUNT_PATH,
      buildUstar([
        { path: PROBE_LINK, type: "symlink", linkTarget: "/", mode: 0o777, uid: 0, gid: 0 },
      ]),
    );
    const planted = await engine.readLinkTarget(holderId, `${WORKSPACE_MOUNT_PATH}/${PROBE_LINK}`);
    if (planted !== "/") {
      throw new Error(
        `the link the probe planted in its volume reads ${JSON.stringify(planted)}, not "/"`,
      );
    }

    // The write a run's file takes, through the link. Its answer is not the verdict.
    await engine
      .putArchive(
        holderId,
        WORKSPACE_MOUNT_PATH,
        buildUstar([
          {
            path: `${PROBE_LINK}/${PROBE_FILE}`,
            type: "file",
            content: new TextEncoder().encode("probe\n"),
            mode: 0o644,
            uid: RUNNER_USER.uid,
            gid: RUNNER_USER.gid,
          },
        ]),
      )
      .catch((err: unknown) => {
        logger.debug("The engine refused the probe's write through a link", {
          error: getErrorMessage(err),
        });
      });

    const escaped = (await engine.listChanges(holderId)).filter(
      (path) =>
        !before.has(path) &&
        path !== WORKSPACE_MOUNT_PATH &&
        !path.startsWith(`${WORKSPACE_MOUNT_PATH}/`),
    );
    return { confines: escaped.length === 0, escaped };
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
