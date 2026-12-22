// SPDX-License-Identifier: Apache-2.0

/**
 * Container e2e — `@appstrate/sandbox` as the hosted loop drives it: the sidecar runs in its
 * container on the run's internal network (alias `sidecar`) with the Docker socket, spawns the
 * sandbox in the `pi` runner image with the run's workspace volume, and serves `/mcp` (2026-07-28),
 * `/integrations` and the workspace gateway on its published control port. A mock platform on the
 * host serves the sandbox archive.
 *
 * Pinned here: terminal and file tools through sidecar and runner, a cancelled `sleep` killed in
 * the runner, the gateway reading what a tool wrote and the reverse, what the gateway creates
 * owned by the runner, files at the gateway's cap moved inside the sidecar's memory limit, the run
 * size on the sized runner, the runner's egress only through its forward proxy (never to a private
 * range, the metadata address, the platform or the sidecar's listeners), no secret in the
 * runner's env, and a directory the runner made private left out of a listing (the sidecar's
 * descriptor walk, as its non-root user) and refused, with everything below it.
 *
 * Gated like the other container e2e suites (`TEST_DOCKER=1` locally, always in CI). Images:
 *   SIDECAR_E2E_IMAGE (default appstrate-sidecar:latest; not SIDECAR_IMAGE, which the platform env pairs with RUNNER_IMAGE_PI)
 *   RUNNER_IMAGE_PI   (default appstrate-mcp-runner-pi:latest)
 * The workspace holder is the platform's own (`createWorkspaceHolder`, the empty-rootfs image).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createMcpHttpClient, type AppstrateMcpClient } from "@appstrate/mcp-transport";
import { WORKSPACE_GATEWAY_LIMITS, type IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { docker, resolveContainerE2eGate } from "./helpers/container-e2e.ts";
import {
  SANDBOX_TOOLS as TOOLS,
  startSandboxContainers,
  type SandboxContainers,
} from "./helpers/sandbox-container.ts";
import { probeArchiveConfinement } from "../../../apps/api/src/services/orchestrator/engine-confinement-probe.ts";

const IMAGES = {
  sidecar: process.env.SIDECAR_E2E_IMAGE ?? "appstrate-sidecar:latest",
  runner: process.env.RUNNER_IMAGE_PI ?? "appstrate-mcp-runner-pi:latest",
};
const { run: RUN } = resolveContainerE2eGate("sandbox-runner-docker.e2e", Object.values(IMAGES));
const RESOURCES = { memoryBytes: 536_870_912, nanoCpus: 1_500_000_000 };
/**
 * How far the sidecar's anonymous memory may rise while it moves 64 MiB files two at once (the
 * gateway admits no more): what it holds per transfer is Bun's socket buffers and what the
 * collector has not reclaimed yet (measured 35 to 75 MiB for two), never the files (128 MiB).
 */
const SIDECAR_TRANSFER_RSS_KIB = 96 * 1024;
/**
 * How many times the listing race must be seen in each of its outcomes. Measured: 50 of each take
 * 1 400 to 1 900 turns, and a listing that lost one of its confinement steps names a stray within
 * 300.
 */
const RACE_SIGHTINGS = 50;

let sandbox: SandboxContainers;
let base = "";
let auth: Record<string, string> = {};
let client: AppstrateMcpClient | undefined;

function runnerContainer(): string {
  const ids = docker([
    "ps",
    "-q",
    "--filter",
    `label=appstrate.run=${sandbox.runId}`,
    "--filter",
    "label=appstrate.adapter=integration",
  ]).stdout.trim();
  expect(ids.split("\n").filter(Boolean)).toHaveLength(1);
  return ids;
}

/** `bytes` as a body without a length (sent chunked), 1 MiB at a time. */
function chunkedBody(bytes: Uint8Array): RequestInit {
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + 1024 * 1024));
      offset += 1024 * 1024;
    },
  });
  return { method: "PUT", body, duplex: "half" } as RequestInit;
}

/** The sidecar container's state and whether the kernel killed it for memory. */
function sidecarState(name: string): string[] {
  return docker(["inspect", name, "--format", "{{.State.Status}} {{.State.OOMKilled}}"])
    .stdout.trim()
    .split(" ");
}

/** `script` run by a container standing for the runner (uid 1001) with the workspace volume. */
function asRunner(script: string, detach = false) {
  const res = docker([
    "run",
    ...(detach ? ["-d"] : ["--rm"]),
    "--label",
    sandbox.label,
    "--network",
    "none",
    "--user",
    "1001:1001",
    "-v",
    `${sandbox.volume}:/workspace`,
    "--entrypoint",
    "sh",
    IMAGES.runner,
    "-c",
    script,
  ]);
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim();
}

type Entry = { path: string; type: string; size: number };

/** `GET /workspace/list`: the status, the answer, and how long it took. */
async function list(path: string, recursive = false) {
  const started = performance.now();
  const res = await fetch(
    `${base}/workspace/list?path=${encodeURIComponent(path)}${recursive ? "&recursive=true" : ""}`,
    { headers: auth },
  );
  const answer = (await res.json()) as { entries: Entry[]; truncated?: true; error?: string };
  return { status: res.status, answer, ms: performance.now() - started };
}

async function bash(command: string, signal?: AbortSignal): Promise<string> {
  const result = await client!.callTool(
    { name: "sandbox__bash", arguments: { command } },
    signal ? { signal } : undefined,
  );
  return (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
}

describe.skipIf(!RUN)("@appstrate/sandbox through the sidecar container (docker)", () => {
  beforeAll(async () => {
    sandbox = await startSandboxContainers({ images: IMAGES, resources: RESOURCES });
    ({ base, auth } = sandbox);
    client = await createMcpHttpClient(`${base}/mcp`, { era: "modern", extraHeaders: auth });
  }, 120_000);

  afterAll(async () => {
    await client?.close().catch(() => {});
    sandbox?.remove();
  }, 60_000);

  it("reports the sandbox ready with its seven tools, under the given namespace", async () => {
    const res = await fetch(`${base}/integrations`, { headers: auth });
    const { integrations } = (await res.json()) as {
      integrations: Array<{
        namespace: string;
        tools: Array<{ descriptor: { name: string }; fingerprint: string }>;
      }>;
    };
    expect(integrations[0]!.namespace).toBe("sandbox");
    expect(integrations[0]!.tools.map((t) => t.descriptor.name).sort()).toEqual(
      TOOLS.map((t) => `sandbox__${t}`).sort(),
    );
    const listed = await client!.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(
      TOOLS.map((t) => `sandbox__${t}`).sort(),
    );
  });

  it("runs a command in the workspace, and the gateway reads what it wrote", async () => {
    expect((await bash("pwd && id -u && printf from-tool > out.txt")).trim()).toContain(
      "/workspace\n1001",
    );
    const read = await fetch(`${base}/workspace/file?path=out.txt`, { headers: auth });
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("from-tool");
  });

  it("the tools read what the gateway wrote", async () => {
    const put = await fetch(`${base}/workspace/file?path=dir/in.txt`, {
      method: "PUT",
      headers: auth,
      body: "from-gateway",
    });
    expect(await put.json()).toEqual({ size: 12 });
    const result = await client!.callTool({
      name: "sandbox__read",
      arguments: { path: "dir/in.txt" },
    });
    expect(JSON.stringify(result.content)).toContain("from-gateway");
    expect(await bash("stat -c %u dir/in.txt")).toContain("1001");
    const listed = await fetch(`${base}/workspace/list?recursive=true`, { headers: auth });
    expect(
      ((await listed.json()) as { entries: Array<{ path: string }> }).entries.map((e) => e.path),
    ).toEqual(expect.arrayContaining(["out.txt", "dir", "dir/in.txt"]));
  });

  it("a cancelled command's process is killed in the runner", async () => {
    const controller = new AbortController();
    const call = bash("sleep 417", controller.signal).then(
      () => "answered",
      () => "rejected",
    );
    const runner = runnerContainer();
    const running = () => docker(["top", runner]).stdout.includes("sleep 417");
    for (let i = 0; i < 50 && !running(); i++) await Bun.sleep(100);
    expect(running()).toBe(true);
    controller.abort();
    expect(await call).toBe("rejected");
    for (let i = 0; i < 50 && running(); i++) await Bun.sleep(100);
    expect(running()).toBe(false);
  }, 30_000);

  it("gives the sized runner the run size", () => {
    const [memory, swap, cpus, pids, workdir] = docker([
      "inspect",
      runnerContainer(),
      "--format",
      "{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.Config.WorkingDir}}",
    ])
      .stdout.trim()
      .split(" ");
    expect(Number(memory)).toBe(RESOURCES.memoryBytes);
    expect(Number(swap)).toBe(RESOURCES.memoryBytes);
    expect(Number(cpus)).toBe(RESOURCES.nanoCpus);
    expect(Number(pids)).toBe(256);
    expect(workdir).toBe("/workspace");
  });

  it("what the gateway creates is the runner's: it appends to and deletes the file, and adds to the directory", async () => {
    const put = await fetch(`${base}/workspace/file?path=owned/deeper/g.txt`, {
      method: "PUT",
      headers: auth,
      body: "g",
    });
    expect(put.status).toBe(200);
    const out = await bash(
      "cd /workspace/owned && stat -c '%u:%g %a' . deeper deeper/g.txt && " +
        "printf more >> deeper/g.txt && cat deeper/g.txt && echo && " +
        "printf s > deeper/sibling.txt && rm deeper/g.txt && ls deeper && echo done",
    );
    expect(out.trim().split("\n")).toEqual([
      "1001:1001 755",
      "1001:1001 755",
      "1001:1001 644",
      "gmore",
      "sibling.txt",
      "done",
    ]);
  });

  it("moves files at the cap, as many at once as it admits, inside the sidecar's memory limit", async () => {
    const cap = WORKSPACE_GATEWAY_LIMITS.fileMaxBytes;
    const content = new Uint8Array(cap);
    for (let i = 0; i < cap; i += 4096) content[i] = (i / 4096) & 0xff;
    const digest = (bytes: ArrayBuffer | Uint8Array) =>
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const expected = digest(content);
    const put = (path: string) =>
      fetch(`${base}/workspace/file?path=${path}`, { method: "PUT", headers: auth, body: content });
    const get = async (path: string) => {
      const res = await fetch(`${base}/workspace/file?path=${path}`, { headers: auth });
      expect(res.status).toBe(200);
      return digest(await res.arrayBuffer());
    };
    // The sidecar's anonymous memory (its heap and buffers, not the pages of its binary), sampled
    // every 20 ms from inside its container while the files move.
    const anonKib = (status: string) =>
      [...status.matchAll(/RssAnon:\s+(\d+) kB/g)].map((m) => Number(m[1]));
    const startKib = anonKib(docker(["exec", sandbox.sidecar, "cat", "/proc/1/status"]).stdout)[0]!;
    const sampler = Bun.spawn(
      [
        "docker",
        "exec",
        sandbox.sidecar,
        "sh",
        "-c",
        "while :; do cat /proc/1/status; sleep 0.02; done",
      ],
      { stdout: "pipe" },
    );

    expect((await put("cap-a.bin")).status).toBe(200);
    expect(await get("cap-a.bin")).toBe(expected);
    // A write and a read at once: the gateway's whole admission.
    expect(WORKSPACE_GATEWAY_LIMITS.transfersMax).toBe(2);
    const [written, read] = await Promise.all([put("cap-b.bin"), get("cap-a.bin")]);
    expect(written.status).toBe(200);
    expect(read).toBe(expected);
    expect(await Promise.all([get("cap-a.bin"), get("cap-b.bin")])).toEqual([expected, expected]);
    const range = await fetch(`${base}/workspace/file?path=cap-b.bin`, {
      headers: { ...auth, range: `bytes=${cap - 4096}-` },
    });
    expect(range.status).toBe(206);
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(content.subarray(cap - 4096));
    // A body without a length, as the platform streams a run's input file: spooled, then sent.
    const sixty = content.subarray(0, 60 * 1024 * 1024);
    const streamed = await fetch(`${base}/workspace/file?path=chunked.bin`, {
      ...chunkedBody(sixty),
      headers: auth,
    });
    expect([streamed.status, await streamed.json()]).toEqual([200, { size: sixty.length }]);
    expect(await get("chunked.bin")).toBe(digest(sixty));

    expect(sidecarState(sandbox.sidecar)).toEqual(["running", "false"]);
    sampler.kill();
    const samples = anonKib(await new Response(sampler.stdout).text());
    expect(samples.length).toBeGreaterThan(10);
    const growthKib = Math.max(...samples) - startKib;
    expect(growthKib).toBeLessThan(SIDECAR_TRANSFER_RSS_KIB);
  }, 120_000);

  it("holds no secret in the runner's environment", async () => {
    const inspected = docker([
      "inspect",
      runnerContainer(),
      "--format",
      "{{json .Config.Env}}",
    ]).stdout;
    const seen = await bash("env");
    for (const text of [inspected, seen]) {
      expect(text).not.toContain(sandbox.runToken);
      expect(text).not.toContain(sandbox.authToken);
    }
    expect(seen).toContain("HTTP_PROXY=http://sidecar:");
  });

  it("reaches the outside only through its forward proxy, which refuses private ranges, metadata, the platform and the sidecar", async () => {
    const fetchVia = (url: string, proxy = true) =>
      bash(
        `${proxy ? "" : "env -u HTTP_PROXY -u http_proxy "}wget -q -T 5 -O- ${url} >/dev/null 2>&1; echo "exit=$?"`,
      );
    // The run network is internal: without the proxy nothing leaves.
    expect(await fetchVia("http://example.com/", false)).toContain("exit=1");
    expect(await bash("nc -z -w 3 1.1.1.1 80; echo exit=$?")).toContain("exit=1");
    // Refused by the proxy: a 403 is a non-zero wget exit.
    for (const target of [
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://192.168.1.1/",
      "http://172.17.0.1/",
      `http://host.docker.internal:${sandbox.platformPort}/internal/integration-bundle/@appstrate/sandbox`,
      "http://sidecar:8080/health",
    ]) {
      const proxied = await bash(
        `wget -S -T 5 -O- ${target} 2>&1 | grep -E 'HTTP/1.1 [0-9]+' | head -1`,
      );
      expect(proxied, target).toContain("403");
    }
  });

  it("carries the agent's tools for the runner user: Python with its data libraries, PDF, file and archive tools", async () => {
    const out = await bash(
      [
        "id -u",
        "python3 -c \"import pandas, openpyxl, requests, PyPDF2, pypdf, yaml, bs4; print('py-ok')\"",
        "pdftotext -v 2>&1 | head -1",
        "file --version | head -1",
        "printf x > z.txt && zip -q z.zip z.txt && unzip -l z.zip | grep -c z.txt",
        "rg --version | head -1",
        "fd --version",
        "git --version",
        "curl --version | head -1",
        "bash --version | head -1",
        'echo "venv=$VIRTUAL_ENV pip=$(command -v pip)"',
      ].join(" && "),
    );
    const lines = out.trim().split("\n");
    expect(lines[0]).toBe("1001");
    expect(lines[1]).toBe("py-ok");
    expect(out).toContain("pdftotext version");
    expect(out).toMatch(/file-\d/);
    expect(lines).toContain("1");
    expect(out).toMatch(/ripgrep \d/);
    expect(out).toMatch(/fd \d/);
    expect(out).toMatch(/git version/);
    expect(out).toMatch(/curl \d/);
    expect(out).toMatch(/GNU bash/);
    expect(out).toContain("venv=/opt/agent-venv pip=/opt/agent-venv/bin/pip");
  });

  it("carries Node.js and npm: `node` is not Bun, npm's project is the workspace, and npm goes through the forward proxy", async () => {
    const out = await bash(
      [
        "node -p process.versions.bun",
        "npm --version",
        "npx --version",
        // A `node_modules` in a parent of the workspace would be npm's project instead.
        "npm prefix",
        // The proxy refuses a private address: its 403 shows npm asked it.
        "npm view left-pad --registry http://10.0.0.1/ 2>&1 | grep -o -m1 E403",
      ].join(" && "),
    );
    expect(out.trim().split("\n")).toEqual([
      "undefined",
      expect.stringMatching(/^\d+\./),
      expect.stringMatching(/^\d+\./),
      "/workspace",
      "E403",
    ]);
  });

  it("opens a process substitution and the standard streams by their /dev paths", async () => {
    const out = await bash("cat <(echo in) && echo out > >(cat) && echo piped | cat /dev/stdin");
    expect(out.trim().split("\n").sort()).toEqual(["in", "out", "piped"]);
  });

  it("carries the GNU tools and jq: the options busybox refuses are accepted", async () => {
    const out = await bash(
      [
        "mkdir -p gnu && cd gnu && printf 'a\\nb\\n' > f.txt",
        "find . -name f.txt -printf 'size=%s\\n'",
        "find . -newermt 2020-01-01 -name f.txt",
        "date -u -d '2026-01-03 2 days ago' +day=%F",
        "sed -z 's/\\n/,/g' f.txt && echo",
        "printf 'f.txt\\n' | xargs -d '\\n' stat --format=stat=%s",
        "diff -u --color=never f.txt f.txt",
        "echo '{\"a\":1}' | jq -c '{b:.a}'",
      ].join(" && "),
    );
    expect(out.trim().split("\n")).toEqual([
      "size=4",
      "./f.txt",
      "day=2026-01-01",
      "a,b,",
      "stat=4",
      '{"b":1}',
    ]);
  });

  it("curl and pip reach a public host through the forward proxy, and the runner imports what it installed", async () => {
    const curl = await bash(
      "curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://example.com/; echo",
    );
    expect(curl.trim()).toBe("200");
    const pip = await bash(
      'pip install --no-cache-dir --quiet --disable-pip-version-check six >/dev/null 2>&1; echo "exit=$?"; python3 -c "import six; print(six.__name__)"',
    );
    expect(pip).toContain("exit=0");
    expect(pip).toContain("six");
  }, 120_000);

  it("lists a level whatever the size of a file beside it: a 600 MB sparse file hides nothing", async () => {
    asRunner(
      "mkdir -p /workspace/sparse/a && truncate -s 600M /workspace/sparse/a/huge-sparse && " +
        "printf z > /workspace/sparse/z-visible",
    );
    for (const recursive of [false, true]) {
      const { status, answer, ms } = await list("sparse", recursive);
      expect(status).toBe(200);
      expect(answer.truncated).toBeUndefined();
      expect(answer.entries).toEqual(
        expect.arrayContaining([
          { path: "sparse/a", type: "dir", size: 0 },
          { path: "sparse/z-visible", type: "file", size: 1 },
          ...(recursive
            ? [{ path: "sparse/a/huge-sparse", type: "file", size: 600 * 1024 * 1024 }]
            : []),
        ]),
      );
      expect(ms).toBeLessThan(1_000);
    }
    // A path naming a file is that file's one entry, and costs a stat.
    const one = await list("sparse/a/huge-sparse");
    expect([one.status, one.answer]).toEqual([
      200,
      { entries: [{ path: "sparse/a/huge-sparse", type: "file", size: 600 * 1024 * 1024 }] },
    ]);
    expect(one.ms).toBeLessThan(1_000);
  });

  it("stops a directory of 20 000 entries at the entry cap, marked truncated, in bounded time", async () => {
    asRunner("mkdir -p /workspace/many && cd /workspace/many && seq 1 20000 | xargs touch");
    const { status, answer, ms } = await list("many");
    expect(status).toBe(200);
    expect(answer.truncated).toBe(true);
    expect(answer.entries).toHaveLength(WORKSPACE_GATEWAY_LIMITS.listMaxEntries);
    expect(ms).toBeLessThan(WORKSPACE_GATEWAY_LIMITS.listMaxMillis + 1_000);
  }, 60_000);

  it("never names nor follows a symlink or a FIFO; lists multi-byte names at every depth", async () => {
    const long = `${"é".repeat(60)}.txt`;
    asRunner(
      "mkdir -p /workspace/odd/real '/workspace/odd/dé/日本' && printf i > /workspace/odd/real/f && " +
        "ln -s / /workspace/odd/root && ln -s real /workspace/odd/inside && mkfifo /workspace/odd/fifo && " +
        `printf l > "/workspace/odd/dé/日本/${long}"`,
    );
    const { status, answer } = await list("odd", true);
    expect(status).toBe(200);
    expect(answer.entries.map((e) => [e.path, e.type]).sort()).toEqual(
      [
        ["odd/dé", "dir"],
        ["odd/dé/日本", "dir"],
        [`odd/dé/日本/${long}`, "file"],
        ["odd/real", "dir"],
        ["odd/real/f", "file"],
      ].sort(),
    );
    // A link or a FIFO named is no directory; a path through a link is refused.
    for (const path of ["odd/root", "odd/inside", "odd/fifo"]) {
      expect([path, (await list(path)).status]).toEqual([path, 404]);
    }
    for (const path of ["odd/root/etc", "odd/inside/f"]) {
      expect([path, (await list(path)).status]).toEqual([path, 403]);
    }
  });

  it("leaves a directory the runner made private out of a listing, truncated, and refuses it and what is below it", async () => {
    asRunner(
      "mkdir -p /workspace/priv/closed && printf x > /workspace/priv/closed/x && " +
        "printf o > /workspace/priv/open.txt && chmod 000 /workspace/priv/closed",
    );
    try {
      const { status, answer } = await list("priv", true);
      expect({
        status,
        truncated: answer.truncated,
        paths: answer.entries?.map((e) => e.path).sort(),
        error: answer.error,
      }).toEqual({
        status: 200,
        truncated: true,
        paths: ["priv/closed", "priv/open.txt"],
        error: undefined,
      });
      for (const recursive of [false, true]) {
        for (const path of ["priv/closed", "priv/closed/x"]) {
          const refusal = await list(path, recursive);
          expect([path, refusal.status, refusal.answer.error]).toEqual([path, 403, "refused"]);
        }
      }
    } finally {
      asRunner("chmod 755 /workspace/priv/closed");
    }
  });

  it("a directory swapped for a symlink while it is listed never yields a name from outside it", async () => {
    // `race/sw` is in turn a directory, a link out of the volume, the directory again, and a link
    // to a directory beside it. Renames swap them, so the directory always holds its entries, and
    // each stays 0.1 ms at most, so that swaps fall between two steps of one listing. In a
    // directory of its own: the workspace root holds what the tests above left (20 000 files).
    asRunner(
      "mkdir -p /workspace/race/sw/in /workspace/parked /workspace/beside/out && cd /workspace && " +
        "touch race/sw/in/f1 race/sw/f2 && ln -s / parked/root && ln -s ../beside parked/beside",
    );
    const racer = asRunner(
      `cd /workspace && exec python3 -c '
import os, random, time
end = time.monotonic() + 45
while time.monotonic() < end:
    for link in ("parked/root", "parked/beside"):
        os.rename("race/sw", "parked/dir")
        os.rename(link, "race/sw")
        time.sleep(random.random() / 10_000)
        os.rename("race/sw", link)
        os.rename("parked/dir", "race/sw")
        time.sleep(random.random() / 10_000)
'`,
      true,
    );
    const allowed = new Set(["race/sw", "race/sw/in", "race/sw/in/f1", "race/sw/f2"]);
    const strays: string[] = [];
    const statuses = new Set<number>();
    // The proof that the race was run, for `sw` as the target and as a directory met on the way:
    // it was listed, and it was swapped between the step that saw a directory and the one that
    // opens it (a target is then refused; one on the way is named without its entries). The loop
    // runs until it has seen each often enough: only the cap on its time can end it earlier.
    const seen = { targetListed: 0, targetSwapped: 0, childListed: 0, childSwapped: 0 };
    const unseen = () => Object.entries(seen).filter(([, times]) => times < RACE_SIGHTINGS);
    const deadline = Date.now() + 30_000;
    try {
      while (unseen().length > 0 && strays.length === 0 && Date.now() < deadline) {
        const target = await list("race/sw", true);
        statuses.add(target.status);
        const inTarget = target.status === 200 ? target.answer.entries.map((e) => e.path) : [];
        if (inTarget.length > 0) seen.targetListed++;
        if (target.status === 403) seen.targetSwapped++;
        const parent = await list("race", true);
        expect(parent.status).toBe(200);
        const inParent = parent.answer.entries.map((e) => e.path);
        if (inParent.length > 1) seen.childListed++;
        if (inParent.length === 1) seen.childSwapped++;
        strays.push(...[...inTarget, ...inParent].filter((path) => !allowed.has(path)));
      }
    } finally {
      docker(["rm", "-f", racer]);
    }
    expect(strays).toEqual([]);
    expect([...statuses].filter((s) => ![200, 403, 404].includes(s))).toEqual([]);
    expect(unseen()).toEqual([]);
  }, 60_000);

  // The platform refuses an engine that does not (the Docker sandbox backend's `initialize()`),
  // and the test below holds only on one that does.
  it("runs on an engine that confines an archive to its destination", async () => {
    expect(await probeArchiveConfinement()).toEqual({ verdict: "confines" });
  });

  it("a write through a parent swapped for a symlink lands nowhere outside the volume", async () => {
    asRunner("rm -rf /workspace/wp");
    const racer = asRunner(
      "end=$(( $(date +%s) + 10 )); while [ $(date +%s) -lt $end ]; do " +
        "mkdir -p /workspace/wp; rm -rf /workspace/wp; ln -s / /workspace/wp; rm -f /workspace/wp; done",
      true,
    );
    const statuses = new Set<number>();
    const deadline = Date.now() + 7_000;
    try {
      while (Date.now() < deadline) {
        const res = await fetch(`${base}/workspace/file?path=wp/evil.txt`, {
          method: "PUT",
          headers: auth,
          body: "evil",
        });
        statuses.add(res.status);
        await res.body?.cancel();
      }
    } finally {
      docker(["rm", "-f", racer]);
    }
    // A write lands, or is refused: by the gateway's check (403, 409), or by the engine, whose
    // extraction fails when the link moves under it (502 backend_error).
    expect([...statuses].filter((s) => ![200, 403, 404, 409, 502].includes(s))).toEqual([]);
    // Nothing in the holder's own layer but the mount point the engine makes for the volume (it
    // never starts: any other change there would be a write outside the volume), nothing on the
    // sidecar's or the runner's filesystem.
    expect(
      docker(["diff", sandbox.holder])
        .stdout.trim()
        .split("\n")
        .filter((line) => line !== "" && line !== "A /workspace"),
    ).toEqual([]);
    for (const container of [sandbox.sidecar, runnerContainer()]) {
      expect(docker(["diff", container]).stdout).not.toContain("evil");
    }
    // What the engine did write is in the volume, where the runner could have written it anyway.
    const found = asRunner("find /workspace -name evil.txt");
    for (const path of found.split("\n").filter(Boolean)) {
      expect(path.startsWith("/workspace/")).toBe(true);
    }
  }, 60_000);

  it("reaches a public host through the proxy when the engine has internet access", async () => {
    const out = await bash("wget -q -T 10 -O- http://example.com/ >/dev/null 2>&1; echo exit=$?");
    // Offline engines answer 502 from the proxy; the assertion is that the path exists, and when
    // it does not, that the failure is the proxy's.
    if (!out.includes("exit=0")) {
      const status = await bash(
        "wget -S -T 10 -O- http://example.com/ 2>&1 | grep -E 'HTTP/1.1' | head -1",
      );
      expect(status).toMatch(/HTTP\/1\.1 5\d\d/);
    }
  });
});

/** A test value standing for a credential file's content: never a real secret. */
const LEAK_MARKER = `leak-marker-${crypto.randomUUID()}`;

/**
 * A runner whose workspace mount covers the path its credential file would be written to: the
 * sidecar refuses to start it.
 */
const leakySpec: IntegrationSpawnSpec = {
  integrationId: "@acme/leaky",
  namespace: "leaky",
  sourceKind: "local",
  manifest: {
    name: "@acme/leaky",
    version: "1.0.0",
    server: { type: "pi", entry_point: "server/index.ts" },
  },
  spawnEnv: {},
  workspaceMount: { mount: "/srv/acme", access: "rw" },
  fileMounts: {
    "/srv/acme/token": { content_b64: btoa(LEAK_MARKER), mode: "0400" },
  },
};

/** An unsized runner with no network grant, mounting the workspace read-only. */
const plainSpec: IntegrationSpawnSpec = {
  ...leakySpec,
  integrationId: "@acme/plain",
  namespace: "plain",
  manifest: { ...leakySpec.manifest, name: "@acme/plain" },
  workspaceMount: { mount: "/workspace", access: "ro" },
  fileMounts: undefined,
};

/** What the engine applied to a container, read back with `docker inspect`. */
function confinementOf(id: string) {
  const [info] = JSON.parse(docker(["inspect", id]).stdout) as Array<{
    Config: { User: string; Env: string[] };
    HostConfig: {
      CapDrop: string[] | null;
      CapAdd: string[] | null;
      SecurityOpt: string[] | null;
      Privileged: boolean;
      ReadonlyRootfs: boolean;
      Memory: number;
      MemorySwap: number;
      NanoCpus: number;
      PidsLimit: number | null;
      NetworkMode: string;
      Binds: string[] | null;
    };
    Mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean }>;
  }>;
  const proxyEnv = info!.Config.Env.filter((e) => /^(HTTPS?_PROXY|https?_proxy)=/.test(e));
  return {
    capDrop: info!.HostConfig.CapDrop,
    capAdd: info!.HostConfig.CapAdd ?? [],
    securityOpt: info!.HostConfig.SecurityOpt,
    privileged: info!.HostConfig.Privileged,
    user: info!.Config.User,
    memory: info!.HostConfig.Memory,
    memorySwap: info!.HostConfig.MemorySwap,
    nanoCpus: info!.HostConfig.NanoCpus,
    pidsLimit: info!.HostConfig.PidsLimit,
    network: info!.HostConfig.NetworkMode,
    proxied: proxyEnv.length > 0,
    // A named volume is listed in `Binds` too; a host path starts with `/`.
    hostPaths: (info!.HostConfig.Binds ?? []).filter((bind) => bind.startsWith("/")),
    mounts: info!.Mounts.map((m) => ({ type: m.Type, to: m.Destination, rw: m.RW })),
    socket: info!.Mounts.some((m) => m.Source.includes("docker.sock")),
  };
}

describe.skipIf(!RUN)("a sized workspace through the sidecar container (docker)", () => {
  let small: SandboxContainers;

  beforeAll(async () => {
    small = await startSandboxContainers({
      images: IMAGES,
      resources: RESOURCES,
      workspaceBytes: 16 * 1024 * 1024,
      extraSpecs: [leakySpec, plainSpec],
    });
  }, 120_000);

  /** The runner container of `integrationId`. */
  const runnerOf = (integrationId: string) => {
    const ids = docker([
      "ps",
      "-q",
      "--filter",
      `label=appstrate.run=${small.runId}`,
      "--filter",
      `label=appstrate.integration=${integrationId}`,
    ])
      .stdout.trim()
      .split("\n")
      .filter(Boolean);
    expect(ids).toHaveLength(1);
    return ids[0]!;
  };

  it("confines every runner as the engine reports it: the run size and the proxy only where granted", () => {
    const common = {
      capDrop: ["ALL"],
      capAdd: [],
      securityOpt: ["no-new-privileges"],
      privileged: false,
      user: "1001:1001",
      network: `appstrate-exec-${small.runId}`,
      hostPaths: [],
      socket: false,
    };
    expect(confinementOf(runnerOf("@appstrate/sandbox"))).toEqual({
      ...common,
      memory: RESOURCES.memoryBytes,
      memorySwap: RESOURCES.memoryBytes,
      nanoCpus: RESOURCES.nanoCpus,
      pidsLimit: 256,
      proxied: true,
      mounts: [{ type: "volume", to: "/workspace", rw: true }],
    });
    expect(confinementOf(runnerOf("@acme/plain"))).toEqual({
      ...common,
      memory: 256 * 1024 * 1024,
      memorySwap: 512 * 1024 * 1024,
      nanoCpus: 0,
      pidsLimit: 128,
      proxied: false,
      mounts: [{ type: "volume", to: "/workspace", rw: false }],
    });
    // The reading discriminates: a container created without those flags differs on each rule.
    const control = docker([
      "create",
      "--label",
      small.label,
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "-e",
      "HTTPS_PROXY=http://sidecar:1",
      IMAGES.runner,
    ]).stdout.trim();
    const loose = confinementOf(control);
    expect(loose.capDrop).not.toEqual(common.capDrop);
    expect(loose.securityOpt).not.toEqual(common.securityOpt);
    expect(loose.user).not.toBe(common.user);
    expect(loose.memory).toBe(0);
    expect(loose.pidsLimit === null || loose.pidsLimit === 0).toBe(true);
    expect(loose.network).not.toBe(common.network);
    expect(loose.hostPaths).not.toEqual([]);
    expect(loose.socket).toBe(true);
    expect(loose.proxied).toBe(true);
  });

  it("refuses a runner whose workspace mount covers its credential file: no runner, no byte in the volume", async () => {
    const res = await fetch(`${small.base}/integrations`, { headers: small.auth });
    const { integrations } = (await res.json()) as {
      integrations: Array<{ state: string; error?: string }>;
    };
    expect(integrations[0]!.state).toBe("ready");
    expect(integrations[1]!.state).toBe("failed");
    expect(integrations[1]!.error).toContain(
      'workspace mount "/srv/acme" overlaps "/srv/acme/token"',
    );
    expect(
      docker(["ps", "-aq", "--filter", "label=appstrate.integration=@acme/leaky"]).stdout.trim(),
    ).toBe("");
    const grep = docker([
      "run",
      "--rm",
      "--label",
      small.label,
      "--network",
      "none",
      "-v",
      `${small.volume}:/v:ro`,
      "--entrypoint",
      "sh",
      IMAGES.runner,
      "-c",
      `grep -rl '${LEAK_MARKER}' /v; echo "exit=$?"`,
    ]);
    expect(grep.stdout.trim()).toBe("exit=1");
  });

  afterAll(() => small?.remove(), 60_000);

  it("a body without a length past the workspace's capacity is 507 workspace_full, leaves the file empty, and the next write works", async () => {
    const full = await fetch(`${small.base}/workspace/file?path=big.bin`, {
      ...chunkedBody(new Uint8Array(24 * 1024 * 1024)),
      headers: small.auth,
    });
    expect([full.status, await full.json()]).toEqual([507, { error: "workspace_full" }]);
    const listed = await fetch(`${small.base}/workspace/list`, { headers: small.auth });
    expect(
      ((await listed.json()) as { entries: Array<{ path: string; type: string; size: number }> })
        .entries,
    ).toEqual([{ path: "big.bin", type: "file", size: 0 }]);
    const next = await fetch(`${small.base}/workspace/file?path=after.txt`, {
      method: "PUT",
      headers: small.auth,
      body: "after",
    });
    expect([next.status, await next.json()]).toEqual([200, { size: 5 }]);
    expect(sidecarState(small.sidecar)).toEqual(["running", "false"]);
  }, 120_000);
});
