# `appstrate code sync`

Design decisions behind the command that projects an organization's skills into Claude Code and Codex. Its behaviour, flags and failure modes are in [`apps/cli/README.md`](../../apps/cli/README.md); the code is `apps/cli/src/lib/skills-sync/`.

- **A marketplace `command` source, not a session hook, runs the sync.** Claude Code documents it, asks the user's consent and runs it once per session. The plugin's one hook only prints a notice.
- **The plugin is copied, not linked.** A copy is versioned by its content hash, so a changed skill reloads; the output is therefore deterministic.
- **The marketplace is its own repository** (`appstrate/claude-plugins`): adding a marketplace clones it.
- **No server route is dedicated to it.** The sync reads the list, then downloads what changed.
- **Being a member of a space is the selection.** Options only narrow it, so losing a space removes its skills.
- **Each package has one copy, at the organization's `latest`.** Spaces may pin different versions, and one machine holds one copy.
- **The ledger lives outside the plugin tree** and records the root it was written under. A directory it does not name is never replaced or removed.
- **Codex gets skills only.** Its MCP connection is set up by hand: the sync does not own another client's configuration.
- **`--target` has no default**: a plugin tree does nothing for someone who has not installed the plugin.
