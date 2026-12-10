// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { packagePermission } from "@appstrate/core/permissions";
import { useSpacesFor } from "../../hooks/use-space-action";
import { splitPackageRef } from "../../lib/package-paths";
import { ForkPackageModal } from "../fork-package-modal";
import { usePageSpaceDeed } from "../space-deed";

/**
 * « Dupliquer » a package: a NEW package in a space where the reader writes the type, the page's in
 * « Tous les espaces ». `deed` is the entry or button to draw (offered or not), `modal` the name
 * dialog it opens, to render beside it.
 */
export function usePackageFork(packageId: string, type: PackageType) {
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const write = packagePermission(type, "write");
  const writers = useSpacesFor({ permission: write });
  const deed = usePageSpaceDeed(writers.targets, setSpaceId, [write]);
  const modal = spaceId ? (
    <ForkPackageModal
      spaceId={spaceId}
      onClose={() => setSpaceId(null)}
      packageId={packageId}
      defaultName={splitPackageRef(packageId).name}
      type={type}
    />
  ) : null;
  return { deed, modal };
}
