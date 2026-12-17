// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { Users } from "lucide-react";
import { RailLink } from "../rail-link.tsx";
import { render } from "../../../test/render.tsx";

const item = { to: "/o/acme/settings/members", icon: Users };

describe("RailLink", () => {
  it("links to its page under its label", () => {
    const html = render(<RailLink item={item} label="Membres" active />);
    expect(html).toContain('href="/o/acme/settings/members"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain(">Membres<");
  });

  it("is a compact rail row by default", () => {
    const html = render(<RailLink item={item} label="Membres" active={false} />);
    expect(html).not.toContain("min-h-11");
    expect(html).not.toContain("lucide-chevron-right");
  });

  it("is a 44 px row whose decorative chevron says it opens a page, in a list that is a page", () => {
    const html = render(<RailLink item={item} label="Membres" active={false} asList />);
    expect(html).toContain("min-h-11");
    expect(html).toMatch(/<svg[^>]*lucide-chevron-right[^>]*aria-hidden="true"/);
  });

  it("keeps a count in place of the chevron", () => {
    const html = render(<RailLink item={item} label="Membres" active={false} count={3} asList />);
    expect(html).toContain(">3<");
    expect(html).not.toContain("lucide-chevron-right");
  });
});
