// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/** Where a loop reports its run events: any sink (CloudEvents, console, an in-memory recorder). */
export type RuntimeEventEmitter = (event: { type: string; [k: string]: unknown }) => void;
