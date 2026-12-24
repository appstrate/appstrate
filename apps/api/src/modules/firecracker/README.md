# Firecracker module

A sandbox backend: one hardware-isolated [Firecracker](https://firecracker-microvm.github.io/) microVM per sandbox (`SANDBOX_ADAPTER=firecracker`), running the sidecar and the integration runners it starts — no agent process; the agent loop runs in the platform. The platform is always containerized, so it cannot touch `/dev/kvm`, TAP devices, or nftables: the module's `firecracker` sandbox backend (`RemoteFirecrackerSandboxBackend`) is an HTTP client of an `appstrate-runner` daemon on a KVM-capable host, which embeds the in-process engine (`FirecrackerOrchestrator`). The platform reaches a sandbox's sidecar through the daemon: each sandbox's control URL is a loopback forwarder in the platform process that relays to the daemon's `/v1/sandboxes/<id>/control/*`, which relays to that guest's control port only. Opt-in — **not** in the default `MODULES` set; zero footprint when absent.

## Quickstart

The platform (the container) needs only these, plus the `FIRECRACKER_RUNNER_TLS_REQUIRED` escape hatch:

```sh
MODULES=oidc,webhooks,mcp,core-providers,@appstrate/module-chat,firecracker   # add "firecracker"
SANDBOX_ADAPTER=firecracker
# Co-located daemon (same host) — Unix domain socket, recommended:
FIRECRACKER_RUNNER_URL=unix:///run/appstrate-runner/runner.sock
# Remote KVM host — TLS behind a reverse proxy:
# FIRECRACKER_RUNNER_URL=https://<runner-host>:3100
FIRECRACKER_RUNNER_TOKEN=<shared secret, >=16 chars>
```

The wire carries the bearer token and per-run credentials, so a plaintext `http://` URL to a non-loopback host is refused fail-closed when the backend first reads it (loopback `http://` and `unix://` are exempt).

The host-side `FIRECRACKER_*` / `FIRECRACKER_RUNNER_*` variables are **daemon-only** — never parsed platform-side. Install the daemon on a fresh KVM host with the CLI (no checkout, no bun, no on-host build):

```sh
curl -fsSL https://get.appstrate.dev/runner | sudo bash -s -- \
  --platform-url http://<PLATFORM_IPV4>:3000
```

Set the same token as `FIRECRACKER_RUNNER_TOKEN` on the platform. Day-2: `appstrate runner {doctor,update,status,logs}`.

## Control URLs and a platform restart

A sandbox's control URL is `http://127.0.0.1:<port>/<instance key>/sandboxes/<id>`, served by a forwarder the backend binds in `initialize()` (`control-forwarder.ts`):

- **Loopback only, this process's sandboxes only.** It listens on `127.0.0.1`, answers only under its own instance key (128 random bits per start), and only for the ids this process started and has not stopped; any other id is a 404 without a daemon round trip.
- **The daemon bearer stays on the daemon hop.** The forwarder drops a caller's `Authorization`, adds the daemon bearer on the request to the daemon, and the daemon strips it before the guest. It is in no response header, error body or log line. Before forwarding, the forwarder refuses what the daemon's relay refuses (`runner/relay.ts`): methods outside the plain set, upgrades, dot or empty segments, backslashes, percent-encoded `/`, `.`, `\` or NUL.
- **A restart.** The forwarder and its records die with the process; the microVMs live on the daemon. `stopSandbox(id)` needs neither `initialize()` nor a record of the id, so the platform's orphan pass stops the sandbox of each run the previous process left unfinished. A sandbox nobody stops is killed by the daemon at its `maxLifetimeSeconds` and reaped.
- **Leaked sandboxes are listed and stopped.** `listSandboxes()` (`GET /v1/sandboxes`, protocol 5) answers every id the daemon's engine holds, whoever started it, a start still in flight included, and rejects when the daemon does not answer; the platform's sandbox reconciler stops those whose run is terminal in its database, and a stop of a booting one waits for its start.
- **Open streams end with their sandbox.** Each hop holds one abort signal per sandbox, combined with the request's own: the forwarder's fires on `stopSandbox` and its `shutdown`, the daemon's on the sandbox's teardown (stop, reaper, daemon shutdown) and at its lifetime kill. A killed guest sends no FIN, so without it a stream would stay open on both hops (neither server has an idle timeout).
- **A failed start stops the sandbox only when its outcome is unknown.** No answer from the daemon, or a 5xx, may have left a booted sandbox: the backend stops it by id, and the daemon's stop waits for a start of that id still in flight, so nothing of it runs or remains once the stop returns.

  A 4xx is a definitive refusal — a `409` means another process's sandbox owns the id — and is never followed by a stop. The daemon answers a failure with a stable `code` and a message naming no host path or command line; the detail is in its log, and the daemon's address is in the platform's log, never in a run's error.

- **The daemon's boot sweep and its shutdown kill every sandbox on the host**, whichever platform instance started it. A restarted daemon has no record of them and cannot relay to any; their platforms see the runs fail.
- **A stale control URL fails closed.** Control URLs are held in memory only. One minted by an earlier forwarder meets a closed port (connection refused) or, when a new forwarder of this module took the port, a 404 (another instance key).

  An unrelated listener on a reused port would receive the request and its sidecar token, which grants nothing there: the guest admits its control port from the host end of its /30 only, the host lets only the daemon's uid open a connection to that port (`host-net.ts`), and the daemon bearer never leaves the forwarder. A daemon run as a shared user shares that right with that user's other processes, which still need the sandbox's sidecar token for anything past `/health`.

## Dev loop

- **macOS / Lima + smoke suite**: `bun run test:firecracker` — creates the `appstrate-fc-dev` Lima VM (nested KVM), then starts a real sandbox through the daemon app and calls one integration tool through its control relay (`apps/api/src/modules/firecracker/scripts/dev/`). On Linux/CI it runs the smoke suite directly.
- **Iterating on `guest/`** (supervisor, init): `bun run firecracker:build`, then `FIRECRACKER_ARTIFACTS_LOCAL=1` to skip the boot-time artifact resolver.
- **Manual daemon**: `bun run firecracker:runner` (the CLI install path is preferred for anything but development).

## Canonical documentation

`docs/architecture/FIRECRACKER.md` is the authoritative ops/architecture reference — topology, install flow, guest artifacts, env-var tables (both schemas), security posture, observability, and module layout.
