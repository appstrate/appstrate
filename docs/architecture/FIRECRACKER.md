# Firecracker Sandbox Backend (`SANDBOX_ADAPTER=firecracker`)

One **microVM per sandbox**, running the sidecar and the integration runners it
spawns; the agent loop runs in the platform, not in the guest. The isolation
boundary the platform cares about is a hardware virtualization boundary (KVM)
around the whole sandbox — stronger host protection than a container: a runner
escape compromises a throwaway guest kernel, not the host.

## One topology — platform → `appstrate-runner` daemon

The platform is always containerized (Coolify / docker-compose) — it cannot
own KVM, TAP devices, or nftables. So there is a **single** supported topology:
the `firecracker` backend is a `SandboxBackend` HTTP client
(`RemoteFirecrackerSandboxBackend`) that proxies every call to a small daemon
(`bun run firecracker:runner`, systemd on a KVM host). The daemon embeds the
in-process `FirecrackerOrchestrator` — that class is the daemon's **engine**,
not a platform adapter — behind a token-authenticated JSON protocol
(`runner/protocol.ts`, versioned). This is the standard production split (AWS
MicroManager, Fly.io flyd, E2B orchestrator): the control plane never touches
KVM; the privileged surface lives in a rarely-released host daemon.

## Activation — built-in module

The backend ships as the built-in `firecracker` module
(`apps/api/src/modules/firecracker/`), **not** in the default `MODULES` set.
Zero footprint when absent: no env vars read, no backend registered.

```sh
# Platform (container)
MODULES=oidc,webhooks,mcp,core-providers,@appstrate/module-chat,firecracker
SANDBOX_ADAPTER=firecracker
# Co-located daemon (same host) — Unix domain socket, recommended:
FIRECRACKER_RUNNER_URL=unix:///run/appstrate-runner/runner.sock
# Remote KVM host — TLS behind a reverse proxy:
# FIRECRACKER_RUNNER_URL=https://<runner-host>:3100
FIRECRACKER_RUNNER_TOKEN=<shared secret, >=16 chars>
```

Setting `SANDBOX_ADAPTER=firecracker` without the module is a fatal boot error
listing the registered backends and pointing at `MODULES` — the same message any
unregistered id gets. Platform-side only `FIRECRACKER_RUNNER_URL`/`_TOKEN` are
read (validated lazily, on the first `initialize()`), plus the escape hatch
`FIRECRACKER_RUNNER_TLS_REQUIRED=0` — also platform-side, NOT a daemon
variable — which downgrades the plaintext-`http://`-to-non-loopback-host
refusal to a warning (last resort, see _Transport & auth_). The host-side
`FIRECRACKER_*` variables (kernel/rootfs, subnet CIDR, …) are **daemon-only** —
never parsed platform-side. None of these are part of the `@appstrate/env`
schema.

## Daemon (`appstrate-runner`)

Runs on the KVM host. Owns two env schemas — its listen/link config
(`FIRECRACKER_RUNNER_*`, `runner/env.ts`) and the engine's host config
(`FIRECRACKER_*`, `runner/host-env.ts`). It boots on a bare host with **only**
those variables — nothing in its dependency closure imports `@appstrate/env`,
so no `BETTER_AUTH_SECRET`/`CONNECTION_ENCRYPTION_KEY`/`UPLOAD_SIGNING_SECRET`
are required (the closure uses an env-free pino logger, `runner/logger.ts`).

Guests reach the platform at `FIRECRACKER_RUNNER_PLATFORM_URL` (IPv4 literal —
guests have no DNS); the daemon opens an explicit nft accept for exactly that
ip:port ahead of the egress-deny CIDRs. The module contributes one thing, a
`firecracker` sandbox backend whose run-size semantics are `sizing` (the run
size sizes the whole microVM; `maxCpu: 7`, the eighth vCPU is the sidecar's)
with the writable root tmpfs capped at 50% of guest RAM
(`appliesWorkspaceTmpfsCap: false`: `/workspace` is a directory of that tmpfs).

**Transport & auth.** The wire carries the bearer token and per-run
credential bundles (`POST /v1/sandboxes`), so the transport choice is a
security decision. Decision matrix:

- **Co-located (daemon and platform on the same host) — Unix domain socket,
  RECOMMENDED.**
  `FIRECRACKER_RUNNER_URL=unix:///run/appstrate-runner/runner.sock` (three
  slashes — absolute socket path). The wire never touches the network: no TLS
  needed, no transport guard involved. The daemon binds the socket instead of a
  TCP port when `FIRECRACKER_RUNNER_SOCKET` is set (`appstrate runner install --socket
…`; the systemd unit uses `RuntimeDirectory=appstrate-runner` for the
  canonical `/run/appstrate-runner/runner.sock` path).

  A containerized platform reaches it through a bind-mount of the socket
  directory: the `examples/self-hosting` compose templates mount
  `${APPSTRATE_RUNNER_SOCKET_DIR:-./data/appstrate-runner}` at
  `/run/appstrate-runner` — the firecracker installer sets
  `APPSTRATE_RUNNER_SOCKET_DIR=/run/appstrate-runner` in the platform `.env`;
  without it the mount falls back to a harmless empty local dir (so
  non-Firecracker installs never touch host `/run`, which Docker Desktop's
  default file sharing does not cover).

  Socket permissions default to `0660 root:root` — sufficient for the stock
  platform image, whose container process runs as root; a rootless /
  userns-remapped platform container needs `FIRECRACKER_RUNNER_SOCKET_MODE=0666`
  on the daemon (the socket dir is created `0771`, so any uid can traverse it;
  the bearer token is still enforced on every request, so the wider mode grants
  transport reachability, not auth). Pointing the containerized platform at the
  host LAN IP over plaintext `http://` is not a supported co-located setup: the
  transport guard refuses it unless TLS terminates in front of the daemon or
  `FIRECRACKER_RUNNER_TLS_REQUIRED=0` is set.

- **Split host (separate KVM box) — `https://` behind a TLS reverse proxy in
  front of the daemon, REQUIRED.** The platform enforces this fail-closed on the
  backend's first `initialize()`: a plaintext `http://` `FIRECRACKER_RUNNER_URL`
  pointing at a non-loopback host is REFUSED. RFC1918/private addresses are
  never auto-trusted — "it's my LAN" is not a trust boundary (zero-trust
  posture, NIST 800-207 aligned).

  The last-resort escape hatch `FIRECRACKER_RUNNER_TLS_REQUIRED=0`
  (platform-side) downgrades the refusal to a warning; reserve it for a link
  that is already encrypted and authenticated at a lower layer (VPN /
  WireGuard), never as a plain-LAN convenience. The installer treats an explicit
  plaintext `http://` runner URL (flag, or interactive prompt + confirm) as that
  opt-in: it warns loudly and writes the escape hatch itself — otherwise it
  would generate a `.env` whose sandbox backend never becomes ready, every run
  that needs a sandbox failing.

- **Loopback `http://`** (`127.0.0.1` / `localhost`) is allowed: the wire
  never leaves the host.

Auth is a single shared token compared in constant time. The protocol is
JSON over HTTP (`runner/protocol.ts`, numbered by `RUNNER_PROTOCOL_VERSION`):
the platform refuses a daemon that speaks another number, so upgrade the two
together whenever it moves.

Several platform instances may share one daemon. A platform reaps only the
microVMs that have already exited, and its sandbox reconciler stops only the
sandboxes of runs its own database records as finished. A restarted daemon,
on the other hand, kills every sandbox on the host.

**Control relay.** The platform drives a sandbox's sidecar through the
daemon, never to the guest directly. The daemon exposes
`ALL /v1/sandboxes/:id/control/*` (`runner/relay.ts`): it relays the request to
the control port of THAT sandbox's guest (`<guest ip>:8080`) and to nothing
else — the upstream origin comes from the daemon's own state, never from the
request, and an unknown or not-running id is a 404.

It refuses `CONNECT`, `TRACE` and any method outside the plain set (405), an
`Upgrade` (400), and a path that is not a plain path (dot or empty segments,
backslashes, percent-encoded `/`, `.`, `\` or NUL: 400); it never follows a
redirect, drops the hop-by-hop headers, `Host` and the caller's `Authorization`,
streams bodies both ways, and aborts the upstream request when the client goes
away.

Two tokens ride a relayed request and prove different things: the **daemon
bearer** proves the caller is the platform (the daemon checks it, then strips it
before the guest hop), and the **sidecar token** (`x-appstrate-sidecar-auth`)
proves the caller holds that run's sidecar credential — it passes end to end and
the daemon neither checks, stores nor logs it.

On the platform side a sandbox's control URL is a loopback forwarder the backend
starts in `initialize()` (`control-forwarder.ts`,
`http://127.0.0.1:<port>/<instance key>/sandboxes/<id>`, the key random per
forwarder): it listens on loopback only, serves only sandboxes this backend
started and has not stopped, refuses the relay's path forms before forwarding,
drops a caller's `Authorization` and adds the daemon bearer on the daemon hop
only, and relays to the daemon over TCP or its Unix socket, so the URL's
consumers present only the sidecar token.

After a platform restart the
platform's orphan pass stops each unfinished run's sandbox by id
(`stopSandbox` needs no record of it); one nobody stops ends at its lifetime
ceiling. A control URL from an earlier process meets a closed port or a 404
(another instance key). The module README states these guarantees and the
tests that hold them.

## Installing the daemon — `appstrate runner install`

The supported install path is the **CLI**, not a manual checkout. On a fresh
KVM host:

```sh
# One-liner (downloads the CLI, verifies it, then execs `runner install`):
curl -fsSL https://get.appstrate.dev/runner | sudo bash -s -- \
  --platform-url http://<PLATFORM_IPV4>:3000

# Or, if the CLI is already installed:
sudo appstrate runner install --platform-url http://<PLATFORM_IPV4>:3000
```

For a co-located install (platform container on the same host) add
`--socket /run/appstrate-runner/runner.sock`: the daemon then binds a Unix
domain socket instead of a TCP port (the generated systemd unit uses
`RuntimeDirectory=appstrate-runner`) and the platform is pointed at
`unix:///run/appstrate-runner/runner.sock` — see _Transport & auth_. The
platform installer's same-host topology does both automatically.

`appstrate runner install` (`apps/cli/src/commands/runner.ts`):

1. **Preflight** — Linux, `/dev/kvm` (read+write), `nft`, `ip`, supported arch.
   Every failed check prints a one-line remedy; the install aborts rather than
   crash-looping the daemon later.
2. **Download + verify** the compiled daemon binary
   (`appstrate-runner-<arch>`, published by `release.yml`, verified against the
   release's **minisign-signed `checksums.txt`** — the same signed trust chain
   the CLI itself ships under, so a tampered mirror cannot swap both the binary
   and its digest) → `/usr/local/bin/appstrate-runner`, and the pinned upstream
   **firecracker** binary (v1.16.0, verified against its own upstream
   `.tgz.sha256.txt`) → `<data-dir>/bin/firecracker`.
3. **Token** — reuses an existing one from `/etc/appstrate-runner/env`, else
   generates 48 hex chars and prints it once. Set the same value as
   `FIRECRACKER_RUNNER_TOKEN` on the platform.
4. **Config + unit** — writes `/etc/appstrate-runner/env` (0600) and a hardened
   systemd unit (`ProtectSystem=strict`, `ReadWritePaths=<data-dir>`,
   `Restart=always`; `PrivateTmp=true` so the VMM socket root under `tmpdir()`
   is writable; `ReadWritePaths=-/run/netns` + `ExecStartPre=+/bin/mkdir -p
/run/netns` so the boot net-probe's `ip netns add` works under the read-only
   `/run` — the `-` lets the unit start after a reboot, when `/run/netns` does
   not exist yet; PATH corrected to include `/usr/sbin`+`/sbin` because the daemon
   spawns `ip`/`nft`/`sysctl`/`mkfs.ext4`/`debugfs` by bare name), then
   `systemctl daemon-reload && enable --now`.
5. **Verify + firewall** — polls `/v1/health`, then prints the exact
   `ufw`/`firewalld` command to open the daemon port for the platform.

Guest artifacts (kernel + rootfs) are NOT downloaded by the CLI — the daemon
resolves them itself at first boot (see below), so `runner install` returns as
soon as the unit is up and the artifact download proceeds in the background
(`runner doctor` / `runner logs -f` show progress).

**`bun build --compile` note.** The daemon binary embeds a Bun runtime + its JS
closure; it has no N-API native modules, and nothing in the closure reads a
source-relative path (`import.meta.dir`/`__dirname`) or dynamic-imports at
runtime — the in-guest supervisor is baked into the rootfs by CI, not bundled.
The one host-relative surface is the engine's `FIRECRACKER_*` path defaults
(`./data/firecracker/*`, cwd-relative). Under systemd the working directory is
`/`, so `runner install` pins them to ABSOLUTE paths under the data dir in the
generated env file (and the unit sets `WorkingDirectory`), decoupling the
compiled daemon from its launch cwd.

Day-2 verbs: `appstrate runner doctor` (preflight, systemd state, `/v1/health`,
and installed-artifacts version/protocol — `--json` for scripts); `runner
update` (re-download the daemon binary for this CLI's version, verify,
atomic-swap, restart); `runner status`; `runner logs [-f]`.

## Installer integration — `appstrate install`

The main installer (`apps/cli/src/commands/install.ts`) offers Firecracker as a
**sandbox-backend option**, not a tier. On a Docker tier (1/2/3), after the
tier, port and URL prompts, it asks `Sandbox backend?`: `Docker — run
sandboxes in local containers (default)` or `Firecracker — microVMs (requires a
KVM host running the appstrate-runner daemon)`. The answer is written to
`.env` as `SANDBOX_ADAPTER` — always on a Docker tier, `docker` when nothing
else was chosen. Choosing `firecracker` also writes the keys the module needs
(`apps/cli/src/lib/install/secrets.ts`):

```sh
SANDBOX_ADAPTER=firecracker
MODULES=oidc,webhooks,mcp,core-providers,@appstrate/module-chat,firecracker
# Same host: unix:///run/appstrate-runner/runner.sock — remote: http(s)://<runner-host>:3100
FIRECRACKER_RUNNER_URL=unix:///run/appstrate-runner/runner.sock
FIRECRACKER_RUNNER_TOKEN=<minted or --runner-token>
# Same host only — the host directory the compose templates mount at /run/appstrate-runner:
APPSTRATE_RUNNER_SOCKET_DIR=/run/appstrate-runner
# Remote plaintext http:// to a non-loopback host only, once the operator opted in:
FIRECRACKER_RUNNER_TLS_REQUIRED=0
```

`MODULES` is the CLI's copy of the platform default (`compose-defaults.ts`)
plus `firecracker`. Tier 0 offers no choice: it writes `SANDBOX_ADAPTER=docker`
only when the operator named `docker`, and nothing otherwise (no backend: only
agents with no local source run); `--sandbox-adapter firecracker` on tier 0
fails before any install work.

**Upgrades.** Re-running the installer over an existing install edits its
`.env` as text (`upgradeEnvText`, `apps/cli/src/lib/install/upgrade.ts`): the
lines it holds stay as they are, and the keys it lacks are appended. An upgrade that names no backend (no
flag, no env) asks nothing and keeps the one the install runs
(`installedSandboxAdapter`): the `SANDBOX_ADAPTER` its `.env` names, else
`firecracker` when its `MODULES` loads that module, else `docker`. An upgrade
that names a backend writes it to `SANDBOX_ADAPTER`; `firecracker` also
replaces `FIRECRACKER_RUNNER_URL` and `FIRECRACKER_RUNNER_TOKEN` — reusing the existing token when
none was passed — and keeps `FIRECRACKER_RUNNER_TLS_REQUIRED=0` only while the
runner URL is still an opted-in plaintext one.

> **Re-installing over a hand-edited `.env`:** an existing `MODULES` line
> stays, so if you previously hand-set it, re-running the installer with
> `--sandbox-adapter firecracker` will **not** append `firecracker` to it. Add
> `firecracker` to your `MODULES` line yourself in that case.

The main install itself stays **rootless** — it never sudo's on its own. After
choosing `firecracker` it asks `Where does the Firecracker runner daemon
run?`:

- **This host** (same-host) — the installer asks for the host LAN IPv4 the
  runner and the guests reach the platform on (detected, confirm or override;
  `--host-ip`), since guests still reach the platform over the network. It
  mints a runner token (or takes `--runner-token`, at least 16 characters),
  writes the UDS keys above, brings the platform up, and _then_ runs
  `sudo appstrate runner install --platform-url http://<host-ip>:<port> --socket /run/appstrate-runner/runner.sock --yes`,
  handing the token over in `APPSTRATE_RUNNER_TOKEN` through
  `sudo --preserve-env` rather than on the command line (sudo prompts on the
  same TTY). Non-interactive, or if that step fails, it prints the command to
  run by hand. A runner-install failure is a warning, never a rollback: the
  platform is already installed and running.
- **A remote KVM host** — the installer takes the daemon's URL
  (`--runner-url` or the prompt; `http(s)://<host>[:port]`, a host name
  accepted) and its token, writes the platform `.env`, then prints the
  one-liner to run on the KVM host:
  `curl -fsSL https://get.appstrate.dev/runner | bash -s -- --platform-url http://<this-host-ip>:<port> --token <token>`.
  A plaintext `http://` URL to a non-loopback host is an explicit opt-in: the
  installer warns, and writes `FIRECRACKER_RUNNER_TLS_REQUIRED=0` so the
  platform accepts that transport (see _Transport & auth_).

Both topologies end with a note naming `appstrate runner status`,
`runner logs -f` and `runner doctor`.

Flags (Docker tiers only): `--sandbox-adapter <docker|firecracker>` (env
`APPSTRATE_SANDBOX_ADAPTER`; flag first, then env, then the prompt, then
`docker` when non-interactive), `--runner-url`, `--runner-token`, `--host-ip`.
Non-interactive `--sandbox-adapter firecracker` requires either
(`--runner-url` + `--runner-token`) or `--host-ip`. `appstrate doctor` reports
the sandbox backend the local install's `.env` names (or that none is set),
and adds a Firecracker line when it names `firecracker` with a
`FIRECRACKER_RUNNER_URL` — a light `GET /v1/health` reachability probe that
points at `appstrate runner doctor` (on the KVM host) for the deep diagnosis.

## Production status

The backend runs under the jailer and keeps credentials off the host's disk.
It is suitable for production
single-tenant and trusted-workload deployments; for hostile multi-tenant
workloads, weigh the residual threat model below and run an independent
security review first — the backend has not yet had one. Hardening status:

1. **Jailer (default on).** Each VMM runs under the upstream
   `jailer` (`FIRECRACKER_JAILER=on`, the default): chrooted at
   `<data-dir>/../jail/<vmm>/<jailId>/root`, dropped to a dedicated
   unprivileged per-VM uid (`FIRECRACKER_JAIL_UID_BASE` + subnet index)
   with cgroup-v2 `memory.max`/`pids.max`/`cpu.max` bounds under the
   `appstrate-fc` slice. A VMM escape lands on a uid that owns nothing
   but its own jail — in production the daemon runs as root under the
   systemd unit (no sudoers grant involved; the `sudo -n` host-net
   fallback is unprivileged-dev-only).

   Still deferred: a per-VM network
   namespace (the TAP stays on the host — an escaped VMM lands in the host
   netns, now fenced by the uid-scoped nft `output` guard, see _Residual
   hardening_) and a seccomp profile for the guest processes;
   `--new-pid-ns` is deferred because the jailer's parent process exits
   without propagating the VMM exit status, which would break the VMM exit
   watch (see `jail.ts`).

2. **In-guest credentials — MMDS-brokered by default.** The sandbox's raw
   secrets do not ride the config drive: with
   `FIRECRACKER_CREDENTIAL_BROKER=mmds` (the default) the known-secret keys
   (`RUN_TOKEN`, `SIDECAR_AUTH_TOKEN`, `INTEGRATIONS_TO_SPAWN_JSON`,
   cookie-session logins and their result key, the outbound proxy URL) stay
   in daemon memory and are served through Firecracker's in-memory MMDS store (V2
   session-token). The guest supervisor (root) fetches them at boot BEFORE
   the guest firewall goes up, injects them in-process, then the firewall
   drops `169.254.169.254` for every uid — no workload can read the store.
   The config drive keeps only non-secret configuration.

   One residual: after injection the secrets still live in the sidecar's process
   memory/env inside the guest — a guest-kernel LPE can read _that_ run's
   credentials via `/proc` (the per-sandbox VM still protects the host and
   every other sandbox).

   A known secret NEVER falls back onto the drive: a
   payload above Firecracker's 50 KiB store default gets the VMM's
   `--mmds-size-limit`/`--http-api-max-payload-size` raised at spawn, and
   beyond `FIRECRACKER_MMDS_MAX_BYTES` (default 16 MiB) the start FAILS
   fail-closed instead of silently degrading the at-rest guarantee.
   `FIRECRACKER_CREDENTIAL_BROKER=config-drive` puts all secrets on the
   drive, for bisecting a boot regression.

To be explicit about what defends what: **the security boundary is the
per-sandbox VM (KVM)**. The in-guest uid + nftables separation is
defense-in-depth against a non-kernel-capable runner, never the credential
boundary itself.

Residual hardening, deliberately not pursued:

- **Per-VM network namespace** — deferred. The real risk of the shared host
  netns is a VMM **escape**: the escaped process lives on the host network
  stack, where the TAP-scoped nft rules never see its traffic, and
  Firecracker's default seccomp filter still allows `socket`/`connect`. The
  uid-scoped nft `output` guards keep it from 127.0.0.1
  (Redis/Postgres/platform) and 169.254.169.254 (cloud IMDS → host
  credentials): they drop every IPv4 and IPv6 packet a
  jailed-VMM uid originates (see _Per-sandbox resources_). A full per-VM
  netns remains the stronger fix, deferred until the snapshot-clone work
  needs it anyway (identical guest IPs, see `jail.ts`).
- **In-guest seccomp for the guest processes** — not planned. Firecracker's
  own default seccomp filter already confines the VMM (the host-facing
  boundary). A second, per-workload seccomp profile _inside_ the guest is
  not something the production Firecracker operators (AWS Lambda, Fly.io,
  E2B) do — each runner already runs under a dedicated uid of its own with
  no capability, and the VM is the real boundary.

## Topology — VM-per-sandbox

```
host (Linux + /dev/kvm)                    guest (one Firecracker microVM per sandbox)
──────────────────────────                 ─────────────────────────────────────────
platform API (:PORT)                       /sbin/appstrate-init  (PID 1, overlay + mounts,
├─ platform endpoint          ◄── /internal │                      /proc hidepid=2)
│  (remote ip:port, or the lo alias 10.231.255.1/32)
├─ TAP afc<n> 10.231.x.y/30   ◄── eth0 ──  └─ guest supervisor    (root, bun)
│  (IPv6 off)
├─ nft tables ip + ip6 appstrate_fc           └─ sidecar   uid 1000 — full egress, control port :8080
│  (guest↔host/internet policy)                   │         (the daemon's relay only), CAP_NET_BIND_SERVICE
└─ firecracker process (VMM)                      │         (:53/:80/:443), CAP_KILL
                                                  └─ integration runners uid 1100-1163
                                                      (setuid wrapper, one uid per runner,
                                                       lo only, UDP/53 → 127.0.0.1:53)
```

Design decision (vs one VM per workload): the sidecar and the integration
runners share the guest, separated by uid + in-guest nftables — a
defense-in-depth layer against a non-kernel-capable runner, not the security
boundary (that is the VM; see _Production status_). This keeps the
whole `docs/architecture/SIDECAR.md` contract byte-identical (the sidecar sees
a "process mode" world: loopback URLs, directory workspace,
`INTEGRATION_RUNTIME_ADAPTER=process`) and avoids the unsolvable parts of
VM-per-workload — Firecracker has **no shared filesystem** (no virtiofs/9p),
so a cross-VM `/workspace` and sidecar-spawned runner VMs would each need a
privileged host broker. Trade-off accepted: a guest-kernel exploit exposes
that sandbox's credentials (not the host, not other sandboxes). Docker's
equivalent failure (container escape) exposes the host — strictly worse.

## Per-sandbox resources

| Resource    | Naming                                                                                                     | Created by       |
| ----------- | ---------------------------------------------------------------------------------------------------------- | ---------------- |
| TAP device  | `afc<n>` (n = subnet index)                                                                                | `startSandbox`   |
| /30 subnet  | carved from `FIRECRACKER_SUBNET_CIDR` (/16)                                                                | subnet allocator |
| run dir     | `FIRECRACKER_DATA_DIR/<sandboxId>/` (state.json, config.img, vmconfig.json, console.log, firecracker.sock) | `startSandbox`   |
| VMM process | one `firecracker` per sandbox                                                                              | `startSandbox`   |

The platform is reachable from every guest at exactly one host endpoint. The
daemon always names one (`FIRECRACKER_RUNNER_PLATFORM_URL`'s ip:port), accepted
in both the `input` and `forward` chains ahead of every drop; the loopback
alias is then neither bound nor accepted. Without one (the dev smoke harness)
the endpoint is the **loopback alias** `x.y.255.1:PORT` (reserved last /24 of
the pool), accepted in the `input` chain. Everything else guest→host is
dropped (guests must never reach Redis, the Docker socket, etc.).

No IPv6 crosses a TAP: each TAP comes up with IPv6 disabled (no link-local
address), and the `ip6 appstrate_fc` table drops every IPv6 packet on an `afc*`
device in `input`, `forward` and `output`.

A host whose kernel has no IPv6 stack
(`ipv6.disable=1`, or an IPv6 module that is refused or not built) has no
IPv6 to filter: `initialize()` asks once (`hostHasIpv6Stack`: no stack only
when `/proc/sys/net/ipv6` is absent AND an `AF_INET6` socket cannot be bound),
logs it, and then creates TAPs without the IPv6 setting and installs no
`ip6` table, every IPv4 rule unchanged. `net.ipv6.conf.*.disable_ipv6=1`
leaves the stack in place, so it is filtered like any other.

Guest→guest is dropped; guest egress to cloud
metadata (169.254.0.0/16), RFC1918 and the other non-public ranges is dropped
in the host `forward` chain (`FIRECRACKER_EGRESS_DENY_CIDRS`) — by default
"egress" means the internet, never the host's private neighbourhood.

An operator who lists a private host in `EGRESS_ALLOW_INTERNAL_HOSTS` must also
leave its range out of `FIRECRACKER_EGRESS_DENY_CIDRS` (both set in a runner
drop-in, _Env vars_); that list is the runner host's `forward` chain for every
guest, so narrowing it removes the L3 backstop for that range on every run,
leaving only the sidecar's app-layer floor (`SIDECAR.md` → "Runner egress
allowlist"). Everything else guest→internet is masqueraded and reserved, inside
the guest, to the sidecar uid (default-deny `output` chain; IPv6 is disabled in
the guest entirely).

**Guest firewall** (`guest/firewall.ts`, applied by the supervisor before
any workload starts): the `input` chain admits, on eth0, only the replies to
the guest's own connections and TCP from the host end of the /30 to the control
port (`8080`, the daemon's relay). The `output` chain drops MMDS for every uid
and the sidecar's control port (`8080`) for the runner pool, then accepts loopback, root, the sidecar uid (full egress) and the
runner uid pool's redirected DNS; everything else is dropped.

Runners share the guest's one network namespace, where Docker gives each its
own, so loopback is narrowed for the pool, and loopback TCP is decided per
connection, in its conntrack mark: a runner's new connection records its uid
there, and the listener's SYN-ACK — the one packet the kernel attributes to the
listener's owner — admits the connection only when that owner is outside the
pool or is the very runner that opened it. Past its opening SYN, a loopback TCP
packet passes only on an admitted connection (a RST passes regardless: it opens
nothing).

A packet with no socket, such as a SYN cookie's SYN-ACK, names no
owner and admits nothing; PID 1 also turns SYN cookies off (fail-closed), so a
flooded listener drops a SYN instead.

A runner reaches the sidecar's listeners
and its own, never a sibling's; the pool sends no UDP over loopback but DNS
and no other protocol. Which sidecar-owned listener a runner dials is beyond
the ruleset (every per-runner listener is the sidecar's uid): each refuses a
peer whose socket is not its runner's. An abstract unix socket is beyond
nftables too: a sibling shares it.

On eth0 the guest kernel's own RST for the
control port (nothing listening yet, a connection the sidecar no longer
holds) is let out toward the host end of the /30, so a refused relay
connection fails at once.

The runner pool (1100-1163) has no direct egress: its only exits are the
sidecar's per-runner listeners, so the per-connection runner allowlist
(`SIDECAR.md` → "Runner egress allowlist") binds every guest runner, with the
host `forward` chain on top.

A proxy-unaware runner reaches them through the sidecar's transparent plane on
`127.0.0.1` (`SIDECAR.md` → "Transparent egress"). The runners share
`/etc/resolv.conf` with the sidecar, which needs real resolvers, so their
lookups are steered per uid in the kernel instead: an `output_nat` chain
redirects the pool's UDP/53 to the sidecar's responder on `127.0.0.1:53`, which
answers with `127.0.0.1` and never forwards a query, so DNS is no exfiltration
channel; runner TCP/53 is dropped. The responder is part of the plane, started
on the run's first plain-CONNECT runner spawn: with only MITM-delivery runners
nothing holds `127.0.0.1:53` and their lookups fail closed. The redirected flow
keeps the output interface it was first routed to (eth0), hence its own accept
rule in the filter chain.

Runners and sidecar also share a source address, so a source port the kernel
hands out again while conntrack still holds its last flow would give one the
other's: the sidecar's lookup answered `127.0.0.1` (and the call refused
`destination_ip_prohibited`), or a runner's lookup dropped. An `output_raw` chain
therefore tracks the pool's DNS in a conntrack zone of its own.
`apps/api/src/modules/firecracker/scripts/dev/guest-dns-netns.ts` forces that
collision on a real kernel, without a microVM
(`.github/workflows/firecracker-dnat.yml`).

Under `SANDBOX_EGRESS=closed` a runner needs no rule
of its own: these rules already leave it the loopback only, and its egress
listener there refuses every destination (`SIDECAR.md`).

The supervisor starts the sidecar with ambient
`CAP_NET_BIND_SERVICE` and `CAP_KILL` (`setpriv --ambient-caps`): only the
sidecar can hold :53/:80/:443 — the unprivileged port floor is untouched —
and it can signal a runner process on its pool uid, so a runner that ignores
stdin EOF is SIGTERMed, then SIGKILLed, on teardown. The signal reaches the
runner's own pid, not descendants it forked; one that outlives the teardown
keeps a uid that stays attributed to the same integration until the sandbox
ends, so it gains nothing the runner did not hold.

The runners never hold either, in any set (the exec of the setuid wrapper clears
the ambient set, its setuid to the pool uid the permitted and effective sets,
and the wrapper clears the inheritable set before its exec).

PID 1 sets `fs.protected_symlinks=1`, `fs.protected_hardlinks=1`,
`fs.protected_regular=2` and `fs.protected_fifos=2` (fail-closed) before any
other process runs: the runner uids share `/tmp`. The sidecar does not: the
supervisor gives it a private `HOME` (0700) and its own `TMPDIR` (0711 —
traversable, not listable), where it keeps everything it creates through
`tmpdir()`; a runner reads its bundle and the run CA there by the path it was
handed. The supervisor also gives it `/run/secrets` (0711), the directory an
integration's `delivery.files` declares; each credential file there is its own
runner's uid's alone (`appstrate-runner-exec --own`).

The `appstrate_fc` table also carries a host-side `output`-hook chain. Its
first rule lets only the daemon's own uid open a connection to a guest's
control port — the guest admits that port from the TAP's host address, which
every host process shares; a daemon run as a shared user shares that right
with the user's other processes, which still need the sandbox's sidecar token
past `/health`.

The replies of those connections come back in on `afc*` and are
the one established flow the `input` chain accepts from a guest (source port
`8080`) before its drop.

Then, in both the `ip` and the `ip6` table, every
packet a socket of the jailed-VMM uid range (`FIRECRACKER_JAIL_UID_BASE` …
base + cap) originates is dropped, whatever its destination — an escaped VMM
lives in the host netns where the TAP-scoped rules never see its traffic, and
the default firecracker seccomp still allows `socket`/`connect`, so without
this guard it could reach 127.0.0.1 (Redis/Postgres/platform), 169.254.169.254
(cloud IMDS → host credentials) or the internet.

A VMM opens no IP socket of
its own: its API socket is unix, it has no vsock, logger or metrics
configured, MMDS is served inside the VMM, and the frames it writes to its TAP
enter the host as input on that device, not through the `output` hook.

The daemon's relay opens a fresh connection to the guest for every relayed
request and closes it with the request: a guest address is reused by the next
sandbox given the same subnet index, so no pooled connection outlives the
request it carried.

Fail-closed: `initialize()` applies both tables in one `nft -f` and fails on
any rule the kernel refuses; if it failed at boot, `startSandbox` refuses to
start sandboxes rather than running without host↔guest isolation. On a host
with an IPv6 stack, a TAP whose IPv6 the kernel refused to disable is deleted
and its start fails.

## Launch sequence

1. `startSandbox(spec)` — the platform posts the start spec
   (`{ id, sidecar, workspace, resources, maxLifetimeSeconds }`) to the daemon,
   which admits it under `FIRECRACKER_MAX_CONCURRENT_VMS` (a duplicate id is a
   409), allocates /30 + TAP and the run dir
   `FIRECRACKER_DATA_DIR/<sandboxId>/`, and builds the sidecar env
   (the base block the docker backend builds too, `buildBaseSidecarEnv`, plus
   `INTEGRATION_RUNTIME_ADAPTER=process`). A failed start removes everything it
   built.
2. The daemon builds the guest config (snake_case
   `config.json`), materialises it as a **read-only ext4 config drive**
   (`mkfs.ext4 -d`, no root needed). With the default MMDS broker the drive
   carries only non-secret configuration — the known-secret keys are
   stripped out and PUT to the VMM's in-memory MMDS store right after spawn
   (fail-closed above `FIRECRACKER_MMDS_MAX_BYTES`); secrets are never on
   the kernel cmdline. Writes the Firecracker `vmconfig.json` (shared
   rootfs attached **read-only**), spawns the VMM. Serial console →
   `console.log`. The start answers with the sandbox's control URL (the
   platform-side forwarder, see _Control relay_).
3. Guest boots: kernel `ip=` statics eth0 → init overlays tmpfs on `/`
   (pivot_root, `/proc` mounted `hidepid=2`, `/dev/fd` and the standard
   streams linked to `/proc/self/fd`, which devtmpfs does not do and which
   bash's `<(…)` needs) → mounts the config drive →
   supervisor applies the default-deny uid firewall → **unmounts the config
   drive** (no workload can ever read the launch spec) → `setpriv` spawns
   the sidecar (uid 1000, with exactly the `workspace` group and
   `CAP_NET_BIND_SERVICE` + `CAP_KILL`; not hardened with `no_new_privs` — it
   execs the setuid runner wrapper).

   Integration runners exec as `appstrate-runner-exec [--workspace] [--own
<file>]… <uid> <command…>` (setuid root, group-1000-only): the sidecar
   allocates each runner its own uid from the pool 1100-1163 and hands it to the
   wrapper, which refuses any uid outside the pool or without a pool user. Each
   `--own <file>` is a `delivery.files` credential the sidecar wrote owner-only
   for that runner: before dropping, the wrapper gives it to the runner's uid
   and private group with owner bits only, and refuses anything but a
   single-link regular file the sidecar owns, reached through no symlink at any
   component of its path (`openat2` with `RESOLVE_NO_SYMLINKS`), so the runner
   reads its credential and no sibling runner does.

   Each pool user `runner<i>` has a
   private primary group (gid == uid) and a 0700 home `/home/runner<i>`; the
   wrapper sets `HOME` to it, applies `umask 007` and closes every inherited
   fd above stdio (`close_range`), so no descriptor the sidecar leaked still
   egresses as uid 1000. Its only supplementary group is `workspace` (1003;
   `/workspace` is `2770 root:workspace`, closed to every other uid), granted on
   `--workspace`, which the process adapter passes only when the integration
   opted into the workspace and the run has one; otherwise
   the runner has none.

   The image build runs `guest/runner-exec-selftest.sh`
   against the compiled wrapper, as root rather than through the setuid bit:
   it covers the refusals (a malformed uid argument, a uid outside the pool,
   without a pool user or without its private group) and the credentials a
   drop lands on, and fails the build on any mismatch. The supervisor passes
   the pool to the sidecar as
   `APPSTRATE_RUNNER_UIDS`. The image build also strips every setuid and
   setgid bit and every file capability the base images carry, failing on
   error, and its last step asserts that the wrapper is the one setuid or
   setgid file and that no file carries a capability.

   One uid per runner lets the sidecar attribute
   every loopback connection to one runner and keeps each runner's HOME,
   files and `/proc/<pid>/environ` out of its siblings' reach.

   A `pi` runner (the sandbox integration's runtime) also needs the Python
   venv its image gives a container through `ENV`, which an exported
   filesystem does not carry, and which the image's one uid owns: the rootfs
   bakes a venv per pool uid at `/opt/agent-venvs/<uid>`, owner-only, whose
   interpreter imports the image venv's libraries and pip read-only and
   installs into itself. The supervisor names that directory to the sidecar
   as `APPSTRATE_RUNNER_VENVS`, and the process adapter puts a `pi` runner's
   own venv first on its `PATH` and in `VIRTUAL_ENV`. The image build tests
   one as a pool uid.

   The same runner imports the Pi SDK, which a container
   finds beside its `/bundle` and which the guest links at `/run/node_modules`,
   above the TMPDIR the sidecar extracts bundles into. Neither image has a
   `node_modules` at `/`: npm would take `/` for the project of a bare
   `/workspace`.

4. The sidecar ends — its own lifetime deadline, a crash, or a stop — and the
   supervisor powers off (`reboot=k` → VMM exit). A stop arrives as the host's
   `SendCtrlAltDel`, which the guest routes to the supervisor as `SIGINT`
   (`/proc/sys/kernel/cad_pid`, `ctrl-alt-del=0`): the supervisor forwards
   `SIGTERM` to the sidecar (it drains its call journal) and `SIGKILL` after
   6 s, then powers off.

`stopSandbox(id)` (`POST /v1/sandboxes/stop`) sends that `SendCtrlAltDel`,
then SIGKILLs the VMM after `STOP_GRACE_SECONDS` (8 s); it is idempotent and an
unknown id is a no-op (204). The sidecar's call journal loses what it still
holds if the grace runs out (the limit is stated in `SIDECAR.md`, Call
journal).

A stop of an id whose start is in flight marks it stopped and waits
for that start to settle — the start aborts at its next check, the just-spawned
VMM is killed on the post-spawn recheck, and the start's own teardown removes
what it built — so once the stop returns nothing of the id runs or remains on
disk, whatever the interleaving. The daemon's shutdown does the same for every
start in flight (marking each, waiting up to 30 s), refuses new starts, then
tears down what remains; a VMM spawned after its record's teardown is killed
by the boot's post-spawn check.

On the platform side, a stop that reaches the
daemon before its start (a no-op there) still wins: the start that then
succeeds is stopped and hands out no control URL. A stop or teardown, the
lifetime kill, a runaway console's kill and a VMM that exits on its own all
abort the sandbox's stream signal, which cuts every control stream the relay
holds open to it.

A platform restart never leaks running microVMs beyond their bounds: the
platform's shutdown stops the sandbox of each run it hosts, and its next boot's
orphan pass reaps the sandboxes whose microVM already exited
(`POST /v1/sandboxes/reap`, which frees their `FIRECRACKER_MAX_CONCURRENT_VMS`
slots).

The platform's sandbox reconciler lists the daemon's sandboxes
(`GET /v1/sandboxes`: every id the engine holds, whoever started it, a start
still in flight included) at boot and every minute, and stops by id each one
whose run its database records as terminal for more than five minutes; an id it
does not know is left alone, and a listing that fails is retried at the next
pass, never read as an empty one.

Daemon-side backstops that hold even under a platform↔daemon partition: the
start spec carries `maxLifetimeSeconds`, enforced as a hard last-resort lifetime
ceiling (teardown reason `max-lifetime`), and a periodic exit-reaper destroys a
VMM that exited but that no platform stopped or reaped after ~5 min (teardown
reason `reaper`).

Daemon-crash orphans: at daemon boot every sandbox left on the host is
killed — run-dir `state.json` pids, `afc*` TAPs deleted, dirs removed — whichever
platform started it: a restarted daemon has no record of them and could relay to
none.

## Artifacts

Two artifacts, shared by all sandboxes, validated at `initialize()`:

- **rootfs** (`FIRECRACKER_ROOTFS_PATH`) — `apps/api/src/modules/firecracker/scripts/Dockerfile.rootfs`:
  the pi runner image (`RUNNER_IMAGE_PI`, built from
  `sandbox/runners/pi/Dockerfile`; the agent's command-line tools, Node.js and
  npm included, come from it) + the compiled sidecar binary + guest
  init/supervisor + nftables/setpriv, exported and converted with `mkfs.ext4 -d`.
  Arch-specific.
- **kernel** (`FIRECRACKER_KERNEL_PATH`) — built by
  `apps/api/src/modules/firecracker/scripts/build-kernel.sh` (Docker, no host toolchain): pinned
  6.1 kernel with the Firecracker project's own CI config as base, plus
  `NF_TABLES`/`NF_TABLES_INET`/`NETFILTER_XT_MATCH_OWNER`, and
  `NF_CONNTRACK`/`NF_NAT`/`NFT_NAT`/`NFT_REDIR` for the runner DNS redirect
  (a kernel without them rejects the guest ruleset; `NF_CONNTRACK_ZONES`, which
  it also needs, is in the base config). The stock
  Firecracker CI kernels canNOT be used as-is — runtime-verified to lack
  nftables AND the iptables owner match entirely (everything `=y`, nothing
  loadable), which would break the in-guest uid firewall.

### Daemon install — download, don't build

A released daemon does **not** build artifacts on the host. At boot, BEFORE
`initialize()`, `runner/artifacts.ts` resolves the kernel + rootfs:

1. **Skip** when the files already exist and are trusted: their on-disk marker
   records this daemon's `GUEST_PROTOCOL_VERSION` and a verified signature. A
   pinned `FIRECRACKER_ARTIFACTS_VERSION` must also match the marker.
   Otherwise:
2. **Download** `firecracker-artifacts-manifest.json` + its detached
   `firecracker-artifacts-manifest.json.sig` from this repo's GitHub Releases
   (`latest`, or `download/v<version>` when pinned) and **verify the manifest
   signature** (Ed25519, base64 raw 64-byte signature over the exact manifest
   bytes) against a **source-pinned public key** BEFORE trusting any hash
   inside it. The manifest is the root of trust for the guest hashes — an
   attacker who could swap the manifest asset alongside a malicious rootfs
   would otherwise boot a guest that receives MMDS credentials.
3. **Download** `vmlinux-<arch>` and `rootfs-<arch>.ext4.zst`; **verify**
   their SHA256 against the now-trusted manifest. The rootfs is decompressed
   with Bun's native zstd (`Bun.zstdDecompressSync` — no external `zstd`
   binary, no extra dependency) and the DECOMPRESSED digest + exact size are
   checked (plus a compressed-size check and a 4 GiB uncompressed ceiling
   against decompression bombs).
4. **Install atomically** (tmp write + rename) into the engine's paths and
   write a version marker.

Failure policy: a network failure with trusted artifacts present is a
**warning**, and boot continues on them. A failed download with missing or
untrusted artifacts is **fatal** (actionable message). ALWAYS fatal, even with working artifacts on
disk: a **guest-protocol mismatch** (manifest `guest_protocol` ≠ daemon
`GUEST_PROTOCOL_VERSION`, exported from `runner/artifacts.ts`), a **checksum
mismatch**, a **missing `.sig` asset** (a release that ships an unsigned
manifest is refused — no fallback), an **invalid manifest signature**
(tampered manifest or wrong key), or an **unprovisioned signing key** (the
pinned constant is still the build placeholder — a dev/source build; set
`FIRECRACKER_ARTIFACTS_PUBKEY` or use `FIRECRACKER_ARTIFACTS_LOCAL=1`).

The daemon never boots artifacts it cannot drive, nor a corrupt/tampered/
unauthenticated asset.

The `guest_protocol` couples the daemon engine (config
drive, MMDS payload, sidecar env keys, rootfs layout, the guest kernel options the
guest firewall needs) to the artifacts; its bump rules
are documented beside the constant.

**Version contract.** The rootfs carries the pi runner image and the
sidecar, so the guest artifacts belong to the platform's version contract
(root `AGENTS.md`). `ensureGuestArtifacts` returns the release the marker
records, the daemon reports it as `artifactsVersion` on `/v1/health`, and the
platform's `initialize()` compares it with its own `APP_VERSION` under the
image trio's rule (`releaseVersion`, `@appstrate/core/image-ref`): when both
are release versions and they differ, the handshake fails with the fix —
`FIRECRACKER_ARTIFACTS_VERSION=<APP_VERSION>` on the runner host — and the
sandbox backend stays not ready until a retried handshake succeeds.

A platform with no release identity (`dev`) or a daemon on local artifacts
(`FIRECRACKER_ARTIFACTS_LOCAL`, `artifactsVersion: null`) takes no part.
Unpinned stays a supported mode, but an unpinned host never refreshes artifacts
it already trusts, so a platform upgrade moves it through the pin.

**Manifest signing & key provisioning**: the private key is the
`FIRECRACKER_MANIFEST_SIGNING_KEY` GitHub Actions secret (base64 raw 32-byte
Ed25519 seed; generate with `bun scripts/sign-firecracker-manifest.ts
--generate`). The release workflow signs the merged manifest with it
(`scripts/sign-firecracker-manifest.ts`, self-verifying) and uploads the
`.sig` asset, and — in the same workflow, from the same secret — derives the
public key (base64 raw 32 bytes) and bakes it over the
`__FIRECRACKER_ARTIFACTS_ED25519_PUBKEY__` placeholder
(`ARTIFACTS_SIGNING_PUBKEY` in `runner/artifacts.ts`) before the daemon
binary is compiled and before the `appstrate` Docker image (which ships
`apps/api` source) is built. All three steps fail closed when the secret is
absent or the placeholder has drifted — a mixed signed/unsigned release is
worse than a failed one.

Resolution order daemon-side: injected deps override
(tests) → `FIRECRACKER_ARTIFACTS_PUBKEY` env (bring-your-own-artifacts hosts
signing their own manifest; `appstrate runner install` passes it through to
the daemon env file when set in the CLI's environment, and preserves it
across re-installs) → the compile-time pinned constant. The key is never
fetched from the network.

Publication: the `firecracker-artifacts` job in `.github/workflows/release.yml`
(matrix `{x86_64, aarch64}`, native runners) runs `guest-kernel.sh` and
`build-rootfs.sh`, zstd-compresses the rootfs, and attaches the assets + the
combined manifest + its Ed25519 signature to each `v*` GitHub Release.

`guest-kernel.sh` does not rebuild an unchanged kernel: it downloads the one an
earlier release published and refuses it unless it matches the sha256 pinned in
the script. When `build-kernel.sh` changes, the release builds the kernel from
source and says so in a warning; update the pins from that release's manifest
afterwards, or every following release builds it again.

**Dev**: iterate on `guest/` with `bun run firecracker:build`, then set
`FIRECRACKER_ARTIFACTS_LOCAL=1` to skip the resolver entirely.

## Requirements & privileges

- Linux + `/dev/kvm` (+ `firecracker` ≥1.16 — enforced at `initialize()`;
  older releases are exposed to CVE-2026-5747 (virtio OOB, fixed 1.15.1)
  and CVE-2026-1386 (jailer symlink → arbitrary host file overwrite,
  fixed upstream 1.13.2/1.14.1) — both fixed well before 1.16, so any
  ≥1.16 release is covered —, `mkfs.ext4` and `debugfs`
  — both from e2fsprogs — on PATH).
- **Production runs the daemon as root** (the installed systemd unit,
  `User=root`) — required by the jailer (chroot + per-VM uid drop), TAP
  creation, nftables and sysctl. No sudoers grant is involved in
  production. Unprivileged **development only**: the host-net executor
  prefixes `ip`/`nft`/`sysctl`/`iptables` with passwordless `sudo -n`
  when not root (pair it with `FIRECRACKER_JAILER=off` — the jailer
  itself cannot run unprivileged). `iptables` matters on any host running
  dockerd: Docker sets the FORWARD policy to DROP, and without the
  iptables accepts the guests' egress is silently blocked (the insert
  failure is logged as a warning at boot).
- **Jailer** (`FIRECRACKER_JAILER=on`, the default): every VMM runs under
  the upstream `jailer` binary (`FIRECRACKER_JAILER_BIN`, installed from
  the SAME release tarball as `firecracker` — the two must come from one
  release; `appstrate runner install` keeps them in lockstep at
  `<data-dir>/bin/`).

  Each VM gets:

  - a chroot at `<FIRECRACKER_DATA_DIR>/../jail/<vmm-name>/<jailId>/root`. The
    jailId is a short digest of the sandbox id plus the subnet index, which
    keeps the host-side API socket path under the AF_UNIX ~108-byte cap;
  - a privilege drop to uid/gid `FIRECRACKER_JAIL_UID_BASE + <subnet index>`
    (default base 200000, above the 16-bit uid space). Ranges intersecting
    nobody 65534/65535 or the systemd DynamicUser pool 61184–65519 are
    rejected at boot. The range must be unallocated on the host; no
    /etc/passwd entry is created or needed;
  - cgroup-v2 `memory.max`/`pids.max`/`cpu.max` bounds under the
    `appstrate-fc` parent slice. The `cpu.max` quota is vCPUs × the 100 ms
    period, so the boot cgroup-v2 probe requires the cpu controller too.
    `FIRECRACKER_JAIL_CGROUPS=off` drops the bounds (not the jail) on hosts
    without cgroup-v2 delegation.

  Same-filesystem constraint: the kernel/rootfs are **hardlinked** into each
  chroot (never copied), so the jail dir must share a filesystem with
  `FIRECRACKER_KERNEL_PATH`/`FIRECRACKER_ROOTFS_PATH` — pointing
  `FIRECRACKER_DATA_DIR` at a tmpfs requires the artifacts on that tmpfs too
  (the per-sandbox config drive alone falls back to copy+delete across
  filesystems). The artifacts are forced root:root 0644 at boot (they are public
  release content, read by unprivileged per-VM uids).

- **Host hygiene** (from Firecracker's production host setup guide): on
  multi-tenant hosts disable SMT (`nosmt`) and KSM, disable swap entirely
  (guest memory must never hit persistent storage), and keep the host
  kernel + CPU microcode patched per your distro's advisories. The
  `appstrate-runner` daemon checks the first three at boot
  (`/sys/devices/system/cpu/smt/control`, `/sys/kernel/mm/ksm/run`,
  `/proc/swaps`) and emits one non-fatal structured warning per violation
  with the fix to apply; hosts without those sysfs knobs are skipped
  silently.
- Secrets hygiene: with the default MMDS broker the per-sandbox config drive
  holds no secret. With `FIRECRACKER_CREDENTIAL_BROKER=config-drive` it holds
  the sandbox's credentials on disk (0600, in-image ownership forced to
  root:root 0400 via `debugfs`, deleted with the sandbox): point
  `FIRECRACKER_DATA_DIR` at a tmpfs to keep them out of persistent storage. In-guest, the drive is unmounted before
  any workload starts.

## Operational constraints

- **One engine process per host.** `initialize()` takes an advisory
  pidfile lock at `FIRECRACKER_DATA_DIR/orchestrator.pid` (stale-pid
  takeover); a second instance refuses to boot. Two instances would sweep
  each other's live `afc*` TAP devices and collide on subnet indexes.
- **Admission cap.** `FIRECRACKER_MAX_CONCURRENT_VMS` (default `16`; `0` =
  unlimited): at the cap, `startSandbox` fails the start fast instead
  of overcommitting host RAM with another VM.
- **Console ceiling.** The serial console (guest kernel + supervisor + full
  sidecar and runner stdout) appends unbounded; a per-VM watchdog kills the VM
  — the sandbox ends — once `console.log` exceeds `FIRECRACKER_MAX_CONSOLE_BYTES`.
- **Platform restart / partition behavior.** A platform restart never leaks
  running microVMs beyond their bounds (see _Launch sequence_).
- **Capacity planning.** Per-sandbox guest RAM =
  `run size MiB + 512 MiB` (256 MiB sidecar plus 256 MiB kernel/init/overlay
  headroom; 1024 MiB when the run has no size), **plus workspace bytes**: the
  rootfs overlay and `/workspace` are tmpfs-backed, so every byte the
  workload writes is host RAM, capped at 50% of guest RAM by the init's tmpfs
  mount.

## Observability — debugging a failed run

The daemon deletes the per-sandbox run dir (with its `console.log`) at
teardown, and a sandbox's crash is exactly when you need that console. The
teardown path itself is therefore the observability surface:

- **Structured teardown log.** Every microVM destruction emits
  `Firecracker sandbox destroyed` with `{ runId, reason, vmmReaped,
uptimeMs }` (`runId` is the sandbox id). `reason` is derived from the call
  path: `stopped` (the platform stopped the sandbox by id), `start-failed` (a
  start failed half-way and what it built is removed), `orphan-sweep`
  (boot-time reclamation of a crashed predecessor), `max-lifetime` (the
  daemon's hard lifetime ceiling — `maxLifetimeSeconds` from the start
  spec), `reaper` (the VMM exited and nobody stopped the sandbox: the
  periodic exit-reaper, or the platform's `POST /v1/sandboxes/reap`),
  `shutdown` (daemon stopping), or `crash` (VMM exited abnormally without an
  intentional stop, incl. the console-ceiling kill). There is no silent gap
  between "microVM booted" and cleanup.
- **Console retention.** Before the run dir is deleted, the last 256 KiB
  of `console.log` is copied to
  `<FIRECRACKER_DATA_DIR>/../console-archive/<sandboxId>.log` on the runner
  host; the archive dir is pruned to the 100 most recent files. Archiving is
  best-effort — a failure only warns, it never fails a teardown. Orphan-swept
  sandboxes are archived too.
- **Boot-phase liveness.** Run liveness belongs to the platform (two-phase:
  `boot_deadline_at`, `RUN_BOOT_DEADLINE_SECONDS` default 300 s, then the
  heartbeat the platform pumps for the loop it hosts against
  `RUN_STALL_THRESHOLD_SECONDS`, default 60 s);
  the daemon exposes no per-sandbox liveness probe. A start is bounded by the
  backend's 120 s start timeout, and a sandbox that never ends by itself by the
  `maxLifetimeSeconds` ceiling.
- **Boot-time guest-path self-verification.** Immediately after the orphan
  sweep and _before_ the port opens, the daemon probes whether a guest could
  actually reach `FIRECRACKER_RUNNER_PLATFORM_URL` through the freshly-applied
  nft policy (`runner/net-probe.ts`) — a namespaced guest-path probe plus a
  forward-path reachability check. A silent DNAT drop becomes a one-line boot
  diagnostic. The verdict is reported
  verbatim on `GET /v1/health` as `platformReachable` / `guestPathVerified`
  (the platform logs both when its backend initializes). `FIRECRACKER_NET_VERIFY`
  decides severity: `warn` (default) logs a proven drop and boots anyway;
  `strict` refuses to start. An _unverifiable_ path (the probe couldn't reach
  a verdict) is always non-fatal — only a proven drop trips `strict`.

## Env vars

The daemon owns two schemas, neither part of `@appstrate/env` — the daemon
boots on a bare KVM host with only these variables.

### Daemon listen/link — `FIRECRACKER_RUNNER_*` and `EGRESS_ALLOW_INTERNAL_HOSTS` (`runner/env.ts`)

| Variable                          | Default   | Notes                                                                                                                                                                   |
| --------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIRECRACKER_RUNNER_TOKEN`        | —         | REQUIRED, ≥16 chars. Shared bearer secret; every request must present it. Must match the platform's `FIRECRACKER_RUNNER_TOKEN`                                          |
| `FIRECRACKER_RUNNER_PORT`         | `3100`    | Daemon listen port (TCP mode; ignored when `FIRECRACKER_RUNNER_SOCKET` is set)                                                                                          |
| `FIRECRACKER_RUNNER_HOST`         | `0.0.0.0` | Bind narrowly / firewall the port — the launch spec carries run credentials (TCP mode; ignored when `FIRECRACKER_RUNNER_SOCKET` is set)                                 |
| `FIRECRACKER_RUNNER_SOCKET`       | —         | Absolute path of a Unix domain socket to bind INSTEAD of HOST/PORT (UDS transport — see _Transport & auth_). Canonical: `/run/appstrate-runner/runner.sock`             |
| `FIRECRACKER_RUNNER_SOCKET_MODE`  | `0660`    | Octal file mode of the bound socket. `0666` for a rootless / userns-remapped platform container (bearer token remains enforced)                                         |
| `FIRECRACKER_RUNNER_PLATFORM_URL` | —         | REQUIRED. `http(s)://<IPv4>[:port]` guests use to reach the platform (IP literal — no DNS in guests). The daemon opens an explicit nft accept for exactly this ip:port  |
| `EGRESS_ALLOW_INTERNAL_HOSTS`     | _(unset)_ | Internal hosts guest sidecars may reach, same grammar as the platform's (`docs/ENV.md`). Guests take it from HERE, not from the platform; a malformed list refuses boot |

`/etc/appstrate-runner/env` belongs to `appstrate runner install`, which renders
it whole from its own options. It writes the keys in `RUNNER_ENV_MANAGED_KEYS`
(`apps/cli/src/lib/runner/config-files.ts`): the `FIRECRACKER_RUNNER_*` link
keys, the binary and artifact paths, and the artifacts pin and pubkey. A
re-install keeps the token and a `FIRECRACKER_ARTIFACTS_PUBKEY` override, drops
every other key, warns naming each dropped key and keeps the previous file as
`/etc/appstrate-runner/env.previous` (0600). That copy holds the token: delete it
once its variables are in the drop-in. `appstrate runner update` rewrites only
`FIRECRACKER_ARTIFACTS_VERSION`. Do not edit that file by hand.

Every other daemon variable (`EGRESS_ALLOW_INTERNAL_HOSTS`,
`FIRECRACKER_EGRESS_DENY_CIDRS`, `FIRECRACKER_JAILER`, every engine variable
below that install does not write) goes in a systemd drop-in, one
`Environment=` line per variable:

```sh
systemctl edit appstrate-runner
```

```ini
[Service]
# git.internal.example resolves in 10.0.0.0/8: that range leaves the default deny list
Environment=EGRESS_ALLOW_INTERNAL_HOSTS=git.internal.example
Environment=FIRECRACKER_EGRESS_DENY_CIDRS=169.254.0.0/16,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,198.18.0.0/15,192.0.0.0/24,224.0.0.0/3
```

```sh
systemctl restart appstrate-runner
```

The `FIRECRACKER_EGRESS_DENY_CIDRS` value above is today's default
(`apps/api/src/modules/firecracker/runner/host-env.ts`) minus `10.0.0.0/8`. An
override freezes the list: re-check it against the default on upgrade.

Install rewrites the unit file, never its `.d/` directory, so the drop-in
survives a re-install; `appstrate runner uninstall` removes it with the unit.
systemd gives `EnvironmentFile=` precedence over `Environment=`: a drop-in adds
variables but cannot override a key install writes — change those by re-running
install with its options. Drop-in files are world-readable (0644): no secrets
there.

### Engine host config — `FIRECRACKER_*` (`runner/host-env.ts`)

| Var                              | Default                          | Notes                                                                                                                                               |
| -------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIRECRACKER_BIN`                | `firecracker`                    | VMM binary                                                                                                                                          |
| `FIRECRACKER_JAILER`             | `on`                             | per-VM jailer confinement (chroot + uid drop + cgroups); `off` = unjailed direct spawn, unprivileged dev ONLY                                       |
| `FIRECRACKER_JAILER_BIN`         | `jailer`                         | jailer binary — must come from the SAME release as `FIRECRACKER_BIN`                                                                                |
| `FIRECRACKER_JAIL_UID_BASE`      | `200000`                         | per-VM uid/gid = base + subnet index; range must be unallocated and must not intersect 61184–65535 (min 1000)                                       |
| `FIRECRACKER_JAIL_CGROUPS`       | `on`                             | cgroup-v2 `memory.max`/`pids.max`/`cpu.max` per VM (cpu quota ∝ vCPUs); `off` keeps the jail, drops the bounds (hosts without cgroup-v2 delegation) |
| `FIRECRACKER_CREDENTIAL_BROKER`  | `mmds`                           | how the sandbox's secrets reach the guest: `mmds` (in-memory MMDS store, off the config drive) or `config-drive` (on the drive, escape hatch)       |
| `FIRECRACKER_MMDS_MAX_BYTES`     | `16777216`                       | ceiling on the brokered credential payload; above the 50 KiB Firecracker default the VMM store limit is raised, above THIS the start fails          |
| `FIRECRACKER_KERNEL_PATH`        | `./data/firecracker/vmlinux`     | guest kernel                                                                                                                                        |
| `FIRECRACKER_ROOTFS_PATH`        | `./data/firecracker/rootfs.ext4` | shared read-only rootfs                                                                                                                             |
| `FIRECRACKER_DATA_DIR`           | `./data/firecracker/runs`        | per-sandbox state (tmpfs recommended — jailer mode then needs the artifacts on the same tmpfs, see _Requirements_)                                  |
| `FIRECRACKER_SUBNET_CIDR`        | `10.231.0.0/16`                  | /16 pool → per-sandbox /30                                                                                                                          |
| `FIRECRACKER_EGRESS_DENY_CIDRS`  | non-public IPv4 ranges           | forward-path destinations guests may never reach: `169.254.0.0/16`, RFC1918, `100.64.0.0/10`, `198.18.0.0/15`, `192.0.0.0/24`, `224.0.0.0/3`        |
| `FIRECRACKER_MAX_CONCURRENT_VMS` | `16` (`0` = unlimited)           | admission cap — see _Operational constraints_                                                                                                       |
| `FIRECRACKER_MAX_CONSOLE_BYTES`  | `268435456` (256 MiB)            | per-sandbox console cap — VM killed past it (sandbox ends)                                                                                          |
| `FIRECRACKER_ARTIFACTS_VERSION`  | `latest` / on-disk               | pin a release; unset skips download when present. A released platform refuses artifacts of another release (_Version contract_)                     |
| `FIRECRACKER_ARTIFACTS_LOCAL`    | unset                            | `=1` skips the resolver (dev, local builds)                                                                                                         |
| `FIRECRACKER_NET_VERIFY`         | `warn`                           | Boot guest→platform path probe: `warn` logs a drop, `strict` fails boot                                                                             |

## Development on macOS

Firecracker requires KVM; Apple Silicon (M3+, macOS 15+) provides it through
nested virtualization inside a Lima "vz" VM (verified: microVM boots in
~1.9 s). One entrypoint:

```sh
bun run test:firecracker
```

macOS: creates/starts the `appstrate-fc-dev` Lima VM
(`apps/api/src/modules/firecracker/scripts/dev/lima.yaml` — docker, firecracker, bun, e2fsprogs
provisioned), rsyncs the repo to the VM's own disk (the host mount is
read-only — installing Linux node_modules into the host tree would break the
macOS checkout), then runs `vm-smoke.sh`. Linux/CI: runs `vm-smoke.sh`
directly. The suite = artifact build (cached) + firecracker unit tests +
`apps/api/src/modules/firecracker/scripts/dev/smoke.ts`, which starts one
sandbox through the real daemon app and engine, calls a probe integration
tool over MCP through the control relay, checks the relay's refusals, stops
the sandbox twice and sees a second sandbox removed at its lifetime.

Two of its probe runners hold what `SANDBOX_EGRESS=closed` and `open` grant: the
closed one is refused by policy and the host counts none of its packets leaving
the guest, while the open one's same requests get out.

## Module layout

Files under `apps/api/src/modules/firecracker/`:

| Path                                            | Contents                                                          |
| ----------------------------------------------- | ----------------------------------------------------------------- |
| `index.ts`                                      | Module manifest + one `firecracker` `sandboxBackends()` entry     |
| `remote-env.ts`                                 | Platform-side client env (`FIRECRACKER_RUNNER_*`, lazy)           |
| `remote-sandbox-backend.ts`                     | `RemoteFirecrackerSandboxBackend` — the `SandboxBackend` client   |
| `control-forwarder.ts`                          | Platform loopback forwarder: control URL → daemon relay           |
| `orchestrator.ts`                               | `FirecrackerOrchestrator` — the daemon's in-process engine        |
| `jail.ts`                                       | Jailer launch: chroot, per-VM uid, cgroup bounds                  |
| `credential-split.ts`                           | Splits the sidecar env between the config drive and MMDS          |
| `host-net.ts` / `subnet.ts` / `vm-config.ts`    | Host TAP/nftables, /30 allocator, VM + guest config               |
| `guest/`                                        | In-guest supervisor, init, runner-exec wrapper, wire types        |
| `runner/protocol.ts`                            | Wire schemas, route map, protocol number (shared both sides)      |
| `runner/relay.ts`                               | Control-path HTTP relay (forwarder + daemon route)                |
| `runner/env.ts`                                 | Daemon-side `FIRECRACKER_RUNNER_*` schema                         |
| `runner/host-env.ts`                            | Engine-side `FIRECRACKER_*` schema (daemon-only)                  |
| `runner/artifacts.ts`                           | Boot-time guest-artifact resolver (download + verify + install)   |
| `runner/net-probe.ts`                           | Boot-time guest→platform path probe (health `guestPathVerified`)  |
| `runner/host-hygiene.ts`                        | Boot-time SMT / KSM / swap warnings                               |
| `runner/platform-url.ts`                        | Parses `FIRECRACKER_RUNNER_PLATFORM_URL`                          |
| `runner/socket-file.ts`                         | Unix-socket file handling                                         |
| `runner/readahead.ts`                           | Warms the guest artifacts in the host page cache                  |
| `runner/logger.ts`                              | Env-free pino logger for the daemon closure (no `@appstrate/env`) |
| `runner/server.ts`                              | Hono app factory (DI engine — unit-testable)                      |
| `runner/daemon.ts`                              | Entrypoint (`bun run firecracker:runner`)                         |
| `scripts/`                                      | Kernel/rootfs build (`Dockerfile.rootfs`, `*-kernel.sh`, rootfs)  |
| `apps/api/src/modules/firecracker/scripts/dev/` | Lima dev VM + smoke suite                                         |

## Known limitations

- **Boot latency**: VM boot + sidecar cold start on every sandbox; no
  snapshot support yet (Firecracker snapshots are the planned optimization).
- Workspace and rootfs overlay are tmpfs-backed → bounded by guest RAM
  (`vmSizing` adds a fixed envelope over the run size; see _Operational
  constraints_ for the capacity formula).
