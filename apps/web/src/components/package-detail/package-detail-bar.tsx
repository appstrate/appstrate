// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { DetailBar } from "../detail-bar";
import type { DetailTab } from "../detail-tabs";
import { PackageIcon } from "../package-icon";
import { PackageOriginMeta } from "../package-origin-meta";
import { PackageSpaces } from "../package-spaces";
import { SkeletonLine } from "../skeleton-line";
import { usePackageListCrumb } from "../../hooks/use-package-list-crumb";

export interface PackageDetailBarDetail {
  id: string;
  displayName: string;
  source: string;
  type: PackageType;
  /** Raw image URL or Iconify id for integrations. */
  icon?: string | null;
  /** An agent's chosen colour. */
  color?: string | null;
  /**
   * Who the package belongs to (`packageOwner`): its home space decides who may edit it. Absent
   * for the org catalog and for a home the reader cannot enter.
   */
  homeOwner?: string | null;
  /** The home, when the reader reaches it (`home_space_id`). */
  homeSpaceId: string | null;
  /** The spaces the reader reaches where the package is active, home first (`space_ids`); `undefined` while read. */
  spaceIds: readonly string[] | undefined;
}

/**
 * A Studio page's header: title, its availability pill, trail, the spaces the package is active in
 * and its id, actions and tabs, in the shell header. Its description is in its overview tab; its
 * versions are its sheet's (spec §6.1).
 */
export function PackageDetailBar<T extends string>({
  detail,
  status,
  tabs,
  actions,
}: {
  detail: PackageDetailBarDetail;
  /** A pill after the title: the package's availability in the working space (`AvailabilityBadge`). */
  status?: ReactNode;
  tabs: readonly DetailTab<T>[];
  actions?: ReactNode;
}) {
  const listCrumb = usePackageListCrumb(detail.type, detail.id);

  return (
    <DetailBar
      icon={
        <PackageIcon
          type={detail.type}
          id={detail.id}
          name={detail.displayName}
          icon={detail.icon}
          color={detail.color}
        />
      }
      title={detail.displayName}
      badge={status}
      trail={[listCrumb]}
      packageId={detail.id}
      spaces={
        detail.spaceIds === undefined ? (
          <SkeletonLine className="w-24 text-xs leading-5" />
        ) : detail.spaceIds.length > 0 ? (
          <PackageSpaces item={detail} />
        ) : undefined
      }
      meta={<PackageOriginMeta source={detail.source} homeOwner={detail.homeOwner} />}
      actions={actions}
      tabs={tabs}
    />
  );
}
