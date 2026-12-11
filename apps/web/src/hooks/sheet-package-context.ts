// SPDX-License-Identifier: Apache-2.0

/**
 * The package a package sheet is of. Its address names no type (`/o/<org>/packages/@scope/name`):
 * the sheet learns it from the organization library and provides it (`SheetPackageProvider`), for
 * what reads the page's package (`usePageSpace`).
 */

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
