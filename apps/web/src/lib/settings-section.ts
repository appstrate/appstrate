// SPDX-License-Identifier: Apache-2.0

export interface TitledRailItem {
  to: string;
  labelKey: string;
  tabs?: readonly { to: string }[];
}

/** For the header's trail; a page under an entry (a webhook) names itself through its own trail. */
export function settingsSectionKey(
  item: TitledRailItem | undefined,
  pathname: string,
): string | undefined {
  if (!item) return undefined;
  const onSection =
    pathname === item.to || (item.tabs?.some((tab) => tab.to === pathname) ?? false);
  return onSection ? item.labelKey : undefined;
}
