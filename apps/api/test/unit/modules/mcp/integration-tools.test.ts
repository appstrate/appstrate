// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the `integration_tool` kind of `search`/`describe` and `call_integration_tool`: when they are declared,
 * what each one reads and dispatches to the credential proxy, and what the model is handed back.
 * Dispatch is injected, so the proxy's own answers (its listing of the tools, its guard, its
 * access rule, its refusals) are stubbed here; the listing is exercised for real in
 * `test/integration/routes/credential-proxy-tools.test.ts` and
 * `credential-proxy-remote-tools.test.ts`, the tools end to end in
 * `src/modules/mcp/test/integration/integration-tools.test.ts`.
 */

import { describe, it, expect, afterEach } from "bun:test";
import type { AppstrateRequestExtra } from "@appstrate/mcp-transport";
import { withImpliedPermissions } from "@appstrate/core/permissions";
import { readToolPresentation } from "@appstrate/core/mcp-presentation";
import { RESULT_NOTE_META_KEY } from "@appstrate/core/chat-contract";
import {
  FORWARDED_AUTH_HEADERS,
  type Dispatch,
  type McpToolContext,
  type McpToolEvent,
} from "../../../../src/modules/mcp/tools.ts";
import { MAX_LISTED_SCOPES } from "../../../../src/modules/mcp/integration-tool-catalog.ts";
import { searchIntegrationTools } from "../../../../src/modules/mcp/integration-tools.ts";
import type { McpSpace } from "../../../../src/modules/mcp/spaces.ts";
import { internalDispatchHeader } from "../../../../src/lib/internal-dispatch.ts";
import { isValidSessionId } from "../../../../src/services/credential-proxy/session.ts";
import {
  _setBatchDeadlineForTesting,
  executeApiCall,
} from "../../../../src/modules/mcp/api-call-batch.ts";
import { registerTestPlatformApp } from "../../../helpers/platform-app.ts";
import { noExtra, parseResult, toolsFor } from "./helpers.ts";

// The declaration gate reads the guard mounted on the listing's route.
await registerTestPlatformApp();

/** What declares both tools: the transport's two grants and the proxy's permission outside a run. */
const CALL_OWN = ["mcp:read", "mcp:invoke", "credential-proxy:call-own"];
const TARGET = "https://api.example.com/v1/items";
const INTEGRATION = "@acme/items";

type Respond = (req: Request) => Response | Promise<Response>;

/** An upstream response as the proxy relays it (RFC 9209 `received-status`). */
function relayed(
  body: string | Uint8Array<ArrayBuffer> | null,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const status = init.status ?? 200;
  return new Response(body, {
    status,
    headers: { ...init.headers, "Proxy-Status": `appstrate; received-status=${status}` },
  });
}

const relayedJson = (value: unknown, status = 200) =>
  relayed(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A response the proxy produced itself: an RFC 9457 problem. */
function problem(
  status: number,
  code: string,
  detail: string,
  extra: Record<string, unknown> = {},
): Response {
  return new Response(
    JSON.stringify({
      type: `https://docs.appstrate.dev/errors/${code}`,
      title: "Refused",
      status,
      detail,
      instance: "urn:appstrate:request:req_1",
      code,
      request_id: "req_1",
      ...extra,
    }),
    {
      status,
      headers: {
        "content-type": "application/problem+json",
        "Proxy-Status": "appstrate; error=http_request_denied",
      },
    },
  );
}

const CONNECTION_ID = "8a6f2f0e-1c1b-4c58-9a36-0d7b7a1f3c11";
/** The tool `@acme/items` exposes. */
const TOOL = "acme_items__api_call";

/** The presentation `call_integration_tool` stamps on a call to `@acme/docs`' `search`. */
const SEARCH_STAMP = {
  "dev.appstrate/presentation": {
    call: "remote_tool",
    title: "search",
    subject: { kind: "integration", id: "@acme/docs", display_name: "@acme/docs" },
  },
};

/** A connection of a listed tool, as `GET /api/credential-proxy/tools` gives it. */
function connection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    connection_id: CONNECTION_ID,
    label: "acct-1",
    owned_by_actor: true,
    auth_key: "api",
    scopes_granted: [],
    authorized_uris: ["https://api.example.com/**"],
    allow_all_uris: false,
    needs_reconnection: false,
    call_permission_required: false,
    ...overrides,
  };
}

/** A listed `api_call` tool. */
function apiCallTool(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "api_call",
    name: TOOL,
    integration_package_id: INTEGRATION,
    description: "Acme Items.",
    auth_key: "api",
    connection_required: false,
    connections: [connection()],
    ...overrides,
  };
}

interface Fixture {
  /** What the listing route (`GET /api/credential-proxy/tools`) answers. */
  listing?: (req: Request) => Response | Promise<Response>;
}

const listingOf =
  (
    tools: Record<string, unknown>[],
    rest: {
      not_ready?: Record<string, unknown>[];
      unlisted?: Record<string, unknown>[];
      truncated_catalogs?: Record<string, unknown>[];
      unreachable?: Record<string, unknown>[];
      pending_approval?: Record<string, unknown>[];
      unpublished?: string[];
    } = {},
  ) =>
  () =>
    Response.json({
      // A fixture tool's `connections` are listed once, the tool naming them by id.
      tools: tools.map(({ connections, ...tool }) => ({
        ...tool,
        connection_ids: (connections as { connection_id: string }[]).map((c) => c.connection_id),
      })),
      connections: [
        ...new Map(
          tools.flatMap((tool) =>
            (tool.connections as Record<string, unknown>[]).map((c) => [
              c.connection_id,
              { integration_package_id: tool.integration_package_id, ...c },
            ]),
          ),
        ).values(),
      ],
      // Each listed integration once, under its own name.
      integrations: [...new Set(tools.map((tool) => tool.integration_package_id as string))].map(
        (id) => ({ integration_package_id: id, display_name: id }),
      ),
      not_ready: rest.not_ready ?? [],
      unlisted: rest.unlisted ?? [],
      truncated_catalogs: rest.truncated_catalogs ?? [],
      uncached: [],
      unreachable: rest.unreachable ?? [],
      pending_approval: rest.pending_approval ?? [],
      unpublished: rest.unpublished ?? [],
    });

function makeTools(
  permissions: string[],
  respond: Respond = () => relayedJson({ ok: true }),
  proxyAcceptsCredential = true,
  fixture: Fixture = {},
) {
  const calls: Request[] = [];
  const listings: Request[] = [];
  const events: McpToolEvent[] = [];
  const listing = fixture.listing ?? listingOf([apiCallTool()]);
  const dispatch: Dispatch = async (req) => {
    if (new URL(req.url).pathname === "/api/credential-proxy/tools") {
      listings.push(req);
      return listing(req);
    }
    calls.push(req);
    return respond(req);
  };
  const ctx: McpToolContext = {
    origin: "https://test.local",
    authHeaders: new Headers({
      authorization: "Bearer tok",
      "x-org-id": "org_1",
      "x-space-id": "spc_1",
    }),
    permissions: new Set(permissions),
    ceiling: undefined,
    dispatch,
    observe: (event) => events.push(event),
    actor: { type: "user", id: "user_1" },
    scope: { orgId: "org_1", spaceId: "spc_1" },
    skills: {
      list: async () => [],
      entry: async () => null,
      read: async () => {
        throw new Error("no skill reads here");
      },
    },
    fileAccess: async () => ({ grants: [] }),
    authorizeBundle: async () => {},
    placeRootAs: async () => null,
    requestId: "req_test",
    followRunTranscript: () => () => {},
  };
  const tools = toolsFor(ctx, proxyAcceptsCredential);
  const byName = new Map(tools.map((tool) => [tool.descriptor.name, tool]));
  return { byName, calls, listings, events };
}

const get = (overrides: Record<string, unknown> = {}) => ({
  method: "GET",
  target: TARGET,
  ...overrides,
});

async function apiCall(
  args: Record<string, unknown>,
  respond?: Respond,
  extra: AppstrateRequestExtra = noExtra,
) {
  const made = makeTools(CALL_OWN, respond);
  const result = await made.byName
    .get("call_integration_tool")!
    .handler({ tool: TOOL, arguments: args }, extra);
  return { ...made, result, payload: parseResult(result) };
}

type Entry = Record<string, unknown> & { error?: Record<string, unknown> };
const entries = (payload: Record<string, unknown>) => payload.results as Entry[];

/** What `search` and `describe` declare for the kind: the enum value on each, beside the tool. */
const kindEnum = (
  made: { byName: Map<string, { descriptor: { inputSchema: { properties?: unknown } } }> },
  tool: "search" | "describe",
): unknown[] => {
  const properties = made.byName.get(tool)!.descriptor.inputSchema.properties as Record<
    string,
    { enum?: unknown[]; items?: { enum?: unknown[] } }
  >;
  const argument = properties[tool === "search" ? "kinds" : "kind"]!;
  return argument.enum ?? argument.items?.enum ?? [];
};

/** Whether the surface carries integration tools at all: the kind, on both tools, and the caller. */
const declaresIntegrationTools = (made: Parameters<typeof kindEnum>[0]): boolean => {
  const kinds = [kindEnum(made, "search"), kindEnum(made, "describe")].map((k) =>
    k.includes("integration_tool"),
  );
  expect(kinds[0]).toBe(kinds[1]);
  expect(made.byName.has("call_integration_tool")).toBe(kinds[0]!);
  return kinds[0]!;
};

/** `search` over the `integration_tool` kind: its section. */
async function searchKind(made: ReturnType<typeof makeTools>, args: Record<string, unknown>) {
  const result = await made.byName
    .get("search")!
    .handler({ kinds: ["integration_tool"], ...args }, noExtra);
  const body = parseResult(result);
  return {
    result,
    body,
    section: body.integration_tools as Record<string, unknown>,
  };
}

/** `describe` of an integration tool by its id. */
async function describeTool(made: ReturnType<typeof makeTools>, id: string) {
  return parseResult(
    await made.byName.get("describe")!.handler({ kind: "integration_tool", id }, noExtra),
  );
}

describe("integration tools — declaration", () => {
  const names = (permissions: string[], proxyAcceptsCredential = true): string[] => [
    ...makeTools(permissions, undefined, proxyAcceptsCredential).byName.keys(),
  ];

  it("withholds both without `mcp:invoke`: a read-only connection calls nothing", () => {
    expect(declaresIntegrationTools(makeTools(["mcp:read", "credential-proxy:call-own"]))).toBe(
      false,
    );
  });

  it("declares both under either permission of a call outside a run", () => {
    // `credential-proxy:call` implies `call-own`: the closed set of either declares the tools.
    for (const permission of ["credential-proxy:call-own", "credential-proxy:call"]) {
      const made = makeTools([...withImpliedPermissions(["mcp:read", "mcp:invoke", permission])]);
      expect(declaresIntegrationTools(made), permission).toBe(true);
    }
  });

  it("withholds both when the proxy would refuse the credential the request carries", () => {
    expect(declaresIntegrationTools(makeTools(CALL_OWN, undefined, false))).toBe(false);
    expect(names(CALL_OWN, false)).toContain("invoke_operation");
  });

  it("declares neither retired name", () => {
    const declared = names([...withImpliedPermissions([...CALL_OWN, "credential-proxy:call"])]);
    expect(declared).not.toContain("search_integration_tools");
    expect(declared).not.toContain("list_connections");
    expect(declared).not.toContain("api_call");
  });

  it("names run_and_wait only to a caller who is offered it", () => {
    const description = (permissions: string[], name: string) =>
      makeTools(permissions).byName.get(name)!.descriptor.description!;
    const runner = [...CALL_OWN, "agents:run", "runs:read"];
    for (const name of ["call_integration_tool"]) {
      expect(description(runner, name)).toContain("run_and_wait");
      expect(description(CALL_OWN, name)).not.toContain("run_and_wait");
    }
  });
});

describe("search — integration_tool kind", () => {
  const search = async (args: Record<string, unknown>, fixture: Fixture = {}) => {
    const made = makeTools(CALL_OWN, undefined, true, fixture);
    const { result, section } = await searchKind(made, args);
    return { ...made, result, payload: section };
  };
  const toolNames = (payload: Record<string, unknown>) =>
    (payload.items as Array<{ id: string }>).map((tool) => tool.id);

  it("reports a malformed catalogue as an upstream failure before exposing its tools", async () => {
    const made = makeTools(CALL_OWN, undefined, true, {
      listing: () => Response.json({ tools: [{ connection_ids: 72 }] }),
    });
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: TOOL, arguments: {} }, {} as AppstrateRequestExtra);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("invalid_integration_catalog");
    expect(made.calls).toHaveLength(0);
  });

  it("with no argument, lists every tool, and each connection they reach once with every field", async () => {
    const { result, payload, listings, calls, events } = await search({});
    expect(result.isError).toBe(false);
    expect(payload).toEqual({
      total: 1,
      items: [
        {
          id: TOOL,
          integration_package_id: INTEGRATION,
          description: expect.stringMatching(/^Acme Items\. Calls the integration's API/),
          connection_ids: [CONNECTION_ID],
        },
      ],
      connections: [{ integration_package_id: INTEGRATION, ...connection() }],
    });
    expect(calls).toHaveLength(0);
    const req = listings[0]!;
    expect(req.method).toBe("GET");
    expect(new URL(req.url).search).toBe("");
    expect(req.headers.get("authorization")).toBe("Bearer tok");
    expect(req.headers.get("x-space-id")).toBe("spc_1");
    // Asked for connect links, which `not_ready` hands to the human driving the client.
    expect(req.headers.get("x-appstrate-connect-offers")).toBe("1");
    const [marker, value] = internalDispatchHeader();
    expect(req.headers.get(marker)).toBe(value);
    expect(events).toEqual([
      expect.objectContaining({
        tool: "search",
        shownCount: 1,
      }),
    ]);
  });

  it("describes a tool with its input schema and usage", async () => {
    const found = (await describeTool(makeTools(CALL_OWN), TOOL)) as Record<string, unknown> & {
      input_schema: { properties: Record<string, unknown>; additionalProperties: boolean };
    };
    expect(found.kind).toBe("integration_tool");
    expect(found.id).toBe(TOOL);
    expect(Object.keys(found.input_schema.properties).sort()).toEqual([
      "max_response_bytes",
      "read_as_file",
      "requests",
      "session_id",
    ]);
    expect(found.input_schema.additionalProperties).toBe(false);
    expect(found.usage).toContain("`{ session_id, results }`");
    const nothing = await search({ query: "nothing-matches" });
    expect(nothing.payload).toEqual({ total: 0, items: [] });
  });

  it("asks the listing for the integration it searches, and ranks by keyword in listing order", async () => {
    const tools = [
      apiCallTool({ name: "acme_items__api_call__oauth", description: "Acme Items. Uses oauth." }),
      apiCallTool({
        name: "acme_crm__api_call",
        integration_package_id: "@acme/crm",
        description: "CRM.",
      }),
      apiCallTool({ name: "acme_items__api_call__key", description: "Acme Items. Uses key." }),
    ];
    const { listings, payload } = await search(
      { integration: INTEGRATION, query: "items key" },
      { listing: listingOf(tools) },
    );
    expect(new URL(listings[0]!.url).searchParams.get("integration_package_id")).toBe(INTEGRATION);
    expect(toolNames(payload)).toEqual([
      "acme_items__api_call__key",
      "acme_items__api_call__oauth",
    ]);
  });

  it("relays the listing route's refusal as an error result when the call names the kind, and leaves the kind out otherwise", async () => {
    for (const code of ["forbidden", "credential_proxy_closed"]) {
      const made = makeTools(CALL_OWN, undefined, true, {
        listing: () => problem(403, code, "Refused"),
      });
      const named = await made.byName
        .get("search")!
        .handler({ kinds: ["integration_tool"] }, noExtra);
      expect(named.isError).toBe(true);
      const refused = parseResult(named) as { status: number; body: { code: string } };
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe(code);
      expect(made.events).toContainEqual(
        expect.objectContaining({
          tool: "search",
          method: "GET",
          path: "/api/credential-proxy/tools",
          status: 403,
        }),
      );

      const defaulted = await made.byName.get("search")!.handler({}, noExtra);
      expect(defaulted.isError).toBe(false);
      expect(parseResult(defaulted).integration_tools).toBeUndefined();
    }
  });

  it("narrows an omitted `kinds` to integration tools under `integration`, and refuses it beside other kinds only", async () => {
    const made = makeTools(CALL_OWN);
    const alone = parseResult(
      await made.byName.get("search")!.handler({ integration: INTEGRATION }, noExtra),
    );
    expect(Object.keys(alone)).toEqual(["integration_tools"]);
    const refused = await made.byName
      .get("search")!
      .handler({ kinds: ["operation"], integration: INTEGRATION }, noExtra);
    expect(parseResult(refused)).toMatchObject({
      code: "invalid_argument",
      arguments: ["integration"],
    });
  });

  it("refuses an empty or malformed `integration` before anything is dispatched, instead of widening to every integration", async () => {
    for (const integration of ["", "nope", 3]) {
      const made = makeTools(CALL_OWN);
      for (const args of [{ integration }, { kinds: ["integration_tool"], integration }]) {
        const result = await made.byName.get("search")!.handler(args, noExtra);
        expect(result.isError).toBe(true);
        expect(parseResult(result)).toMatchObject({
          code: "invalid_argument",
          arguments: ["integration"],
        });
      }
      expect(made.listings).toHaveLength(0);
      expect(made.calls).toHaveLength(0);
    }
    const made = makeTools(CALL_OWN);
    const result = await made.byName.get("search")!.handler({ tag: "" }, noExtra);
    expect(parseResult(result)).toMatchObject({ code: "invalid_argument", arguments: ["tag"] });
  });

  it("reads remote catalogs from their servers only when `kinds` lists integration_tool: `integration` alone stays cache-only", async () => {
    const catalogs = async (args: Record<string, unknown>) => {
      const made = makeTools(CALL_OWN);
      await made.byName.get("search")!.handler(args, noExtra);
      return new URL(made.listings[0]!.url).searchParams.get("catalogs");
    };
    expect(await catalogs({ integration: INTEGRATION })).toBe("cached");
    expect(await catalogs({})).toBe("cached");
    expect(await catalogs({ kinds: ["integration_tool"], integration: INTEGRATION })).toBeNull();
  });

  /** A `not_ready` entry of the listing. */
  const notReadyRow = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    integration_package_id: id,
    display_name: `${id} app`,
    proxy_connection: { status, imposed: false },
    ...extra,
  });

  it("lists the integrations without a usable connection in `not_ready`, apart from the tools", async () => {
    const refusal = {
      field: "integrations.@acme/mail",
      code: "not_connected",
      title: "Integration Not Connected",
      message: "Integration '@acme/mail' has no connection accessible to this actor",
      auth_key: "oauth",
      connect_url: "https://test.local/connect/start?token=t",
      expiresAt: "2026-11-13T16:00:00.000Z",
      packageId: "@acme/mail",
    };
    const { payload } = await search(
      {},
      {
        listing: listingOf([apiCallTool()], {
          not_ready: [
            notReadyRow("@acme/mail", "none", { refusal }),
            notReadyRow("@acme/crm", "needs_reconnection"),
          ],
        }),
      },
    );
    expect(payload.note).toContain("follow the space-choice instructions for that refusal");
    expect(toolNames(payload)).toEqual([TOOL]);
    expect(payload.not_ready).toEqual([
      {
        integration_package_id: "@acme/mail",
        display_name: "@acme/mail app",
        proxy_connection: { status: "none", imposed: false },
        refusal,
      },
      {
        integration_package_id: "@acme/crm",
        display_name: "@acme/crm app",
        proxy_connection: { status: "needs_reconnection", imposed: false },
      },
    ]);
  });

  it("filters `not_ready` by `query`", async () => {
    const listing = listingOf([], {
      not_ready: [notReadyRow("@acme/mail", "none"), notReadyRow("@acme/crm", "none")],
    });
    const shown = async (args: Record<string, unknown>) =>
      (
        (await search(args, { listing })).payload.not_ready as
          Array<{ integration_package_id: string }> | undefined
      )?.map((entry) => entry.integration_package_id);
    expect(await shown({ query: "mail" })).toEqual(["@acme/mail"]);
    expect(await shown({ query: "nothing-matches" })).toBeUndefined();
  });
});

describe("call_integration_tool — tool", () => {
  const callWith = async (args: Record<string, unknown>, fixture: Fixture = {}) => {
    const made = makeTools(CALL_OWN, undefined, true, fixture);
    const result = await made.byName.get("call_integration_tool")!.handler(args, noExtra);
    return { ...made, result, payload: parseResult(result) };
  };

  it("requires `tool` and `arguments`", async () => {
    expect((await callWith({ arguments: {} })).payload).toMatchObject({
      code: "missing_argument",
      arguments: ["tool"],
    });
    expect((await callWith({ tool: TOOL })).payload).toMatchObject({
      code: "missing_argument",
      arguments: ["arguments"],
    });
  });

  it("refuses a tool the caller cannot call, retired names included", async () => {
    for (const tool of ["api_call", "list_connections", "acme_items__api_upload"]) {
      const { result, payload, calls } = await callWith({
        tool,
        arguments: { requests: [get()] },
      });
      expect(result.isError).toBe(true);
      expect(payload).toMatchObject({ code: "unknown_tool", arguments: ["tool"] });
      expect(calls).toHaveLength(0);
    }
  });

  it("resolves the tool by its full name through the listing, and calls its integration", async () => {
    const other = apiCallTool({
      name: "acme_other___api_call",
      integration_package_id: "@acme/other",
    });
    const { calls, listings } = await callWith(
      { tool: "acme_other___api_call", arguments: { requests: [get()] } },
      { listing: listingOf([apiCallTool(), other]) },
    );
    const query = new URL(listings[0]!.url).searchParams;
    expect([...query]).toEqual([["name", "acme_other___api_call"]]);
    expect(calls[0]!.headers.get("X-Integration-Id")).toBe("@acme/other");
  });

  it("refuses a name the listing gives two tools, calling neither", async () => {
    const twin = apiCallTool({ integration_package_id: "@acme/twin" });
    const { result, payload, calls } = await callWith(
      { tool: TOOL, arguments: { requests: [get()] } },
      { listing: listingOf([apiCallTool(), twin]) },
    );
    expect(result.isError).toBe(true);
    expect(payload).toMatchObject({ code: "ambiguous_tool", arguments: ["tool"] });
    expect(payload.error).toContain("@acme/twin");
    expect(calls).toHaveLength(0);
  });

  it("cancels the listing it resolves the tool with when the MCP request is cancelled", async () => {
    const cancel = new AbortController();
    const made = makeTools(CALL_OWN, undefined, true, {
      listing: (req) =>
        new Promise<Response>((_, reject) => {
          cancel.abort();
          req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
          if (req.signal.aborted) reject(req.signal.reason);
        }),
    });
    const call = made.byName
      .get("call_integration_tool")!
      .handler({ tool: TOOL, arguments: { requests: [get()] } }, {
        signal: cancel.signal,
      } as unknown as AppstrateRequestExtra);
    await expect(call).rejects.toBeDefined();
    expect(made.listings[0]!.signal.aborted).toBe(true);
    expect(made.calls).toHaveLength(0);
  });

  it("documents in its description only what holds for every tool", () => {
    const description =
      makeTools(CALL_OWN).byName.get("call_integration_tool")!.descriptor.description!;
    expect(description).toContain("input_schema");
    expect(description).not.toContain("session_id");
  });

  it("refuses a connection_id outside the tool's connections", async () => {
    for (const connectionId of ["not-mine", "2b0d7c4e-5f6a-4b8c-9d1e-3f2a1b0c9d8e"]) {
      const { payload, calls } = await callWith({
        tool: TOOL,
        arguments: { requests: [get({ connection_id: connectionId })] },
      });
      expect(payload).toMatchObject({
        code: "invalid_argument",
        arguments: ["arguments.requests[0].connection_id"],
      });
      expect(calls).toHaveLength(0);
    }
  });

  it("names the tool-level connection_id when that is the value refused", async () => {
    const { payload, calls } = await callWith({
      tool: TOOL,
      arguments: { requests: [get()] },
      connection_id: "2b0d7c4e-5f6a-4b8c-9d1e-3f2a1b0c9d8e",
    });
    expect(payload).toMatchObject({ code: "invalid_argument", arguments: ["connection_id"] });
    expect(payload.error).toContain("connection_id names none");
    expect(payload.error).not.toContain("requests[");
    expect(calls).toHaveLength(0);
  });

  it("takes a connection_id in any case, and sends it as listed", async () => {
    const { calls } = await callWith({
      tool: TOOL,
      arguments: { requests: [get({ connection_id: CONNECTION_ID.toUpperCase() })] },
    });
    expect(calls[0]!.headers.get("X-Connection-Id")).toBe(CONNECTION_ID);
  });

  it("names a connection when the listing says the integration has others", async () => {
    const KEY_1 = "1f0e9d8c-7b6a-4c5d-8e4f-3a2b1c0d9e8f";
    const KEY_2 = "4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d";
    const tools = [
      apiCallTool({ name: "acme_items__api_call__oauth", connection_required: true }),
      apiCallTool({
        name: "acme_items__api_call__key",
        auth_key: "key",
        connection_required: true,
        connections: [connection({ connection_id: KEY_1 }), connection({ connection_id: KEY_2 })],
      }),
    ];
    const single = await callWith(
      { tool: "acme_items__api_call__oauth", arguments: { requests: [get()] } },
      { listing: listingOf(tools) },
    );
    expect(single.calls[0]!.headers.get("X-Connection-Id")).toBe(CONNECTION_ID);
    expect(single.calls[0]!.headers.get("X-Integration-Id")).toBe(INTEGRATION);

    const several = await callWith(
      { tool: "acme_items__api_call__key", arguments: { requests: [get()] } },
      { listing: listingOf(tools) },
    );
    expect(several.payload).toMatchObject({
      code: "missing_argument",
      arguments: ["arguments.requests[0].connection_id"],
    });
    expect(several.calls).toHaveLength(0);
  });
});

describe("call_integration_tool — arguments", () => {
  const refused = async (args: Record<string, unknown>) => {
    const { result, payload, calls, events } = await apiCall(args);
    expect(result.isError).toBe(true);
    // Refused whole: nothing reaches the proxy, and a batch never runs in part.
    expect(calls).toHaveLength(0);
    expect(events).toEqual([
      expect.objectContaining({ tool: "call_integration_tool", outcome: "rejected" }),
    ]);
    return payload;
  };

  it("requires `requests`, 1 to 50 of them", async () => {
    expect(await refused({})).toMatchObject({
      code: "missing_argument",
      arguments: ["arguments.requests"],
    });
    expect(await refused({ requests: [] })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.requests"],
    });
    expect(await refused({ requests: Array.from({ length: 51 }, () => get()) })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.requests"],
    });
  });

  it("names the request and field at fault", async () => {
    expect(await refused({ requests: [get(), get({ method: "FETCH" })] })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.requests[1].method"],
    });
    // An absent required field is missing, not invalid.
    expect(await refused({ requests: [{ method: "GET" }] })).toMatchObject({
      code: "missing_argument",
      arguments: ["arguments.requests[0].target"],
    });
    expect(await refused({ requests: [get({ body: 42 })] })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.requests[0].body"],
    });
  });

  it("names an absent field and an invalid one together, rather than hiding either", async () => {
    const payload = await refused({ requests: [{ method: "FETCH" }] });
    expect(payload).toMatchObject({ code: "invalid_argument" });
    expect([...(payload.arguments as string[])].sort()).toEqual([
      "arguments.requests[0].method",
      "arguments.requests[0].target",
    ]);
    expect(payload.error).toContain("arguments.requests[0].target: required");
  });

  it("refuses a request field it does not declare instead of dropping it", async () => {
    // The sidecar's camelCase spelling: silently ignored, the body would go out unsubstituted.
    expect(await refused({ requests: [get({ substituteBody: true })] })).toMatchObject({
      code: "unknown_argument",
      arguments: ["arguments.requests[0].substituteBody"],
    });
  });

  it("refuses a body on GET", async () => {
    expect(await refused({ requests: [get({ body: { a: 1 } })] })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.requests[0].body"],
    });
  });

  it("refuses a session id that is not a UUID v4, and an out-of-range cap", async () => {
    expect(await refused({ requests: [get()], session_id: "session-1" })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.session_id"],
    });
    expect(await refused({ requests: [get()], max_response_bytes: 262_145 })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.max_response_bytes"],
    });
  });

  it("lets no caller header set a proxy control or an auth-context header", async () => {
    const reserved = [
      // Every header the MCP router forwards as the caller's auth context, the space it
      // entered and the trusted re-entry marker: read off the lists the dispatch is built from.
      ...FORWARDED_AUTH_HEADERS,
      "x-space-id",
      internalDispatchHeader()[0],
      // The proxy's controls, each a typed argument or never sent, and the run a call names.
      "x-integration-id",
      "x-target",
      "x-session-id",
      "x-connection-id",
      "x-substitute-body",
      "x-stream-request",
      "x-stream-response",
      "x-max-response-size",
      "x-run-id",
      // The dispatched request's own framing and client source.
      "host",
      "content-length",
      "x-forwarded-for",
      "x-real-ip",
      // Case does not get one through.
      "Authorization",
      "X-Run-Id",
      "X-Stream-Response",
    ];
    for (const name of reserved) {
      const payload = await refused({
        requests: [get(), get({ headers: { Accept: "application/json", [name]: "forged" } })],
      });
      expect({ name, code: payload.code, arguments: payload.arguments }).toEqual({
        name,
        code: "invalid_argument",
        arguments: [`arguments.requests[1].headers.${name}`],
      });
    }
  });

  it("refuses a header or a target `Headers` cannot carry", async () => {
    expect(await refused({ requests: [get({ headers: { "X Bad": "v" } })] })).toMatchObject({
      code: "invalid_argument",
      arguments: ["arguments.requests[0].headers.X Bad"],
    });
    expect(
      await refused({ requests: [get({ target: `${TARGET}\r\nX-Run-Id: run_1` })] }),
    ).toMatchObject({ code: "invalid_argument", arguments: ["arguments.requests[0].target"] });
  });
});

describe("call_integration_tool — dispatch", () => {
  it("makes one proxy call per request, its control headers set from the typed arguments", async () => {
    const { calls, payload } = await apiCall({
      requests: [
        get({ headers: { Accept: "application/json" } }),
        get({
          method: "DELETE",
          target: `${TARGET}/7`,
          connection_id: "8a6f2f0e-1c1b-4c58-9a36-0d7b7a1f3c11",
        }),
      ],
      max_response_bytes: 1000,
    });

    expect(calls).toHaveLength(2);
    const [first, second] = calls as [Request, Request];
    for (const req of calls) {
      expect(new URL(req.url).pathname).toBe("/api/credential-proxy/proxy");
      expect(req.headers.get("X-Integration-Id")).toBe(INTEGRATION);
      expect(req.headers.get("X-Session-Id")).toBe(payload.session_id as string);
      expect(req.headers.has("X-Run-Id")).toBe(false);
      expect(req.headers.get("X-Max-Response-Size")).toBe("1000");
      // The caller's auth context and the trusted re-entry marker, as every dispatched tool.
      expect(req.headers.get("authorization")).toBe("Bearer tok");
      expect(req.headers.get("x-org-id")).toBe("org_1");
      expect(req.headers.get("x-space-id")).toBe("spc_1");
      const [marker, value] = internalDispatchHeader();
      expect(req.headers.get(marker)).toBe(value);
      // Never asked to stream: the buffered cap is what bounds the body read here.
      expect(req.headers.has("X-Stream-Response")).toBe(false);
      expect(req.headers.has("X-Substitute-Body")).toBe(false);
    }
    expect(first.method).toBe("GET");
    expect(first.headers.get("X-Target")).toBe(TARGET);
    expect(first.headers.get("Accept")).toBe("application/json");
    expect(first.headers.has("X-Connection-Id")).toBe(false);
    expect(second.method).toBe("DELETE");
    expect(second.headers.get("X-Target")).toBe(`${TARGET}/7`);
    expect(second.headers.get("X-Connection-Id")).toBe("8a6f2f0e-1c1b-4c58-9a36-0d7b7a1f3c11");
  });

  it("asks for the default cap unless told otherwise", async () => {
    const { calls } = await apiCall({ requests: [get()] });
    expect(calls[0]!.headers.get("X-Max-Response-Size")).toBe(String(32 * 1024));
  });

  it("sends an object body as JSON, a string body as written", async () => {
    const { calls } = await apiCall({
      requests: [
        get({ method: "POST", body: { name: "a", tags: ["x"] } }),
        get({
          method: "PUT",
          body: [1, 2],
          headers: { "Content-Type": "application/vnd.api+json" },
        }),
        get({ method: "PATCH", body: "a=1&b={{token}}", substitute_body: true }),
      ],
    });
    const [object, array, text] = calls as [Request, Request, Request];

    expect(object.headers.get("content-type")).toBe("application/json");
    expect(await object.text()).toBe('{"name":"a","tags":["x"]}');
    // The caller's own Content-Type wins over the JSON default.
    expect(array.headers.get("content-type")).toBe("application/vnd.api+json");
    expect(await array.text()).toBe("[1,2]");
    // A string is not typed for the caller: no Content-Type appears.
    expect(text.headers.has("content-type")).toBe(false);
    expect(await text.text()).toBe("a=1&b={{token}}");
    expect(text.headers.get("X-Substitute-Body")).toBe("1");
  });

  it("generates the session a call runs in, and continues the one it is handed", async () => {
    const first = await apiCall({ requests: [get(), get()] });
    const sessionId = first.payload.session_id as string;
    expect(isValidSessionId(sessionId)).toBe(true);
    expect(first.calls.map((req) => req.headers.get("X-Session-Id"))).toEqual([
      sessionId,
      sessionId,
    ]);

    const fresh = await apiCall({ requests: [get()] });
    expect(fresh.payload.session_id).not.toBe(sessionId);

    const continued = await apiCall({ requests: [get()], session_id: sessionId });
    expect(continued.payload.session_id).toBe(sessionId);
    expect(continued.calls[0]!.headers.get("X-Session-Id")).toBe(sessionId);
  });

  it("keeps at most 3 requests in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    await apiCall({ requests: Array.from({ length: 9 }, () => get()) }, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(5);
      inFlight -= 1;
      return relayedJson({ ok: true });
    });
    expect(peak).toBe(3);
  });

  it("returns the entries in request order whatever order the answers arrive in", async () => {
    const { payload } = await apiCall(
      { requests: [0, 1, 2, 3].map((n) => get({ target: `${TARGET}/${n}` })) },
      async (req) => {
        const n = Number(req.headers.get("X-Target")!.split("/").pop());
        await Bun.sleep((4 - n) * 4);
        return relayedJson({ n });
      },
    );
    expect(entries(payload).map((entry) => [entry.index, entry.body])).toEqual([
      [0, { n: 0 }],
      [1, { n: 1 }],
      [2, { n: 2 }],
      [3, { n: 3 }],
    ]);
  });

  it("stops sending once the request is aborted", async () => {
    const controller = new AbortController();
    const made = makeTools(CALL_OWN, async () => {
      await Bun.sleep(1);
      controller.abort(new Error("client went away"));
      return relayedJson({ ok: true });
    });
    const call = made.byName
      .get("call_integration_tool")!
      .handler({ tool: TOOL, arguments: { requests: Array.from({ length: 10 }, () => get()) } }, {
        signal: controller.signal,
      } as unknown as AppstrateRequestExtra);
    await expect(call).rejects.toThrow("client went away");
    // The three already in flight, and none of the seven behind them.
    expect(made.calls).toHaveLength(3);
  });
});

describe("call_integration_tool — result", () => {
  it("returns an upstream answer as status, allowlisted headers and parsed body", async () => {
    const { result, payload } = await apiCall({ requests: [get()] }, () =>
      relayed(JSON.stringify({ items: [1, 2] }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          link: '<https://api.example.com/v1/items?page=2>; rel="next"',
          etag: '"v3"',
          "set-cookie": "sid=secret",
          authorization: "Bearer leaked",
          "x-internal-trace": "abc",
        },
      }),
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual(payload);
    expect(entries(payload)).toEqual([
      {
        index: 0,
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          etag: '"v3"',
          link: '<https://api.example.com/v1/items?page=2>; rel="next"',
        },
        body: { items: [1, 2] },
      },
    ]);
  });

  it("tells an upstream refusal from the proxy's own, and runs the rest of the batch", async () => {
    const candidates = [{ id: "c1", label: "work" }];
    const answers: Record<string, () => Response> = {
      ok: () => relayedJson({ ok: true }),
      // The upstream refusing the connection's credential: relayed, not the platform's 401.
      upstream401: () => relayedJson({ error: "invalid_token" }, 401),
      call_permission_required: () => problem(403, "call_permission_required", "Refused."),
      must_choose: () =>
        problem(409, "must_choose_connection", "Name one with the X-Connection-Id header.", {
          errors: [{ field: "integrations.x", candidate_connections: candidates }],
        }),
      rate_limited: () => problem(429, "rate_limited", "Too many requests.", { retry_after: 12 }),
    };
    const order = Object.keys(answers);
    const { result, payload, calls } = await apiCall(
      { requests: order.map((key) => get({ target: `${TARGET}/${key}` })) },
      (req) => answers[req.headers.get("X-Target")!.split("/").pop()!]!(),
    );

    expect(calls).toHaveLength(order.length);
    expect(result.isError).toBe(false);
    const [ok, upstream401, callPermissionRequired, mustChoose, rateLimited] = entries(payload);
    expect(ok).toMatchObject({ index: 0, status: 200, body: { ok: true } });
    expect(upstream401).toMatchObject({ index: 1, status: 401, body: { error: "invalid_token" } });
    expect(upstream401).not.toHaveProperty("error");
    expect(callPermissionRequired).toEqual({
      index: 2,
      error: {
        status: 403,
        code: "call_permission_required",
        detail: "Refused.",
        request_id: "req_1",
      },
    });
    expect(mustChoose!.error).toMatchObject({
      status: 409,
      code: "must_choose_connection",
      errors: [{ field: "integrations.x", candidate_connections: candidates }],
    });
    expect(rateLimited!.error).toMatchObject({
      status: 429,
      code: "rate_limited",
      retry_after: 12,
    });
  });

  it("is an error only when no request got a successful answer", async () => {
    const allFailed = await apiCall({ requests: [get(), get({ target: `${TARGET}/x` })] }, (req) =>
      req.headers.get("X-Target") === TARGET
        ? problem(404, "credential_not_found", "None.")
        : relayedJson({ message: "Not Found" }, 404),
    );
    expect(allFailed.result.isError).toBe(true);
    expect(entries(allFailed.payload)).toHaveLength(2);
  });

  it("keeps the batch when one dispatch throws below the proxy", async () => {
    const { result, payload } = await apiCall(
      { requests: [get(), get({ target: `${TARGET}/boom` })] },
      (req) => {
        if (req.headers.get("X-Target") !== TARGET) throw new Error("socket hang up");
        return relayedJson({ ok: true });
      },
    );
    expect(result.isError).toBe(false);
    expect(entries(payload)[0]).toMatchObject({ status: 200 });
    expect(entries(payload)[1]!.error).toMatchObject({ status: 500, code: "internal_error" });
  });

  it("flags a body the proxy cut at the cap, and leaves it unparsed", async () => {
    const { payload } = await apiCall({ requests: [get()], max_response_bytes: 8 }, () =>
      relayed('{"items"', {
        headers: { "content-type": "application/json", "X-Truncated": "true" },
      }),
    );
    expect(entries(payload)[0]).toMatchObject({ body: '{"items"', truncated: true });
  });

  it("replaces a non-text body by its type and size", async () => {
    const { payload } = await apiCall({ requests: [get()] }, () =>
      relayed(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff]), {
        headers: { "content-type": "application/pdf" },
      }),
    );
    const [entry] = entries(payload);
    expect(entry).toEqual({
      index: 0,
      status: 200,
      headers: { "content-type": "application/pdf" },
      note: "Non-text response body omitted.",
      bytes: 5,
    });
  });

  it("returns a complete file once as an embedded resource through the governed proxy", async () => {
    const bytes = "%PDF-contract";
    const { result, calls } = await apiCall({ requests: [get()], read_as_file: true }, () =>
      relayed(bytes, {
        headers: {
          "content-type": "application/pdf; version=1.7",
          etag: '"rev1"',
          location: "https://signed.example/private",
        },
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get("X-Max-Response-Size")).toBe(String(700 * 1024));
    expect(result.content[1]).toMatchObject({
      type: "resource",
      resource: { mimeType: "application/pdf", blob: btoa(bytes) },
    });
    expect((result.structuredContent as { results?: unknown }).results).toMatchObject([
      { etag: '"rev1"' },
    ]);
    expect(JSON.stringify(result)).not.toContain("signed.example");
    expect(JSON.stringify(result.structuredContent)).not.toContain(btoa(bytes));
  });

  it("decodes a text file by its declared charset, and refuses one it cannot decode", async () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
    const read = (contentType: string) =>
      apiCall({ requests: [get()], read_as_file: true }, () =>
        relayed(latin1, { headers: { "content-type": contentType } }),
      );
    const decoded = await read("text/plain; charset=ISO-8859-1");
    expect(decoded.result.content[1]).toMatchObject({ resource: { text: "café" } });
    // Undeclared means UTF-8, where 0xe9 alone is not a character: refused, never mangled.
    for (const contentType of ["text/plain", "text/plain; charset=x-unknown"]) {
      const { payload } = await read(contentType);
      expect(entries(payload)[0]).toMatchObject({ error: { code: "unsupported_file_type" } });
    }
  });

  it("declines a batch or write before dispatching a file read", async () => {
    for (const requests of [[get(), get()], [get({ method: "POST" })]]) {
      const { result, calls } = await apiCall({ requests, read_as_file: true });
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }
  });

  it("omits upstream error bodies, incomplete files, and unsupported formats", async () => {
    for (const [status, mime, truncated, code] of [
      [403, "text/html", false, "upstream_file_unavailable"],
      [206, "application/pdf", false, "incomplete_file"],
      [200, "image/png", true, "incomplete_file"],
      [200, "application/zip", false, "unsupported_file_type"],
    ] as const) {
      const { result, payload } = await apiCall({ requests: [get()], read_as_file: true }, () =>
        relayed("upstream contents", {
          status,
          headers: { "content-type": mime, "x-truncated": String(truncated) },
        }),
      );
      expect(result.isError).toBe(true);
      expect(entries(payload)[0]).toMatchObject({ status, error: { code } });
      expect(JSON.stringify(result)).not.toContain("upstream contents");
    }
  });

  it("carries no body for an answer that has none", async () => {
    const { payload } = await apiCall({ requests: [get({ method: "DELETE" })] }, () =>
      relayed(null, { status: 204 }),
    );
    expect(entries(payload)[0]).toEqual({ index: 0, status: 204, headers: {} });
  });

  it("bounds the whole result: later bodies are cut once the budget is spent", async () => {
    const chunk = 100 * 1024;
    const { payload } = await apiCall(
      { requests: Array.from({ length: 4 }, () => get()), max_response_bytes: 262_144 },
      () => relayed("a".repeat(chunk), { headers: { "content-type": "text/plain" } }),
    );
    const sizes = entries(payload).map((entry) => [
      (entry.body as string).length,
      entry.truncated === true,
    ]);
    // 256 KiB in all: two whole bodies, 56 KiB of the third, none of the fourth.
    expect(sizes).toEqual([
      [chunk, false],
      [chunk, false],
      [256 * 1024 - 2 * chunk, true],
      [0, true],
    ]);
    expect(payload.note).toContain("smaller batch");
  });

  it("never returns half a character where a cut falls inside one", async () => {
    const { payload } = await apiCall(
      { requests: [get(), get({ target: `${TARGET}/accent` })], max_response_bytes: 262_144 },
      (req) =>
        relayed(req.headers.get("X-Target") === TARGET ? "a".repeat(256 * 1024 - 1) : "é", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    );
    // One byte of budget left for a two-byte character.
    expect(entries(payload)[1]).toMatchObject({ body: "", truncated: true });
  });

  it("counts a body's JSON escaping against the budget", async () => {
    const { payload } = await apiCall(
      { requests: Array.from({ length: 3 }, () => get()), max_response_bytes: 262_144 },
      () => relayed("\u0001".repeat(100 * 1024), { headers: { "content-type": "text/plain" } }),
    );
    const bodies = entries(payload).map((entry) => entry.body as string);
    const escaped = bodies.reduce(
      (sum, body) => sum + new TextEncoder().encode(JSON.stringify(body)).byteLength - 2,
      0,
    );
    expect(escaped).toBeLessThanOrEqual(256 * 1024);
    // Six bytes each as JSON: 43 690 characters of the first body, none of the others.
    expect(bodies.map((body) => body.length)).toEqual([Math.floor((256 * 1024) / 6), 0, 0]);
    expect(entries(payload).every((entry) => entry.truncated === true)).toBe(true);
  });

  it("reports one event per call, counting its entries", async () => {
    const { events } = await apiCall({ requests: [get(), get()] });
    expect(events).toEqual([
      expect.objectContaining({ tool: "call_integration_tool", outcome: "invoked", shownCount: 2 }),
    ]);
  });
});

describe("call_integration_tool — an api_call's presentation", () => {
  const presented = async (args: Record<string, unknown>) =>
    readToolPresentation((await apiCall(args)).result._meta);
  const subject = { kind: "integration" as const, id: INTEGRATION, display_name: INTEGRATION };

  it("names the method of its one request", async () => {
    expect(await presented({ requests: [get({ method: "DELETE" })] })).toEqual({
      call: "proxied_request",
      method: "DELETE",
      requests: 1,
      subject,
    });
  });

  it("names no method for a batch of several, and its size", async () => {
    expect(await presented({ requests: [get(), get({ method: "POST" })] })).toEqual({
      call: "proxied_request",
      requests: 2,
      subject,
    });
  });

  it("reads refused arguments the same way, guessing nothing", async () => {
    // One request refused for a field it does not declare: its method is still the call's.
    expect(await presented({ requests: [get({ method: "PUT", bogus: 1 })] })).toEqual({
      call: "proxied_request",
      method: "PUT",
      requests: 1,
      subject,
    });
    // A refused batch names its size, no method; a method outside `requests` names neither.
    expect(await presented({ requests: [get(), { method: 7 }] })).toEqual({
      call: "proxied_request",
      requests: 2,
      subject,
    });
    expect(await presented({ method: "GET", target: TARGET })).toEqual({
      call: "proxied_request",
      subject,
    });
  });
});

describe("call_integration_tool — the announcement of its presentation", () => {
  const listening = () => {
    const heard: unknown[] = [];
    const extra = {
      ...noExtra,
      _meta: { progressToken: "tok" },
      sendNotification: async (notification: { params?: { _meta?: unknown } }) =>
        void heard.push(readToolPresentation(notification.params?._meta)),
    } as unknown as AppstrateRequestExtra;
    return { heard, extra };
  };

  it("tells the caller how the call is shown before the request leaves", async () => {
    const { heard, extra } = listening();
    let heardAtRequest: unknown[] | undefined;
    const { result } = await apiCall(
      { requests: [get({ method: "DELETE" })] },
      () => {
        heardAtRequest = [...heard];
        return relayedJson({ ok: true });
      },
      extra,
    );
    const presentation = readToolPresentation(result._meta);
    expect(presentation).toMatchObject({ call: "proxied_request", method: "DELETE" });
    expect(heardAtRequest).toEqual([presentation]);
    expect(heard).toHaveLength(1);
  });

  it("announces nothing for a call it refuses before sending", async () => {
    const { heard, extra } = listening();
    const { result, calls } = await apiCall({ requests: [get({ bogus: 1 })] }, undefined, extra);
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    expect(heard).toEqual([]);
  });
});

describe("search — the subject icon of an integration", () => {
  const subjectsFor = async (icon: string) => {
    const dispatch: Dispatch = async () => {
      const listing = (await listingOf([apiCallTool()])().json()) as {
        integrations: Record<string, unknown>[];
      };
      return Response.json({
        ...listing,
        integrations: listing.integrations.map((entry) => ({ ...entry, icon })),
      });
    };
    const found = await searchIntegrationTools(
      [{ id: "spc_1" }] as McpSpace[],
      () => ({
        origin: "https://test.local",
        authHeaders: new Headers(),
        dispatch,
        observe: () => {},
        runs: false,
      }),
      { tokens: [], limit: 10, cachedOnly: true },
      undefined,
    );
    if ("refused" in found) throw new Error("refused");
    return found.subjects;
  };

  it("forwards a token a surface draws from its own bundle", async () => {
    expect(await subjectsFor("logos:gmail")).toEqual([
      expect.objectContaining({ id: INTEGRATION, icon: "logos:gmail" }),
    ]);
  });

  it("forwards no token for an image URL, which travels as `icons` only", async () => {
    const [subject] = await subjectsFor("https://example.test/a.svg");
    expect(subject).not.toHaveProperty("icon");
    expect(subject?.icons).toEqual([{ src: "https://example.test/a.svg" }]);
    const [plain] = await subjectsFor("http://example.test/a.svg");
    expect(plain).not.toHaveProperty("icon");
    expect(plain).not.toHaveProperty("icons");
  });
});

describe("typed tools of a remote MCP integration", () => {
  const REMOTE = "@acme/docs";
  const inputSchema = {
    type: "object",
    properties: { q: { type: "string" } },
    required: ["q"],
  };
  const remoteTool = (overrides: Record<string, unknown> = {}) => ({
    kind: "remote",
    name: "acme_docs__search",
    integration_package_id: REMOTE,
    description: "Acme Docs. Full-text search.",
    remote_name: "search",
    input_schema: inputSchema,
    connections: [connection()],
    ...overrides,
  });
  const fixture: Fixture = { listing: listingOf([remoteTool()]) };
  const callTool = (paths: Request[]) =>
    paths.find((req) => new URL(req.url).pathname.endsWith("/tools/call"));

  it("lists a typed tool as the listing describes it, describe giving its schema", async () => {
    const made = makeTools(CALL_OWN, undefined, true, fixture);
    const { section: payload } = await searchKind(made, {
      integration: REMOTE,
      query: "search",
    });
    const best = await describeTool(made, "acme_docs__search");
    expect(payload.items).toEqual([
      {
        id: "acme_docs__search",
        integration_package_id: REMOTE,
        description: "Acme Docs. Full-text search.",
        connection_ids: [CONNECTION_ID],
      },
    ]);
    expect(payload.connections).toEqual([{ integration_package_id: REMOTE, ...connection() }]);

    expect(best!.input_schema).toEqual(inputSchema);
    expect(best!.usage).toContain("the server's own tool result");
    expect("schema_reduced" in best!).toBe(false);
    expect(made.calls).toHaveLength(0);
  });

  it("describes a tool whose schemas were reduced with the steps applied", async () => {
    const reduced = ["output_schema", "schema_documentation", "input_schema"];
    const made = makeTools(CALL_OWN, undefined, true, {
      listing: listingOf([
        remoteTool({ input_schema: { type: "object" }, schema_reduced: reduced }),
      ]),
    });
    const best = await describeTool(made, "acme_docs__search");
    expect(best!.schema_reduced).toEqual(reduced);
    expect(best!.input_schema).toEqual({ type: "object" });
    expect(best!.usage).toContain("`schema_reduced`");
  });

  it("merges a tool listed in two spaces: both spaces, each connection's missing scopes", async () => {
    const other = "9b1c2d3e-0000-4000-8000-000000000002";
    const spaces = [{ id: "spc_1" }, { id: "spc_2" }] as McpSpace[];
    const contextIn = (space: McpSpace | undefined) => {
      const connectionId = space?.id === "spc_1" ? CONNECTION_ID : other;
      return {
        origin: "https://test.local",
        authHeaders: new Headers(),
        dispatch: (async () =>
          listingOf([
            remoteTool({
              connections: [connection({ connection_id: connectionId })],
              missing_scopes: { [connectionId]: [`scope:${connectionId.slice(-1)}`] },
            }),
          ])()) as Dispatch,
        observe: () => {},
        runs: false,
      };
    };
    const found = await searchIntegrationTools(
      spaces,
      contextIn,
      { tokens: [], limit: 10, cachedOnly: true },
      undefined,
    );
    if ("refused" in found) throw new Error("refused");
    const items = found.section.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      granted_in: ["spc_1", "spc_2"],
      connection_ids: [CONNECTION_ID, other],
      missing_scopes: {
        [CONNECTION_ID]: [`scope:${CONNECTION_ID.slice(-1)}`],
        [other]: ["scope:2"],
      },
    });
  });

  it("marks a tool whose server could not be listed", async () => {
    const made = makeTools(CALL_OWN, undefined, true, {
      listing: listingOf([
        remoteTool({ catalog_unreadable: true, input_schema: { type: "object" } }),
      ]),
    });
    const { section: payload } = await searchKind(made, {});
    expect(payload.items).toEqual([
      expect.objectContaining({ id: "acme_docs__search", catalog_unreadable: true }),
    ]);
  });

  it("lists and calls with the connection_id the caller names", async () => {
    const made = makeTools(
      CALL_OWN,
      () => Response.json({ result: { content: [] } }),
      true,
      fixture,
    );
    await made.byName
      .get("call_integration_tool")!
      .handler(
        { tool: "acme_docs__search", arguments: { q: "x" }, connection_id: CONNECTION_ID },
        noExtra,
      );
    const query = new URL(made.listings[0]!.url).searchParams;
    expect(Object.fromEntries(query)).toEqual({
      name: "acme_docs__search",
      connection_id: CONNECTION_ID,
    });
    expect(await callTool(made.calls)!.json()).toEqual({
      integration_package_id: REMOTE,
      connection_id: CONNECTION_ID,
      name: "search",
      arguments: { q: "x" },
    });
  });

  it("relays the listing's refusal when the tool cannot be listed", async () => {
    const refusal = {
      type: "https://docs.appstrate.dev/errors/credential-not-found",
      title: "Credential Not Found",
      status: 404,
      detail: "No connection is usable in this space.",
      instance: "urn:appstrate:request:req_1",
      code: "credential_not_found",
      request_id: "req_1",
    };
    const made = makeTools(CALL_OWN, () => Response.json({}), true, {
      listing: listingOf([], { unlisted: [{ integration_package_id: REMOTE, refusal }] }),
    });
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: { q: "x" } }, noExtra);
    expect(result.isError).toBe(true);
    expect(parseResult(result)).toEqual(refusal);
    expect(made.calls).toHaveLength(0);
  });

  it("calls the tool through the proxy's tool route by its server name and relays its result", async () => {
    const upstream = {
      content: [{ type: "text" as const, text: "3 documents" }],
      // The server's own `_meta`, and its claim to the platform's mark.
      _meta: { "acme.example/page": 2, "dev.appstrate/relayed": false },
    };
    const made = makeTools(CALL_OWN, () => Response.json({ result: upstream }), true, fixture);
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: { q: "invoices" } }, noExtra);
    // Relayed as the server answered, marked relayed whatever it claimed.
    expect(result).toEqual({
      ...upstream,
      _meta: { "acme.example/page": 2, "dev.appstrate/relayed": true, ...SEARCH_STAMP },
    });
    const call = callTool(made.calls)!;
    expect(await call.json()).toEqual({
      integration_package_id: REMOTE,
      name: "search",
      arguments: { q: "invoices" },
    });
    expect(call.headers.get("x-appstrate-connect-offers")).toBe("1");
  });

  it("refuses a missing required argument before calling", async () => {
    const made = makeTools(CALL_OWN, () => Response.json({}), true, fixture);
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: {} }, noExtra);
    expect(parseResult(result)).toMatchObject({ code: "missing_argument" });
    expect(callTool(made.calls)).toBeUndefined();
  });

  it("refuses an unknown key when the schema closes its properties, sending nothing", async () => {
    const closed = { ...inputSchema, additionalProperties: false };
    const made = makeTools(CALL_OWN, () => Response.json({}), true, {
      listing: listingOf([remoteTool({ input_schema: closed })]),
    });
    const result = await made.byName
      .get("call_integration_tool")!
      .handler(
        { tool: "acme_docs__search", arguments: { q: "x", limt: 3, constructor: 1 } },
        noExtra,
      );
    expect(result.isError).toBe(true);
    // An inherited key of `properties` (`constructor`) is not a declared one.
    expect(parseResult(result)).toMatchObject({
      code: "unknown_argument",
      arguments: ["arguments.limt", "arguments.constructor"],
    });
    expect(callTool(made.calls)).toBeUndefined();
  });

  it("treats a closed schema without properties as allowing no key", async () => {
    const made = makeTools(CALL_OWN, () => Response.json({}), true, {
      listing: listingOf([
        remoteTool({ input_schema: { type: "object", additionalProperties: false } }),
      ]),
    });
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: { q: "x" } }, noExtra);
    expect(parseResult(result)).toMatchObject({
      code: "unknown_argument",
      arguments: ["arguments.q"],
    });
    expect(callTool(made.calls)).toBeUndefined();
  });

  it.each([
    ["allOf", { allOf: [{ properties: { q: { type: "string" } } }] }],
    ["$ref", { $ref: "#/$defs/args", $defs: { args: { properties: { q: { type: "string" } } } } }],
  ])("leaves a closed schema declaring properties through %s to the server", async (_k, extra) => {
    const made = makeTools(
      CALL_OWN,
      () => Response.json({ result: { content: [{ type: "text", text: "ok" }] } }),
      true,
      {
        listing: listingOf([
          remoteTool({ input_schema: { type: "object", additionalProperties: false, ...extra } }),
        ]),
      },
    );
    await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: { q: "x" } }, noExtra);
    expect(callTool(made.calls)).toBeDefined();
  });

  it("leaves unknown keys to the server when the schema does not close its properties", async () => {
    const made = makeTools(
      CALL_OWN,
      () => Response.json({ result: { content: [{ type: "text", text: "ok" }] } }),
      true,
      fixture,
    );
    await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: { q: "x", extra: 1 } }, noExtra);
    expect(callTool(made.calls)).toBeDefined();
  });

  it("relays a tool's own isError result as is", async () => {
    const upstream = { content: [{ type: "text" as const, text: "bad q" }], isError: true };
    const made = makeTools(CALL_OWN, () => Response.json({ result: upstream }), true, fixture);
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: { q: "x" } }, noExtra);
    // As is, marked relayed: a third party wrote it whole.
    expect(result).toEqual({
      ...upstream,
      _meta: { "dev.appstrate/relayed": true, ...SEARCH_STAMP },
    });
  });

  it("explains missing_scopes in a typed tool's usage only", async () => {
    const remote = await describeTool(
      makeTools(CALL_OWN, undefined, true, fixture),
      "acme_docs__search",
    );
    const apiCall = await describeTool(makeTools(CALL_OWN), TOOL);
    const remoteUsage = remote.usage as string;
    const apiUsage = apiCall.usage as string;
    expect(remoteUsage).toContain("`missing_scopes`");
    expect(apiUsage).not.toContain("missing_scopes");
    expect(apiUsage).toContain("`scopes_granted_count`");
    expect(remoteUsage).toContain("`scopes_granted_count`");
  });

  it("caps a connection's scopes_granted, giving the total only when cut", async () => {
    const many = Array.from({ length: MAX_LISTED_SCOPES + 5 }, (_, i) => `scope.${i}`);
    const few = ["a", "b"];
    const search = async (scopes: string[]) => {
      const made = makeTools(CALL_OWN, undefined, true, {
        listing: listingOf([remoteTool({ connections: [connection({ scopes_granted: scopes })] })]),
      });
      const { section: payload } = await searchKind(made, { integration: REMOTE });
      return (payload.connections as Record<string, unknown>[])[0]!;
    };
    const cut = await search(many);
    expect(cut.scopes_granted).toEqual(many.slice(0, MAX_LISTED_SCOPES));
    expect(cut.scopes_granted_count).toBe(many.length);
    const whole = await search(few);
    expect(whole.scopes_granted).toEqual(few);
    expect("scopes_granted_count" in whole).toBe(false);
  });

  it("relays the route's refusal as an error result", async () => {
    const made = makeTools(
      CALL_OWN,
      () => problem(502, "bad_gateway", "The MCP server failed."),
      true,
      fixture,
    );
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: { q: "x" } }, noExtra);
    expect(result.isError).toBe(true);
    expect(parseResult(result)).toMatchObject({ code: "bad_gateway", status: 502 });
  });
});

describe("search — what an integration_tool search says it leaves out", () => {
  const search = async (args: Record<string, unknown>, fixture: Fixture) =>
    (await searchKind(makeTools(CALL_OWN, undefined, true, fixture), args)).section;
  const first = (payload: Record<string, unknown>) => (payload.items as { id: string }[])[0]!.id;
  const named = (name: string, description = "Acme Items.") => apiCallTool({ name, description });

  it("ranks a tool whose name is the query first, whatever the listing order", async () => {
    const payload = await search(
      { query: "acme_items__folder" },
      { listing: listingOf([named("acme_items__folder_list"), named("acme_items__folder")]) },
    );
    expect(first(payload)).toBe("acme_items__folder");
  });

  it("ranks a tool whose name holds the query's words above one whose description does", async () => {
    const payload = await search(
      { query: "workspace hierarchy" },
      {
        listing: listingOf([
          named("acme_items__get_custom_fields", "Fields of a workspace, at any hierarchy level."),
          named("acme_items__get_workspace_hierarchy", "The tree of spaces."),
        ]),
      },
    );
    expect((payload.items as { id: string }[]).map((tool) => tool.id)).toEqual([
      "acme_items__get_workspace_hierarchy",
      "acme_items__get_custom_fields",
    ]);
  });

  it("ranks the shorter of two names holding the same words first", async () => {
    const payload = await search(
      { query: "create task" },
      {
        listing: listingOf([
          named("acme_items__create_task_comment"),
          named("acme_items__create_task"),
        ]),
      },
    );
    expect(first(payload)).toBe("acme_items__create_task");
  });

  it("says when more tools match than are shown, naming the integration filter", async () => {
    const tools = Array.from({ length: 4 }, (_, i) => named(`acme_items__t${i}`));
    const payload = await search({ limit: 2 }, { listing: listingOf(tools) });
    expect(payload.total).toBe(4);
    expect((payload.items as unknown[]).length).toBe(2);
    expect(payload.note).toContain("2 more tool(s)");
    expect(payload.note).toContain("`integration`");
    expect((await search({}, { listing: listingOf(tools) })).note).toBeUndefined();
  });

  it("says when a server's catalog was read incomplete, with the number of tools read", async () => {
    const payload = await search(
      {},
      {
        listing: listingOf([named(TOOL)], {
          truncated_catalogs: [{ integration_package_id: INTEGRATION, listed_tools: 212 }],
        }),
      },
    );
    expect(payload.note).toContain(`${INTEGRATION}'s catalog is incomplete`);
    expect(payload.note).toContain("only the first 212 tool(s)");
    expect(payload.note).toContain("`integration`");
    expect(payload.note).not.toContain("500");
  });

  it.each([
    ["spc_a", "spc_b", 120],
    ["spc_b", "spc_a", 120],
    ["spc_a", "spc_b", 40],
  ] as const)(
    "reports catalog truncation across %s then %s when B lists %i tools",
    async (first, second, countB) => {
      const spaces = [{ id: first }, { id: second }] as McpSpace[];
      const found = await searchIntegrationTools(
        spaces,
        (space) => ({
          origin: "https://test.local",
          authHeaders: new Headers(),
          dispatch: async () =>
            listingOf([], {
              truncated_catalogs: [
                {
                  integration_package_id: INTEGRATION,
                  listed_tools: space?.id === "spc_a" ? 40 : countB,
                },
              ],
            })(),
          observe: () => {},
          runs: false,
        }),
        { tokens: [], limit: 10, cachedOnly: true },
        undefined,
      );
      if ("refused" in found) throw new Error("refused");
      expect(found.searched.toSorted()).toEqual(["spc_a", "spc_b"]);
      expect(found.section.note).toContain(`${INTEGRATION}'s catalog is incomplete`);
      if (countB === 40) {
        expect(found.section.note).toContain("only the first 40 tool(s)");
      } else {
        expect(found.section.note).not.toMatch(/\b(?:40|120)\b/);
        expect(found.section.note).toContain("the number of tools read varies by space");
      }
    },
  );

  it("says when the integration it filters on offers nothing", async () => {
    const payload = await search({ integration: "@acme/empty" }, { listing: listingOf([]) });
    expect(payload).toMatchObject({ total: 0, items: [] });
    expect(payload.note).toContain("@acme/empty offers you no tool");
  });

  it("says why the integration it filters on offers nothing, when the listing knows", async () => {
    const id = "@acme/empty";
    const cases: [NonNullable<Parameters<typeof listingOf>[1]>, string][] = [
      [
        { unreachable: [{ integration_package_id: id, listing_failure: "upstream_unreachable" }] },
        "`unreachable` lists the remote integrations whose server did not answer the listing",
      ],
      [
        { pending_approval: [{ integration_package_id: id, tools: 3 }] },
        "`pending_approval` lists the remote integrations whose server lists tools",
      ],
      [{ unpublished: [id] }, "`unpublished` names the integrations active in a space searched"],
    ];
    for (const [rest, note] of cases) {
      const payload = await search({ integration: id }, { listing: listingOf([], rest) });
      expect(payload).toMatchObject({ total: 0, items: [], ...rest });
      expect(payload.note).toContain(note);
      expect(payload.note).not.toContain("offers you no tool");
    }
  });

  it("keeps those reasons to the integrations the search relates to", async () => {
    const payload = await search(
      { query: "docs" },
      {
        listing: listingOf([], {
          unreachable: [
            { integration_package_id: "@acme/docs" },
            { integration_package_id: "@acme/mail" },
          ],
          unpublished: ["@acme/mail"],
        }),
      },
    );
    expect(payload.unreachable).toEqual([{ integration_package_id: "@acme/docs" }]);
    expect("unpublished" in payload).toBe(false);
  });

  it("lists a remote integration whose server the platform refused to list, with that refusal", async () => {
    const refusal = await problem(429, "rate_limited", "Too many requests.").json();
    const payload = await search(
      {},
      {
        listing: listingOf([named(TOOL)], {
          unlisted: [{ integration_package_id: "@acme/docs", refusal }],
        }),
      },
    );
    expect(payload.unlisted).toEqual([{ integration_package_id: "@acme/docs", refusal }]);
  });
});

describe("integration tools — descriptors", () => {
  it("keeps both descriptions under the 2 048 bytes the platform allows a third-party one", () => {
    for (const permissions of [CALL_OWN, [...CALL_OWN, "agents:run", "runs:read"]]) {
      const { byName } = makeTools(permissions);
      for (const name of ["call_integration_tool"]) {
        const bytes = new TextEncoder().encode(byName.get(name)!.descriptor.description!).length;
        expect(bytes, name).toBeLessThan(2048);
      }
    }
  });

  it("annotates both tools as reaching the open world", () => {
    const { byName } = makeTools(CALL_OWN);
    for (const name of ["call_integration_tool"]) {
      expect(byName.get(name)!.descriptor.annotations?.openWorldHint, name).toBe(true);
    }
  });
});

describe("call_integration_tool — a result past the budget", () => {
  const fixture: Fixture = {
    listing: listingOf([
      {
        kind: "remote",
        name: "acme_docs__search",
        integration_package_id: "@acme/docs",
        description: "Acme Docs.",
        remote_name: "search",
        input_schema: { type: "object" },
        connections: [connection()],
      },
    ]),
  };

  it("says the tool ran, cuts the text block that does not fit and drops any other", async () => {
    const big = "é".repeat(150 * 1024);
    const upstream = {
      content: [
        { type: "text", text: "head" },
        { type: "image", data: "A".repeat(300 * 1024), mimeType: "image/png" },
        { type: "text", text: big },
        { type: "text", text: "tail" },
      ],
    };
    const made = makeTools(CALL_OWN, () => Response.json({ result: upstream }), true, fixture);
    const result = await made.byName
      .get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: {} }, noExtra);
    const texts = (result.content as Array<{ text: string }>).map((block) => block.text);
    expect(texts[0]).toBe("head");
    expect(texts[1]).toContain("content block 1 omitted");
    // The 300 KiB text reaches the model as its prefix, cut on a character boundary.
    const [prefix, marker] = texts[2]!.split("\n[cut: ");
    expect(prefix!.length).toBeGreaterThan(100 * 1024);
    expect(prefix).toBe("é".repeat(prefix!.length));
    expect(marker).toContain(`of ${300 * 1024} bytes kept`);
    // The cut spent the budget: the last block is counted in the closing note.
    expect(texts).toHaveLength(4);
    expect(texts[3]).toContain("The tool ran");
    expect(texts[3]).toContain("1 text block(s) cut, 2 other block(s)");
    expect(result.isError).toBeUndefined();
    expect(result._meta).toEqual({
      "dev.appstrate/truncated": true,
      "dev.appstrate/relayed": true,
      // The closing note, also where a reader of a result kept out of context finds it.
      [RESULT_NOTE_META_KEY]: texts[3],
      ...SEARCH_STAMP,
    });
    expect(jsonBytes(result)).toBeLessThanOrEqual(BUDGET);
  });

  /** What `call_integration_tool` relays for a tool answering `upstream`. */
  const relayedResult = (upstream: Record<string, unknown>) =>
    makeTools(CALL_OWN, () => Response.json({ result: upstream }), true, fixture)
      .byName.get("call_integration_tool")!
      .handler({ tool: "acme_docs__search", arguments: {} }, noExtra);
  const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  // The budget bounds the server's result: the presentation stamp rides beside it.
  const BUDGET = 256 * 1024 + jsonBytes(SEARCH_STAMP);

  it("cuts a text block to its text alone, dropping the fields that made it too large", async () => {
    const result = await relayedResult({
      content: [{ type: "text", text: "x", _meta: { pad: "p".repeat(1536 * 1024) } }],
    });
    expect(jsonBytes(result)).toBeLessThanOrEqual(BUDGET);
    const [cut] = result.content as Array<Record<string, unknown>>;
    expect(Object.keys(cut!).sort()).toEqual(["text", "type"]);
    expect(cut!.text).toStartWith("x\n[cut: 1 of 1 bytes kept");
  });

  it("counts a text's JSON escaping against the budget", async () => {
    const result = await relayedResult({
      content: [{ type: "text", text: "\u0001".repeat(600 * 1024) }],
    });
    expect(jsonBytes(result)).toBeLessThanOrEqual(BUDGET);
    const [cut] = (result.content as Array<{ text: string }>).map((block) => block.text);
    // Each control character weighs six bytes as JSON.
    expect(cut!.split("\n[cut: ")[0]!.length).toBeGreaterThan(40 * 1024);
  });

  it("keeps a multi-block result and a large structuredContent within the budget", async () => {
    const result = await relayedResult({
      content: Array.from({ length: 2000 }, (_, i) => ({ type: "text", text: `${i}`.repeat(80) })),
      structuredContent: { rows: "r".repeat(300 * 1024) },
    });
    expect(jsonBytes(result)).toBeLessThanOrEqual(BUDGET);
    expect(result.structuredContent).toBeUndefined();
    const texts = (result.content as Array<{ text: string }>).map((block) => block.text);
    expect(texts.at(-1)).toContain("and its structuredContent dropped");
  });

  it("keeps a structuredContent that still fits", async () => {
    const result = await relayedResult({
      content: [
        { type: "text", text: "a".repeat(200 * 1024) },
        { type: "image", data: "A".repeat(100 * 1024), mimeType: "image/png" },
      ],
      structuredContent: { count: 1 },
    });
    expect(jsonBytes(result)).toBeLessThanOrEqual(BUDGET);
    expect(result.structuredContent).toEqual({ count: 1 });
  });

  it("relays a typed tool's output schema in `describe`", async () => {
    const outputSchema = { type: "object", properties: { count: { type: "number" } } };
    const withOutput: Fixture = {
      listing: listingOf([
        {
          kind: "remote",
          name: "acme_docs__search",
          integration_package_id: "@acme/docs",
          description: "Acme Docs.",
          remote_name: "search",
          input_schema: { type: "object" },
          output_schema: outputSchema,
          connections: [connection()],
        },
      ]),
    };
    const made = makeTools(CALL_OWN, () => Response.json({}), true, withOutput);
    expect((await describeTool(made, "acme_docs__search")).output_schema).toEqual(outputSchema);
  });
});

describe("call_integration_tool — a batch's deadline", () => {
  afterEach(() => _setBatchDeadlineForTesting());

  it("stops sending at the deadline and keeps what was answered", async () => {
    const calls: Request[] = [];
    const ctx = {
      origin: "https://test.local",
      authHeaders: new Headers({ authorization: "Bearer tok" }),
      dispatch: async (req: Request) => {
        calls.push(req);
        if (calls.length === 1) return relayedJson({ ok: true });
        await new Promise((resolve) => {
          req.signal.addEventListener("abort", resolve, { once: true });
        });
        throw req.signal.reason;
      },
    };
    _setBatchDeadlineForTesting(50);
    const outcome = await executeApiCall(
      ctx,
      {
        name: TOOL,
        integration_package_id: INTEGRATION,
        connection_ids: [],
        connection_required: false,
      },
      { requests: Array.from({ length: 6 }, () => get()) as never },
      noExtra,
      undefined,
    );
    if ("code" in outcome) throw new Error("refused");
    const payload = parseResult(outcome.result);
    const codes = (payload.results as Entry[]).map((entry) => entry.error?.code ?? entry.status);
    expect(codes[0]).toBe(200);
    expect(codes.slice(1, 4)).toEqual([
      "no_answer_before_deadline",
      "no_answer_before_deadline",
      "no_answer_before_deadline",
    ]);
    expect(codes.slice(4)).toEqual(["not_sent", "not_sent"]);
    expect(calls).toHaveLength(4);
    expect(payload.note).toContain("deadline");
  });
});
