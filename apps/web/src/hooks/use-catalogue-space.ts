// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { catalogueSpaces } from "../lib/catalogue-space";
import { useSpaces } from "./use-spaces";

/** The spaces the catalogue's bulk activation may use for `type`, and the reader's pick, per kind. */
export function useCatalogueSpace(type: PackageType) {
  const { data: listed } = useSpaces();
  const [picked, setPicked] = useState<{ type: PackageType; spaceId: string } | null>(null);
  return {
    spaces: catalogueSpaces(listed, type),
    picked: picked?.type === type ? picked.spaceId : null,
    pick: (id: string | null) => setPicked(id ? { type, spaceId: id } : null),
  };
}
