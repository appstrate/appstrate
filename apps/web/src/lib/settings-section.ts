// SPDX-License-Identifier: Apache-2.0

/**
 * Which settings entry a page is the section page of, for the header's trail: the label of the
 * rail or sidebar entry the address is (or is a tab of), the same words the rail shows. The shared
 * header then titles the browser tab from the trail (« <label> · Appstrate »).
 */

/** The entry of a rail, as far as its title goes. */
export interface TitledRailItem {
  to: string;
  labelKey: string;
  tabs?: readonly { to: string }[];
}

/**
 * The entry whose page is `pathname` itself or one of its tabs. A page under an entry (a webhook)
 * names itself through its own trail, so it is not a section page.
 */
export function settingsSectionKey(
  item: TitledRailItem | undefined,
  pathname: string,
): string | undefined {
  if (!item) return undefined;
  const onSection =
    pathname === item.to || (item.tabs?.some((tab) => tab.to === pathname) ?? false);
  return onSection ? item.labelKey : undefined;
}
