// SPDX-License-Identifier: Apache-2.0

/** `SANDBOX_EGRESS`: `open` reaches the Internet through the runner's proxy, `closed` none. Import-free. */
export const SANDBOX_EGRESS_MODES = ["open", "closed"] as const;
export type SandboxEgress = (typeof SANDBOX_EGRESS_MODES)[number];
