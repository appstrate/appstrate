// SPDX-License-Identifier: Apache-2.0

/**
 * A run in the thread, read like an activity group: a header (its name, the agent's glyph in the
 * group's glyph stack, a chevron, the run page's link) unfolding the run's messages, each opening the run in the panel.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import type { ChatCommands } from "../src/commands.ts";
import { RunDisclosure, RunStepLines, ThreadRunLine } from "../src/ui/thread-run-line.tsx";
import { runSteps, shouldDisclose, type VisibleLogEntry } from "../src/ui/run-events.ts";
import { setActivityAutoOpenEnabled } from "../src/ui/activity-auto-open-store.ts";
import { ChatHostProvider, type ChatHost, type ThreadItem } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";

const commands: ChatCommands = {
  skills: [],
  agents: [
    {
      name: "agent-amont",
      title: "Agent amont",
      description: "",
      packageId: "@acme/agent-amont",
      spaceId: "spc_a",
      icon: null,
      color: "emerald",
      integrations: [{ id: "@acme/slack", name: "Slack", icon: "https://cdn.test/slack.svg" }],
    },
    // The same agent installed in another space, with another integration.
    {
      name: "run-b-agent-amont",
      title: "Agent amont",
      description: "",
      packageId: "@acme/agent-amont",
      spaceId: "spc_b",
      icon: null,
      color: "emerald",
      integrations: [{ id: "@acme/gmail", name: "Gmail", icon: "https://cdn.test/gmail.svg" }],
    },
  ],
};

type LineProps = React.ComponentProps<typeof ThreadRunLine>;

function render(
  props: Partial<LineProps> = {},
  { known = true, host = {} }: { known?: boolean; host?: Partial<ChatHost> } = {},
) {
  const client = new QueryClient();
  if (known) client.setQueryData(["packages", "chat-commands", undefined, null, true], commands);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ChatHostProvider value={testHost(host)}>
        <TooltipProvider>
          <ThreadRunLine
            runId={undefined}
            agentLabel="@acme/agent-amont"
            initialPackageId="@acme/agent-amont"
            phase="running"
            {...props}
          />
        </TooltipProvider>
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}

/** The markup past the image preloads React hoists before the root. */
const rooted = (html: string) => html.replace(/^(<link [^>]*\/>)+/, "");

/** The visually hidden status region's text: what the line announces. */
const announced = (html: string) =>
  /<span role="status" class="sr-only">([^<]*)<\/span>/.exec(html)?.[1];

/** The root element's class list. */
function rootClass(html: string): string {
  const match = /^<div[^>]*class="([^"]*)"/.exec(rooted(html));
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

/** The first element under `node`, through every prop, that has an `onClick`. */
function clickable(node: ReactNode): ReactElement<{ onClick: () => void }> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = clickable(child as ReactNode);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (typeof node.props.onClick === "function") {
    return node as ReactElement<{ onClick: () => void }>;
  }
  for (const value of Object.values(node.props)) {
    const hit = clickable(value as ReactNode);
    if (hit) return hit;
  }
  return undefined;
}

describe("a run's line in the thread", () => {
  it("is a line with no border, background or card padding", () => {
    const root = rootClass(render());
    expect(root).not.toMatch(/(^|\s)border(\s|$|-)/);
    expect(root).not.toMatch(/(^|\s)bg-/);
    expect(root).not.toMatch(/(^|\s)(p|px|py)-/);
    expect(render()).toContain("desktop-pointer:h-8 flex h-10");
  });

  it("holds only the name, the agent glyph and the run page's link: no state, duration, logos or space", () => {
    const html = render({ runId: "run_1", initialStatus: "running", spaceId: "spc_a" });
    expect(html).toContain(">Agent amont<");
    expect(html).not.toContain(">@acme/agent-amont<");
    expect(html).toContain('title="run.openPage"');
    expect(html).not.toContain('data-testid="integration-logo-stack"');
    expect(html).not.toContain("run.starting");
    expect(html).not.toContain("run.running");
    expect(html).not.toContain("animate-spin");
    expect(html).not.toContain("tabular-nums");
    expect(html).not.toContain("spc_a<");
    // Nothing to unfold yet: no chevron.
    expect(html).not.toContain("lucide-chevron-right");
  });

  it("draws the agent's glyph in the group's stack after the name, a bot icon for an agent the data does not hold", () => {
    const html = render({ runId: "run_1", initialStatus: "running" });
    const stack = '<span class="flex shrink-0 items-center -space-x-1" aria-hidden="true">';
    expect(html).toContain(`${stack}<span class="ring-card inline-flex rounded-sm ring-2">`);
    // The agent's identity tile, in the stack.
    expect(html).toMatch(new RegExp(`${stack}.*?bg-identity-`));
    expect(html.indexOf(">Agent amont<")).toBeLessThan(html.indexOf(stack));
    expect(html.indexOf(stack)).toBeLessThan(html.indexOf('title="run.openPage"'));
    // No lead tile: the name sits on the column's edge.
    expect(html).not.toContain("size-4 shrink-0 items-center");
    expect(html).not.toContain("bg-muted text-muted-foreground flex size-4");
    const unknown = render({}, { known: false });
    expect(unknown).toContain("lucide-bot");
    expect(unknown).toContain("@acme/agent-amont");
  });

  it("leads with the spark only while it holds the turn's status region", () => {
    const spark = (html: string) => html.split('data-testid="chat-thinking-status"').length - 1;
    expect(spark(render({ runId: "run_1", initialStatus: "running" }))).toBe(0);
    const held = render({ holdsTurnStatus: true, runId: "run_1", initialStatus: "running" });
    expect(spark(held)).toBe(1);
    expect(held).toMatch(
      /data-testid="chat-thinking-status">.*?<span class="sr-only">Agent amont</s,
    );
    // The spark is a sibling of the trigger, ahead of it.
    expect(held.indexOf("chat-thinking-status")).toBeLessThan(held.indexOf("<button"));
    // The run settled while its call still runs: the header keeps the turn's status region.
    expect(
      spark(
        render({
          holdsTurnStatus: true,
          runId: "run_1",
          initialStatus: "success",
          phase: "success",
        }),
      ),
    ).toBe(1);
  });

  it("with nothing to unfold, makes the name the button opening the run in the host's panel", () => {
    const html = render({ runId: "run_1", initialStatus: "running" });
    // The button holds the name, then the agent's glyph.
    expect(html).toMatch(
      /<button[^>]*><span class="[^"]*shimmer-text[^"]*">Agent amont<\/span><span class="flex shrink-0 items-center -space-x-1"/,
    );

    const opened: ThreadItem[] = [];
    function Probe() {
      clickable(
        ThreadRunLine({
          runId: "run_1",
          initialStatus: "success",
          agentLabel: "@acme/agent-amont",
          phase: "success",
        }),
      )?.props.onClick();
      return null;
    }
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ChatHostProvider value={testHost({ openThreadItem: (item) => opened.push(item) })}>
          <Probe />
        </ChatHostProvider>
      </QueryClientProvider>,
    );
    expect(opened).toEqual([{ kind: "run", id: "run_1" }]);
  });

  it("adds nothing to unfold for a successful run", () => {
    const html = render({ runId: "run_1", initialStatus: "success", phase: "success" });
    expect(html).not.toContain("lucide-chevron-right");
    // Announced, never drawn.
    expect(html.match(/run\.status\.success/g)?.length).toBe(1);
    expect(announced(html)).toBe("run.status.success");
  });

  it("unfolds a failed run, folded once settled, its outcome said on the last line", () => {
    const html = render({ runId: "run_1", initialStatus: "failed", phase: "success" });
    expect(html).toContain("lucide-chevron-right");
    expect(html).toContain('aria-expanded="false"');
  });

  it("ends a failed or timed-out run's folded header with the named cross, none otherwise", () => {
    for (const status of ["failed", "timeout"] as const) {
      const html = render({ runId: "run_1", initialStatus: status, phase: "success" });
      expect(html).toContain('aria-expanded="false"');
      expect(html.match(/lucide-x/g)?.length).toBe(1);
      expect(html).toMatch(new RegExp(`role="img" aria-label="run\\.status\\.${status}"`));
    }
    for (const status of ["cancelled", "success"] as const) {
      const html = render({ runId: "run_1", initialStatus: status, phase: "success" });
      expect(html).not.toContain("lucide-x");
    }
  });

  it("draws a settled run the same whatever the activity preference, folded", () => {
    const draw = () => render({ runId: "run_1", initialStatus: "failed", phase: "success" });
    setActivityAutoOpenEnabled(false);
    let off: string;
    try {
      off = draw();
    } finally {
      setActivityAutoOpenEnabled(true);
    }
    let on: string;
    try {
      on = draw();
    } finally {
      setActivityAutoOpenEnabled(false);
    }
    expect(off).toContain('aria-expanded="false"');
    expect(off).toBe(on);
  });

  it("folds a failed launch, its header ending with the named cross, no run page link", () => {
    for (const html of [render({ phase: "error" }), render({ phase: "error", toolCallId: "c" })]) {
      expect(html).toContain("lucide-chevron-right");
      expect(html).toContain('aria-expanded="false"');
      // Folded, the header's cross is the only one on screen, named by the outcome.
      expect(html.match(/lucide-x/g)?.length).toBe(1);
      expect(html).toMatch(/role="img" aria-label="run\.launchFailed"/);
      expect(html).not.toContain('title="run.openPage"');
      expect(html).not.toMatch(/<p[\s>]/);
    }
  });

  it("opens a failed launch's call from its lines when the call is known, nothing otherwise", () => {
    /** The `onOpen` the line hands its step lines. */
    function stepOpener(toolCallId: string | undefined, opened: ThreadItem[]) {
      let onOpen: unknown = "unset";
      function Probe() {
        (function walk(node: ReactNode) {
          if (Array.isArray(node)) return node.forEach(walk);
          if (!isValidElement<Record<string, unknown>>(node)) return;
          if ("steps" in node.props) onOpen = node.props.onOpen;
          for (const value of Object.values(node.props)) walk(value as ReactNode);
        })(
          ThreadRunLine({
            toolCallId,
            runId: undefined,
            agentLabel: "@acme/agent-amont",
            phase: "error",
          }),
        );
        return null;
      }
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <ChatHostProvider value={testHost({ openThreadItem: (item) => opened.push(item) })}>
            <Probe />
          </ChatHostProvider>
        </QueryClientProvider>,
      );
      return onOpen;
    }
    const opened: ThreadItem[] = [];
    const onOpen = stepOpener("call_1", opened);
    expect(typeof onOpen).toBe("function");
    (onOpen as () => void)();
    expect(opened).toEqual([{ kind: "call", id: "call_1" }]);
    expect(stepOpener(undefined, [])).toBeUndefined();
  });

  it("draws no message under the line when the call errored with a run id", () => {
    const html = render({ runId: "run_1", initialStatus: "running", phase: "error" });
    expect(html).not.toMatch(/<p[\s>]/);
  });

  it("is no button for a reader who cannot read the run, its notice on the column's edge", () => {
    const html = render(
      { runId: "run_1", initialStatus: "running" },
      { host: { can: () => false, canIn: () => false } },
    );
    expect(html).not.toContain("<button");
    expect(html).not.toContain('title="run.openPage"');
    expect(html).toContain('<p class="text-muted-foreground text-xs pb-1.5">run.noAccess</p>');
  });

  it("draws its files under the header, outside the disclosure, on the column's edge", () => {
    const html = render({
      runId: "run_1",
      initialStatus: "failed",
      phase: "success",
      initialFiles: [{ id: "file_1", uri: "appstrate://file/file_1", name: "report.csv" }],
    });
    expect(html).toContain("report.csv");
    expect(html).toContain('<div class="flex flex-wrap gap-1.5 pb-1.5">');
    expect(html).not.toContain("pl-6");
  });

  it("anchors the panel's reveal on its root", () => {
    const html = render({ toolCallId: "call_1", runId: "run_1", initialStatus: "running" });
    expect(rooted(html)).toMatch(
      /^<div data-tool-call-id="call_1" data-run-id="run_1" tabindex="-1"/,
    );
    expect(rootClass(html)).toContain("data-[revealed]:ring-2");
  });
});

/** `n` messages, the ids in `errors` logged at `error` level. */
function entries(n: number, errors: number[] = []): VisibleLogEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    text: `message ${i + 1}`,
    error: errors.includes(i + 1),
  }));
}

/** A run's disclosure over its lines, as the line draws it once it has something to unfold. */
function renderDisclosure(
  steps: ReturnType<typeof runSteps>,
  { inFlight = true, onOpen = () => {} }: { inFlight?: boolean; onOpen?: () => void } = {},
) {
  const t = (key: string, options?: Record<string, unknown>) =>
    options && "count" in options ? `${key}:${String(options.count)}` : key;
  return renderToStaticMarkup(
    <ChatHostProvider value={testHost({ t })}>
      <RunDisclosure
        inFlight={inFlight}
        lead={null}
        name={
          <>
            <span>Agent amont</span>
            <span data-glyph />
          </>
        }
        link={<a href="/run">open</a>}
      >
        <RunStepLines steps={steps} onOpen={onOpen} />
      </RunDisclosure>
    </ChatHostProvider>,
  );
}

describe("a run's unfolded lines", () => {
  it("is open while the run is in flight, its messages one line each with no icon", () => {
    const html = renderDisclosure(runSteps(entries(2), "running", false));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain(">message 1<");
    expect(html).toContain(">message 2<");
    expect(html).not.toContain("font-mono");
    // The name is the disclosure's trigger, its chevron inside.
    expect(html).toMatch(
      /<button[^>]*aria-expanded="true"[^>]*><span>Agent amont<\/span><span data-glyph="true"><\/span><svg/,
    );
  });

  it("draws an in-flight run's messages the same whatever the activity preference", () => {
    const draw = () => renderDisclosure(runSteps(entries(2), "running", false));
    setActivityAutoOpenEnabled(false);
    let off: string;
    try {
      off = draw();
    } finally {
      setActivityAutoOpenEnabled(true);
    }
    let on: string;
    try {
      on = draw();
    } finally {
      setActivityAutoOpenEnabled(false);
    }
    expect(off).toContain('aria-expanded="true"');
    expect(off).toBe(on);
  });

  it("does not read the activity preference", () => {
    const source = readFileSync(new URL("../src/ui/thread-run-line.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/^import .*activity-auto-open-store/m);
    expect(source).not.toContain("useActivityAutoOpenEnabled");
  });

  it("discloses a readable run with something to say, or a failed launch, never an empty line", () => {
    const empty = runSteps([], "running", false);
    expect(shouldDisclose(empty, true, false)).toBe(false);
    expect(shouldDisclose(runSteps(entries(1), "running", false), true, false)).toBe(true);
    expect(shouldDisclose(runSteps(entries(1), "running", false), false, false)).toBe(false);
    expect(shouldDisclose(runSteps([], "failed", false), true, false)).toBe(true);
    expect(shouldDisclose(runSteps([], undefined, true), false, true)).toBe(true);
  });

  it("is folded once the run settles", () => {
    const html = renderDisclosure(runSteps(entries(2), "success", false), { inFlight: false });
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain(">message 1<");
  });

  it("lists the last 8 messages after the count of the earlier ones", () => {
    const html = renderDisclosure(runSteps(entries(11), "running", false));
    expect(html).toContain(">run.earlierMessages:3<");
    expect(html).not.toContain(">message 3<");
    expect(html).toContain(">message 4<");
    expect(html).toContain(">message 11<");
    expect(renderDisclosure(runSteps(entries(8), "running", false))).not.toContain(
      "run.earlierMessages",
    );
  });

  it("ends an error-level message with the cross, an info message with none", () => {
    const html = renderDisclosure(runSteps(entries(2, [2]), "running", false));
    expect(html.match(/role="img" aria-label="run.logError"/g)?.length).toBe(1);
    expect(html.indexOf("run.logError")).toBeGreaterThan(html.indexOf(">message 2<"));
  });

  it("says a failed or timed-out run on its last line with the cross, a cancelled one without", () => {
    for (const status of ["failed", "timeout"] as const) {
      const html = renderDisclosure(runSteps(entries(1), status, false));
      expect(html).toContain(`>run.status.${status}<`);
      expect(html.indexOf(`run.status.${status}`)).toBeGreaterThan(html.indexOf(">message 1<"));
      expect(html.match(/lucide-x/g)?.length).toBe(1);
      expect(html).toContain(`>run.status.${status}</span></button><span aria-hidden="true"`);
    }
    const cancelled = renderDisclosure(runSteps(entries(1), "cancelled", false));
    expect(cancelled).toContain(">run.status.cancelled<");
    expect(cancelled).not.toContain("lucide-x");
    expect(renderDisclosure(runSteps(entries(1), "success", false))).not.toContain("run.status");
  });

  it("says a failed launch on its one line, the cross after a button, plain text without an opener", () => {
    const steps = runSteps([], undefined, true);
    const html = renderDisclosure(steps, { inFlight: false });
    expect(html).toContain('aria-expanded="false"');
    const open = renderToStaticMarkup(
      <ChatHostProvider value={testHost()}>
        <RunStepLines steps={steps} onOpen={() => {}} />
      </ChatHostProvider>,
    );
    expect(open).toMatch(
      /<button[^>]*><span class="[^"]*">run\.launchFailed<\/span><\/button><span aria-hidden="true" class="text-destructive/,
    );
    const plain = renderToStaticMarkup(
      <ChatHostProvider value={testHost()}>
        <RunStepLines steps={steps} />
      </ChatHostProvider>,
    );
    expect(plain).not.toContain("<button");
    expect(plain).toContain(">run.launchFailed<");
    expect(plain).toContain("lucide-x");
  });

  it("opens the run in the panel from every line", () => {
    let opened = 0;
    const steps = runSteps(entries(10), "failed", false);
    const buttons: Array<{ onClick: () => void }> = [];
    function Probe() {
      (function walk(node: ReactNode) {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!isValidElement<Record<string, unknown>>(node)) return;
        if (typeof node.props.onOpen === "function")
          buttons.push({ onClick: node.props.onOpen as () => void });
        for (const value of Object.values(node.props)) walk(value as ReactNode);
      })(RunStepLines({ steps, onOpen: () => (opened += 1) }));
      return null;
    }
    renderToStaticMarkup(
      <ChatHostProvider value={testHost()}>
        <Probe />
      </ChatHostProvider>,
    );
    // The earlier row, 8 messages, the outcome.
    expect(buttons).toHaveLength(10);
    for (const button of buttons) button.onClick();
    expect(opened).toBe(10);
  });
});

describe("what a run's line announces", () => {
  it("announces the settled outcome", () => {
    expect(announced(render({ runId: "run_1", initialStatus: "success", phase: "success" }))).toBe(
      "run.status.success",
    );
    expect(announced(render({ phase: "error" }))).toBe("run.launchFailed");
    expect(
      announced(
        render(
          { runId: "run_1", initialStatus: "running" },
          { host: { can: () => false, canIn: () => false } },
        ),
      ),
    ).toBe("run.noAccess");
  });

  it("announces nothing while the run goes", () => {
    expect(announced(render({ runId: "run_1", initialStatus: "running" }))).toBe("");
  });
});
