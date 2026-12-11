// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Strict standard base64 decoder (RFC 4648 §4), for an `api_call` body's `fromBytes`. Refuses
 * URL-safe (`-_`), MIME-folded (whitespace/newlines), unpadded and any non-canonical encoding.
 * Returns `"invalid"` instead of throwing so a tool handler can surface a tool-level error.
 */
export function decodeStrictBase64(s: string): Uint8Array | "invalid" {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return "invalid";
  // A canonical encoding is padded to a multiple of 4 chars: any other length is truncated or
  // unpadded, and a lenient decoder would decode a different byte count.
  if (s.length % 4 !== 0) return "invalid";
  try {
    const binary = atob(s);
    // `atob` tolerates non-canonical trailing bits (e.g. "AB==", whose discarded bits are
    // non-zero): only an encoding that round-trips to the exact input is accepted.
    if (btoa(binary) !== s) return "invalid";
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return "invalid";
  }
}
