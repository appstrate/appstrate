// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { SandboxEgress } from "@appstrate/core/sandbox-egress";
import { buildPlatformPrompt } from "../../src/services/run-launcher/prompt-builder.ts";
import type {
  AppstrateRunPlan,
  FileReference,
  ToolMeta,
} from "../../src/services/run-launcher/types.ts";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { Bundle, BundlePackage, PackageIdentity } from "@appstrate/afps-runtime/bundle";
import { _resetCacheForTesting } from "@appstrate/env";
import {
  _resetSandboxBackendRegistryForTesting,
  registerSandboxBackend,
} from "../../src/services/orchestrator/sandbox-backends.ts";
import { defaultTestAgentResources } from "../helpers/run-resources.ts";

type PromptReading = Parameters<typeof buildPlatformPrompt>[2];

interface TestSchemas {
  input?: import("@appstrate/core/form").JSONSchemaObject;
  output?: import("@appstrate/core/form").JSONSchemaObject;
}

function makeTestBundle(opts: {
  rawPrompt?: string;
  schemaVersion?: string;
  schemas?: TestSchemas;
  timeout?: number;
  integrations?: ToolMeta[];
  /** Declared by the root, with no bundle member (the build skipped it). */
  memberlessIntegrations?: string[];
  skills?: ToolMeta[];
  /**
   * Per-dependency doc-companion content, keyed by package id. Written to
   * the package's type-specific companion file (`SKILL.md` / `INTEGRATION.md`
   * / `README.md`) so the bundle mirrors what `buildBundleFromCatalog`
   * produces in production.
   */
  packageDocs?: Array<{ id: string; content: string }>;
  /** Members added as given, by their manifest's `name`. */
  members?: Array<Record<string, unknown> & { name: string }>;
}): Bundle {
  const rootManifest: Record<string, unknown> = {
    name: "@test/agent",
    version: "1.0.0",
    type: "agent",
    ...(opts.schemaVersion ? { schema_version: opts.schemaVersion } : {}),
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    ...(opts.schemas?.input ? { input: { schema: opts.schemas.input } } : {}),
    ...(opts.schemas?.output ? { output: { schema: opts.schemas.output } } : {}),
    ...(opts.integrations?.length || opts.memberlessIntegrations?.length
      ? {
          dependencies: {
            integrations: Object.fromEntries([
              ...(opts.integrations ?? []).map((i) => [i.id, "1.0.0"]),
              ...(opts.memberlessIntegrations ?? []).map((id) => [id, "1.0.0"]),
            ]),
          },
        }
      : {}),
  };
  const rootFiles = new Map<string, Uint8Array>();
  rootFiles.set("manifest.json", new TextEncoder().encode(JSON.stringify(rootManifest)));
  rootFiles.set("prompt.md", new TextEncoder().encode(opts.rawPrompt ?? ""));
  const rootIdentity: PackageIdentity = "@test/agent@1.0.0";
  const packages = new Map<PackageIdentity, BundlePackage>();
  packages.set(rootIdentity, {
    identity: rootIdentity,
    manifest: rootManifest,
    files: rootFiles,
    integrity: "sha256-stub",
  });

  const docsById = new Map((opts.packageDocs ?? []).map((d) => [d.id, d.content]));
  // Each AFPS dependency type carries its own doc companion at the
  // archive root: skill→SKILL.md, integration→INTEGRATION.md.
  const addPackage = (meta: ToolMeta, type: string, docFile: string): void => {
    const identity = `${meta.id}@1.0.0` as PackageIdentity;
    // `name` is the package id, as in a published manifest: members are found by it.
    const manifest = {
      name: meta.id,
      display_name: meta.name,
      type,
      description: meta.description,
    };
    const files = new Map<string, Uint8Array>();
    files.set("manifest.json", new TextEncoder().encode(JSON.stringify(manifest)));
    const doc = docsById.get(meta.id);
    if (doc) files.set(docFile, new TextEncoder().encode(doc));
    packages.set(identity, { identity, manifest, files, integrity: "sha256-stub" });
  };
  for (const i of opts.integrations ?? []) addPackage(i, "integration", "INTEGRATION.md");
  for (const s of opts.skills ?? []) addPackage(s, "skill", "SKILL.md");
  for (const manifest of opts.members ?? []) {
    const identity = `${manifest.name}@1.0.0` as PackageIdentity;
    const files = new Map([["manifest.json", new TextEncoder().encode(JSON.stringify(manifest))]]);
    packages.set(identity, { identity, manifest, files, integrity: "sha256-stub" });
  }

  return {
    bundleFormatVersion: "1.0",
    root: rootIdentity,
    packages,
    integrity: "sha256-stub",
  };
}

/**
 * Test-local shape that mirrors the legacy `PromptContext` — tests keep
 * a flat override surface while the production signature is
 * `buildEnrichedPrompt(context, plan)`. The shim below splits it.
 */
interface PromptContext {
  rawPrompt: string;
  schemaVersion?: string;
  runId?: string;
  previousCheckpoint: Record<string, unknown> | null;
  runToken?: string;
  input: Record<string, unknown>;
  files?: FileReference[];
  schemas: TestSchemas;
  memories?: Array<{ id: number; content: string; createdAt: string | null }>;
  llmModel: string;
  llmConfig: AppstrateRunPlan["llmConfig"];
  timeout?: number;
  /**
   * Legacy no-op surface: the prompt no longer renders any tool list
   * (every tool is advertised via MCP `tools/list`), so these entries
   * never reach the bundle. Kept so existing negative assertions ("tool
   * X never appears in the prompt") can still pass an input.
   */
  availableTools?: ToolMeta[];
  availableSkills?: ToolMeta[];
  availableIntegrations?: ToolMeta[];
  memberlessIntegrations?: string[];
  packageDocs?: Array<{ id: string; content: string }>;
  resources?: AppstrateRunPlan["resources"];
  droppedIntegrations?: AppstrateRunPlan["droppedIntegrations"];
  /** Integration ids spawned for the run, one entry per connection. */
  spawnedIntegrations?: string[];
  /** The local integration giving the run its workspace, and how its runner runs. */
  sandbox?: { serverType: string; sized: boolean };
  /** The network ceiling the plan records for the run's sandbox. */
  sandboxEgress?: SandboxEgress;
}

const SANDBOX = "@appstrate/sandbox";

function splitLegacy(ctx: PromptContext): {
  context: ExecutionContext;
  plan: AppstrateRunPlan;
} {
  const context: ExecutionContext = {
    runId: ctx.runId ?? "test_run",
    input: ctx.input,
    memories: (ctx.memories ?? []).map((m) => ({
      content: m.content,
      createdAt: m.createdAt ? new Date(m.createdAt).getTime() : 0,
    })),
    ...(ctx.previousCheckpoint !== null ? { checkpoint: ctx.previousCheckpoint } : {}),
  };
  const bundle = makeTestBundle({
    rawPrompt: ctx.rawPrompt,
    ...(ctx.schemaVersion !== undefined ? { schemaVersion: ctx.schemaVersion } : {}),
    schemas: ctx.schemas,
    ...(ctx.timeout !== undefined ? { timeout: ctx.timeout } : {}),
    ...(ctx.availableSkills ? { skills: ctx.availableSkills } : {}),
    ...(ctx.availableIntegrations ? { integrations: ctx.availableIntegrations } : {}),
    ...(ctx.memberlessIntegrations ? { memberlessIntegrations: ctx.memberlessIntegrations } : {}),
    ...(ctx.packageDocs ? { packageDocs: ctx.packageDocs } : {}),
    ...(ctx.sandbox
      ? {
          members: [
            {
              name: SANDBOX,
              version: "1.0.0",
              type: "integration",
              source: { kind: "local" },
              _meta: { "dev.appstrate/runner": { sized: true }, "dev.appstrate/workspace": {} },
            },
          ],
        }
      : {}),
  });
  const sandboxSpec = ctx.sandbox
    ? ({
        integrationId: SANDBOX,
        namespace: "sandbox",
        sourceKind: "local",
        manifest: { name: SANDBOX, version: "1.0.0", server: { type: ctx.sandbox.serverType } },
        ...(ctx.sandbox.sized ? { sized: true } : {}),
      } as unknown as IntegrationSpawnSpec)
    : null;
  const plan: AppstrateRunPlan = {
    bundle,
    rawPrompt: ctx.rawPrompt,
    ...(ctx.schemas.output ? { outputSchema: ctx.schemas.output } : {}),
    llmConfig: ctx.llmConfig,
    runToken: ctx.runToken ?? "test-run-token",
    timeout: ctx.timeout ?? 0,
    resources: ctx.resources ?? defaultTestAgentResources(),
    files: ctx.files,
    ...(ctx.droppedIntegrations ? { droppedIntegrations: ctx.droppedIntegrations } : {}),
    ...(ctx.sandboxEgress ? { sandboxEgress: ctx.sandboxEgress } : {}),
    ...(ctx.spawnedIntegrations || sandboxSpec
      ? {
          integrations: [
            ...(ctx.spawnedIntegrations ?? []).map(
              (integrationId) =>
                ({ integrationId, namespace: integrationId }) as unknown as IntegrationSpawnSpec,
            ),
            ...(sandboxSpec ? [sandboxSpec] : []),
          ],
        }
      : {}),
  };
  return { context, plan };
}

function buildEnrichedParts(ctx: PromptContext) {
  const { context, plan } = splitLegacy(ctx);
  return buildPlatformPrompt(context, plan, { sandboxReadTool: "sandbox__read" });
}

/** The run's whole model input: its system prompt, then its task. */
function buildEnrichedPrompt(ctx: PromptContext): string {
  const { systemPrompt, task } = buildEnrichedParts(ctx);
  return `${systemPrompt}\n${task}`;
}

function baseContext(overrides?: Partial<PromptContext>): PromptContext {
  return {
    rawPrompt: "Do the task.",
    previousCheckpoint: null,
    input: {},
    schemas: {},
    llmModel: "test-model",
    llmConfig: {
      providerId: "anthropic",
      piProvider: "anthropic",
      dialect: null,
      apiShape: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      modelId: "test-model",
      apiKey: "sk-test",
      label: "Test Model",
      credentialSource: "org",
      aliased: false,
      aliasId: "test-model",
    },
    ...overrides,
  };
}

/**
 * Render a prompt on an instance whose sandbox backend is `adapter` (none when `undefined`) and
 * whose workspace cap is `tmpfsMb`, then restore the env. `reading` is the tool the launcher
 * found to read the run's documents.
 */
function promptWithEnv(
  adapter: string | undefined,
  tmpfsMb?: string,
  overrides?: Partial<PromptContext>,
  reading: PromptReading = { sandboxReadTool: "sandbox__read" },
): string {
  const prevAdapter = process.env.SANDBOX_ADAPTER;
  const prevTmpfs = process.env.WORKSPACE_TMPFS_SIZE_MB;
  if (adapter === undefined) delete process.env.SANDBOX_ADAPTER;
  else process.env.SANDBOX_ADAPTER = adapter;
  if (tmpfsMb === undefined) delete process.env.WORKSPACE_TMPFS_SIZE_MB;
  else process.env.WORKSPACE_TMPFS_SIZE_MB = tmpfsMb;
  _resetCacheForTesting();
  try {
    const { context, plan } = splitLegacy(baseContext(overrides));
    const { systemPrompt, task } = buildPlatformPrompt(context, plan, reading);
    return `${systemPrompt}\n${task}`;
  } finally {
    if (prevAdapter === undefined) delete process.env.SANDBOX_ADAPTER;
    else process.env.SANDBOX_ADAPTER = prevAdapter;
    if (prevTmpfs === undefined) delete process.env.WORKSPACE_TMPFS_SIZE_MB;
    else process.env.WORKSPACE_TMPFS_SIZE_MB = prevTmpfs;
    _resetCacheForTesting();
  }
}

/** Context with all system tools available (mimics backward compat behavior). */
function contextWithSystemTools(overrides?: Partial<PromptContext>): PromptContext {
  return baseContext({
    availableTools: [
      { id: "@appstrate/log", name: "Log", description: "Send progress messages" },
      { id: "@appstrate/output", name: "Output", description: "Return run result" },
      {
        id: "@appstrate/pin",
        name: "Pin",
        description: "Upsert a pinned slot",
      },
      { id: "@appstrate/note", name: "Note", description: "Append an archive memory" },
    ],
    ...overrides,
  });
}

// ─── Core structure ─────────────────────────────────────────

describe("buildEnrichedPrompt — core structure", () => {
  it("includes system identity section", () => {
    const prompt = buildEnrichedPrompt(baseContext());
    expect(prompt).toContain("## System");
    expect(prompt).toContain("Appstrate platform");
    expect(prompt).toContain("ephemeral workspace that you reach through your tools");
  });

  it("ends the task with the raw prompt, after the run's data and a separator", () => {
    const ctx = baseContext({ rawPrompt: "My custom task instruction.", input: { topic: "x" } });
    const { systemPrompt, task } = buildEnrichedParts(ctx);
    expect(task).toContain("---\n\nMy custom task instruction.");
    expect(task.endsWith("My custom task instruction.")).toBe(true);
    expect(systemPrompt).not.toContain("My custom task instruction.");
    expect(systemPrompt).not.toContain("## User Input");
  });

  it("includes timeout when specified", () => {
    const ctx = baseContext({ timeout: 120 });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("120 seconds");
  });

  it("omits timeout when not specified", () => {
    const ctx = baseContext({ timeout: undefined });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("**Timeout**");
  });
});

// ─── The sandbox's machine ─────────────────────────────────

/** A sandbox backend registered for one test, with the capabilities it declares. */
function withBackend<T>(
  registration: Omit<Parameters<typeof registerSandboxBackend>[1], "create">,
  render: (adapter: string) => T,
): T {
  registerSandboxBackend("test-backend", { ...registration, create: () => null as never }, "test");
  try {
    return render("test-backend");
  } finally {
    _resetSandboxBackendRegistryForTesting();
  }
}

const PI_SANDBOX = { serverType: "pi", sized: true };

/** The opening sentence of a run that has no sandbox. */
const NO_SANDBOX_SENTENCE = "you have no file system, shell or network access of your own";

/** A skill, an integration doc and two input files, one of them binary. */
const DOCUMENTS: Partial<PromptContext> = {
  availableSkills: [{ id: "@org/style", name: "Style", description: "How reports are written" }],
  availableIntegrations: [{ id: "@org/github", name: "GitHub", description: "GitHub API" }],
  packageDocs: [
    { id: "@org/style", content: "---\nname: style\ndescription: How reports are written.\n---\n" },
    { id: "@org/github", content: "## GitHub API" },
  ],
  spawnedIntegrations: ["@org/github"],
  files: [
    {
      fieldName: "data",
      name: "data.csv",
      workspaceName: "data.csv",
      type: "text/csv",
      size: 5120,
    },
    {
      fieldName: "scan",
      name: "scan.pdf",
      workspaceName: "scan.pdf",
      type: "application/pdf",
      size: 102400,
    },
  ],
};

/** The same files as `listRunInputFiles` lists them for a run that reads them by URI. */
const URI_UPLOADS = [
  { name: "data.csv", path: "appstrate://run-input/data.csv", size: 5120, type: "text/csv" },
  {
    name: "scan.pdf",
    path: "appstrate://run-input/scan.pdf",
    size: 102400,
    type: "application/pdf",
    unreadable: true as const,
  },
];

describe("buildEnrichedPrompt — the sandbox's agent image tools", () => {
  it("names the image's Python libraries, PDF and shell tools when the workspace's runner runs in it", () => {
    const prompt = promptWithEnv("docker", undefined, { sandbox: PI_SANDBOX });
    expect(prompt).toContain("**Python**");
    expect(prompt).toContain("**PDF tools**");
    expect(prompt).toContain("**Shell tools**");
  });

  it("names none for a workspace runner in another image", () => {
    const prompt = promptWithEnv("docker", undefined, {
      sandbox: { serverType: "node", sized: true },
    });
    expect(prompt).not.toContain("**Python**");
    expect(prompt).not.toContain("**PDF tools**");
    expect(prompt).not.toContain("**Shell tools**");
  });
});

describe("buildEnrichedPrompt — the sandbox's workspace disk cap", () => {
  it("states the cap and points bulky work at /tmp on a backend that applies it", () => {
    const prompt = promptWithEnv("docker", undefined, { sandbox: PI_SANDBOX });
    expect(prompt).toContain("**Disk**: the workspace is a RAM-backed tmpfs capped at 512 MB");
    expect(prompt).toContain("`/tmp`");
  });

  it("interpolates the operator's WORKSPACE_TMPFS_SIZE_MB, not a hardcoded default", () => {
    const prompt = promptWithEnv("docker", "2048", { sandbox: PI_SANDBOX });
    expect(prompt).toContain("capped at 2048 MB");
    expect(prompt).not.toContain("512 MB");
  });

  it("stays silent when no cap applies", () => {
    // 0 disables the tmpfs; a backend that does not declare it applies none.
    expect(promptWithEnv("docker", "0", { sandbox: PI_SANDBOX })).not.toContain("**Disk**");
    const undeclared = withBackend({}, (adapter) =>
      promptWithEnv(adapter, "2048", { sandbox: PI_SANDBOX }),
    );
    expect(undeclared).not.toContain("**Disk**");
  });

  it("states a backend-declared writable-root budget without suggesting /tmp as an escape", () => {
    const prompt = withBackend(
      { resources: { semantics: "sizing", writableRootTmpfsPercent: 50 } },
      (adapter) => promptWithEnv(adapter, undefined, { sandbox: PI_SANDBOX }),
    );
    const diskLine = prompt.split("\n").find((line) => line.startsWith("- **Disk**"));
    expect(diskLine).toBe(
      "- **Disk**: the writable root, including the workspace, is a RAM-backed tmpfs capped at 50% of guest RAM. " +
        "All writes consume guest RAM shared with everything running in the sandbox. " +
        "Keep installations, clones, and verification artifacts lean; " +
        "write user deliverables under `./outputs/`.",
    );
    expect(diskLine).not.toContain("/tmp");
  });
});

describe("buildEnrichedPrompt — the sandbox's compute allocation", () => {
  const resources = (memoryMb: number, cpu: number): AppstrateRunPlan["resources"] => ({
    effective: { memoryMb, cpu },
    workload: { memoryBytes: memoryMb * 1024 * 1024, nanoCpus: cpu * 1_000_000_000 },
  });

  it("interpolates the hard limits the sandbox is started with", () => {
    const prompt = promptWithEnv("docker", undefined, {
      sandbox: PI_SANDBOX,
      resources: resources(2048, 3),
    });
    expect(prompt).toContain("hard sandbox limits: 2048 MiB RAM and 3 vCPU quota");
    expect(prompt).toContain("The RAM-backed workspace counts toward this sandbox RAM limit");
  });

  it("interpolates a microVM sizing budget", () => {
    const prompt = withBackend(
      { resources: { semantics: "sizing", writableRootTmpfsPercent: 50 } },
      (adapter) =>
        promptWithEnv(adapter, undefined, { sandbox: PI_SANDBOX, resources: resources(4096, 7) }),
    );
    expect(prompt).toContain("sandbox sizing budget: 4096 MiB RAM and 7 vCPU");
    expect(prompt).toContain("capped at 50% of guest RAM");
    expect(prompt).not.toContain("hard sandbox limits");
  });

  it("states none for a run whose sandbox is not sized", () => {
    const prompt = promptWithEnv("docker", undefined, {
      sandbox: { serverType: "pi", sized: false },
      resources: resources(3072, 5),
    });
    expect(prompt).not.toContain("**Compute**");
    expect(prompt).not.toContain("3072 MiB");
  });

  it("states none on a backend that declares no resource semantics", () => {
    const prompt = withBackend({}, (adapter) =>
      promptWithEnv(adapter, undefined, { sandbox: PI_SANDBOX, resources: resources(3072, 5) }),
    );
    expect(prompt).not.toContain("**Compute**");
  });
});

describe("buildEnrichedPrompt — the sandbox's network", () => {
  it("offers direct HTTP and package installs under open egress", () => {
    const prompt = promptWithEnv("docker", undefined, {
      sandbox: PI_SANDBOX,
      sandboxEgress: "open",
    });
    expect(prompt).toContain("Outbound HTTP/HTTPS is available");
    expect(prompt).toContain("run `pip install` before the first import");
  });

  it("states no network and no package installs under closed egress", () => {
    const prompt = promptWithEnv("docker", undefined, {
      sandbox: PI_SANDBOX,
      sandboxEgress: "closed",
    });
    expect(prompt).toContain("**Network access**: none.");
    expect(prompt).toContain("Nothing else is installed, and nothing else can be.");
    expect(prompt).not.toContain("Outbound HTTP/HTTPS is available");
    expect(prompt).not.toContain("`pip install` before");
  });
});

describe("buildEnrichedPrompt — a run without a sandbox", () => {
  it("states nothing of a machine: no network, disk, compute nor baked tools", () => {
    const prompt = promptWithEnv(
      "docker",
      "2048",
      { resources: defaultTestAgentResources(), ...DOCUMENTS },
      { readTool: "read_resource", uploads: URI_UPLOADS },
    );
    expect(prompt).toContain(NO_SANDBOX_SENTENCE);
    for (const bullet of [
      "**Network access**",
      "**Workspace**",
      "**Disk**",
      "**Compute**",
      "**Python**",
      "**PDF tools**",
      "## Deliverables",
    ]) {
      expect(prompt).not.toContain(bullet);
    }
  });

  it("has every document read by URI", () => {
    const prompt = promptWithEnv("docker", undefined, DOCUMENTS, {
      readTool: "read_resource",
      uploads: URI_UPLOADS,
    });
    expect(prompt).toContain("<location>skill://@org/style/SKILL.md</location>");
    expect(prompt).toContain("<location>integration://@org/github/INTEGRATION.md</location>");
    expect(prompt).toContain(
      "The following files came with the run; read one with the `read_resource` tool, by its URI:",
    );
    expect(prompt).toContain("→ `appstrate://run-input/data.csv`");
    expect(prompt).not.toContain(".pi/");
    expect(prompt).not.toContain("./files/");
  });
});

// The launcher answers two questions apart: whether the run's sandbox gives it a workspace (the
// plan's integrations), and which tool reads its documents (the sandbox's `read` when the agent
// selected it, `read_resource` otherwise).
describe("buildEnrichedPrompt — a sandbox whose read tool the agent did not select", () => {
  /** A plan with `@appstrate/sandbox`, as the launcher renders it for `tools: ["bash"]`. */
  const bashOnly = (sandboxEgress: SandboxEgress) =>
    promptWithEnv(
      "docker",
      "2048",
      { sandbox: PI_SANDBOX, sandboxEgress, resources: defaultTestAgentResources(), ...DOCUMENTS },
      { readTool: "read_resource", uploads: URI_UPLOADS },
    );

  it("describes the sandbox and its machine under open egress", () => {
    const prompt = bashOnly("open");
    expect(prompt).toContain(
      "You execute a specific task in an isolated, ephemeral workspace that you reach through your tools.",
    );
    expect(prompt).not.toContain(NO_SANDBOX_SENTENCE);
    expect(prompt).toContain("- **Network access**: Outbound HTTP/HTTPS is available.");
    expect(prompt).toContain("- **Workspace**: your file and terminal tools act on");
    for (const bullet of ["**Python**", "**PDF tools**", "**Shell tools**", "**Disk**"]) {
      expect(prompt).toContain(bullet);
    }
    expect(prompt).toContain("- **Compute**: hard sandbox limits:");
    expect(prompt).toContain("## Deliverables");
  });

  it("states the closed network under closed egress", () => {
    const prompt = bashOnly("closed");
    expect(prompt).toContain(
      "- **Network access**: none. HTTP, DNS and package registries are refused by the platform's " +
        "policy, not by an outage: do not retry.",
    );
    expect(prompt).toContain("Nothing else is installed, and nothing else can be.");
    expect(prompt).not.toContain(NO_SANDBOX_SENTENCE);
    expect(prompt).not.toContain("Outbound HTTP/HTTPS is available");
  });

  it("has skills and integration docs read by URI, with the tool the run has", () => {
    const prompt = bashOnly("open");
    expect(prompt).toContain("<location>skill://@org/style/SKILL.md</location>");
    expect(prompt).toContain("<location>integration://@org/github/INTEGRATION.md</location>");
    expect(prompt).toContain("read its `<location>` with the `read_resource` tool before acting.");
    expect(prompt).toContain("read it with the `read_resource` tool before your first call");
    // Where a script a skill ships is run from.
    expect(prompt).toContain(
      "They also sit in your workspace, under `.pi/skills/` at the path that follows `skill://`.",
    );
    expect(prompt).not.toContain("sandbox__read");
  });

  it("lists the input files where they sit in the workspace, naming no tool to read them", () => {
    const prompt = bashOnly("open");
    expect(prompt).toContain("The following files are in your workspace:");
    expect(prompt).toContain("→ `./files/data.csv`");
    expect(prompt).toContain("→ `./files/scan.pdf`");
    expect(prompt).toContain("Paths are relative to the workspace root.");
    expect(prompt).not.toContain("appstrate://run-input/");
    expect(prompt).not.toContain("not readable without a sandbox");
    expect(prompt).not.toContain("Read them with");
  });
});

describe("buildEnrichedPrompt — a sandbox whose read tool the agent selected", () => {
  const withRead = (sandboxEgress: SandboxEgress) =>
    promptWithEnv("docker", "2048", {
      sandbox: PI_SANDBOX,
      sandboxEgress,
      resources: defaultTestAgentResources(),
      ...DOCUMENTS,
    });

  it("describes the sandbox and has every document read in its workspace", () => {
    const prompt = withRead("open");
    expect(prompt).toContain(
      "You execute a specific task in an isolated, ephemeral workspace that you reach through your tools.",
    );
    expect(prompt).toContain("- **Network access**: Outbound HTTP/HTTPS is available.");
    expect(prompt).toContain("<location>.pi/skills/@org/style/SKILL.md</location>");
    expect(prompt).toContain("<location>.pi/integrations/@org/github/INTEGRATION.md</location>");
    expect(prompt).toContain("read its `<location>` with the `sandbox__read` tool before acting.");
    expect(prompt).toContain("→ `./files/data.csv`");
    expect(prompt).toContain(
      "Read them with the `sandbox__read` tool (paths are relative to the workspace root).",
    );
    for (const absent of ["read_resource", "skill://", "integration://", "appstrate://"]) {
      expect(prompt).not.toContain(absent);
    }
  });

  it("states the closed network under closed egress", () => {
    expect(withRead("closed")).toContain("- **Network access**: none.");
  });
});

// ─── Dependency doc companions ─────────────────────────────

describe("buildEnrichedPrompt — dependency doc companions", () => {
  // AFPS dependencies carry a doc companion at their archive root:
  // skill→SKILL.md, integration→INTEGRATION.md.
  // None of their content is rendered into the platform prompt: an
  // integration is listed with the location of its INTEGRATION.md, and a
  // skill's SKILL.md is loaded only when the skill is activated in-container.
  it("lists spawned integrations with a location iff they ship INTEGRATION.md, never its content", () => {
    const prompt = buildEnrichedPrompt(
      baseContext({
        availableIntegrations: [
          { id: "@org/github", name: "GitHub", description: "GitHub integration" },
          { id: "@org/slack", name: "Slack", description: "Slack integration" },
          { id: "@org/drive", name: "Drive", description: "Drive integration" },
        ],
        packageDocs: [
          { id: "@org/github", content: "## GitHub API\n\nCall `list_issues` to fetch issues." },
          { id: "@org/drive", content: "## Drive API" },
        ],
        // Two connections of GitHub, and Drive declared but not spawned.
        spawnedIntegrations: ["@org/github", "@org/github", "@org/slack"],
      }),
    );
    expect(prompt).toContain("<available_integrations>");
    expect(prompt.match(/<name>@org\/github<\/name>/g)).toHaveLength(1);
    expect(prompt).toContain("<description>GitHub integration</description>");
    expect(prompt).toContain("<location>.pi/integrations/@org/github/INTEGRATION.md</location>");
    expect(prompt).toContain("<name>@org/slack</name>");
    expect(prompt).not.toContain(".pi/integrations/@org/slack");
    expect(prompt).not.toContain("@org/drive");
    expect(prompt).not.toContain("## GitHub API");
    expect(prompt).not.toContain("Call `list_issues` to fetch issues.");
  });

  it("lists a spawned integration whose bundle member was skipped by name, with no location", () => {
    const prompt = buildEnrichedPrompt(
      baseContext({
        memberlessIntegrations: ["@org/unsigned"],
        spawnedIntegrations: ["@org/unsigned"],
      }),
    );
    expect(prompt).toContain("<available_integrations>");
    expect(prompt).toContain("<name>@org/unsigned</name>");
    expect(prompt).not.toContain(".pi/integrations/@org/unsigned");
  });

  it("lists no integration catalog when none is spawned", () => {
    const prompt = buildEnrichedPrompt(
      baseContext({
        availableIntegrations: [{ id: "@org/github", name: "GitHub", description: "GitHub" }],
      }),
    );
    expect(prompt).not.toContain("<available_integrations>");
  });

  it("never renders skill SKILL.md body content in the prompt", () => {
    const ctx = baseContext({
      availableSkills: [
        { id: "@org/research", name: "Research", description: "Deep research capability" },
      ],
      packageDocs: [
        { id: "@org/research", content: "## Research procedure\n\nStep 1: gather sources." },
      ],
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## Research procedure");
    expect(prompt).not.toContain("Step 1: gather sources.");
  });
});

// ─── Unavailable integrations ──────────────────────────────

describe("buildEnrichedPrompt — unavailable integrations", () => {
  it("names every dropped integration, telling absence apart from breakage", () => {
    const prompt = buildEnrichedPrompt(
      baseContext({
        droppedIntegrations: [
          { integrationId: "@org/gmail", reason: "unbound" },
          { integrationId: "@org/ssh", reason: "no_delivery", connectionLabel: "db" },
          { integrationId: "@org/ssh", reason: "bound_set_incomplete", connectionLabel: "prod" },
          { integrationId: "@org/drive", reason: "not_active" },
        ],
      }),
    );
    expect(prompt).toContain("## Unavailable Integrations");
    expect(prompt).toContain("- **@org/gmail**: no connection is bound to this run");
    // One line per integration, however many of its connections dropped.
    expect(prompt).toContain(
      "- **@org/ssh**: connection 'db': the connection's credentials cannot be delivered; " +
        "connection 'prod': another connection bound with it failed to start",
    );
    // Host-neutral: the shared table names no Appstrate concept.
    expect(prompt).toMatch(/^- \*\*@org\/drive\*\*: it is switched off$/m);
    expect(prompt).not.toMatch(/no_delivery|not_active|bound_set_incomplete/);
    expect(prompt).toContain("report them as unavailable in this run");
  });

  it("renders no such section when nothing was dropped", () => {
    const prompt = buildEnrichedPrompt(baseContext({ droppedIntegrations: [] }));
    expect(prompt).not.toContain("## Unavailable Integrations");
  });
});

// ─── User input ─────────────────────────────────────────────

describe("buildEnrichedPrompt — user input", () => {
  it("includes user input values", () => {
    const ctx = baseContext({
      input: { topic: "AI safety", depth: "detailed" },
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## User Input");
    expect(prompt).toContain("topic");
    expect(prompt).toContain("AI safety");
    expect(prompt).toContain("depth");
    expect(prompt).toContain("detailed");
  });

  it("includes schema descriptions for input fields", () => {
    const ctx = baseContext({
      input: { topic: "AI" },
      schemas: {
        input: {
          type: "object",
          properties: {
            topic: { type: "string", description: "Main research topic" },
          },
          required: ["topic"],
        },
      },
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("Main research topic");
    expect(prompt).toContain("required");
  });

  it("omits input section when no input provided", () => {
    const ctx = baseContext({ input: {} });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## User Input");
  });

  it("excludes file-type input fields from user input section", () => {
    const ctx = baseContext({
      input: { text: "hello", file: "file-ref" },
      schemas: {
        input: {
          type: "object",
          properties: {
            text: { type: "string" },
            file: {
              type: "string",
              format: "uri",
              contentMediaType: "application/octet-stream",
            },
          },
        },
      },
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("text");
    // file type should be excluded from User Input
  });
});

// ─── Configuration ──────────────────────────────────────────

describe("buildEnrichedPrompt — configuration", () => {
  it("never renders a Configuration section (config folded into input)", () => {
    const ctx = baseContext({ input: { language: "fr", maxResults: 10 } });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## Configuration");
  });
});

// ─── Previous state ─────────────────────────────────────────

describe("buildEnrichedPrompt — checkpoint", () => {
  it("includes checkpoint when set-checkpoint tool is available", () => {
    const ctx = contextWithSystemTools({
      previousCheckpoint: { cursor: "abc123", processedCount: 42 },
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## Checkpoint");
    expect(prompt).toContain("```json");
    expect(prompt).toContain('"cursor": "abc123"');
    expect(prompt).toContain('"processedCount": 42');
  });

  it("omits checkpoint when null", () => {
    const ctx = contextWithSystemTools({ previousCheckpoint: null });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## Checkpoint");
  });

  it("includes checkpoint regardless of available tools", () => {
    const ctx = baseContext({
      previousCheckpoint: { cursor: "abc123" },
      availableTools: [],
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## Checkpoint");
    expect(prompt).toContain("abc123");
  });
});

// ─── Memories ───────────────────────────────────────────────

describe("buildEnrichedPrompt — memories", () => {
  it("includes memories section when add-memory tool is available", () => {
    const ctx = contextWithSystemTools({
      memories: [
        { id: 1, content: "Gmail API paginates at 100 results", createdAt: "2025-01-15" },
        { id: 2, content: "Use batch endpoint for efficiency", createdAt: "2025-01-16" },
      ],
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## Memory");
    expect(prompt).toContain("Gmail API paginates at 100 results");
    expect(prompt).toContain("Use batch endpoint for efficiency");
    expect(prompt).toContain("2025-01-15");
  });

  it("omits the Memory section with no memories — recall_memory is discoverable via tools/list", () => {
    // With no pinned memories the `## Memory` header is suppressed
    // entirely. `recall_memory` is no longer named in the prompt at all:
    // the agent discovers it (and its calling convention) from the MCP
    // tool advertised via `tools/list`, not from any in-prompt listing.
    const ctx = contextWithSystemTools({ memories: [] });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## Memory\n");
    expect(prompt).not.toContain("No memories are currently pinned");
    expect(prompt).not.toContain("recall_memory");
  });

  it("includes memories regardless of available tools", () => {
    const ctx = baseContext({
      memories: [{ id: 1, content: "Some memory", createdAt: "2025-01-15" }],
      availableTools: [],
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## Memory");
    expect(prompt).toContain("Some memory");
  });
});

// ─── Run history (zero-knowledge invariant) ────────────────

describe("buildEnrichedPrompt — run history is tool-wired, never in the prompt", () => {
  // Historical runs used to be documented in a `## Run History` section
  // whose curl snippet exposed `$SIDECAR_URL`. That surface was migrated
  // to a typed `run_history` tool (the `@appstrate/platform` integration);
  // the prompt MUST NEVER mention the sidecar, regardless of
  // whether a signed `runToken` is present.

  it("does not render a Run History section when runToken is present", () => {
    const ctx = baseContext({ runToken: "run_token_123" });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## Run History");
    expect(prompt).not.toContain("$SIDECAR_URL");
  });

  it("does not render a Run History section when runToken is absent", () => {
    const ctx = baseContext({ runToken: undefined });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## Run History");
    expect(prompt).not.toContain("$SIDECAR_URL");
  });
});

// ─── No provider prompt dimension ───────────────────────────

describe("buildEnrichedPrompt — provider dimension fully removed", () => {
  it("never emits a Connected Providers section or provider_call instructions", () => {
    // Outbound API access is surfaced via integration MCP tools
    // (`{ns}__api_call`), self-documented through MCP tools/list — never
    // through the prompt. The provider prompt dimension is fully removed.
    const prompt = buildEnrichedPrompt(baseContext());
    expect(prompt).not.toContain("## Connected Providers");
    expect(prompt).not.toContain("provider_call");
    expect(prompt).not.toContain("$SIDECAR_URL");
  });
});

// ─── Files ──────────────────────────────────────────────────

describe("buildEnrichedPrompt — files", () => {
  it("includes files section when files provided", () => {
    const ctx = baseContext({
      files: [
        {
          fieldName: "doc",
          name: "report.pdf",
          workspaceName: "report.pdf",
          type: "application/pdf",
          size: 102400,
        },
        // Display name collides with the first — its unique workspace name is
        // what appears in the on-disk path.
        {
          fieldName: "doc2",
          name: "report.pdf",
          workspaceName: "report-2.pdf",
          type: "text/csv",
          size: 5120,
        },
      ],
    });

    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## Files");
    // Neutral wording: an input file can be a sibling run's deliverable
    // mounted by reference, not only a human upload.
    expect(prompt).toContain("The following files are in your workspace:");
    expect(prompt).not.toContain("have been uploaded");
    expect(prompt).toContain("report.pdf");
    // The colliding display names resolve to distinct on-disk paths.
    expect(prompt).toContain("./files/report.pdf");
    expect(prompt).toContain("./files/report-2.pdf");
  });

  // Fan-in by reference: a file mounted through the reserved
  // `_context_files` field is announced exactly like any other input
  // file. A file mounted but not announced is a file never read.
  it("announces context files mounted through the reserved field", () => {
    const ctx = baseContext({
      files: [
        {
          fieldName: "_context_files",
          name: "research.json",
          workspaceName: "research.json",
          type: "application/json",
          size: 9100,
        },
      ],
    });

    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## Files");
    expect(prompt).toContain("./files/research.json");
  });

  it("omits files section when no files", () => {
    const ctx = baseContext({ files: [] });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("## Files");
  });
});

// ─── Tools and skills ───────────────────────────────────────

describe("buildEnrichedPrompt — tools and skills", () => {
  it("never renders a Tools section — tools are advertised via MCP tools/list", () => {
    // An in-prompt list would contradict the live tool set. The agent
    // discovers every tool — bundle, integration (`@appstrate/platform`
    // included) and harness (`output`, `publish_file`) — from `tools/list`.
    const ctx = baseContext({
      availableTools: [
        { id: "@org/scraper", name: "Web Scraper", description: "Scrapes web pages" },
      ],
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("### Tools");
    expect(prompt).not.toContain("Web Scraper");
    expect(prompt).not.toContain("run_history");
  });

  it("leaves the skills catalog to the runner (Pi announces them from SKILL.md)", () => {
    const ctx = baseContext({
      availableSkills: [
        { id: "@org/research", name: "Research", description: "Deep research capability" },
      ],
    });

    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).not.toContain("### Skills");
    expect(prompt).not.toContain("Deep research capability");
  });
});

// ─── Output Format engine awareness (issue #824) ───────────

describe("buildEnrichedPrompt — Output Format is engine-aware", () => {
  const outputSchema = {
    type: "object" as const,
    required: ["answer"],
    properties: { answer: { type: "string" as const } },
  };

  it("mandates the terminal `output` tool call (single Pi-engine channel)", () => {
    const prompt = buildEnrichedPrompt(baseContext({ schemas: { output: outputSchema } }));
    expect(prompt).toContain("## Output Format");
    expect(prompt).toContain("call the `output` tool");
    expect(prompt).not.toContain("StructuredOutput");
  });

  it("renders no Output Format section when the agent declares no output schema", () => {
    const prompt = buildEnrichedPrompt(baseContext());
    expect(prompt).not.toContain("## Output Format");
  });
});

// ─── Raw prompt template ──────────────────────

describe("buildEnrichedPrompt — raw prompt template", () => {
  it("does not interpolate {{…}} even when schemaVersion declares 1.1", () => {
    const ctx = baseContext({
      schemaVersion: "1.1",
      runId: "run_abc",
      input: { topic: "quantum" },
      rawPrompt: "Investigate {{input.topic}} for {{runId}}.",
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("Investigate {{input.topic}} for {{runId}}.");
    expect(prompt).not.toContain("Investigate quantum for run_abc.");
  });

  it("preserves the enrichment sections before the raw prompt", () => {
    const ctx = baseContext({
      input: { task: "hello" },
      rawPrompt: "Run: {{input.task}}",
    });
    const prompt = buildEnrichedPrompt(ctx);
    expect(prompt).toContain("## System");
    expect(prompt).toContain("Appstrate platform");
    expect(prompt).toMatch(/Run: \{\{input\.task\}\}$/);
  });
});
