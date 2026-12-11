// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import type { PackageType } from "@appstrate/core/validation";
import { catalogueSpaces } from "../lib/catalogue-space";
import { useSpaces } from "./use-spaces";

/**
 * The spaces the catalogue's bulk activation may install a package of `type` into, and the
 * reader's pick among them, in memory and per kind: none until they choose (`catalogueBulkTarget`),
 * and again once the selection empties (`catalogueBulkPick`).
 */
export function useCatalogueSpace(type: PackageType) {
  const { data: listed } = useSpaces();
  const [picked, setPicked] = useState<{ type: PackageType; spaceId: string } | null>(null);
  return {
    spaces: catalogueSpaces(listed, type),
    picked: picked?.type === type ? picked.spaceId : null,
    pick: (id: string | null) => setPicked(id ? { type, spaceId: id } : null),
  };
}
