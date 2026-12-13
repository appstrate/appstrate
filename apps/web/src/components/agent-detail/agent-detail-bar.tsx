// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { DetailBar } from "../detail-bar";
import type { DetailTab } from "../detail-tabs";
import { PackageIcon } from "../package-icon";
import { PackageOriginMeta } from "../package-origin-meta";
import { PackageSpaces } from "../package-spaces";
import { usePackageListCrumb } from "../../hooks/use-package-list-crumb";

interface AgentDetailBarDetail {
  id: string;
  source: string;
  /** The home, when the reader reaches it (`home_space_id`). */
  homeSpaceId: string | null;
  /** Who the agent belongs to (`packageOwner`). */
  homeOwner?: string | null;
  /** The spaces the reader reaches where the agent is active, home first (`space_ids`). */
  spaceIds: readonly string[];
  icon?: string | null;
  color?: string | null;
}

/**
 * The agent page's title, its availability pill, actions and tabs, in the shell header. Its
 * versions are its sheet's (spec §6.1): no version pill here, as on the integration page.
 * Its meta line opens with the spaces the agent is active in, as its index row names them, then
 * says where it comes from; its description is the catalogue sheet's.
 */
export function AgentDetailBar<T extends string>({
  title,
  detail,
  status,
  tabs,
  actions,
}: {
  title: string;
  detail: AgentDetailBarDetail;
  /** A pill after the title: the agent's availability in the working space (`AvailabilityBadge`). */
  status?: ReactNode;
  tabs: readonly DetailTab<T>[];
  actions: ReactNode;
}) {
  const listCrumb = usePackageListCrumb("agent");

  return (
    <DetailBar
      icon={
        <PackageIcon
          type="agent"
          id={detail.id}
          name={title}
          icon={detail.icon}
          color={detail.color}
        />
      }
      title={title}
      badge={status}
      trail={[listCrumb]}
      packageId={detail.id}
      spaces={detail.spaceIds.length > 0 ? <PackageSpaces item={detail} /> : undefined}
      meta={<PackageOriginMeta source={detail.source} homeOwner={detail.homeOwner} />}
      actions={actions}
      tabs={tabs}
    />
  );
}
