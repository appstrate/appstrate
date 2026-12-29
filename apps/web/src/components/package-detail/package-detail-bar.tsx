// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { DetailBar } from "../detail-bar";
import type { DetailTab } from "../detail-tabs";
import { PackageIcon } from "../package-icon";
import { PackageSpaces } from "../package-spaces";
import { usePackageListCrumb } from "../../hooks/use-package-list-crumb";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";

/** What a Studio page says of its package beside its content: its header, then its « Package » card. */
export interface PackageFacts {
  id: string;
  displayName: string;
  /** `undefined` while read, like `spaceIds`. */
  source: string | undefined;
  type: PackageType;
  /** Raw image URL or Iconify id for integrations. */
  icon?: string | null;
  /** An agent's chosen colour. */
  color?: string | null;
  /** The home, which decides who may edit the package, when the reader reaches it (`home_space_id`). */
  homeSpaceId: string | null;
  /** The spaces the reader reaches where the package is active, home first (`space_ids`); `undefined` while read. */
  spaceIds: readonly string[] | undefined;
}

/**
 * A Studio page's header: the package's tile and name at the end of the trail, its actions and tabs.
 * Its id, owner and spaces are its overview's (`PackageCard`); in « Tous les espaces », which the
 * switcher does not tell apart, the tiles of the spaces it is active in follow its name.
 */
export function PackageDetailBar<T extends string>({
  detail,
  tabs,
  actions,
}: {
  detail: PackageFacts;
  tabs?: readonly DetailTab<T>[];
  actions?: ReactNode;
}) {
  const listCrumb = usePackageListCrumb(detail.type, detail.id);
  const spanning = useSpansSpaces();

  return (
    <DetailBar
      icon={
        <PackageIcon
          type={detail.type}
          id={detail.id}
          name={detail.displayName}
          icon={detail.icon}
          color={detail.color}
          size="sm"
        />
      }
      title={detail.displayName}
      trail={[listCrumb]}
      spaces={
        spanning &&
        (detail.spaceIds === undefined ? (
          <Skeleton className="h-4 w-10 shrink-0" />
        ) : (
          <PackageSpaces item={detail} tilesOnly />
        ))
      }
      actions={actions}
      tabs={tabs}
    />
  );
}
