// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarProvider,
} from "../src/components/sidebar.tsx";

describe("SidebarMenuButton", () => {
  it("keeps 44 px rows until a wide screen has a fine pointer", () => {
    const html = renderToStaticMarkup(
      <SidebarProvider>
        <SidebarMenuButton>Catalogue</SidebarMenuButton>
      </SidebarProvider>,
    );
    const button = html.match(/<button[^>]*data-sidebar="menu-button"[^>]*>/)?.[0] ?? "";
    expect(button).toContain("h-11");
    expect(button).toContain("desktop-pointer:h-8");
  });
});

describe("SidebarMenuAction", () => {
  it("is a 24 px target centred on the 32 px row under a mouse, 44 px around it on touch", () => {
    const html = renderToStaticMarkup(<SidebarMenuAction aria-label="Actions" />);
    const action = html.match(/<button[^>]*>/)?.[0] ?? "";
    expect(action).toContain("desktop-pointer:w-6");
    expect(action).toContain("desktop-pointer:peer-data-[size=default]/menu-button:top-1 ");
    expect(action).toContain("after:-inset-3");
    expect(action).toContain("desktop-pointer:after:hidden");
  });
});
