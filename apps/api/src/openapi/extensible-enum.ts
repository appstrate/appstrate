// SPDX-License-Identifier: Apache-2.0

/**
 * A response value set meant to grow (a warning, diagnostic or verdict code): `x-extensible-enum`,
 * the keyword oasdiff reads, lists today's values, so a new one is an addition, not a break. Never
 * for a request enum, a discriminator, or a lifecycle state such as a run's `status`.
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
