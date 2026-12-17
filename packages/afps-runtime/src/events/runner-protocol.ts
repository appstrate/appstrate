// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Version of the protocol a runner speaks to the platform for one run: the
 * events it posts to the run's sink (CloudEvent envelope and `appstrate.*`
 * payloads), its finalize body, its heartbeat and its run MCP calls.
 *
 * A runner outside the platform (the CLI's `appstrate run`) is built from one
 * release and may meet a platform of another. It sends this version in
 * {@link RUNNER_PROTOCOL_HEADER} on the run's launch and on every sink call;
 * the platform refuses any other value, before creating the run. Raise it with
 * every change to that protocol a platform of the previous version would
 * misread, in the same commit as the change: both sides read this constant.
 *
 * Runs the platform executes itself are bound by the image version contract
 * instead (the platform, `PI_IMAGE` and `SIDECAR_IMAGE` checked at boot); their
 * runner sends the header too, it costs nothing.
 *
 * History: `1` — the first versioned protocol. `2` — a run reports its transcript as
 * `appstrate.transcript.entry` events (one settled entry each); the `appstrate.progress`,
 * `appstrate.error`, `output.emitted` and `file.published` events are gone (#2715).
 */
export const RUNNER_PROTOCOL_VERSION = "2";

/** Request header carrying {@link RUNNER_PROTOCOL_VERSION}. */
export const RUNNER_PROTOCOL_HEADER = "Appstrate-Runner-Protocol";
