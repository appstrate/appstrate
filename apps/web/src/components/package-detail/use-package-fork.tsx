// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { packagePermission } from "@appstrate/core/permissions";
import { toSlug } from "@appstrate/core/naming";
import { useSpacesFor } from "../../hooks/use-space-action";
import { useSpacesOf } from "../../hooks/use-spaces";
import { splitPackageRef } from "../../lib/package-paths";
import { ForkPackageModal } from "../fork-package-modal";
import { spacesDeed } from "../space-deed";
import type { StepChoiceSpace } from "../space-step-dialog";

/**
 * « Dupliquer » a package: a NEW package in a space where the reader writes the type. In « Tous les
 * espaces » the name dialog asks the space itself (`ForkPackageModal`). `deed` is the entry or
 * button to draw (offered or not), `modal` the name dialog it opens, to render beside it.
 * `assistant`: the package is the reader's own, whose id is no name to propose; its space takes the
 * copy where the working one cannot.
 */
export function usePackageFork(
  packageId: string,
  type: PackageType,
  assistant?: { name: string; spaceId: string } | null,
) {
  const [spaces, setSpaces] = useState<readonly StepChoiceSpace[] | null>(null);
  const writers = useSpacesFor({ permission: packagePermission(type, "write") });
  const own = useSpacesOf(assistant ? [assistant.spaceId] : []);
  const deed = spacesDeed(writers.offered ? writers.targets : own, setSpaces);
  const modal = spaces ? (
    <ForkPackageModal
      spaces={spaces}
      onClose={() => setSpaces(null)}
      packageId={packageId}
      defaultName={assistant ? toSlug(assistant.name) : splitPackageRef(packageId).name}
      type={type}
    />
  ) : null;
  return { deed, modal };
}
