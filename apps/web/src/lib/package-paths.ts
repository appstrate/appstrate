// SPDX-License-Identifier: Apache-2.0

/**
 * Split `@scope/name` into the client's path params; the scope keeps its `@` (matches the API's
 * `:scope{@[^/]+}` routes). A package's page address is `studioPath(scope, packageRest(type, id))`
 * (`lib/addresses.ts`), the one grammar of the Studio's links.
 */
export function splitPackageRef(packageId: string): { scope: string; name: string } {
  const slash = packageId.indexOf("/");
  return { scope: packageId.slice(0, slash), name: packageId.slice(slash + 1) };
}
