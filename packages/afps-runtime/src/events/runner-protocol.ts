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
 * A run the platform hosts never sends it: its loop hands its events to the
 * ingestion in-process.
 *
 * Version `3`: a run reports its transcript as `appstrate.transcript.entry` events, one settled
 * entry each, and its usage as `appstrate.metric`. An assistant entry names what its provider needs
 * to read it back (a text's `signature`, its `effort`) and its `time_to_first_token_ms`: a platform
 * of version `2` rejects every entry that carries one.
 */
export const RUNNER_PROTOCOL_VERSION = "3";

/** Request header carrying {@link RUNNER_PROTOCOL_VERSION}. */
export const RUNNER_PROTOCOL_HEADER = "Appstrate-Runner-Protocol";
