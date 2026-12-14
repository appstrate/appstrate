// SPDX-License-Identifier: Apache-2.0

/** The package a sheet is of: its address names no type, so the sheet provides it from the library. */

import { createContext, useContext } from "react";
import type { PackageType } from "@appstrate/core/validation";

export interface SheetPackage {
  type: PackageType;
  id: string;
}

export const SheetPackageContext = createContext<SheetPackage | null>(null);

/** The enclosing sheet's package; `null` outside a sheet. */
export function useSheetPackage(): SheetPackage | null {
  return useContext(SheetPackageContext);
}
