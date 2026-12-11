// SPDX-License-Identifier: Apache-2.0

/** A schedule list spanning spaces: each row names its space, and a row of another space opens in it. */

import { describe, expect, it } from "bun:test";
import type { EnrichedSchedule } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { renderInSpace } from "../../test/space-context.ts";
import { QueryClient } from "@tanstack/react-query";
import { SchedulesTable } from "../schedules-table.tsx";
import { useScheduleColumns } from "../schedule-columns.tsx";
import type { DataColumn } from "../data-table.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const schedule = (id: string, spaceId: string) =>
  ({ id, spaceId, name: `Planif ${id}` }) as EnrichedSchedule;
const nameOnly: DataColumn<EnrichedSchedule>[] = [
  { id: "name", header: "Nom", width: 120, cell: (s) => s.name },
];

describe("the schedules table", () => {
  it("links a schedule of another space in that space, one of the current space as before", () => {
    const html = renderInSpace(
      <SchedulesTable
        schedules={[schedule("sch_1", "spc_1"), schedule("sch_2", "spc_2")]}
        columns={nameOnly}
      />,
      { queryClient: new QueryClient(), overview: false, spaceId: "spc_1", rest: "schedules" },
    );
    expect(html).toContain('href="/o/acme/s/spc_1/schedules/sch_1"');
    expect(html).toContain('href="/o/acme/s/spc_2/schedules/sch_2"');
  });

  it("has an « Espace » column only when the list spans spaces", () => {
    const ids = (spanning: boolean) => {
      let columns: DataColumn<EnrichedSchedule>[] = [];
      function Probe() {
        columns = useScheduleColumns({ spanning });
        return null;
      }
      render(<Probe />);
      return columns.map((column) => column.id);
    };
    expect(ids(true)).toContain("space");
    expect(ids(false)).not.toContain("space");
  });
});
