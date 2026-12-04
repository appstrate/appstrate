// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import { toast } from "sonner";
import { i18nReady } from "../../i18n";
import { serializeStringListOfLists } from "@appstrate/core/structured-fields";
import { warnApprovedTools } from "../export-approved-tools";

await i18nReady;

describe("warnApprovedTools", () => {
  it("names each tool the header carries, whatever its characters", () => {
    const warning = spyOn(toast, "warning").mockImplementation(() => 1);
    warnApprovedTools(
      serializeStringListOfLists([
        ["@acme/notion", "export,all"],
        ["@acme/crm", "ns:créer"],
      ]),
    );
    expect(warning).toHaveBeenCalledTimes(1);
    const message = String(warning.mock.calls[0]![0]);
    expect(message).toContain("@acme/notion:export,all, @acme/crm:ns:créer");
    expect(message).toContain("approuver");
    warning.mockRestore();
  });

  it("stays silent without the header", () => {
    const warning = spyOn(toast, "warning").mockImplementation(() => 1);
    warnApprovedTools(null);
    warnApprovedTools("");
    expect(warning).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  it("shows the raw header when it does not parse", () => {
    const warning = spyOn(toast, "warning").mockImplementation(() => 1);
    expect(() => warnApprovedTools("not a list")).not.toThrow();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(String(warning.mock.calls[0]![0])).toContain("not a list");
    warning.mockRestore();
  });

  it("ignores inner lists that are not pairs", () => {
    const warning = spyOn(toast, "warning").mockImplementation(() => 1);
    warnApprovedTools('("a" "b" "c"), ("@acme/crm" "x"), ("solo")');
    const message = String(warning.mock.calls[0]![0]);
    expect(message).toContain("@acme/crm:x");
    expect(message).not.toContain("solo");
    expect(message).not.toContain("a:b");
    warning.mockRestore();
    const silent = spyOn(toast, "warning").mockImplementation(() => 1);
    warnApprovedTools('("solo")');
    expect(silent).not.toHaveBeenCalled();
    silent.mockRestore();
  });
});
