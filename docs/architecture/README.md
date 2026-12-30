# Architecture

Design notes for Appstrate's internal subsystems. Each document is the canonical
reference for its topic — the code and top-level `AGENTS.md` link here rather than
duplicating the detail.

## Run execution

- [**AGENT_MESSAGE.md**](./AGENT_MESSAGE.md) — What is said to an agent (its message) and what it is given (its parameters): the rule every door follows, what a launch must bring, who reads what.
- [**FIRECRACKER.md**](./FIRECRACKER.md) — Firecracker sandbox backend (`SANDBOX_ADAPTER=firecracker`). One microVM per sandbox behind a KVM hardware boundary; the platform → `appstrate-runner` host-daemon split. Opt-in built-in module.
- [**SIDECAR.md**](./SIDECAR.md) — Sidecar protocol. The credential-isolating MCP server of a run's sandbox, which injects secrets the agent's code never sees.
- [**INTEGRATIONS_RUNTIME.md**](./INTEGRATIONS_RUNTIME.md) — AFPS integrations runtime: per-integration runner containers, MITM credential proxy, remote Streamable HTTP MCP transport, and the platform credential proxy (`/api/credential-proxy/*`: who may call it, what a call reaches, its call journal).
- [**RUN_COST.md**](./RUN_COST.md) — Run cost tracking. The `llm_usage` ledger and single `computeRunSpend` read path.
- [**RUN_TREES.md**](./RUN_TREES.md) — Child runs launched by the `start_run` tool: tree membership (`root_run_id`), the living-descendant cap and its lock, the scope an inline child may hold, deadlines and subtree cancellation. Also how a run continues an earlier one (`previous_response_id`).

## Tenancy & data

- [**RBAC_PERMISSIONS_SPEC.md**](./RBAC_PERMISSIONS_SPEC.md) — Roles & permissions: fixed org roles, per-space membership with preset/custom role bundles, and the resolver that computes a caller's effective permissions.
- [**SPACES.md**](./SPACES.md) — Spaces: the org-scoped container for agents, runs and connections. `X-Space-Id` resolution, the `spc_` id guard, and the delete cascade.
- [**FILES.md**](./FILES.md) — Files platform: staged uploads, agent outputs, `appfile://` refs, durable storage quotas, and the untrusted-HTML preview origin.

## Clients

- [**CHAT.md**](./CHAT.md) — Chat and transcripts: the transcript shared with runs, how the assistant launches and continues agents, the context a turn starts with, pinned skills.
- [**ASSISTANT.md**](./ASSISTANT.md) — The personal assistant as an agent: when it exists, who may change it and where each write is judged, its memory, the changes it proposes.
- [**RESPONSES_API.md**](./RESPONSES_API.md) — Saved agents behind OpenAI's Responses API (`/api/responses`): what of a run each field gives, the parameters refused, the tools the calling application executes itself, what a client that leaves does to its run.
- [**CODE_SYNC.md**](./CODE_SYNC.md) — `appstrate code sync`: the skills of an organization in Claude Code and Codex.

## Models & providers

- [**MODEL_CATALOG.md**](./MODEL_CATALOG.md) — Live model catalog: the signed file that adds the models Pi publishes between its releases to a running instance, its producer and its limits.
- [**MODEL_ALIASES.md**](./MODEL_ALIASES.md) — LLM-gateway model-alias pattern (masking real model ids across the two inference paths).
- [**SUBSCRIPTION_COMPLIANCE.md**](./SUBSCRIPTION_COMPLIANCE.md) — Subscription credential compliance posture for the opt-in codex / claude-code provider modules.

## Platform posture

- [**OBSERVABILITY.md**](./OBSERVABILITY.md) — OpenTelemetry traces, metrics, and logs.
- [**SUPPLY_CHAIN.md**](./SUPPLY_CHAIN.md) — Supply-chain posture for the single-vendor Pi SDK dependency.

---

All docs → [`../README.md`](../README.md) · Env vars → [`../ENV.md`](../ENV.md) · Casing policy → [`../CASING_CONVENTIONS.md`](../CASING_CONVENTIONS.md)
