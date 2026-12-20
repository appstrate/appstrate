// SPDX-License-Identifier: Apache-2.0

/**
 * Wire contract of the Firecracker guest config drive (`config.json`,
 * snake_case) — the SINGLE definition shared by both sides of the wire:
 *
 *   - producer: `apps/api/src/modules/firecracker/vm-config.ts`
 *     (`buildGuestConfig`, host side)
 *   - consumer: `apps/api/src/modules/firecracker/guest/supervisor.ts` (inside the microVM)
 *
 * Types only — no imports, no side effects. The supervisor bundle stays
 * self-contained (`bun build` erases type-only imports) and the host side
 * imports it type-only across the workspace boundary.
 */

export interface GuestNetworkConfig {
  /** Loopback-alias IP of the platform API, reachable via the guest's gateway. */
  platform_ip: string;
  platform_port: number;
  /**
   * The host end of the sandbox's /30 (the guest's gateway). The one source
   * address the guest admits on the sidecar's control port: the daemon's
   * relay dials from it.
   */
  host_ip: string;
}

/**
 * Where the sandbox's raw credentials come from.
 *   - `"mmds"`: the secret keys are NOT on the config drive — the
 *     supervisor fetches them from the Firecracker MMDS store at boot and
 *     merges them over the drive env map (FIRECRACKER_CREDENTIAL_BROKER=mmds).
 *   - `"inline"`: the drive env map already carries every credential
 *     (FIRECRACKER_CREDENTIAL_BROKER=config-drive).
 */
export interface GuestCredentialsConfig {
  source: "mmds" | "inline";
}

/** `config.json` consumed by the guest supervisor (snake_case wire). */
export interface GuestConfig {
  sandbox_id: string;
  /**
   * How the supervisor obtains the sandbox's secrets — see
   * {@link GuestCredentialsConfig}. Always emitted by `buildGuestConfig`.
   */
  credentials: GuestCredentialsConfig;
  network: GuestNetworkConfig;
  /** The guest's one long-lived process: the sidecar, and through it the runners. */
  sidecar: {
    env: Record<string, string>;
  };
}
