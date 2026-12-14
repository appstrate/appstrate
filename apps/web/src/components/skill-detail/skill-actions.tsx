// SPDX-License-Identifier: Apache-2.0

import { PackageActionsMenu } from "../package-detail/package-actions-menu";
import { useSkillActions } from "./use-skill-actions";

/** The skill Studio page's Actions menu (`useSkillActions`). */
export function SkillActions({ packageId }: { packageId: string }) {
  return <PackageActionsMenu sections={useSkillActions(packageId)} />;
}
