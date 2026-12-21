// SPDX-License-Identifier: Apache-2.0

/**
 * The strong entity-tag of a versioned representation (RFC 9110 §8.8.3): the
 * platform stamps a package draft's `lock_version` as `"<n>"`, and compares what a client
 * sends back in `If-Match` with the tag of the current version.
 */

/** The strong `ETag` of `version`. */
export function versionEtag(version: number): string {
  return `"${version}"`;
}
