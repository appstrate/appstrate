// SPDX-License-Identifier: Apache-2.0

/** What {@link mintSessionId} mints, and the only shape a send may name. */
export const SESSION_ID_PATTERN = /^chs_[0-9a-f]{32}$/;

/**
 * A fresh chat-session id, minted either server-side (the create route, a message
 * sent with none) or client-side (lazy ChatGPT-style creation). One impl so the `chs_` shape
 * can never drift between the call sites. Format: `chs_` + 32 lowercase hex.
 */
export function mintSessionId(): string {
  return `chs_${crypto.randomUUID().replace(/-/g, "")}`;
}
