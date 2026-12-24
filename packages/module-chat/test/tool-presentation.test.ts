// SPDX-License-Identifier: Apache-2.0

/**
 * `src/ui/tool-presentation.ts` (how a call is named, in the thread and the context panel),
 * and what the panel counts as a lookup (`conversation-tools.ts`, `isPanelLookup`).
 */

import { describe, it, expect } from "bun:test";
import {
  BookOpenIcon,
  EyeIcon,
  FileTextIcon,
  PlayIcon,
  PlugIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import { showCall, subjectIconSrc } from "@appstrate/ui/transcript/tool-presentation";
import { isPanelLookup } from "../src/ui/conversation-tools.ts";

/** The FR bundle's verbs and tags; a key it lacks shows its default value, else the key. */
const FR: Record<string, string> = {
  "tool.verb.GET": "Lecture",
  "tool.verb.POST": "Action",
  "tool.verb.PUT": "Mise à jour",
  "tool.verb.PATCH": "Modification",
  "tool.verb.DELETE": "Suppression",
  "tool.tag.Agents": "Agents",
  "tool.tag.Integrations": "Intégrations",
  "tool.name.invoke_operation": "Opération",
  "tool.name.get_me": "Identité",
  "tool.name.call_integration_tool": "Outil d’intégration",
  "tool.name.read_resource": "Lecture de ressource",
};
const t = (key: string, params?: Record<string, string | number>) =>
  key === "tool.requests"
    ? `${params?.count} requêtes`
    : (FR[key] ?? String(params?.defaultValue ?? key));

const GMAIL = {
  kind: "integration",
  id: "@appstrate/gmail",
  display_name: "Gmail",
  icons: [{ src: "https://example.test/gmail.svg" }],
} satisfies Extract<ToolPresentation, { call: "proxied_request" }>["subject"];

/** A proxied request's presentation, as the platform stamps it (`integration-tools.ts`). */
const apiCall = (method?: string, requests?: number): ToolPresentation => ({
  call: "proxied_request",
  ...(method ? { method } : {}),
  ...(requests ? { requests } : {}),
  subject: GMAIL,
});

const integrationCall = (args: Record<string, unknown>, presentation: ToolPresentation) =>
  showCall(
    {
      toolName: "call_integration_tool",
      args: { tool: "appstrate_gmail__api_call", arguments: args },
      presentation,
    },
    t,
  );

describe("showCall — an operation", () => {
  it("names it « domain · verb », identified by its id", () => {
    const shown = showCall(
      {
        toolName: "invoke_operation",
        args: { operation_id: "deleteAgent" },
        presentation: { call: "operation", method: "DELETE", tag: "Agents" },
      },
      t,
    );
    expect(shown).toMatchObject({ label: "Agents · Suppression", idText: "deleteAgent" });
    expect(shown.Icon).toBe(Trash2Icon);
  });

  it("gives POST a neutral verb, whatever the operation does", () => {
    for (const operation_id of ["createAgent", "cancelRun", "testWebhook", "restoreVersion"]) {
      const shown = showCall(
        {
          toolName: "invoke_operation",
          args: { operation_id },
          presentation: { call: "operation", method: "POST", tag: "Agents" },
        },
        t,
      );
      expect(shown.label).toBe("Agents · Action");
      expect(shown.Icon).toBe(ZapIcon);
    }
  });

  it("tells a PUT from a PATCH", () => {
    const label = (method: string) =>
      showCall(
        {
          toolName: "invoke_operation",
          args: {},
          presentation: { call: "operation", method, tag: "Agents" },
        },
        t,
      ).label;
    expect(label("PUT")).toBe("Agents · Mise à jour");
    expect(label("PATCH")).toBe("Agents · Modification");
  });

  it("is identified by the subject it acted on, an integration without name or logo included", () => {
    const shown = showCall(
      {
        toolName: "invoke_operation",
        args: { operation_id: "getIntegration" },
        presentation: {
          call: "operation",
          method: "GET",
          tag: "Integrations",
          subject: { kind: "integration", id: "@acme/crm" },
        },
      },
      t,
    );
    expect(shown).toMatchObject({ label: "Intégrations · Lecture", idText: "@acme/crm" });
    expect(shown.Icon).toBe(EyeIcon);
  });

  it("keeps an untranslated tag as the source names it", () => {
    const shown = showCall(
      {
        toolName: "invoke_operation",
        args: {},
        presentation: { call: "operation", method: "GET", tag: "Brand New" },
      },
      t,
    );
    expect(shown.label).toBe("Brand New · Lecture");
  });
});

describe("showCall — a call that reached an integration", () => {
  it("names a proxied request by its integration and its method's verb", () => {
    expect(integrationCall({ method: "GET" }, apiCall("GET"))).toMatchObject({
      label: "Gmail · Lecture",
      subject: GMAIL,
    });
    expect(integrationCall({ method: "DELETE" }, apiCall("DELETE")).label).toBe(
      "Gmail · Suppression",
    );
    expect(integrationCall({ method: "POST" }, apiCall("POST")).label).toBe("Gmail · Action");
  });

  it("is identified by the path of the one request it sends, without origin or query", () => {
    const one = (target: string) =>
      integrationCall({ requests: [{ method: "GET", target }] }, apiCall("GET", 1)).idText;
    expect(one("https://gmail.googleapis.com/gmail/v1/users/me/messages?q=is:unread")).toBe(
      "/gmail/v1/users/me/messages",
    );
    expect(one("/users/me/labels?maxResults=5#top")).toBe("/users/me/labels");
    expect(integrationCall({ requests: [{}] }, apiCall("GET", 1)).idText).toBeUndefined();
  });

  it("names a batch by the number of requests the server counted", () => {
    const shown = integrationCall({ requests: [{}, {}, {}] }, apiCall(undefined, 3));
    expect(shown.label).toBe("Gmail · 3 requêtes");
    expect(shown.idText).toBeUndefined();
  });

  it("never shows the server's English text for a proxied request", () => {
    for (const shown of [
      integrationCall({ method: "GET" }, apiCall("GET")),
      integrationCall({ requests: [{}] }, apiCall(undefined, 1)),
      // Neither a method nor readable requests: the tool's own label, never the server's text.
      integrationCall({}, apiCall()),
      integrationCall({ requests: "garbled" }, apiCall()),
      showCall({ toolName: "call_integration_tool", args: {}, presentation: apiCall() }, t),
    ]) {
      expect(shown.label).not.toContain("API call");
    }
    expect(integrationCall({}, apiCall()).label).toBe("Gmail · Outil d’intégration");
  });

  it("names a remote tool by its integration and its server's title", () => {
    const shown = showCall(
      {
        toolName: "call_integration_tool",
        // A remote tool's own `requests` argument is not a batch.
        args: { tool: "acme_github__search_issues", arguments: { requests: [1, 2] } },
        presentation: {
          call: "remote_tool",
          title: "Search issues",
          subject: { kind: "integration", id: "@acme/github", display_name: "GitHub" },
        },
      },
      t,
    );
    expect(shown.label).toBe("GitHub · Search issues");
    expect(shown.idText).toBeUndefined();
  });

  it("keeps a remote tool's title whatever its name starts with", () => {
    const shown = showCall(
      {
        toolName: "call_integration_tool",
        args: { tool: "acme_github__api_search", arguments: {} },
        presentation: {
          call: "remote_tool",
          title: "Search code",
          subject: { kind: "integration", id: "@acme/github", display_name: "GitHub" },
        },
      },
      t,
    );
    expect(shown.label).toBe("GitHub · Search code");
  });
});

describe("showCall — a sandbox call", () => {
  const sandboxCall = (tool: string, args: unknown, id = "@appstrate/sandbox") =>
    showCall(
      {
        toolName: `appstrate_sandbox__${tool}`,
        args,
        presentation: {
          call: "remote_tool",
          title: tool,
          subject: { kind: "integration", id, display_name: "Sandbox" },
        },
      },
      t,
    );

  it("reads as the command's description, the command beside it", () => {
    expect(
      sandboxCall("bash", { command: "bun install", description: " Installe les\n dépendances " }),
    ).toMatchObject({ label: "Installe les dépendances", idText: "bun install" });
  });

  it("names the tool when the command has no description", () => {
    for (const description of [undefined, "", "  ", 3]) {
      expect(sandboxCall("bash", { command: "ls -la", description })).toMatchObject({
        label: "Sandbox · bash",
        idText: "ls -la",
      });
    }
  });

  it("never shows a description without its command", () => {
    const shown = sandboxCall("bash", { description: "Installe les dépendances" });
    expect(shown.label).toBe("Sandbox · bash");
    expect(shown.idText).toBeUndefined();
  });

  it("shows a command's first line, telling when more follow", () => {
    expect(sandboxCall("bash", { command: "\ncat > a.txt <<EOF\nhello\nEOF\n" }).idText).toBe(
      "cat > a.txt <<EOF …",
    );
    expect(sandboxCall("bash", { command: "pwd\n" }).idText).toBe("pwd");
  });

  it("identifies a file tool by its pattern, else its path", () => {
    expect(sandboxCall("read", { path: "src/a.ts" })).toMatchObject({
      label: "Sandbox · read",
      idText: "src/a.ts",
    });
    expect(sandboxCall("grep", { pattern: "TODO", path: "src" }).idText).toBe("TODO");
    expect(sandboxCall("ls", {}).idText).toBeUndefined();
  });

  it("reads no argument of another integration's tool", () => {
    const shown = sandboxCall("bash", { command: "ls", description: "Rien" }, "@acme/shell");
    expect(shown.label).toBe("Sandbox · bash");
    expect(shown.idText).toBeUndefined();
  });

  it("identifies Pi's own tools the same way in a run the CLI executes", () => {
    expect(showCall({ toolName: "bash", args: { command: "pwd" } }, t)).toMatchObject({
      label: "bash",
      idText: "pwd",
    });
    expect(showCall({ toolName: "read", args: { path: "a.txt" } }, t).idText).toBe("a.txt");
  });
});

describe("showCall — a run launching a run", () => {
  const launch = (id: string) =>
    showCall(
      {
        toolName: "appstrate_platform__start_run",
        args: { kind: "inline", manifest: { display_name: "Fiche fournisseur" } },
        presentation: {
          call: "remote_tool",
          title: "Start a child run",
          subject: { kind: "integration", id, display_name: "Plateforme" },
        },
      },
      t,
    );

  it("reads as the assistant's own launch, by the run it names", () => {
    expect(launch("@appstrate/platform")).toMatchObject({
      label: "start_run",
      idText: "Fiche fournisseur",
      subject: { id: "@appstrate/platform" },
    });
  });

  it("leaves another integration's tool of that name as that integration titles it", () => {
    const shown = launch("@acme/ci");
    expect(shown.label).toBe("Plateforme · Start a child run");
    expect(shown.idText).toBeUndefined();
  });
});

describe("showCall — any other tool", () => {
  it("names a call by its own tool and arguments until a presentation lands", () => {
    expect(
      showCall({ toolName: "invoke_operation", args: { operation_id: "deleteAgent" } }, t),
    ).toMatchObject({ label: "Opération", idText: "deleteAgent", Icon: ZapIcon });
    expect(
      showCall({ toolName: "start_run", args: { scope: "@acme", name: "triage" } }, t),
    ).toMatchObject({ label: "start_run", idText: "@acme/triage" });
    expect(
      showCall({ toolName: "start_run", args: { manifest: { display_name: "Tri du jour" } } }, t),
    ).toMatchObject({ label: "start_run", idText: "Tri du jour" });
    expect(showCall({ toolName: "continue_run", args: { agent: "triage" } }, t)).toMatchObject({
      idText: "triage",
      Icon: PlayIcon,
    });
    // The tool's own name: the namespace (never holding `__`) is a lossy cut of the package id.
    expect(
      showCall(
        { toolName: "call_integration_tool", args: { tool: "acme_crm__find__by_email" } },
        t,
      ),
    ).toMatchObject({ label: "Outil d’intégration", idText: "find__by_email", Icon: PlugIcon });
    // A describe of several items names each of them.
    expect(
      showCall(
        { toolName: "describe", args: { kind: "operation", ids: ["listRuns", "getRun"] } },
        t,
      ),
    ).toMatchObject({ idText: "listRuns, getRun", Icon: BookOpenIcon });
  });

  it("names a resource read by its own tool, identified by its uri", () => {
    expect(
      showCall({ toolName: "read_resource", args: { uri: "appstrate://agents/@acme/triage" } }, t),
    ).toMatchObject({
      label: "Lecture de ressource",
      idText: "appstrate://agents/@acme/triage",
      Icon: FileTextIcon,
    });
  });

  it("keeps its own name, identified by the subject it acted on", () => {
    expect(
      showCall(
        {
          toolName: "get_me",
          args: {},
          presentation: {
            call: "caller",
            subject: { kind: "user", id: "u1", display_name: "Ada" },
          },
        },
        t,
      ),
    ).toMatchObject({ label: "Identité", idText: "Ada" });
  });

  it("falls back to the tool's name for a tool with no label", () => {
    expect(showCall({ toolName: "brand_new", args: {} }, t).label).toBe("brand_new");
  });

  it("names a search by its own tool", () => {
    expect(
      showCall(
        {
          toolName: "search",
          args: { query: "crm" },
          presentation: { call: "search", count: 2, items: [] },
        },
        t,
      ),
    ).toMatchObject({ idText: "crm" });
  });
});

describe("isPanelLookup", () => {
  const presented = (method: string): ToolPresentation => ({ call: "operation", method });

  it("is a call stamped a lookup that has not failed", () => {
    for (const standing of ["running", "success"] as const) {
      expect(isPanelLookup(true, undefined, standing)).toBe(true);
    }
    expect(isPanelLookup(true, undefined, "error")).toBe(false);
  });

  it("is a call presented as a read (GET, HEAD), unless it failed", () => {
    expect(isPanelLookup(false, presented("GET"), "success")).toBe(true);
    expect(isPanelLookup(false, presented("head"), "success")).toBe(true);
    expect(isPanelLookup(false, presented("GET"), "error")).toBe(false);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(isPanelLookup(false, presented(method), "success")).toBe(false);
    }
  });

  it("is never an unstamped call presented without a read", () => {
    expect(isPanelLookup(false, undefined, "success")).toBe(false);
    expect(isPanelLookup(false, presented("POST"), "success")).toBe(false);
  });
});

describe("subjectIconSrc", () => {
  const subject = { kind: "integration", id: "@acme/gmail" } as const;

  it("prefers the manifest token over the image the server inlined for it", () => {
    expect(
      subjectIconSrc({
        ...subject,
        icon: "lucide:mail",
        icons: [{ src: "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E" }],
      }),
    ).toBe("lucide:mail");
  });

  it("falls back to the light image, else the first", () => {
    const dark = { src: "https://example.test/dark.svg", theme: "dark" as const };
    const light = { src: "https://example.test/light.svg", theme: "light" as const };
    expect(subjectIconSrc({ ...subject, icons: [dark, light] })).toBe(light.src);
    expect(subjectIconSrc({ ...subject, icons: [dark] })).toBe(dark.src);
    expect(subjectIconSrc(subject)).toBeUndefined();
  });
});
