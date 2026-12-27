// SPDX-License-Identifier: Apache-2.0

/** The gauge's sentences and the model list's warnings, on an instance that summarizes and on one that does not. */

import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ContextDetail } from "../src/ui/context-gauge.tsx";
import { modelSizing } from "../src/ui/model-fit.ts";
import { ModelPanel } from "../src/ui/model-select.tsx";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { ConversationContextProvider } from "../src/ui/use-conversation-context.ts";
import { testHost } from "./test-host.ts";
import {
  assistantEntry,
  ThreadRuntime,
  threadOf,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const model = {
  id: "mdl_opus",
  label: "Claude",
  modelId: "claude-opus",
  apiShape: null,
  config_id: "cfg_test",
  billed_to: "org" as const,
  contextWindow: 200_000,
  maxTokens: 64_000,
};
const other = { ...model, id: "mdl_other", label: "Other" };

/** The keys said of a conversation of `tokens`, measured with `model` and read with `selected`. */
function said(tokens: number, modelCompaction: boolean, selected = model) {
  const sizing = modelSizing(selected, modelCompaction)!;
  const messages = threadOf([
    userEntry("u1", "hi"),
    assistantEntry("a1", "ok"),
    turnEndEntry("e1", {
      model_id: model.id,
      model_label: model.label,
      context: { tokens, window: sizing.window, compact_at: sizing.compactAt },
    }),
  ]);
  const host = testHost({
    modelCompaction,
    modelId: selected.id,
    modelLabel: selected.label,
    modelSizing: sizing,
  });
  const keys = (children: ReactNode) =>
    renderToStaticMarkup(
      <ChatHostProvider value={host}>
        <ThreadRuntime messages={messages}>
          <ConversationContextProvider>{children}</ConversationContextProvider>
        </ThreadRuntime>
      </ChatHostProvider>,
    ).match(/(contextUsage|model\.fit)\.\w+/g) ?? [];
  return {
    gauge: keys(<ContextDetail />).filter((key) => !/\.(title|counts)$/.test(key)),
    picker: keys(
      <ModelPanel
        models={[model]}
        selectedId={model.id}
        onSelect={() => {}}
        generation={{}}
        onGenerationChange={() => {}}
        view="models"
        onViewChange={() => {}}
        onPicked={() => {}}
      />,
    ),
  };
}

describe("the context gauge and the model list", () => {
  it("say when the history is summarized, on an instance that summarizes", () => {
    expect(said(50_000, true)).toEqual({ gauge: ["contextUsage.compactAt"], picker: [] });
    expect(said(130_000, true)).toEqual({ gauge: ["contextUsage.compactNear"], picker: [] });
    expect(said(150_000, true)).toEqual({
      gauge: ["contextUsage.compactNext"],
      picker: ["model.fit.threshold"],
    });
    expect(said(210_000, true)).toEqual({
      gauge: ["model.fit.window"],
      picker: ["model.fit.window"],
    });
    expect(said(50_000, true, other).gauge).toContain("contextUsage.measuredWithReadAgainst");
  });

  it("promise no summary on an instance that makes none", () => {
    for (const tokens of [50_000, 150_000, 190_000]) {
      expect(said(tokens, false)).toEqual({ gauge: ["contextUsage.notSummarized"], picker: [] });
    }
    expect(said(210_000, false)).toEqual({
      gauge: ["model.fit.windowNotSummarized"],
      picker: ["model.fit.windowNotSummarized"],
    });
    expect(said(50_000, false, other).gauge).toEqual([
      "contextUsage.notSummarized",
      "contextUsage.measuredWithReadAgainstWindow",
    ]);
  });
});
