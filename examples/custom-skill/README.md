# Custom Skill Example

A minimal Appstrate skill: instructions an agent reads, with a companion file beside them.

A **skill** is a package of instructions for the agent. It is defined by a `SKILL.md` file with YAML
frontmatter, plus the files it refers to. The [Skills](../../docs/site/features/skills.mdx) page
covers how skills are used in the product.

```
custom-skill/
  SKILL.md                  # the skill: frontmatter and instructions
  scripts/word_count.py     # a companion file, shipped beside SKILL.md
```

## `SKILL.md`

The frontmatter needs two fields:

| Field         | Rule                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `name`        | 1 to 64 characters of `a-z`, `0-9` and `-`, no leading, trailing or double hyphen, on one line |
| `description` | Not empty, at most 1024 characters. A YAML block scalar works                                  |

`name` follows the [Agent Skills specification](https://agentskills.io/specification). It is the
bare skill name (`word-count`), not the scoped package name (`@acme/word-count`).

```yaml
description: |
  Counts the number of words in a given text.
  Use when the user asks for word statistics.
```

Appstrate checks both fields whenever a skill is written: editor, publish, version restore, and every
import. A violation is a `400`. A published skill that breaks the rule still loads; fix its draft and
publish again.

The frontmatter is parsed with the [`yaml`](https://eemeli.org/yaml/) library, at the same major as
the agent's runtime. What YAML rejects (`description: a: b`, `name:x`, a duplicate key, a value that
is not a string) is rejected here. Save the file **without a byte-order mark**: some runtimes read no
frontmatter after one, so Appstrate refuses to publish it.

## Companion files

`scripts/word_count.py` ships with the skill. The agent can read it, and run it when its run has a
terminal. A companion file never adds a tool: a run's tools come from its integrations.

## In a run

When an agent declares the skill, the whole `SKILL.md` is in its system prompt. With
`on_demand: true` in the agent's `skills_configuration`, the prompt holds only the name and
description, and the agent reads the `SKILL.md` when the task calls for it.

The skill's files are in the run's workspace at `.pi/skills/{id}/` when the run has a workspace.
Otherwise the agent reads them with its `read_resource` tool.

## Package and import it

A skill is imported as a ZIP archive. The canonical extension is `.afps`; a `.zip` with the same
content is accepted too.

```
custom-skill-1.0.0.afps
  manifest.json
  SKILL.md
  scripts/word_count.py
```

This example has no `manifest.json`: create one.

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

- **`name` must be scoped**, as `@scope/name`. A bare `"custom-skill"` is rejected with
  `Must follow @scope/name format`. Use your own scope: `@appstrate` is reserved for system packages.
- **There is no `entrypoint` field.** A skill is its `SKILL.md` and the files beside it. An unknown
  key such as `entrypoint` is accepted and ignored.
- **`schema_version`** is optional for a skill. Set it anyway, to be safe from a future major
  version.

Check the archive from the root of the monorepo:

```sh
bun -e 'import { parsePackageZip } from "./packages/core/src/zip.ts";
  parsePackageZip(await Bun.file(process.argv[1]).bytes())' /path/to/custom-skill-1.0.0.afps
```

Then import it from the **Skills** page of the dashboard (**Import**), or with
`POST /api/packages/import`.

## Further reading

- Real manifests: `scripts/system-packages/*/manifest.json`
- [AFPS specification](https://github.com/afps-spec/afps-spec/blob/main/spec.md)
- Manifest validation: `packages/core/src/validation.ts`
