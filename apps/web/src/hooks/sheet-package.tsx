// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { SheetPackageContext, type SheetPackage } from "./sheet-package-context";

/** Provides the sheet's package (`sheet-package-context.ts`). */
export function SheetPackageProvider({
  value,
  children,
}: {
  value: SheetPackage;
  children: ReactNode;
}) {
  return <SheetPackageContext.Provider value={value}>{children}</SheetPackageContext.Provider>;
}
