// SPDX-License-Identifier: Apache-2.0

/**
 * Credential PROVISIONING — credentials an auth needs that the person
 * connecting should never produce by hand. For SSH, the key pair: a pasted key
 * is usually a PERSONAL one installed elsewhere; a minted pair is used nowhere
 * else and never displayed. The host key is asked for, not scanned — a first
 * unauthenticated contact is exactly what a machine-in-the-middle answers.
 *
 * Which auths are provisioned, and what each mints, is the code table
 * {@link PROVISIONING}, keyed by package id and auth key — never the manifest.
 *
 * Invariants, stated here once:
 * - SYSTEM PACKAGES ONLY: provisioning has the platform mint a key and author a
 *   block pasted as root. The table names system package ids, and
 *   {@link readProvisioning} answers only for a package the platform loaded as
 *   a system package, so an org row that happens to carry the id is never
 *   provisioned.
 * - NO DOOR LETS A CLIENT SUPPLY `private_key`: the hosted form never renders
 *   it, the portal overwrites it, and `POST .../connect/fields` (no
 *   provisioner) refuses a minted name.
 * - THE HANDOFF IS DERIVED FROM THE STORED BUNDLE, NEVER STORED: creation and
 *   deletion screens both call {@link handoffStepsFor}, so they cannot drift.
 * - THE STORED BUNDLE IS UNTRUSTED AT RENDER TIME: everything interpolated into
 *   a pasted block is validated or rebuilt, never echoed.
 *
 * The fields the user DOES supply are bounded by the manifest's
 * `credentials.schema`, validated by `FieldsStrategy` on both doors.
 */

import { invalidRequest } from "../../lib/errors.ts";
import {
  fingerprintPublicKey,
  generateOpenSshEd25519PrivateKey,
  parsePublicKeyLine,
  publicKeyFromOpenSshPrivateKey,
  type PublicKeyType,
} from "../../lib/openssh-key.ts";
import { isSystemPackage } from "../system-packages.ts";
import { assertRunnerCanReach } from "./runner-reach.ts";

/**
 * One thing the user does or checks once the platform minted its half — data,
 * so a new kind needs no front-end branch. `id` is stable per kind (the SPA's
 * translation key); `label`/`note` are the English default.
 */
export type HandoffStep =
  | {
      kind: "command";
      id: string;
      label: string;
      /** Shell to run on the target. Copied, never executed by the platform. */
      shell: string;
      note?: string;
      /** Due at deletion, not now: the platform cannot reach the target to undo anything. */
      deferred?: boolean;
    }
  | { kind: "value"; id: string; label: string; value: string; note?: string };

type SubmittedFields = Record<string, unknown>;

function requiredString(fields: SubmittedFields, name: string): string {
  const raw = fields[name];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value === "") throw invalidRequest(`\`${name}\` is required`);
  return value;
}

/** Enumerated, not derived: the path is interpolated into a root script. */
const HOST_KEY_PUB_FILE: Record<PublicKeyType, string> = {
  "ssh-ed25519": "/etc/ssh/ssh_host_ed25519_key.pub",
  "ssh-rsa": "/etc/ssh/ssh_host_rsa_key.pub",
};

function hostKeyPubFile(hostKey: string): string {
  const parsed = parsePublicKeyLine(hostKey);
  if (!parsed) {
    throw invalidRequest("`host_key` must be a `ssh-ed25519 <base64>` or `ssh-rsa <base64>` line");
  }
  return HOST_KEY_PUB_FILE[parsed.type];
}

/** The base64 field of an `authorized_keys` line — unique per key, and `grep -F`-safe. */
function publicKeyBase64(publicKey: string): string {
  return publicKey.trim().split(/\s+/)[1] ?? "";
}

/**
 * The guard that opens an install block: refuse an sshd older than OpenSSH
 * 7.`minor`, the first to accept `option`, the key option the line relies on.
 * It also binds `$sshd`, which the blocks ask again.
 */
function opensshVersionGuard(minor: number, option: string, why: readonly string[]): string[] {
  return [
    ...why,
    `# A version that cannot be read (no sshd found, not OpenSSH) is only warned on.`,
    `# The output decides, never the exit status: an sshd that rejects -V exits`,
    `# non-zero, and under an inherited pipefail that would blank the version.`,
    `sshd=$(command -v sshd 2>/dev/null) || sshd=/usr/sbin/sshd`,
    `v=$("$sshd" -V 2>&1 | grep -o 'OpenSSH_[0-9][0-9.]*' | head -1) || :`,
    `v=\${v#OpenSSH_}`,
    `case "$v" in`,
    `  [0-9]*.[0-9]*)`,
    `    major=\${v%%.*}`,
    `    minor=\${v#*.}`,
    `    minor=\${minor%%[!0-9]*}`,
    `    if [ "$major" -lt 7 ] || { [ "$major" -eq 7 ] && [ "$minor" -lt ${minor} ]; }; then`,
    `      echo "appstrate: OpenSSH $v is older than 7.${minor}: its sshd rejects the '${option}'" >&2`,
    `      echo "  key option this connection relies on. Upgrade sshd, then run this again." >&2`,
    `      exit 1`,
    `    fi ;;`,
    `  *)`,
    `    echo "appstrate: WARNING: could not read the OpenSSH version of $sshd; this key needs OpenSSH 7.${minor} or later." >&2 ;;`,
    `esac`,
    ``,
  ];
}

/** Binds `$login_shell` to the account's login shell, empty when it cannot be read. */
function readLoginShell(user: string): string[] {
  return [
    `login_shell=$(getent passwd ${user} 2>/dev/null | cut -d: -f7) || :`,
    `[ -n "\${login_shell:-}" ] || login_shell=$(awk -F: -v u=${user} '$1==u{print $7}' /etc/passwd)`,
  ];
}

/** Warns, never refuses, when an sshd without PAM would refuse the account's locked password. */
function lockedPasswordWarning(user: string): string[] {
  return [
    `# An account created with no password has a LOCKED password field, and an`,
    `# sshd WITHOUT PAM refuses a locked account even for public-key login — the`,
    `# same mid-run "Permission denied (publickey)" the guard above prevents. So`,
    `# warn unless sshd -T says usepam yes (an sshd built without PAM prints no`,
    `# usepam line at all); the key goes in either way. The shadow file is root's`,
    `# own to read; the pattern is quoted against interactive history expansion.`,
    `pw=$(awk -F: -v u=${user} '$1==u{print $2}' /etc/shadow 2>/dev/null) || pw=`,
    `case "\${pw:-}" in`,
    `  '!'*)`,
    `    usepam=$("$sshd" -T 2>/dev/null | grep -ix 'usepam yes') || :`,
    `    if [ -z "$usepam" ]; then`,
    `      echo "appstrate: the password of ${user} is locked." >&2`,
    `      echo "  An sshd without PAM refuses a locked account, key or not." >&2`,
    `      echo "  To unlock it while keeping password login impossible:" >&2`,
    `      echo "    echo '${user}:*' | chpasswd -e" >&2`,
    `      echo "  Not passwd -u: on busybox it leaves the account with NO password." >&2`,
    `    fi ;;`,
    `esac`,
    ``,
  ];
}

/**
 * Appends `keyLine` to the account's `authorized_keys` unless the key's own
 * base64 is already there, so replaying a block appends nothing a second time.
 * Filesystem work goes through `su` AS the account: root following a swapped
 * `authorized_keys` symlink would write wherever it points. The payload is a
 * QUOTED heredoc.
 */
function appendAuthorizedKey(user: string, publicKey: string, keyLine: string): string[] {
  return [
    `su -s /bin/sh ${user} <<'APPSTRATE_SSH'`,
    `set -eu`,
    `umask 077`,
    `mkdir -p ~/.ssh`,
    `keys=~/.ssh/authorized_keys`,
    `# A last line with no newline would take the append onto itself: the minted`,
    `# key unusable, the key already there mangled, and its base64 now in the`,
    `# file, so the guard below turns every replay into a silent no-op.`,
    `[ ! -s "$keys" ] || [ -z "$(tail -c1 "$keys")" ] || printf '\\n' >> "$keys"`,
    `grep -qF '${publicKeyBase64(publicKey)}' "$keys" 2>/dev/null ||`,
    `  printf '%s\\n' '${keyLine}' >> "$keys"`,
    `APPSTRATE_SSH`,
    ``,
  ];
}

/** Prints the host key's fingerprint for the user to compare, or a warning; closes the block. */
function printFingerprint(hostKeyPub: string): string[] {
  return [
    `# Captured, not piped: a pipeline answers for its LAST command, so a missing`,
    `# or failing ssh-keygen would print the heading, then nothing, and succeed —`,
    `# an empty answer to the one question the user is here to ask.`,
    `echo`,
    `fp=$(ssh-keygen -lf ${hostKeyPub} 2>/dev/null | awk '{print $2}') || fp=`,
    `if [ -n "$fp" ]; then`,
    `  echo "fingerprint of this host:"`,
    `  echo "  $fp"`,
    `  echo "  ↳ compare it with the one Appstrate shows"`,
    `else`,
    `  echo "WARNING: no fingerprint could be read from ${hostKeyPub} — the key is" >&2`,
    `  echo "  installed, but compare the fingerprint by hand with:" >&2`,
    `  echo "    ssh-keygen -lf ${hostKeyPub}" >&2`,
    `fi`,
    `)`,
  ];
}

/**
 * The block that authorises the minted key on the named account. No
 * `command=`: the operator narrows the ACCOUNT. Every interpolation is
 * validated. The subshell keeps `set -eu`/`exit` from outliving a paste into
 * an interactive root shell.
 */
function renderInstallCommand(user: string, publicKey: string, hostKeyPub: string): string {
  return [
    `# Paste as root (or with sudo) on the target.`,
    `(`,
    `set -eu`,
    ``,
    ...opensshVersionGuard(2, "restrict", [
      `# The key line this block writes starts with restrict, which an sshd older`,
      `# than OpenSSH 7.2 rejects: installed, it would never work. Refuse first.`,
    ]),
    `# sshd runs a command through the account's LOGIN SHELL, so an account set`,
    `# to nologin runs nothing — and it would only surface mid-run, as a command`,
    `# that produced no output. Refuse here instead.`,
    ...readLoginShell(user),
    `case "\${login_shell:-}" in`,
    `  */nologin|*/false)`,
    `    echo "appstrate: the login shell of ${user} is \${login_shell}." >&2`,
    `    echo "  SSH runs commands through the login shell: none would execute." >&2`,
    `    echo "  Give the account /bin/sh, then run this block again." >&2`,
    `    exit 1 ;;`,
    `esac`,
    ``,
    ...lockedPasswordWarning(user),
    `# Processes already running under the account's uid are processes the agent`,
    `# may signal when that uid is shared (useradd's 1000/1001 are container images'`,
    `# defaults too). Warned, not refused. -U selects by REAL uid, the one a signal`,
    `# permission follows. Root always has processes; a ps that cannot filter counts none.`,
    `uid=$(id -u ${user} 2>/dev/null) || uid=`,
    `if [ -n "$uid" ] && [ "$uid" != 0 ]; then`,
    `  procs=$(ps -o pid= -U "$uid" 2>/dev/null | wc -l | tr -d ' ') || procs=0`,
    `  if [ "\${procs:-0}" -gt 0 ]; then`,
    `    echo "appstrate: WARNING: $procs process(es) already run as uid $uid, the uid of ${user}." >&2`,
    `    echo "  Unless they are ${user}'s own sessions, that uid is shared with another user" >&2`,
    `    echo "  (often a container's) and the agent will be able to signal those processes." >&2`,
    `    echo "  Give the account a uid nothing else uses:" >&2`,
    `    echo "    usermod -u <free uid> ${user}" >&2`,
    `  fi`,
    `fi`,
    ``,
    `# restrict turns off port forwarding, agent forwarding, X11 and pty. What`,
    `# this key may DO is what ${user} may do — restrict that account, not this`,
    `# line, if the agent should be able to do less. Guarded on the key's own`,
    `# base64, so replaying this block appends nothing a second time.`,
    ...appendAuthorizedKey(user, publicKey, `restrict ${publicKey} appstrate`),
    ...printFingerprint(hostKeyPub),
  ].join("\n");
}

/** The database's host as the tunnel key's `permitopen` names it: nothing a quote could end. */
const DB_HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

/** A TCP port as written, 1 to 65535 with no leading zero: `permitopen` compares what it is sent. */
const PORT_RE =
  /^([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$/;

/**
 * The block that authorises the SQL tunnel's key on the named account,
 * restricted to forwarding to `dbHost:dbPort` exactly. The account must have
 * no login shell: that alone closes every way a command, a subsystem or a
 * variable the client sets could run something. What neither that nor the
 * key's options close (a ForceCommand, which replaces the key's own command,
 * and tunnel devices) is read from sshd's effective configuration, and refused.
 * The rest is said, never refused, so the block works on a stock sshd.
 * Composed from the SSH block's parts; every interpolation is validated.
 */
function renderTunnelInstallCommand(
  user: string,
  publicKey: string,
  hostKeyPub: string,
  dbHost: string,
  dbPort: string,
): string {
  // Every criterion a Match block may name: sshd -T fails outright on one it is not given.
  const spec = `user=${user},host=appstrate.invalid,addr=192.0.2.1,laddr=192.0.2.2,lport=22`;
  return [
    `# Paste as root (or with sudo) on the SSH server.`,
    `(`,
    `set -eu`,
    ``,
    ...opensshVersionGuard(8, "permitlisten", [
      `# The key line this block writes closes listening with permitlisten, which an`,
      `# sshd older than OpenSSH 7.8 rejects: installed, it would never work. Refuse first.`,
    ]),
    `# The key only opens a tunnel, so its account needs no shell, and must have none:`,
    `# whatever sshd lets a client ask for, nothing can then run on this server.`,
    `nologin=$(command -v nologin 2>/dev/null) || nologin=/usr/sbin/nologin`,
    `if ! id -u ${user} >/dev/null 2>&1; then`,
    `  echo "appstrate: the account ${user} does not exist. Create it, then run this block again:" >&2`,
    `  if command -v useradd >/dev/null 2>&1; then echo "    useradd -m -s $nologin ${user}" >&2`,
    `  else echo "    adduser -D -s $nologin ${user}" >&2; fi`,
    `  exit 1`,
    `fi`,
    ...readLoginShell(user),
    `case "\${login_shell:-}" in`,
    `  */nologin|*/false) ;;`,
    `  *)`,
    `    echo "appstrate: ${user} has a login shell (\${login_shell:-unknown}). The key was not installed." >&2`,
    `    echo "  Use an account of its own, without a shell. If ${user} serves nothing else:" >&2`,
    `    echo "    usermod -s $nologin ${user}" >&2`,
    `    exit 1 ;;`,
    `esac`,
    ``,
    `# sshd's EFFECTIVE configuration for ${user}, Match User blocks applied. It is the`,
    `# file that is read: reload sshd after changing it. Directive names are compared`,
    `# without case: OpenSSH 10.4 and later print them in mixed case.`,
    `cfg=$("$sshd" -T -C ${spec} 2>/dev/null) || cfg=`,
    `setting() { printf '%s\\n' "$cfg" | awk -v k="$1" 'tolower($1)==k{$1=""; sub(/^ /, ""); print; exit}'; }`,
    `if [ -z "$cfg" ]; then`,
    `  why=$("$sshd" -T -C ${spec} 2>&1 >/dev/null | tail -n 3) || why=`,
    `  echo "appstrate: could not read the configuration sshd applies to ${user}:" >&2`,
    `  printf '%s\\n' "$why" | sed 's/^/    /' >&2`,
    `  echo "  To see why, run: $sshd -T -C ${spec}" >&2`,
    `  echo "  then run this block again. The key was not installed." >&2`,
    `  exit 1`,
    `fi`,
    ``,
    `# A ForceCommand runs in place of the key's own command, and internal-sftp needs no`,
    `# shell to serve files. No key option closes a tunnel device (off by default).`,
    `forced=$(setting forcecommand)`,
    `if [ -n "$forced" ] && [ "$forced" != none ]; then`,
    `  echo "appstrate: sshd forces a command on ${user} (ForceCommand $forced), which would run" >&2`,
    `  echo "  in place of this key's own, which runs nothing. Choose another account, or remove" >&2`,
    `  echo "  the ForceCommand that applies to ${user}. The key was not installed." >&2`,
    `  exit 1`,
    `fi`,
    `if [ "$(setting permittunnel)" != no ]; then`,
    `  echo "appstrate: sshd lets ${user} open a tunnel device (PermitTunnel $(setting permittunnel))." >&2`,
    `  echo "  Add these lines at the end of /etc/ssh/sshd_config, reload sshd, then run this" >&2`,
    `  echo "  block again. The key was not installed." >&2`,
    `  echo "    Match User ${user}" >&2`,
    `  echo "        PermitTunnel no" >&2`,
    `  exit 1`,
    `fi`,
    ``,
    `# From here on, warned and not refused. First, what makes the tunnel fail.`,
    `forbid=`,
    `[ "$(setting disableforwarding)" != yes ] || forbid="DisableForwarding yes"`,
    `case "$(setting allowtcpforwarding)" in no|remote) forbid="AllowTcpForwarding $(setting allowtcpforwarding)" ;; esac`,
    `case " $(setting permitopen) " in`,
    `  *" any "*|*" ${dbHost}:${dbPort} "*) ;;`,
    `  *) forbid="PermitOpen $(setting permitopen)" ;;`,
    `esac`,
    `if [ -n "$forbid" ]; then`,
    `  echo "appstrate: WARNING: sshd forbids ${user} to forward to ${dbHost}:${dbPort} ($forbid):" >&2`,
    `  echo "  the key goes in, but the tunnel will fail until this account may forward there:" >&2`,
    `  echo "    Match User ${user}" >&2`,
    `  echo "        AllowTcpForwarding local" >&2`,
    `  echo "        DisableForwarding no" >&2`,
    `  echo "        PermitOpen ${dbHost}:${dbPort}" >&2`,
    `fi`,
    `case " $(setting authorizedkeysfile) " in`,
    `  *" .ssh/authorized_keys "*|*" %h/.ssh/authorized_keys "*) ;;`,
    `  *)`,
    `    echo "appstrate: WARNING: sshd does not read ~/.ssh/authorized_keys (AuthorizedKeysFile $(setting authorizedkeysfile))," >&2`,
    `    echo "  where this block puts the key: the key goes in, but sshd will not accept it." >&2 ;;`,
    `esac`,
    `# -C judges User and Group; an address, a host or a port here is not Appstrate's.`,
    `other=$(cat /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null |`,
    `  grep -iE '^[[:space:]]*match[[:space:]]([^#]*[[:space:]])?(address|localaddress|localport|host|originalhost|rdomain|version)[[:space:]=]' | cut -c1-120) || other=`,
    `if [ -n "$other" ]; then`,
    `  echo "appstrate: WARNING: these blocks of the sshd configuration depend on where a connection" >&2`,
    `  echo "  comes from, which cannot be judged here. Check that none gives ${user} a ForceCommand" >&2`,
    `  echo "  or PermitTunnel:" >&2`,
    `  printf '%s\\n' "$other" | sed 's/^[[:space:]]*/    /' >&2`,
    `fi`,
    ``,
    ...lockedPasswordWarning(user),
    `# restrict turns off port forwarding, agent forwarding, X11, pty and ~/.ssh/rc;`,
    `# port-forwarding turns forwarding back on, permitopen narrows it to the`,
    `# database's address and port exactly as typed, and permitlisten to a host no`,
    `# request can name (sshd lowercases the one asked for; it takes no "none").`,
    `# command= runs /bin/false for any command, shell or subsystem. Guarded on`,
    `# the key's own base64, so replaying this block appends nothing a second time.`,
    ...appendAuthorizedKey(
      user,
      publicKey,
      `restrict,port-forwarding,permitopen="${dbHost}:${dbPort}",permitlisten="NONE:1",command="/bin/false" ${publicKey} appstrate`,
    ),
    `if [ "$(setting allowstreamlocalforwarding)" != no ]; then`,
    `  echo "appstrate: note: the key is installed. One thing no key option closes: it could create a" >&2`,
    `  echo "  Unix socket on this server. To close that too, add at the end of /etc/ssh/sshd_config" >&2`,
    `  echo "  and reload sshd:" >&2`,
    `  echo "    Match User ${user}" >&2`,
    `  echo "        AllowStreamLocalForwarding no" >&2`,
    `  echo "        AllowTcpForwarding local" >&2`,
    `fi`,
    ...printFingerprint(hostKeyPub),
  ].join("\n");
}

/**
 * The block that removes this key (`grep -vF` on its base64), as the account and
 * in a subshell like {@link renderInstallCommand}.
 */
function renderRevokeCommand(user: string, publicKey: string): string {
  return [
    `# Paste as root (or with sudo) on the target, before or after deleting the`,
    `# connection in Appstrate. Deleting it destroys the private half there and`,
    `# nothing else — the platform cannot reach your machine to take its key out.`,
    `(`,
    `set -eu`,
    `su -s /bin/sh ${user} <<'APPSTRATE_SSH'`,
    `set -eu`,
    `keys=~/.ssh/authorized_keys`,
    `[ -f "$keys" ] || exit 0`,
    ``,
    `tmp=$(mktemp)`,
    `trap 'rm -f "$tmp"' EXIT`,
    `# grep answers 1 when nothing survived the filter: an empty result, not an`,
    `# error. Any other status is one, and must not reach the write below.`,
    `grep -vF '${publicKeyBase64(publicKey)}' "$keys" > "$tmp" || [ "$?" -eq 1 ]`,
    `# Written back THROUGH the file, so its inode, owner and mode survive.`,
    `cat "$tmp" > "$keys"`,
    `APPSTRATE_SSH`,
    `)`,
  ].join("\n");
}

/** Unix account name — interpolated into the script, so kept deliberately narrow. */
const USER_NAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * The stored key, if it targets the SAME target (every field of `target`
 * equal) and is readable — a second pair would strand the installed line.
 * Otherwise null: mint afresh.
 */
function reusableSshPrivateKey(
  existing: Record<string, unknown> | null,
  target: Record<string, string>,
): string | null {
  if (!existing) return null;
  if (Object.entries(target).some(([name, value]) => existing[name] !== value)) return null;
  const stored = existing.private_key;
  if (typeof stored !== "string") return null;
  try {
    publicKeyFromOpenSshPrivateKey(stored);
  } catch {
    return null;
  }
  return stored;
}

/** How an auth names the fields of the SSH account a minted key goes on. */
interface SshAccountFields {
  host: string;
  port: string;
  user: string;
  hostKey: string;
}

const SSH_ACCOUNT_FIELDS: SshAccountFields = {
  host: "host",
  port: "port",
  user: "user",
  hostKey: "host_key",
};

/**
 * The SSH account of a form, checked as far as a block interpolates it (its
 * shape is the manifest's), its host against the runner's floor. `account`
 * carries the host, port and user under the auth's own names.
 */
function readSshAccount(
  fields: SubmittedFields,
  names: SshAccountFields,
): { account: Record<string, string>; hostKey: string } {
  const host = requiredString(fields, names.host);
  const user = requiredString(fields, names.user);
  if (!USER_NAME_RE.test(user)) {
    throw invalidRequest(
      `\`${names.user}\` must be a Unix account name (lowercase, digits, - and _)`,
    );
  }

  const rawPort = fields[names.port];
  const port = rawPort === undefined || rawPort === "" ? 22 : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalidRequest(`\`${names.port}\` must be a number between 1 and 65535`);
  }

  // The RUNNER's floor, on literals only; a host from a connection value never skips it.
  assertRunnerCanReach(host);

  const hostKey = requiredString(fields, names.hostKey);
  hostKeyPubFile(hostKey);

  return {
    account: { [names.host]: host, [names.port]: String(port), [names.user]: user },
    hostKey,
  };
}

async function provisionSshKeyPair(
  fields: SubmittedFields,
  existing: Record<string, unknown> | null,
): Promise<Record<string, string>> {
  const { account, hostKey } = readSshAccount(fields, SSH_ACCOUNT_FIELDS);
  return {
    private_key: reusableSshPrivateKey(existing, account) ?? generateOpenSshEd25519PrivateKey(),
    ...account,
    host_key: hostKey,
  };
}

/**
 * The minted key a stored bundle installs, read back under the auth's names:
 * null on an incomplete or unreadable bundle, never a half-built command
 * (`grep -vF ''` would empty the file).
 */
function installedKey(
  credentials: Record<string, unknown>,
  names: Pick<SshAccountFields, "user" | "hostKey">,
): { user: string; publicKey: string; hostKeyPub: string; fingerprint: string } | null {
  const text = (name: string) => {
    const value = credentials[name];
    return typeof value === "string" ? value : "";
  };
  const user = text(names.user).trim();
  const privateKey = text("private_key");
  const hostKey = text(names.hostKey).trim();
  if (!USER_NAME_RE.test(user) || privateKey === "" || hostKey === "") return null;
  try {
    return {
      user,
      publicKey: publicKeyFromOpenSshPrivateKey(privateKey),
      hostKeyPub: hostKeyPubFile(hostKey),
      fingerprint: fingerprintPublicKey(hostKey),
    };
  } catch {
    return null;
  }
}

/** The pinned host key's fingerprint, to compare with what the install block prints. */
function fingerprintStep(fingerprint: string): HandoffStep {
  return {
    kind: "value",
    id: "ssh_host_fingerprint",
    label: "Host fingerprint, pinned",
    value: fingerprint,
    note:
      "The command above prints the server's fingerprint as its last line. " +
      "If it differs from this one, the host key you pinned is not this server's: " +
      "delete the connection and reconnect with the right one.",
  };
}

/** The removal block, kept for later: the platform cannot reach the server to undo anything. */
function revokeStep(user: string, publicKey: string): HandoffStep {
  return {
    kind: "command",
    deferred: true,
    id: "ssh_revoke",
    label: "Remove this key from the server",
    shell: renderRevokeCommand(user, publicKey),
    note:
      "Keep this block, and run it before or after deleting the connection: once it is " +
      "deleted, Appstrate can no longer show it. Deleting the connection destroys the " +
      "private half and nothing else — Appstrate cannot reach your server to take its " +
      "key out of authorized_keys.",
  };
}

/** The SSH steps, from the bundle alone; `[]` on an incomplete bundle. */
function sshHandoffSteps(credentials: Record<string, unknown>): HandoffStep[] {
  const key = installedKey(credentials, SSH_ACCOUNT_FIELDS);
  if (!key) return [];
  return [
    {
      kind: "command",
      id: "ssh_install",
      label: "Paste on the target server (as root, or with sudo)",
      shell: renderInstallCommand(key.user, key.publicKey, key.hostKeyPub),
    },
    fingerprintStep(key.fingerprint),
    revokeStep(key.user, key.publicKey),
  ];
}

const TUNNEL_ACCOUNT_FIELDS: SshAccountFields = {
  host: "ssh_host",
  port: "ssh_port",
  user: "ssh_user",
  hostKey: "ssh_host_key",
};

/** The database's address as the SSH server reaches it: never judged against the runner's floor. */
function readDatabaseAddress(fields: SubmittedFields): { host: string; port: string } {
  const host = requiredString(fields, "host");
  if (!DB_HOST_RE.test(host)) {
    throw invalidRequest(
      "`host` must be the database's address as the SSH server reaches it: a DNS name or an IPv4 address",
    );
  }
  const port = requiredString(fields, "port");
  if (!PORT_RE.test(port)) {
    throw invalidRequest("`port` must be a number between 1 and 65535, without a leading zero");
  }
  return { host, port };
}

/**
 * The key a reconnect replaces, kept so the page can give the block that
 * removes it: its account and PUBLIC half. Empty when there is none, and
 * written either way, so a value a client submitted never survives.
 */
function replacedTunnelKey(
  existing: Record<string, unknown> | null,
  reused: boolean,
): { previous_ssh_user: string; previous_public_key: string } {
  const none = { previous_ssh_user: "", previous_public_key: "" };
  if (reused || !existing) return none;
  const user = existing[TUNNEL_ACCOUNT_FIELDS.user];
  const privateKey = existing.private_key;
  if (typeof user !== "string" || !USER_NAME_RE.test(user) || typeof privateKey !== "string") {
    return none;
  }
  try {
    return {
      previous_ssh_user: user,
      previous_public_key: publicKeyFromOpenSshPrivateKey(privateKey),
    };
  } catch {
    return none;
  }
}

/**
 * The tunnel's key: the SSH integration's, bound to the database's address and
 * port as well, since the installed line names them. A reconnect that changes
 * any of them mints a new key, and keeps what removes the one it replaces.
 */
async function provisionSqlTunnelKeyPair(
  fields: SubmittedFields,
  existing: Record<string, unknown> | null,
): Promise<Record<string, string>> {
  const { account, hostKey } = readSshAccount(fields, TUNNEL_ACCOUNT_FIELDS);
  const target = { ...account, ...readDatabaseAddress(fields) };
  const reused = reusableSshPrivateKey(existing, target);
  return {
    private_key: reused ?? generateOpenSshEd25519PrivateKey(),
    ...target,
    ssh_host_key: hostKey,
    ...replacedTunnelKey(existing, reused !== null),
  };
}

/** What a reconnect that replaced the key leaves to do; `[]` when it replaced none, or on a tampered bundle. */
function replacedKeySteps(credentials: Record<string, unknown>): HandoffStep[] {
  const user = credentials.previous_ssh_user;
  const publicKey = credentials.previous_public_key;
  if (typeof user !== "string" || !USER_NAME_RE.test(user)) return [];
  if (typeof publicKey !== "string" || !parsePublicKeyLine(publicKey)) return [];
  return [
    {
      kind: "value",
      id: "sql_tunnel_previous_key",
      label: "A new key was generated: the previous one is still on the SSH server",
      value: fingerprintPublicKey(publicKey),
      note:
        "This reconnect changed the SSH account, or the database's address or port, so the key " +
        `installed above is a new one. The previous key, with this fingerprint, still sits in ${user}'s ` +
        "authorized_keys on the SSH server: remove it with the block below.",
    },
    {
      kind: "command",
      id: "sql_tunnel_revoke_previous",
      label: "Remove the previous key from the SSH server",
      shell: renderRevokeCommand(user, publicKey),
      note: "Run it now: Appstrate shows it only here, after this reconnect.",
    },
  ];
}

/** The tunnel's steps, from the bundle alone; `[]` on an incomplete or tampered bundle. */
function sqlTunnelHandoffSteps(credentials: Record<string, unknown>): HandoffStep[] {
  const key = installedKey(credentials, TUNNEL_ACCOUNT_FIELDS);
  const { host, port } = credentials;
  if (!key || typeof host !== "string" || typeof port !== "string") return [];
  if (!DB_HOST_RE.test(host) || !PORT_RE.test(port)) return [];
  return [
    {
      kind: "command",
      id: "sql_tunnel_install",
      label: "Paste on the SSH server (as root, or with sudo)",
      shell: renderTunnelInstallCommand(key.user, key.publicKey, key.hostKeyPub, host, port),
      note:
        "The key can only open the tunnel to the database's address and port. The block refuses " +
        "an SSH server whose configuration would let it do more, and says what to add. " +
        "Reconnecting with another SSH account, database address or port generates a new key, " +
        "and the page then gives the block that removes this one from the server.",
    },
    fingerprintStep(key.fingerprint),
    ...replacedKeySteps(credentials),
    revokeStep(key.user, key.publicKey),
  ];
}

/** One provisioned auth: what it mints, the minting, and the steps it leaves the user. */
interface Provisioning {
  /** Names the platform owns: never read from a request body, never asked for. */
  provides: readonly string[];
  mint: (
    fields: SubmittedFields,
    existing: Record<string, unknown> | null,
  ) => Promise<Record<string, string>>;
  handoff: (credentials: Record<string, unknown>) => HandoffStep[];
}

/** `${packageId} ${authKey}` → provisioner; neither half can contain a space. */
const PROVISIONING: ReadonlyMap<string, Provisioning> = new Map([
  [
    "@appstrate/ssh primary",
    {
      // NOT `host_key`: the user supplies that.
      provides: ["private_key"],
      mint: provisionSshKeyPair,
      handoff: sshHandoffSteps,
    },
  ],
  [
    "@appstrate/sql tunnel",
    {
      // NOT `ssh_host_key`: the user supplies that. `previous_*`: the key a
      // reconnect replaced, for the block that removes it.
      provides: ["private_key", "previous_ssh_user", "previous_public_key"],
      mint: provisionSqlTunnelKeyPair,
      handoff: sqlTunnelHandoffSteps,
    },
  ],
]);

/** The provisioner of this system package's auth, or null. */
export function readProvisioning(packageId: string, authKey: string): Provisioning | null {
  if (!isSystemPackage(packageId)) return null;
  return PROVISIONING.get(`${packageId} ${authKey}`) ?? null;
}

/** The steps a connection's credentials imply; `[]` when there are none. */
export function handoffStepsFor(
  packageId: string,
  authKey: string,
  credentials: Record<string, unknown>,
): readonly HandoffStep[] {
  return readProvisioning(packageId, authKey)?.handoff(credentials) ?? [];
}

/**
 * A copy of the auth without the minted names in `credentials.schema`, for the
 * hosted form. Display only: submissions are validated against the full schema.
 */
export function authWithoutMintedCredentials<T>(packageId: string, authKey: string, auth: T): T {
  const provisioning = readProvisioning(packageId, authKey);
  if (!provisioning) return auth;
  const block = auth as { credentials?: { schema?: { properties?: unknown; required?: unknown } } };
  const schema = block.credentials?.schema;
  if (!schema) return auth;
  const minted = new Set<string>(provisioning.provides);
  // Each half only if declared: absent `properties` ≠ an empty object.
  const next = { ...schema };
  if (schema.properties && typeof schema.properties === "object") {
    next.properties = Object.fromEntries(
      Object.entries(schema.properties as Record<string, unknown>).filter(
        ([name]) => !minted.has(name),
      ),
    );
  }
  if (Array.isArray(schema.required)) {
    next.required = schema.required.filter((name) => !minted.has(name as string));
  }
  return { ...block, credentials: { ...block.credentials, schema: next } } as T;
}

/**
 * Run the auth's provisioner, or null. `existing` is the decrypted bundle of
 * a RECONNECTED connection (null on creation).
 */
export async function provisionCredentials(
  packageId: string,
  authKey: string,
  fields: SubmittedFields,
  existing: Record<string, unknown> | null,
): Promise<Record<string, string> | null> {
  const provisioning = readProvisioning(packageId, authKey);
  return provisioning ? provisioning.mint(fields, existing) : null;
}
