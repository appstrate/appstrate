// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { Users } from "lucide-react";
import { RailLink } from "../rail-link.tsx";
import { render } from "../../../test/render.tsx";

const item = { to: "/org-settings/members", icon: Users };

describe("RailLink", () => {
  it("is a compact rail row by default", () => {
    const html = render(<RailLink item={item} label="Membres" active={false} />);
    expect(html).not.toContain("min-h-11");
    expect(html).not.toContain("lucide-chevron-right");
  });

  it("is a touch-sized row with a chevron in a list that is a page", () => {
    const html = render(<RailLink item={item} label="Membres" active={false} asList />);
    expect(html).toContain("min-h-11");
    expect(html).toContain("lucide-chevron-right");
  });

  it("keeps a count in place of the chevron", () => {
    const html = render(<RailLink item={item} label="Membres" active={false} count={3} asList />);
    expect(html).toContain(">3<");
    expect(html).not.toContain("lucide-chevron-right");
  });
});
