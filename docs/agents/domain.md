# Domain Docs

How the engineering skills consume this repo's domain documentation.

## Before exploring, read these

- `GLOSSARY.md` at the repo root, if it exists.
- `docs/architecture/*.md` for the area you are about to work in.

If `GLOSSARY.md` does not exist, proceed silently. It is created when a term is actually settled,
never upfront.

## No ADRs

This repo retired its ADRs (#481). Do not recreate `docs/adr/`. A decision that is hard to reverse
is recorded in the "Implementation Decisions" section of the spec issue that takes it.

## Use the glossary's vocabulary

When your output names a domain concept (issue title, test name, proposal), use the term as
`GLOSSARY.md` defines it. A concept missing from the glossary is either language the project does
not use, or a gap to note for the domain-modeling step.
