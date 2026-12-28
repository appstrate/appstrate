// SPDX-License-Identifier: Apache-2.0

/**
 * An agent brought from elsewhere (a fork, a ZIP, a GitHub directory, a bundle) does not come with
 * Appstrate's tools selected: they act with the rights of the person who runs it, so that person
 * selects them, in the editor. Its other tools are kept.
 */

import { extractRootFromAfps, type BundlePackage } from "@appstrate/afps-runtime/bundle";
import {
  isAppstrateToolName,
  PLATFORM_INTEGRATION_ID,
  type AppstrateToolName,
} from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import { zipArtifact } from "@appstrate/core/zip";
import { refreshPackageRecord } from "./package-archive.ts";

interface Withdrawn<T> {
  value: T;
  dropped: AppstrateToolName[];
}

/**
 * `manifest` without them, or null when it is no agent or selects none. One that selected nothing
 * else no longer declares the platform's integration: an empty selection is refused.
 */
export function withoutAppstrateTools(
  manifest: Record<string, unknown>,
): Withdrawn<Record<string, unknown>> | null {
  if (manifest.type !== "agent") return null;
  const configuration = asRecord(manifest.integrations_configuration);
  const { [PLATFORM_INTEGRATION_ID]: platform, ...otherConfiguration } = configuration;
  const { tools } = asRecord(platform);
  if (!Array.isArray(tools)) return null;
  const dropped = tools.filter(isAppstrateToolName);
  if (dropped.length === 0) return null;

  const kept = tools.filter((name) => !isAppstrateToolName(name));
  if (kept.length > 0) {
    return {
      value: {
        ...manifest,
        integrations_configuration: {
          ...configuration,
          [PLATFORM_INTEGRATION_ID]: { ...asRecord(platform), tools: kept },
        },
      },
      dropped,
    };
  }
  const dependencies = asRecord(manifest.dependencies);
  const { [PLATFORM_INTEGRATION_ID]: _platform, ...integrations } = asRecord(
    dependencies.integrations,
  );
  return {
    value: {
      ...manifest,
      dependencies: { ...dependencies, integrations },
      integrations_configuration: otherConfiguration,
    },
    dropped,
  };
}

/** An archive of `files` without them, a new unsigned artifact; null when it is left as it is. */
export function archiveWithoutAppstrateTools(
  files: Record<string, Uint8Array>,
): Withdrawn<Uint8Array> | null {
  const written = files["manifest.json"];
  if (!written) return null;
  // The bytes parsed once already: whoever holds `files` read their manifest.
  const withdrawn = withoutAppstrateTools(asRecord(JSON.parse(new TextDecoder().decode(written))));
  if (!withdrawn) return null;
  const rewritten = {
    ...files,
    "manifest.json": new TextEncoder().encode(JSON.stringify(withdrawn.value, null, 2)),
  };
  refreshPackageRecord(rewritten, files);
  return { value: zipArtifact(rewritten), dropped: withdrawn.dropped };
}

/** {@link archiveWithoutAppstrateTools} for a package of a bundle. */
export function bundlePackageWithoutAppstrateTools(
  pkg: BundlePackage,
): Withdrawn<BundlePackage> | null {
  const archive = archiveWithoutAppstrateTools(Object.fromEntries(pkg.files));
  return archive && { value: extractRootFromAfps(archive.value), dropped: archive.dropped };
}

/** What an import's `warnings` say of it. */
export function droppedToolsWarning(dropped: readonly AppstrateToolName[]): string {
  return (
    `integrations_configuration: ${dropped.map((name) => `\`${name}\``).join(", ")} of ` +
    `${PLATFORM_INTEGRATION_ID} left out of the selection: an imported agent does not come with ` +
    "the tools that act in Appstrate. Select them in the agent's editor to give them back."
  );
}
