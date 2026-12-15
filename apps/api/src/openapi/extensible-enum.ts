// SPDX-License-Identifier: Apache-2.0

/**
 * A response value set meant to grow — a warning, diagnostic or verdict code. `x-extensible-enum`
 * (the Zalando keyword oasdiff reads) lists the values known today; a client accepts any other
 * string. Listing a new value is then an addition, not a contract break; removing one is a break.
 * Never for a request enum, a discriminator, or a lifecycle state such as a run's `status`.
 */
export function extensibleEnum(
  values: readonly string[],
  options: { nullable?: boolean; description?: string } = {},
) {
  return {
    type: options.nullable ? (["string", "null"] as const) : ("string" as const),
    "x-extensible-enum": [...values],
    ...(options.description === undefined ? {} : { description: options.description }),
  };
}
