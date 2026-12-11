// SPDX-License-Identifier: Apache-2.0

/**
 * The package a package sheet is of. Its address names no type (`/o/<org>/packages/@scope/name`):
 * the sheet learns it from the organization library and provides it here, for what reads the
 * page's package (`usePageSpace`).
 */

import { createContext, useContext, type ReactNode } from "react";
import type { PackageType } from "@appstrate/core/validation";

interface SheetPackage {
  type: PackageType;
  id: string;
}

const SheetPackageContext = createContext<SheetPackage | null>(null);

export function SheetPackageProvider({
  value,
  children,
}: {
  value: SheetPackage;
  children: ReactNode;
}) {
  return <SheetPackageContext.Provider value={value}>{children}</SheetPackageContext.Provider>;
}

/** The enclosing sheet's package; `null` outside a sheet. */
export function useSheetPackage(): SheetPackage | null {
  return useContext(SheetPackageContext);
}
