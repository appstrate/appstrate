// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the caller may not create a connection: the space's block binds whoever does not
 * configure integrations in that space, the organization's whoever does not configure them at
 * the organization's level. The server's rule.
 */
export function connectionCreationBlocked(rule: {
  spaceBlocks: boolean;
  orgBlocks: boolean;
  configuresSpace: boolean;
  configuresOrg: boolean;
}): boolean {
  return (rule.spaceBlocks && !rule.configuresSpace) || (rule.orgBlocks && !rule.configuresOrg);
}
