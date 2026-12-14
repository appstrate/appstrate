// SPDX-License-Identifier: Apache-2.0

import { PackageActionsMenu } from "../package-detail/package-actions-menu";
import { useSkillActions } from "./use-skill-actions";

/** The skill Studio page's Actions menu (`useSkillActions`) and the dialog « Activer » may open. */
export function SkillActions({ packageId }: { packageId: string }) {
  const { sections, dialogs } = useSkillActions(packageId);
  return <PackageActionsMenu sections={sections} dialogs={dialogs} />;
}
