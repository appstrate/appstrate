// SPDX-License-Identifier: Apache-2.0

/**
 * The agent launch prompts, with the routes faked behind the dispatch: which
 * spaces and agents get a prompt, how names collide, and what `prompts/get`
 * answers. The routes' own guards are the integration suite's.
 */

import { describe, expect, it } from "bun:test";
import {
  AGENT_PROMPT_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  type AppstrateRequestExtra,
} from "@appstrate/mcp-transport";
import {
  buildAgentPromptProvider,
  type PromptSpace,
} from "../../../../src/modules/mcp/agent-prompts.ts";

const noExtra = {} as unknown as AppstrateRequestExtra;

interface FakeAgent {
  id: string;
  /**
   * Absent: nothing published — the listing says `published: false` and the
   * detail route answers the draft.
   */
  version?: string;
  /** The home; where the caller writes it, the detail answers the draft. */
  home?: string;
  display_name?: string;
  description?: string;
  icon?: string;
  color?: string;
  /** The index rows' entries, malformed ones included. */
  integrations?: unknown[];
  input?: Record<string, unknown>;
}

const EMPTY_INPUT = { schema: { type: "object", properties: {} }, values: {}, locked_fields: [] };

/** `GET /api/agents` and the agent detail per space, keyed by the `x-space-id` header. */
function fakeDispatch(
  agentsBySpace: Record<string, FakeAgent[]>,
  writable: readonly string[] = [],
) {
  const requests: { spaceId: string | null; path: string }[] = [];
  const dispatch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const spaceId = request.headers.get("x-space-id");
    requests.push({ spaceId, path: `${url.pathname}${url.search}` });
    const agents = agentsBySpace[spaceId ?? ""];
    if (!agents) return Response.json({ code: "forbidden" }, { status: 403 });
    if (url.pathname === "/api/agents") {
      return Response.json({
        object: "list",
        data: agents.map((agent) => ({
          id: agent.id,
          display_name: agent.display_name,
          description: agent.description ?? "",
          icon: agent.icon ?? null,
          color: agent.color ?? null,
          integrations: agent.integrations ?? [],
          // The draft manifest's version: present whether or not anything is published.
          version: "0.0.1",
          published: agent.version !== undefined,
          home_space_id: agent.home ?? null,
        })),
      });
    }
    const match = /^\/api\/packages\/agents\/(@[^/]+)\/([^/]+)$/.exec(url.pathname);
    const agent = agents.find((a) => match && a.id === `${match[1]}/${match[2]}`);
    if (!agent) return Response.json({ code: "agent_not_found" }, { status: 404 });
    // The route's default definition: the draft to who may write it, else the published one.
    const draft = !agent.version || (agent.home === spaceId && writable.includes(agent.home));
    return Response.json({
      id: agent.id,
      definition: draft ? "draft" : "published",
      version: draft ? "0.0.1" : agent.version,
      display_name: agent.display_name,
      description: agent.description ?? "",
      input: agent.input ?? EMPTY_INPUT,
    });
  };
  return { dispatch, requests };
}

const space = (id: string, name: string, runs = true, writes = false): PromptSpace => ({
  id,
  name,
  surface: { runs },
  permissions: new Set(writes ? ["agents:write"] : []),
});

function provider(
  spaces: PromptSpace[],
  agentsBySpace: Record<string, FakeAgent[]>,
  namesSpace = true,
) {
  const fake = fakeDispatch(
    agentsBySpace,
    spaces.filter((s) => s.permissions.has("agents:write")).map((s) => s.id),
  );
  return {
    prompts: buildAgentPromptProvider({
      origin: "http://localhost:3000",
      authHeaders: new Headers({ authorization: "Bearer test" }),
      dispatchIn: (spaceId) => (request) => {
        request.headers.set("x-space-id", spaceId);
        return fake.dispatch(request);
      },
      spaces,
      namesSpace,
    }),
    requests: fake.requests,
  };
}

async function textOf(
  prompts: ReturnType<typeof provider>["prompts"],
  name: string,
  args: Record<string, string> = {},
) {
  const result = await prompts.get(name, args, noExtra);
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0]!.role).toBe("user");
  const content = result.messages[0]!.content;
  if (content.type !== "text") throw new Error("expected a text message");
  return content.text;
}

describe("agent prompts — prompts/list", () => {
  it("lists one prompt per agent to launch, only in spaces where the caller can run", async () => {
    const { prompts, requests } = provider(
      [space("spc_a", "Alpha"), space("spc_b", "Beta", false)],
      {
        spc_a: [
          { id: "@acme/writer", version: "1.2.0", display_name: "Writer", description: "Writes." },
          { id: "@acme/unpublished" },
        ],
        spc_b: [{ id: "@acme/reader", version: "1.0.0" }],
      },
    );
    const listed = await prompts.list(noExtra);
    expect(listed).toEqual([
      {
        name: "run-writer",
        title: "Writer",
        description: 'Launches a metered run of the Appstrate agent "Writer": Writes.',
        arguments: [expect.objectContaining({ name: "request", required: false })],
        _meta: {
          [AGENT_PROMPT_META_KEY]: {
            packageId: "@acme/writer",
            spaceId: "spc_a",
            icon: null,
            color: null,
            integrations: [],
          },
        },
      },
    ]);
    // One listing read for the one space with `start_run`: no agent detail, no other space.
    expect(requests).toEqual([{ spaceId: "spc_a", path: "/api/agents" }]);
  });

  it("carries the agent's icon, colour and integrations in the prompt's _meta", async () => {
    const { prompts } = provider([space("spc_a", "Alpha")], {
      spc_a: [
        {
          id: "@acme/writer",
          version: "1.0.0",
          icon: "lucide:bot",
          color: "teal",
          integrations: [
            { id: "@acme/gmail", name: "Gmail", icon: "logos:gmail", required: true },
            // Malformed entries, an empty id included, are dropped alone.
            { id: "", name: "Ghost", icon: null, required: false },
            { id: "@acme/broken", icon: null },
          ],
        },
      ],
    });
    const [listed] = await prompts.list(noExtra);
    // The index's entry as the tile stack draws it: its `required` stays the index's business.
    expect(listed!._meta).toEqual({
      [AGENT_PROMPT_META_KEY]: {
        packageId: "@acme/writer",
        spaceId: "spc_a",
        icon: "lucide:bot",
        color: "teal",
        integrations: [{ id: "@acme/gmail", name: "Gmail", icon: "logos:gmail" }],
      },
    });
  });

  it("names in each prompt's _meta the space whose install it describes", async () => {
    const gmail = { id: "@acme/gmail", name: "Gmail", icon: null, required: true };
    const slack = { id: "@acme/slack", name: "Slack", icon: null, required: true };
    const { prompts } = provider([space("spc_a", "Alpha"), space("spc_b", "Beta")], {
      spc_a: [{ id: "@acme/writer", version: "1.0.0", integrations: [gmail] }],
      spc_b: [{ id: "@acme/writer", version: "1.0.0", integrations: [slack] }],
    });
    const listed = await prompts.list(noExtra);
    expect(
      listed.map((prompt) => {
        const meta = prompt._meta?.[AGENT_PROMPT_META_KEY] as {
          spaceId: string;
          integrations: { id: string }[];
        };
        return [prompt.name, meta.spaceId, meta.integrations.map((i) => i.id)];
      }),
    ).toEqual([
      ["run-writer", "spc_a", ["@acme/gmail"]],
      ["run-beta-writer", "spc_b", ["@acme/slack"]],
    ]);
  });

  it("lists nothing when the caller can run in no space", async () => {
    const { prompts, requests } = provider([space("spc_a", "Alpha", false)], {
      spc_a: [{ id: "@acme/writer", version: "1.0.0" }],
    });
    expect(await prompts.list(noExtra)).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("lists nothing for a space whose agent listing the route refuses", async () => {
    const { prompts } = provider([space("spc_denied", "Denied")], {});
    expect(await prompts.list(noExtra)).toEqual([]);
  });

  it("keeps launch prompt names under permutations of the returned agents within each space", async () => {
    const spaces = [space("spc_a", "Alpha"), space("spc_b", "Beta Team")];
    const writer = { id: "@acme/writer", version: "1.0.0" };
    const other = { id: "@other/writer", version: "2.0.0" };
    for (const agents of [
      [writer, other],
      [other, writer],
    ]) {
      const { prompts } = provider(spaces, { spc_a: [writer], spc_b: agents });
      expect((await prompts.list(noExtra)).map((p) => p.name)).toEqual([
        "run-writer",
        "run-beta-team-writer",
        "run-other-writer",
      ]);
      expect(await textOf(prompts, "run-beta-team-writer")).toContain('"space_id":"spc_b"');
      expect(await textOf(prompts, "run-other-writer")).toContain('"scope":"@other"');
    }
  });

  it("names no space_id on a connection pinned to one space, whose tools refuse it", async () => {
    const { prompts } = provider(
      [space("spc_a", "Alpha")],
      { spc_a: [{ id: "@acme/writer", version: "1.0.0" }] },
      false,
    );
    expect(await textOf(prompts, "run-writer")).not.toContain("space_id");
  });

  it("names only agents to launch: an unpublished namesake in an earlier space claims nothing", async () => {
    const { prompts } = provider([space("spc_a", "Alpha"), space("spc_b", "Beta")], {
      spc_a: [{ id: "@draft/writer", home: "spc_a" }],
      spc_b: [{ id: "@acme/writer", version: "1.0.0" }],
    });
    expect((await prompts.list(noExtra)).map((p) => p.name)).toEqual(["run-writer"]);
    expect(await textOf(prompts, "run-writer")).toContain('"space_id":"spc_b"');
  });

  it("names an unpublished agent to who may write it, in its home alone", async () => {
    const draft = { id: "@acme/writer", home: "spc_a" };
    const { prompts } = provider(
      [space("spc_a", "Alpha", true, true), space("spc_b", "Beta", true, true)],
      { spc_a: [draft], spc_b: [draft] },
    );
    expect((await prompts.list(noExtra)).map((p) => p.name)).toEqual(["run-writer"]);
    expect(await textOf(prompts, "run-writer")).toContain('"version":"draft"');
  });
});

describe("agent prompts — prompts/get", () => {
  const fileInput = {
    schema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        tone: { type: "string" },
        secret: { type: "string" },
        doc: { type: "string", format: "uri", contentMediaType: "application/pdf" },
      },
      required: ["topic"],
    },
    values: { tone: "STORED-TONE-VALUE", secret: "STORED-SECRET-VALUE" },
    locked_fields: ["secret"],
  };

  it("renders the launch instructions with the contract and the request", async () => {
    const { prompts } = provider([space("spc_a", "Alpha")], {
      spc_a: [{ id: "@acme/writer", version: "1.2.0", input: fileInput }],
    });
    const text = await textOf(prompts, "run-writer", { request: "a post about MCP" });
    expect(text).toContain("# Run Appstrate agent `@acme/writer` version `1.2.0`");
    expect(text).toContain(
      '{"kind":"agent","scope":"@acme","name":"writer","version":"1.2.0","input":{},"space_id":"spc_a"}',
    );
    expect(text).toContain("this server's `start_run` tool");
    expect(text).not.toContain("mcp__");
    expect(text).toContain("`createUpload`");
    expect(text).toContain('"locked": [\n      "secret"\n    ]');
    expect(text).toContain('"prefilled": [\n      "tone"\n    ]');
    expect(text.endsWith("## Request\n\na post about MCP\n")).toBe(true);
    // Which fields hold a stored value, never the value.
    expect(text).not.toContain("STORED-TONE-VALUE");
    expect(text).not.toContain("STORED-SECRET-VALUE");
  });

  it("launches the draft for who may write the agent, its published version elsewhere", async () => {
    const agent = { id: "@acme/writer", version: "1.2.0", home: "spc_a" };
    const { prompts } = provider([space("spc_a", "Alpha", true, true), space("spc_b", "Beta")], {
      spc_a: [agent],
      spc_b: [agent],
    });
    const draft = await textOf(prompts, "run-writer");
    expect(draft).toContain("# Run Appstrate agent `@acme/writer` version `draft`");
    expect(draft).toContain('"version":"draft","input":{},"space_id":"spc_a"');
    expect(await textOf(prompts, "run-beta-writer")).toContain(
      '"version":"1.2.0","input":{},"space_id":"spc_b"',
    );
  });

  it("omits the upload step without a file field and marks an absent request", async () => {
    const { prompts, requests } = provider([space("spc_a", "Alpha")], {
      spc_a: [
        { id: "@acme/writer", version: "1.0.0" },
        { id: "@acme/reader", version: "1.0.0" },
      ],
    });
    const text = await textOf(prompts, "run-writer");
    expect(text).not.toContain("createUpload");
    expect(text.endsWith("## Request\n\n(none)\n")).toBe(true);
    // The listing to resolve the name, then the requested agent's detail only.
    expect(requests.map((r) => r.path)).toEqual([
      "/api/agents",
      "/api/packages/agents/@acme/writer",
    ]);
  });

  it("answers an unknown and an unpublished agent with the same invalid-params error", async () => {
    const { prompts } = provider([space("spc_a", "Alpha"), space("spc_b", "Beta", false)], {
      spc_a: [{ id: "@acme/unpublished" }],
      spc_b: [{ id: "@acme/reader", version: "1.0.0" }],
    });
    for (const name of ["run-unpublished", "run-reader", "run-nothing"]) {
      const error = await Promise.resolve(prompts.get(name, {}, noExtra)).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      if (!(error instanceof ProtocolError))
        throw new Error(`expected an ProtocolError for ${name}`);
      expect(error.code).toBe(ProtocolErrorCode.InvalidParams);
      expect(error.message).toContain(`Invalid prompt name: ${name}`);
    }
  });

  it("answers a failing agent read with an internal error, not invalid params", async () => {
    const fake = fakeDispatch({ spc_a: [{ id: "@acme/reader", version: "1.0.0" }] });
    for (const failure of [
      (request: Request) =>
        new URL(request.url).pathname === "/api/agents"
          ? fake.dispatch(request)
          : Promise.resolve(Response.json({ code: "boom" }, { status: 503 })),
      (request: Request) =>
        new URL(request.url).pathname === "/api/agents"
          ? fake.dispatch(request)
          : Promise.reject(new Error("socket closed")),
    ]) {
      const prompts = buildAgentPromptProvider({
        origin: "http://localhost:3000",
        authHeaders: new Headers({ authorization: "Bearer test" }),
        dispatchIn: (spaceId) => (request) => {
          request.headers.set("x-space-id", spaceId);
          return failure(request);
        },
        spaces: [space("spc_a", "Alpha")],
        namesSpace: true,
      });
      const error = await Promise.resolve(prompts.get("run-reader", {}, noExtra)).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      if (!(error instanceof ProtocolError)) throw new Error("expected an ProtocolError");
      expect(error.code).toBe(ProtocolErrorCode.InternalError);
    }
  });
});
