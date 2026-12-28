// SPDX-License-Identifier: Apache-2.0

/** What a call of a run keeps in view under its activity's line: read there, with nothing to act on. */

import { CreatedPackageLine, MemoryLine, SkillReadLine } from "@appstrate/ui/transcript/call-cards";
import {
  callPhase,
  callSpaceOf,
  keptByCall,
  type CreatedPackage,
} from "@appstrate/ui/transcript/call-outcome";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { useReachablePackageLink } from "../../hooks/use-sheet-opens";

function CreatedPackageCard({
  created: { type, packageId },
  spaceId,
}: {
  created: CreatedPackage;
  spaceId: string;
}) {
  const href = useReachablePackageLink()(type, packageId, spaceId);
  return href ? <CreatedPackageLine packageId={packageId} href={href} /> : null;
}

/** `spaceId`: the run's own, where a call acts unless it says otherwise. */
export function CallCard({ item, spaceId }: { item: ToolCallItem; spaceId: string }) {
  const kept = keptByCall(item);
  switch (kept?.kind) {
    case "package":
      return <CreatedPackageCard created={kept} spaceId={callSpaceOf(item) ?? spaceId} />;
    case "skill":
      return <SkillReadLine name={kept.name} phase={callPhase(item)} />;
    case "memory":
      return <MemoryLine memory={kept} />;
    default:
      return null;
  }
}
