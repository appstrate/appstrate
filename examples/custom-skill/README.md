# Custom Skill Example

Demonstrates how to create a minimal Appstrate skill: instructions the agent reads, with a companion file beside them.

## What is a Skill?

A skill is a package of instructions the AI agent reads during agent runs. Skills are defined by a `SKILL.md` file (with YAML frontmatter) and the companion files it references. At run time, a skill's files are placed in the run's workspace at `.pi/skills/{id}/` when the run has one; otherwise the agent reads them by URI with its `read_resource` tool.

## File Structure

```
custom-skill/
  SKILL.md       # Skill definition with YAML frontmatter
  skill.ts       # Companion file shipped beside SKILL.md
```

## How It Works

1. **`SKILL.md`** describes the skill's purpose in YAML frontmatter (`name`, `description`). The agent reads this file to understand what the skill does and when to invoke it.

   Both fields are **required** and validated on every path that WRITES a skill — editor create and save, publish, version restore, ZIP/bundle/GitHub/MCP import — where a violation is a `400`. Reading an already-published skill is not gated, so a skill published before this rule keeps loading; fix it by editing its draft and publishing again.

   The block is parsed with the [`yaml`](https://eemeli.org/yaml/) library at the same major the skill runtime uses, so anything the agent can parse Appstrate accepts, and anything YAML rejects (`description: a: b`, `name:x`, a duplicate key, a non-string value) Appstrate rejects too. Save the file **without a byte-order mark**: a runtime that looks for a literal `---` at offset zero reads no frontmatter behind a BOM, so Appstrate refuses to publish one.

   `name` follows the [Agent Skills specification](https://agentskills.io/specification) — 1-64 characters of lowercase `a-z`, `0-9` and `-`, no leading, trailing or consecutive hyphen — written **inline on one line**, and is the bare skill slug (`word-count`), not the scoped package id (`@acme/word-count`). `description` must be non-empty and at most 1024 characters; block scalars work:

   ```yaml
   description: |
     Counts the number of words in a given text.
     Use when the user asks for word statistics.
   ```

2. **`skill.ts`** is a companion file: it is shipped with the skill and placed beside `SKILL.md`, where the agent can read it. The platform does not load it as a Pi extension, so it adds no tool: a run's tools come from its integrations.

3. When an agent that declares the skill runs, its `SKILL.md` is in the agent's system prompt. With `on_demand: true` in the agent's `skills_configuration`, the prompt gives its `description` only, and the agent reads the `SKILL.md` when the task calls for it.

## Packaging

To use this skill in Appstrate, package it as an AFPS archive. The canonical
extension is `.afps` (that is what everything in `system-packages/` uses); the
import routes also accept a plain `.zip` with identical contents.

```
custom-skill-1.0.0.afps      # a ZIP archive under the hood
  manifest.json              # AFPS manifest
  SKILL.md
  skill.ts
```

The `manifest.json` follows the AFPS (Agent Format Packaging Standard) format:

```json
{
  "name": "@acme/custom-skill",
  "version": "1.0.0",
  "type": "skill",
  "schema_version": "0.3",
  "display_name": "Custom Skill",
  "description": "A minimal example skill",
  "license": "Apache-2.0"
}
```

Two things this example gets asked about a lot:

- **`name` MUST be scoped** — `@scope/name`, matching
  `/^@[a-z0-9]([a-z0-9-]*[a-z0-9])?\/[a-z0-9]([a-z0-9-]*[a-z0-9])?$/`. A bare
  `"custom-skill"` is rejected at validation time with
  `Must follow @scope/name format`. Use your own scope, not `@appstrate`
  (reserved for system packages).
- **There is no `entrypoint` field.** A skill's contract is `SKILL.md` plus the
  files shipped alongside it; the manifest carries metadata only. Unknown keys
  are tolerated by the loose AFPS object schema, so an `entrypoint` would be
  silently ignored rather than honoured — which is worse than an error.

`schema_version` is optional for skills in the AFPS schema, but every real
package declares it and pinning it protects you from a future major bump —
include it.

From the Appstrate monorepo root, validate the archive before publishing:

```sh
bun -e 'import { parsePackageZip } from "./packages/core/src/zip.ts";
  parsePackageZip(await Bun.file(process.argv[1]).bytes())' /path/to/custom-skill-1.0.0.afps
```

Import from the dashboard (Agents > Import Package) or via the API.

## Further Reading

- Real skill and integration manifests: `scripts/system-packages/*/manifest.json`
- AFPS specification: <https://github.com/afps-spec/afps-spec/blob/main/spec.md>
- Manifest validation source of truth: `packages/core/src/validation.ts`
- Pi Coding Agent SDK: `@earendil-works/pi-coding-agent`
