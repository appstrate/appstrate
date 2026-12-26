// SPDX-License-Identifier: Apache-2.0

/** How a run's call to one of the platform's own tools is named (`showCall`). */

import { describe, expect, it } from "bun:test";
import { PLATFORM_INTEGRATION_ID, platformToolName } from "@appstrate/core/integration";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import { showCall } from "../src/transcript/tool-presentation.ts";

const t = (key: string, params?: Record<string, string | number>) =>
  key === "tool.name.search" ? "Recherche" : String(params?.defaultValue ?? key);

const titled = (id: string, title: string): ToolPresentation => ({
  call: "remote_tool",
  title,
  subject: { kind: "integration", id, display_name: "Platform" },
});

describe("showCall, a run calling the platform's own tools", () => {
  const search = { toolName: platformToolName("search"), args: { query: "invoices" } };

  it("names a tool the chat has as the chat does, before and after its presentation lands", () => {
    const chat = showCall({ toolName: "search", args: search.args }, t);
    expect(chat.label).toBe("Recherche");
    expect(showCall(search, t)).toEqual(chat);
    expect(
      showCall({ ...search, presentation: titled(PLATFORM_INTEGRATION_ID, "Search") }, t),
    ).toMatchObject({ ...chat, subject: { id: PLATFORM_INTEGRATION_ID } });
  });

  it("names the memory, settings and question tools as the chat does", () => {
    for (const [tool, args, detail] of [
      ["pin", { key: "ville", content: "Lyon" }, "ville"],
      ["recall_memory", { q: "thé" }, "thé"],
      ["propose_settings", { reason: "…" }, undefined],
      ["ask_user", { questions: [] }, undefined],
    ] as const) {
      const shown = showCall({ toolName: platformToolName(tool), args }, t);
      expect(shown.label).toBe(showCall({ toolName: tool, args }, t).label);
      expect(shown.label).not.toContain("Platform");
      expect(shown.idText).toBe(detail);
    }
  });

  it("leaves the platform's other tools, and another integration's, to their own title", () => {
    const log = { toolName: platformToolName("log"), args: {} };
    expect(
      showCall({ ...log, presentation: titled(PLATFORM_INTEGRATION_ID, "Log") }, t).label,
    ).toBe("Platform · Log");
    const other = { toolName: "acme_crm__search", args: search.args };
    expect(showCall({ ...other, presentation: titled("@acme/crm", "Find") }, t).label).toBe(
      "Platform · Find",
    );
  });
});
