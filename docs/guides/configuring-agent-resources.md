# Configuring run sizes

Every run gets its memory and CPU from a **run size**. The size is runtime
configuration: a space chooses it per agent, and the operator bounds the choice
for the whole instance. An agent package carries no memory or CPU request.

## Sizes

| Size | Memory   | CPU    |
| ---- | -------- | ------ |
| `s`  | 1024 MiB | 1 vCPU |
| `m`  | 2048 MiB | 2 vCPU |
| `l`  | 4096 MiB | 2 vCPU |
| `xl` | 8192 MiB | 4 vCPU |

Memory and CPU come as a pair. An agent with no size configured runs at `m`.

## Choosing a size for an agent

The size is a setting of the agent in a space, stored next to its model and
proxy overrides. Set it on the placement:

```sh
curl -X PATCH "$APPSTRATE_URL/api/spaces/$SPACE_ID/packages/@acme/report-agent" \
  -H "Authorization: Bearer $APPSTRATE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"run_size":"l"}'
```

`null` clears the setting, and the agent runs at the default size again. The
placement (`GET /api/spaces/{id}/packages`) returns the stored value as
`run_size`.

The same agent placed in two spaces has one size per space. Manual, scheduled
and API-triggered runs of the agent in a space all use that space's size. An
inline run uses the default size.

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

## Effective allocation

Appstrate resolves each run once:

```text
size   = min(configured size or m, max_run_size)
memory = the size's memory
CPU    = min(the size's CPU, backend CPU maximum when applicable)
```

The runtime prompt announces the effective allocation only.

## Backend behavior

- **Docker:** memory and CPU are hard container limits; CPU is a quota, not a
  promise that fewer cores will be visible. When the workspace is a RAM-backed
  tmpfs, its usage counts toward the container RAM limit.
- **Firecracker:** the values are an agent sizing budget, not a hard
  agent-only cgroup. The microVM adds or shares capacity for system and sidecar
  overhead, so total visible capacity may be higher. The writable root,
  including `/workspace`, is a tmpfs capped at 50% of guest RAM; all writes
  consume the same guest RAM shared with the agent, system, and sidecar.
- **Process:** the backend ignores `WorkloadSpec.resources`; the size does not
  change host-process limits, and the prompt stays silent.
- **Unknown or undeclared backend:** resource semantics fail closed, so the
  prompt stays silent. Selecting an unregistered `RUN_ADAPTER` still fails when
  the platform resolves the backend.

## Out of scope

Run sizes do not currently change compute pricing, provide aggregate admission
control or scheduler capacity guarantees, or guarantee host availability.
Operators remain responsible for provisioning enough real capacity for their
configured ceiling.
