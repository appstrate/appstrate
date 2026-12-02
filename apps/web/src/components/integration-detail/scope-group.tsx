// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";

/** One titled group of the connect scope checklist. */
export function ScopeGroup({
  legend,
  children,
  ...props
}: {
  legend: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" {...props}>
      <legend className="mb-2 text-xs font-medium">{legend}</legend>
      {children}
    </fieldset>
  );
}
