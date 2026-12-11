// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a package's sheet opens for the reader: the route's gate grants it (`spaces:read`, the
 * catalogue's floor) AND the organization library lists the package for them — the sheet finds its
 * package there, and the server lists a package only in a space where the reader holds both
 * `spaces:read` and the type's own `:read` (`readPackageLibrary`, `services/package-library.ts`).
 * A runner (`agents:run` alone) reaches an agent in the Studio and has no sheet: its address is the
 * not-found page, so no link names it. Every link to a sheet asks this one verdict.
 */
export function sheetOpens({
  routeGranted,
  library,
  packageId,
}: {
  /** The route gate grants the sheet's address (`useCanReach`). */
  routeGranted: boolean;
  /** The ids the library lists for the reader; `undefined` while it loads or failed. */
  library: ReadonlySet<string> | undefined;
  packageId: string;
}): boolean {
  return routeGranted && !!library?.has(packageId);
}
