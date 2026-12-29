// SPDX-License-Identifier: Apache-2.0

import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { Caller } from "../hooks/use-caller";
import { CellPlaceholder, CellText } from "./table-cells";

const LINE = "flex min-w-0 flex-1 items-center gap-2";

/** What made a call (`useCaller`), on one line: a table's cell, or a fact, whose name wraps. */
export function CallerIdentity({
  caller: { name, icon },
  strong,
  wrap = false,
}: {
  caller: Caller;
  /** The caller names the row. */
  strong?: boolean;
  wrap?: boolean;
}) {
  return (
    <span className={LINE}>
      {icon}
      {wrap ? (
        <span className="min-w-0">{name}</span>
      ) : (
        <CellText strong={strong} title={name}>
          {name}
        </CellText>
      )}
    </span>
  );
}

/** {@link CallerIdentity} while its rows load. */
export function CallerPlaceholder() {
  return (
    <div className={LINE}>
      <Skeleton className="size-4 shrink-0 rounded-sm" />
      <CellPlaceholder />
    </div>
  );
}
