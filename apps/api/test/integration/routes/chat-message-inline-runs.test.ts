// SPDX-License-Identifier: Apache-2.0

/**
 * What an inline run a chat message launches may hold: the integrations of the message, as it was
 * told it has them, through each of its tools that launch one. The model of the message and of the
 * runs is scripted; the rest is the platform's.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  integrationConnections,
  integrationPins,
  packages,
  runs,
  spacePackages,
} from "@appstrate/db/schema";
import type { ApiAccess } from "@appstrate/core/api-access";
import { API_META_KEY, PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { defaultModel } from "../../../src/services/org-models.ts";
import { assistantOf, giveIntegration } from "../../helpers/assistant.ts";
import type { TestContext } from "../../helpers/auth.ts";
import {
  chatOf,
  seedChat,
  textOf,
  toolNames,
  useChatScript,
  type ModelRequest,
} from "../../helpers/chat.ts";
import { PERIOD } from "../../helpers/conversation-fixtures.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { db } from "../../helpers/db.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { insertToolBlocks, policyTarget } from "../../helpers/tool-policy.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import type { CompletionAnswer } from "../../../../../e2e/helpers/completion-stream.ts";

const CRM = "@acme/crm";
const MAIL = "@acme/mail";
const READ: ApiAccess = { methods: ["GET", "HEAD"] };
/** What the task of every inline run opens on. */
const TASK = "Trie les fiches.";

describe("the inline runs of a chat message", () => {
  let ctx: TestContext;
  let id: string;
  let personal: string;

  beforeEach(async () => {
    let modelId: string;
    ({ ctx, id, modelId } = await seedChat());
    await defaultModel.setDefault(ctx.orgId, modelId);
    personal = (await assistantOf(ctx)).scope.spaceId;
    for (const name of [CRM, MAIL]) {
      await seedProxyIntegration(
        ctx,
        apiIntegrationManifest({
          name,
          apiCall: { authKey: "primary" },
          auths: { primary: bearerApiKeyAuth(["https://1.1.1.1/**"]) },
        }),
      );
      await db.insert(spacePackages).values({ enabled: true, spaceId: personal, packageId: name });
      await seedProxyConnection(ctx, name, "primary", { token: "t" });
    }
    // Usable in every space of the person's.
    await db.update(integrationConnections).set({ spaceId: null });
  });
  afterEach(() => waitForRunPipelineSettled());
  // Its own hook puts the provider back: after the one above, which waits for the runs.
  const script = useChatScript();

  const inline = (
    integrations: Record<string, Record<string, unknown>>,
    more: Record<string, unknown> = {},
  ) => ({
    kind: "inline",
    manifest: {
      display_name: "Tri",
      dependencies: {
        integrations: Object.fromEntries(Object.keys(integrations).map((key) => [key, "^1.0.0"])),
      },
      integrations_configuration: integrations,
    },
    prompt: TASK,
    answer_to: "you",
    ...more,
  });
  const resultsOf = ({ messages }: ModelRequest) =>
    messages.filter(({ role }) => role === "tool").map(textOf);

  /**
   * Plays `turns` to the message, its last answer repeated, and `ofRun` to the inline runs; returns
   * the results the message was given, and the requests of the runs.
   */
  async function say(
    turns: CompletionAnswer[],
    ofRun: (request: ModelRequest) => CompletionAnswer = () => "Trié.",
    headers?: Record<string, string>,
  ) {
    const ofRuns: ModelRequest[] = [];
    let results: string[] = [];
    let played = 0;
    script((request) => {
      if (request.messages.some((m) => m.role === "user" && textOf(m).includes(TASK))) {
        ofRuns.push(request);
        return ofRun(request);
      }
      results = resultsOf(request);
      return turns[Math.min(played++, turns.length - 1)]!;
    });
    await chatOf(ctx, headers).say(id, "Vas-y.");
    return { results, ofRuns };
  }
  const start = (args: Record<string, unknown>) => ({
    name: "appstrate_platform__start_run",
    arguments: args,
  });
  const launchedRuns = () =>
    db
      .select({
        id: runs.id,
        status: runs.status,
        manifest: packages.draftManifest,
        prompt: packages.draftContent,
        message: runs.message,
        resolvedConnections: runs.resolvedConnections,
      })
      .from(runs)
      .innerJoin(packages, eq(packages.id, runs.packageId))
      .where(and(eq(runs.orgId, ctx.orgId), isNotNull(runs.originToolCallId)))
      .orderBy(runs.startedAt);

  /** Takes the integration off the assistant's list. */
  async function takeIntegration(name: string) {
    const ofAssistant = eq(packages.id, (await assistantOf(ctx)).packageId);
    const [row] = await db.select().from(packages).where(ofAssistant);
    const manifest = structuredClone(row!.draftManifest) as {
      dependencies: { integrations: Record<string, string> };
      integrations_configuration: Record<string, unknown>;
    };
    delete manifest.dependencies.integrations[name];
    delete manifest.integrations_configuration[name];
    await db
      .update(packages)
      .set({ draftManifest: manifest, lockVersion: row!.lockVersion! + 1 })
      .where(ofAssistant);
  }

  it("are refused an integration off the list, told to propose it, and take it once added", async () => {
    const launch = start(inline({ [CRM]: { tools: ["api_call"] } }));
    const { results } = await say([launch, "Il manque le CRM."]);
    expect(results.at(-1)).toContain("run_tree_integration_not_held");
    expect(results.at(-1)).toContain("appstrate_platform__propose_settings");
    expect(await launchedRuns()).toEqual([]);

    await giveIntegration(ctx, CRM, { tools: ["api_call"] });
    const { ofRuns } = await say([launch, "Fait."]);
    expect(toolNames(ofRuns[0]!)).toContain("acme_crm__api_call");
    expect(await launchedRuns()).toMatchObject([{ status: "success" }]);
  });

  it("are refused the same through the operation that launches one", async () => {
    const operation = {
      name: "appstrate_platform__invoke_operation",
      arguments: {
        operation_id: "runInline",
        space_id: personal,
        body: {
          manifest: {
            name: "@inline/tri",
            version: "0.0.0",
            type: "agent",
            schema_version: "0.2",
            ...inline({ [CRM]: { tools: ["api_call"] } }).manifest,
          },
          prompt: TASK,
        },
      },
    };
    const { results } = await say([operation, "Il manque le CRM."]);
    expect(results.at(-1)).toContain("run_tree_integration_not_held");
    expect(await launchedRuns()).toEqual([]);

    await giveIntegration(ctx, CRM, { tools: ["api_call"] });
    await say([operation, "Fait."]);
    expect(await launchedRuns()).toHaveLength(1);
  });

  it("keep the GET and HEAD of the message where they name the tool and no limit", async () => {
    await giveIntegration(ctx, CRM, { tools: ["api_call"], api_access: READ });
    const { ofRuns } = await say(
      [start(inline({ [CRM]: { tools: ["api_call"], required: true } })), "Fait."],
      (request) =>
        resultsOf(request).length > 0
          ? "Trié."
          : {
              name: "acme_crm__api_call",
              arguments: { method: "POST", target: "https://1.1.1.1/fiches" },
            },
    );
    const [run] = await launchedRuns();
    expect(run!.manifest).toMatchObject({
      integrations_configuration: { [CRM]: { _meta: { [API_META_KEY]: READ } } },
    });
    expect(resultsOf(ofRuns[1]!)[0]).toContain('expected one of ["GET","HEAD"]');
  });

  it("hold no integration the message was told it goes without", async () => {
    await giveIntegration(ctx, CRM, { tools: ["api_call"] });
    // Blocked in the person's own space, where the message acts, and not in the team's.
    await insertToolBlocks(policyTarget(ctx, CRM, personal), ["api_call"]);
    const { results } = await say([
      start(inline({ [CRM]: { tools: ["api_call"] } }, { space_id: ctx.defaultSpaceId })),
      "Refusé.",
    ]);
    expect(results.at(-1)).toContain("run_tree_tool_not_held");
    expect(await launchedRuns()).toEqual([]);
  });

  it("launch none that holds more than they do, however deep", async () => {
    await giveIntegration(ctx, CRM, { tools: ["api_call"], api_access: READ });
    const lead = inline({
      "@appstrate/platform": { tools: ["log", "start_run"] },
      [CRM]: {},
    });
    const holding: Record<string, Record<string, unknown>>[] = [
      { [MAIL]: { tools: ["api_call"] } },
      { [CRM]: { _meta: { [API_META_KEY]: { methods: ["POST"] } } } },
    ];
    const attempts = holding.map((integrations) =>
      start({ kind: "inline", manifest: inline(integrations).manifest, prompt: TASK }),
    );
    const { ofRuns } = await say([start(lead), "Fait."], (request) =>
      resultsOf(request).length > 0 ? "Trié." : attempts,
    );
    const [integration, access] = resultsOf(ofRuns.at(-1)!);
    expect(integration).toContain("run_tree_integration_not_held");
    expect(access).toContain("run_tree_api_access_not_held");
    expect(await launchedRuns()).toHaveLength(1);
  });

  it("continued, are held to the list as it stands, and the message told how to go on", async () => {
    await giveIntegration(ctx, CRM, { tools: ["api_call"] });
    await say([start(inline({ [CRM]: { tools: ["api_call"] } })), "Fait."]);
    expect(await launchedRuns()).toHaveLength(1);
    const again = {
      name: "appstrate_platform__continue_run",
      arguments: { agent: "Tri", answer_to: "you", message: TASK },
    };
    await say([again, "Fait."]);
    expect(await launchedRuns()).toHaveLength(2);

    // Narrower than when the run was composed: what it left out is the message's of the day.
    await giveIntegration(ctx, CRM, { tools: ["api_call"], api_access: READ });
    await say([again, "Fait."]);
    expect((await launchedRuns()).at(-1)!.manifest).toMatchObject({
      integrations_configuration: { [CRM]: { _meta: { [API_META_KEY]: READ } } },
    });

    await takeIntegration(CRM);
    const { results } = await say([again, "Refusé."]);
    const refused = results.at(-1)!;
    expect(refused).toContain("run_tree_integration_not_held");
    expect(await launchedRuns()).toHaveLength(3);
    expect(refused).toContain("To continue that run composed otherwise");
  });

  const TAKING = { "dev.appstrate/interaction": { message: { required: true } } };
  it.each<[string, Record<string, unknown>, (text: string) => Record<string, unknown>]>([
    [
      "their message, when they take one",
      { _meta: TAKING },
      (text) => ({ prompt: TASK, message: { text } }),
    ],
    ["their prompt, when they take none", {}, (text) => ({ prompt: text, message: null })],
  ])("continued twice, are told what is new in %s", async (_, declared, told) => {
    const words = ["Les rouges.", "Les bleues.", "Les vertes."].map((text) => `${TASK} ${text}`);
    const { manifest } = inline({});
    const { message, prompt } = told(words[0]!);
    const first = {
      manifest: { ...manifest, ...declared },
      prompt,
      ...(message ? { message } : {}),
    };
    await say([start(inline({}, first)), "Fait."]);
    for (const text of words.slice(1)) {
      await say([
        {
          name: "appstrate_platform__continue_run",
          arguments: { agent: "Tri", answer_to: "you", message: text },
        },
        "Fait.",
      ]);
    }
    expect(await launchedRuns()).toMatchObject(
      words.map((text) => ({ status: "success", manifest: declared, ...told(text) })),
    );
  });

  it("continued, go on with the connection the call names in place of theirs", async () => {
    await giveIntegration(ctx, CRM, { tools: ["api_call"] });
    const accounts = [
      await seedProxyConnection(ctx, CRM, "primary", { token: "t" }, "a"),
      await seedProxyConnection(ctx, CRM, "primary", { token: "t" }, "b"),
    ];
    await db.update(integrationConnections).set({ spaceId: null });
    // Both are the assistant's, for its runs to use either.
    await db.insert(integrationPins).values({
      packageId: (await assistantOf(ctx)).packageId,
      spaceId: personal,
      integrationId: CRM,
      userId: ctx.user.id,
      connectionIds: accounts,
    });
    const first = { connection_overrides: { [CRM]: [accounts[0]!] } };
    await say([start(inline({ [CRM]: { tools: ["api_call"] } }, first)), "Fait."]);
    const again = (over: Record<string, unknown>) => ({
      name: "appstrate_platform__continue_run",
      arguments: { agent: "Tri", answer_to: "you", message: TASK, ...over },
    });
    await say([again({}), "Fait."]);
    await say([again({ connection_overrides: { [CRM]: [accounts[1]!] } }), "Fait."]);
    const bound = (await launchedRuns()).map(({ resolvedConnections }) =>
      resolvedConnections![CRM]!.map(({ connectionId }) => connectionId),
    );
    expect(bound).toEqual([[accounts[0]!], [accounts[0]!], [accounts[1]!]]);
  });

  it("answered, are held to the list as it stands, and the message told how to go on", async () => {
    await giveIntegration(ctx, CRM, { tools: ["api_call"] });
    const asks = { [PLATFORM_INTEGRATION_ID]: { tools: [ASK_USER_TOOL_NAME] } };
    const composed = inline({ [CRM]: { tools: ["api_call"] }, ...asks });
    await say([start(composed), "Il demande la période."], () => ({
      name: ASK_USER_TOOL_NAME,
      arguments: { questions: [PERIOD] },
    }));
    const [asked] = await launchedRuns();
    expect(asked).toMatchObject({ status: "input_required" });

    await takeIntegration(CRM);
    const { results } = await say([
      {
        name: "appstrate_platform__continue_run",
        arguments: {
          agent: "Tri",
          answer_to: "you",
          answer: { answers: [{ choices: ["Monthly"] }] },
        },
      },
      "Refusé.",
    ]);
    const refused = results.at(-1)!;
    expect(refused).toContain("run_tree_integration_not_held");
    expect(refused).toContain("To continue that run composed otherwise");
    expect(await launchedRuns()).toHaveLength(1);

    expect(refused).toContain(`"previous_response_id":"${asked!.id}"`);

    // Composed without it, the run the refusal names is answered all the same.
    const { ofRuns } = await say([
      start({ ...inline({}), previous_response_id: asked!.id, prompt: "Par mois." }),
      "Fait.",
    ]);
    expect(await launchedRuns()).toMatchObject([{ id: asked!.id }, { status: "success" }]);
    expect(ofRuns[0]!.messages.map(textOf).join()).toContain("Par mois.");
  });

  it("hold no integration under a role preview, whose message has none", async () => {
    await giveIntegration(ctx, CRM, { tools: ["api_call"] });
    const { results } = await say(
      [
        start(inline({ [CRM]: { tools: ["api_call"] } }, { space_id: ctx.defaultSpaceId })),
        "Refusé.",
      ],
      undefined,
      { [VIEW_AS_HEADER]: `org_role=member; space=${ctx.defaultSpaceId}; role=preset:builder` },
    );
    expect(results.at(-1)).toContain("run_tree_integration_not_held");
    expect(await launchedRuns()).toEqual([]);
  });
});
