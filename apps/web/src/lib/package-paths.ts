// SPDX-License-Identifier: Apache-2.0

/** Split `@scope/name` into the client's path params; the scope keeps its `@` (`:scope{@[^/]+}`). */
export function splitPackageRef(packageId: string): { scope: string; name: string } {
  const slash = packageId.indexOf("/");
  return { scope: packageId.slice(0, slash), name: packageId.slice(slash + 1) };
}
