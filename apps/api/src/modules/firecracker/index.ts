// SPDX-License-Identifier: Apache-2.0

/**
 * Firecracker module — one hardware-isolated microVM per sandbox.
 *
 * It contributes one sandbox backend, `firecracker`, and nothing else. The
 * platform is containerized (it cannot touch /dev/kvm, TAP devices, or
 * nftables), so the backend is an HTTP client of an `appstrate-runner`
 * daemon running on a KVM host. The daemon embeds the Firecracker engine
 * (`FirecrackerOrchestrator` in ./orchestrator.ts, see ./runner/daemon.ts and
 * ./runner/protocol.ts, the single source of truth for the wire): each
 * sandbox is a microVM running the sidecar and the integration runners it
 * starts, and the daemon relays the platform to the sidecar's control port.
 *
 *   platform ──HTTP──▶ appstrate-runner daemon ──▶ microVM (sidecar :8080 + runners)
 *
 * Activation:
 *     MODULES=…,firecracker
 *     SANDBOX_ADAPTER=firecracker
 *     FIRECRACKER_RUNNER_URL=...   (http(s) address of the daemon, or unix:///path.sock)
 *     FIRECRACKER_RUNNER_TOKEN=... (shared bearer secret, >= 16 chars)
 *
 * The host-side FIRECRACKER_* vars (kernel/rootfs paths, subnet CIDR, …)
 * are daemon-only concerns — the platform never parses them. They live in
 * ./runner/host-env.ts and are read exclusively by the daemon and the dev
 * smoke harness.
 *
 * Zero footprint when absent from `MODULES`: no env vars read, no backend
 * registered, no routes, no tables. Daemon reachability and the protocol
 * handshake are checked in the backend's initialize(), which only runs when
 * SANDBOX_ADAPTER selects it. See docs/architecture/FIRECRACKER.md and
 * README.md next to this file.
 */

import type { AppstrateModule } from "@appstrate/core/module";
import { RemoteFirecrackerSandboxBackend } from "./remote-sandbox-backend.ts";

const firecrackerModule: AppstrateModule = {
  manifest: { id: "firecracker", name: "Firecracker microVM backend", version: "1.0.0" },

  // Nothing to initialize platform-side: the backend is a lazy HTTP client
  // (FIRECRACKER_RUNNER_* is validated in its initialize(), only when
  // SANDBOX_ADAPTER selects it) and the host-side FIRECRACKER_* vars are the
  // daemon's concern, not the platform's.
  async init() {},

  sandboxBackends() {
    return {
      firecracker: {
        // The run size sizes the whole microVM (vm-config.ts vmSizing): it
        // caps the guest at 8 vCPU and reserves one for the sidecar, leaving
        // at most 7 for the sized runner. Guest init mounts the writable
        // root (including /workspace) on a tmpfs capped at 50% of guest RAM.
        resources: {
          semantics: "sizing",
          maxCpu: 7,
          writableRootTmpfsPercent: 50,
        },
        // The workspace is a directory of that tmpfs root, bounded by it —
        // WORKSPACE_TMPFS_SIZE_MB does not apply.
        appliesWorkspaceTmpfsCap: false,
        create: () => new RemoteFirecrackerSandboxBackend(),
      },
    };
  },
};

export default firecrackerModule;
