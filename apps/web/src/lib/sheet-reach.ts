// SPDX-License-Identifier: Apache-2.0

/**
 * The route's gate AND the library listing the package (only where the reader holds the type's
 * `:read`): a runner gets no link to a sheet that is not-found for them.
 */
export function sheetOpens({
  routeGranted,
  library,
  packageId,
}: {
  routeGranted: boolean;
  /** The ids the library lists for the reader; `undefined` while it loads or failed. */
  library: ReadonlySet<string> | undefined;
  packageId: string;
}): boolean {
  return routeGranted && !!library?.has(packageId);
}
