# Configuring run sizes

A run's sandbox runner that executes the model's commands (the sized runner,
which is the one of `@appstrate/sandbox`) gets its memory and CPU from a **run
size**. A run with no such runner, or on an instance with no sandbox backend,
has nothing to size. The size is runtime configuration: a space chooses it per agent, and the operator bounds the choice
for the whole instance. An agent package carries no memory or CPU request.

## Sizes

| Size | Memory   | CPU    |
| ---- | -------- | ------ |
| `s`  | 1024 MiB | 1 vCPU |
| `m`  | 2048 MiB | 2 vCPU |
| `l`  | 4096 MiB | 2 vCPU |
| `xl` | 8192 MiB | 4 vCPU |

Memory and CPU come as a pair. An agent with no size configured in its space
runs at the organization's size for that agent, and at `m` when there is none.

## Choosing a size for an agent

The size is a setting of the agent in a space, stored next to its model
override. In the web app, open the agent's **Configuration** tab and pick a
value in the **Run size** section. Sizes
above the instance ceiling are shown but cannot be selected, and **Default**
clears the choice, which then follows the organization. It needs the
`agents:configure` permission in the space. In **All spaces**, the same
section sets the organization's size, which every space that chooses none
inherits; it needs `org-agents:configure` (`PATCH
/api/org-packages/{scope}/{name}/settings`, `run_size`).

The API has a per-agent endpoint. It needs `agents:read` to read and `agents:configure` to write. An API key is bound to
one space; with a browser session, add `X-Org-Id` and `X-Space-Id` headers.

```sh
curl "$APPSTRATE_URL/api/agents/@acme/report-agent/run-size" \
  -H "Authorization: Bearer $APPSTRATE_API_KEY"

curl -X PUT "$APPSTRATE_URL/api/agents/@acme/report-agent/run-size" \
  -H "Authorization: Bearer $APPSTRATE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"run_size":"l"}'
```

Both answer with the same body:

```json
{
  "run_size": "l",
  "organization": { "run_size": null },
  "in_force": { "value": "l", "source": "space" },
  "default_size": "m",
  "applied": true,
  "sandboxed": true,
  "sizes": [
    { "size": "s", "memory_mb": 1024, "cpu": 1, "allowed": true, "held_size": "s" },
    { "size": "m", "memory_mb": 2048, "cpu": 2, "allowed": true, "held_size": "m" },
    { "size": "l", "memory_mb": 4096, "cpu": 2, "allowed": true, "held_size": "l" },
    { "size": "xl", "memory_mb": 8192, "cpu": 4, "allowed": true, "held_size": "xl" }
  ]
}
```

| Field          | Meaning                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `run_size`     | The space's stored choice; `null` inherits the organization's size, else the default.                                              |
| `organization` | The organization's own choice for the agent.                                                                                       |
| `in_force`     | The size a run launched now gets, held under the ceiling, and its `source`: `space`, `organization` or `default`.                  |
| `default_size` | The size when nothing is stored: `m`, or the ceiling when the ceiling is below `m`.                                                |
| `sandboxed`    | Whether a run of the agent has a sized runner at all.                                                                              |
| `applied`      | `false` when it has none or the instance has no sandbox backend: the size is stored but changes nothing, and the web app says so.  |
| `sizes`        | Every size, smallest first, with the memory and CPU a run gets on this instance (CPU held under the backend's maximum).            |
| `held_size`    | In `sizes`: what a run configured at that size gets, itself or the largest size the ceiling allows. `allowed`: within the ceiling. |

`PUT` with `{"run_size":null}` clears the space's setting. A size above the ceiling is refused with a 400 that names `run_size`.

`PATCH /api/spaces/{id}/packages/{scope}/{name}` accepts `run_size` too and
sets the same value. The placement (`GET /api/spaces/{id}/packages`) returns
the stored value as `run_size`.

The same agent placed in two spaces has one size per space. Manual, scheduled
and API-triggered runs of the agent in a space all use that space's size. An
inline run uses the default size.

A [child run](../site/features/child-runs.mdx) that shares its parent's sandbox
runs in, and records, that sandbox's size. Any other inline child takes its
parent's run size (preview).

## Operator ceiling

`max_run_size` in the strict `PLATFORM_RUN_LIMITS` JSON object is the largest
size the instance allows. It defaults to `m`. Partial objects are allowed and
combine with the other run limits:

```dotenv
PLATFORM_RUN_LIMITS='{"timeout_ceiling_seconds":1800,"max_concurrent_per_org":50,"max_run_size":"xl"}'
```

Unknown keys or invalid values fail API boot instead of being ignored.

- Setting a size above the ceiling is refused with a 400.
- A stored size that ends up above the ceiling (the operator lowered it) keeps
  its value, and its runs get the ceiling's size.
- A ceiling below `m` also holds agents with no configured size.
- On a Docker host with one vCPU, set `max_run_size` to `s`.

## Effective allocation

Appstrate resolves each run once:

```text
size   = min(space size ?? organization size ?? m, max_run_size)
memory = the size's memory
CPU    = min(the size's CPU, backend CPU maximum when applicable)
```

The runtime prompt announces the effective allocation only.

## Backend behavior

- **Docker:** memory and CPU are hard limits of the sized runner's container; CPU is a quota, not a
  promise that fewer cores will be visible. When the workspace is a RAM-backed
  tmpfs, its usage counts toward the container RAM limit.
- **Firecracker:** the values are a sizing budget for the microVM, not a hard
  runner-only cgroup. The microVM adds or shares capacity for system and sidecar
  overhead, so total visible capacity may be higher. The writable root,
  including `/workspace`, is a tmpfs capped at 50% of guest RAM; all writes
  consume the same guest RAM shared with the runners, system, and sidecar.
- **No sandbox backend** (`SANDBOX_ADAPTER` unset): the run executes no
  commands, so the size changes nothing and the prompt stays silent. Selecting
  an unregistered `SANDBOX_ADAPTER` fails boot.

## Out of scope

Run sizes do not currently change compute pricing, provide aggregate admission
control or scheduler capacity guarantees, or guarantee host availability.
Operators remain responsible for provisioning enough real capacity for their
configured ceiling.
