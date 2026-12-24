# Quality gate — forensics of its false signals

`verify:dead-code` runs `knip-bun` over every workspace as one of the task names of `bun run check`
(turbo reports it as `//#verify:dead-code`). It fails on an exported symbol with no reader, a file
nothing reaches, or a declared dependency nothing imports.

Extracted from the root `AGENTS.md` § "Quality Gate — and the signals it lies with", which keeps the
short version. This file holds the full record: what knip does and does not derive, which hypotheses
were measured and refuted, and the only two shapes of `ignore*` that qualify. Read it before touching
`knip.config.ts`. It also holds the record of a red `codecov/patch` that no test can fix
(the last two sections); read them before writing tests to turn it green.

## What is out of scope — the published packages

Public exports of the **published** packages are out of scope by design: their readers live out of tree. Exactly two scoped packages here are published on an ongoing basis, `@appstrate/core` and `@appstrate/afps-shared`, the only two with a publish workflow (`.github/workflows/publish-core.yml`, `publish-afps-shared.yml`). `apps/cli` publishes too, unscoped as `appstrate`, through `publish-cli.yml`.

The others are not:

| Package                   | Status                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `@appstrate/afps-runtime` | `"private": true`, not published (no workflow, no tag, a `0.0.0` npm placeholder)                |
| `@appstrate/runner-pi`    | `"private": true`, absent from npm                                                               |
| `@appstrate/module-*`     | Absent from npm                                                                                  |
| `@appstrate/ui`           | `"private": true` and treated as private; an old `1.0.1` sits on npm, and nothing republishes it |

So a release tag alone proves nothing. The live signal is the publish workflow, and the ground truth is `npm view <pkg> versions`, never the manifest's `publishConfig`.

## `verify:dead-code` (knip) — what it does and does not derive

This section exists because the failure mode is easy to re-introduce with one careless edit to `knip.config.ts`.

The failure looks like this: `//#verify:dead-code` reports hundreds of "unused exports" and "unused exported types", plus a few "unused files", on an untouched `main` as much as on any branch. None of it is real.

The cause is how knip builds a workspace's entry list:

- `ConfigurationChief.js` produces the default entries, and they are filename patterns: `{index,cli,main}.{exts}` at the package root and under `src/`.
- Declaring `entry` for a workspace **replaces** those filename defaults.
- knip also derives entries from the package manifest (`getEntrySpecifiersFromManifest()`, `util/package-json.js`: `main`, `module`, `browser`, `bin`, `types` and the `exports` map). knip 5 did not. Do not delete `manifestEntries()` calls on that ground without measuring: the config's explicit list also documents intent.

A workspace whose real entry point is missing loses its whole subtree: with `packages/afps-runtime/bin/afps.ts` unreachable, all of its `src/**` looks dead.

**The rule when you touch `knip.config.ts`:** a workspace that declares `entry` must carry every `exports` target, every `bin` target, and `main`/`module` if present. Those files are reached by npm consumers and by the `MODULES` loader resolving a specifier, neither of which knip can see.

- This half is not written by hand: `manifestEntries(workspace)` reads the `package.json` and derives it, so a manifest edit cannot silently desynchronise from the config. Call it, do not transcribe its output.
- Do not collapse it into a broad glob such as `src/*.ts!`: that is wider than the real export map and would hide a genuinely dead root-level file.
- The one workspace it cannot serve is `apps/cli`, whose `bin` points at a `dist/` build artifact absent from a clean checkout. Its entries are hand-written and say so at the call site.
- What stays hand-written otherwise is the entries no manifest implies (Docker CMDs, glob-discovered fixtures, operator scripts), each owing a "what reaches it" justification.

**Never un-export a symbol to make this gate quiet.** If a finding survives a correct entry list, it is one of three things:

- **Real dead code**, or a symbol exported with no reader at all: delete it, or report it. Dropping `export` only hides it.
- **A value** (`const`, function, class) read only inside its own file: there the `export` keyword is the defect, and removing it _is_ the fix. This covers values only.
- **An `interface` or `type`** that is the shape of another export of the same file: it stays exported, as part of that export's contract. `knip.config.ts` keeps it off the report (`ignoreExportsUsedInFile`, `@typeContract`).

**An `ignore*` is not forbidden, but it is not a way out either.** Two shapes qualify, and nothing else:

1. A false positive knip _structurally cannot see_: a dynamic import, a binary invoked through `npx` or the shell, an optional peer behind a runtime feature check, a reader inside the declaring file itself, an npm contract, a wire format.
2. A finding that is TRUE (the export has no reader) about code vendored in whole from an upstream generator, where pruning buys nothing and fights the next vendor diff. `packages/ui`'s shadcn/ui families are the only instance, and even there only the `exports` issue is suppressed, never a component file nothing imports.

Either way the reason travels with the entry, at its call site in `knip.config.ts`; rule 2 of that file's header states the first shape, and the `ignoreIssues` entry argues the second. Read the prose of the existing carve-outs before adding one. They are not re-listed here: a second copy would drift from the config. Silencing a finding you have not explained is forbidden.

## `codecov/patch` red on comment lines — a function loaded but never run

`codecov/patch` is not a `bun run check` step, but it reads red for two reasons that are not a
coverage gap. The first, in the root `AGENTS.md` table, is timing: the status is computed after the
`unit` upload and recomputed after the `integration` one. The second is below. It was measured on
appstrate/appstrate#2730 (2026-12, on bun 1.4.2, the `packageManager` pin at the time), where the
`integration` job did not even run, so the first cause could not apply.

**How the unit coverage is built.** The `unit` job of `.github/workflows/test.yml` runs the unit
suite as slices (its `matrix.partition`), and each slice as several `bun test` processes
(`bun scripts/run-tests.ts --partition=I/K --shards=N --coverage --coverage-reporter=lcov`). Each
process writes its own `coverage/shard-<n>/lcov.info`, and the slice uploads all of them under the
`unit` flag. Codecov merges the reports, so a line counts as hit if any process hit it.

**What bun's lcov says about a function that never ran.** For a function that ran, bun emits a
`DA:` entry only for its statement lines; its comments and blank lines are absent. For a function
in a loaded module that was never called, bun emits `DA:<line>,0` for every line of its body,
comments and blank lines included. A closure counts as a function: a `useEffect` callback under
`renderToString` never runs, even though the hook around it does.

**Why no test can fix it.** If the test files of one process load a module (often transitively)
without running one of its functions, that process reports every comment line of the function as
missed. A process that does run the function reports nothing for those lines, neither hit nor miss,
so the merge keeps the miss. A PR that rewrites comment lines inside that function then has
uncovered patch lines that are never executed by any test. On #2730, every line Codecov reported
missing in `packages/module-chat/src/ui/use-run-status.ts` was a comment inside `useRunStatus`'s
`useEffect` callback, and every executable line was covered. The loader was
`packages/module-chat/test/chat-reply.test.tsx`: it renders `Thread` with `renderToString`, which
reaches the hook through `chat-run.tsx`.

**Reproduce.** Run the loading test file alone and read the `DA:` lines of the module:

```sh
TEST_TIER=0 bun test --coverage --coverage-reporter=lcov --coverage-dir=<tmp> \
  packages/module-chat/test/chat-reply.test.tsx
```

In `<tmp>/lcov.info`, the record of `use-run-status.ts` lists the comment lines of the effect
callback at `,0`. The comment lines of the hook body, which ran, are not listed at all. To see what
Codecov concluded, ask its per-line report:
`https://api.codecov.io/api/v2/github/appstrate/repos/appstrate/file_report/<path>?sha=<head sha>`.
Its `line_coverage` is a list of `[line, state]` pairs, where `0` is hit and `1` is missed.

**What to do instead.** Before writing a test for a red `codecov/patch`, read that per-line report
and look at the missed lines. If they are comments, a test will not turn them green. Keep comment
churn inside function bodies small: delete a comment that became obsolete rather than reword it, and
change only the line that became false.

## `codecov/patch` red on the boot path — the `public-origin` flag

The `Run public-origin regression` step of `test.yml` boots the whole platform to exercise one OIDC
route. Bun instruments every file that boot loads, so the upload carries 0-hit lines for code the
step never exercises. Codecov unions the sessions per line, and a line the `unit` session does not
even emit stays missing: patch coverage is understated for every PR that touches a file the boot
path loads. Measured on #1173:

| file               | `unit` session      | `public-origin` session | Codecov union         |
| ------------------ | ------------------- | ----------------------- | --------------------- |
| `chat-stream.ts`   | 252 lines / 239 hit | **408** / 31            | 411 lines, 172 missed |
| `model-binding.ts` | 92 / 92 (100%)      | **112** / 10            | 114 lines, 22 missed  |

**Do not scope the flag with `flags.public-origin.paths`.** `paths` discards the session's positive
contributions for the excluded files too. A scope limited to the OIDC module dropped 494 files that
carry real hits, among them files of the four `component_management` components on `target: auto`
(rbac, credentials, orchestrator, run-state): four red no-regression floors in exchange for one
understated number. The fix belongs where the noise is produced, in what the coverage run
instruments.
