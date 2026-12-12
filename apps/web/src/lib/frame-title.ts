// SPDX-License-Identifier: Apache-2.0

/**
 * Which locale key titles the tab in the frames drawn as pages (Organization, Account, space
 * settings). The title is the label of the rail or sidebar entry the address lies under, the same words the
 * rail shows; `documentTitle` then gives it its « <label> · Appstrate » form.
 */
import { isCatalogueKind } from "./catalogue-link";
import { CATALOGUE_KIND_TITLE_KEY } from "./settings-surface";
import { isUnder } from "./route-access";

/** The entry of a rail, as far as its title goes. */
export interface TitledRailItem {
  to: string;
  labelKey: string;
  tabs?: readonly { to: string }[];
}

/**
 * The Organization frame's title key for what follows `/o/<org>/`: a catalogue kind's title, else
 * the active rail entry's. A package sheet (`packages/…`) sets its own title, so none is given.
 */
export function organizationTitleKey(
  rest: string,
  activeItemLabelKey: string | undefined,
): string | undefined {
  if (isUnder(rest, "packages")) return undefined;
  if (isUnder(rest, "catalogue")) {
    const kind = rest.split("/")[1];
    return kind && isCatalogueKind(kind) ? CATALOGUE_KIND_TITLE_KEY[kind] : undefined;
  }
  return activeItemLabelKey;
}

/**
 * The space settings' entry whose page is `pathname` itself or one of its tabs. A page under an
 * entry (a webhook) names itself through its own trail, so it is not a section page.
 */
export function spaceSettingsSectionKey(
  item: TitledRailItem | undefined,
  pathname: string,
): string | undefined {
  if (!item) return undefined;
  const onSection =
    pathname === item.to || (item.tabs?.some((tab) => tab.to === pathname) ?? false);
  return onSection ? item.labelKey : undefined;
}
