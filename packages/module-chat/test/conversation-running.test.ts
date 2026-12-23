// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { conversationRunning, useServerSaysIdle } from "../src/ui/conversation-running.ts";
import { installPlainDocument } from "../../ui/test/plain-document.ts";

const container = installPlainDocument();

const base = {
  sending: false,
  awaitingReply: false,
  writing: false,
  serverGenerating: undefined as boolean | undefined,
  endsOpen: false,
  serverSaysIdle: false,
};

describe("conversationRunning", () => {
  it("runs while a send is out, a reply is awaited, or the model writes", () => {
    expect(conversationRunning({ ...base, sending: true })).toBe(true);
    expect(conversationRunning({ ...base, awaitingReply: true })).toBe(true);
    expect(conversationRunning({ ...base, writing: true })).toBe(true);
    expect(conversationRunning(base)).toBe(false);
  });

  it("follows a turn it did not send only while its transcript ends open", () => {
    expect(conversationRunning({ ...base, serverGenerating: true, endsOpen: true })).toBe(true);
    expect(conversationRunning({ ...base, serverGenerating: true })).toBe(false);
  });

  it("stops waiting on a turn the server says is over: no turn_end, no settled", () => {
    const dead = { ...base, awaitingReply: true, writing: true, serverSaysIdle: true };
    expect(conversationRunning(dead)).toBe(false);
  });

  it("never reads the server's silence while a send is out", () => {
    expect(conversationRunning({ ...base, sending: true, serverSaysIdle: true })).toBe(true);
  });
});

const GRACE_MS = 5_000;
/** Moves the fake clock by `ms`, the timers it reaches firing inside `act`. */
const wait = (ms: number) => act(() => jest.advanceTimersByTime(ms));

/** Mounts the hook with a short grace; `update` re-renders it, `read` is what it last returned. */
function mountIdle(props: {
  serverGenerating: boolean | undefined;
  sending: boolean;
  activity: unknown;
}) {
  let last = false;
  function Probe(p: typeof props) {
    last = useServerSaysIdle(p.serverGenerating, p.sending, p.activity, GRACE_MS);
    return null;
  }
  const root = createRoot(container());
  act(() => root.render(createElement(Probe, props)));
  return {
    update: (next: typeof props) => act(() => root.render(createElement(Probe, next))),
    read: () => last,
    unmount: () => act(() => root.unmount()),
  };
}

describe("useServerSaysIdle", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("says idle only once the server kept saying so for the grace", () => {
    const probe = mountIdle({ serverGenerating: false, sending: false, activity: 1 });
    expect(probe.read()).toBe(false);
    wait(GRACE_MS / 2);
    expect(probe.read()).toBe(false);
    wait(GRACE_MS);
    expect(probe.read()).toBe(true);
    probe.unmount();
  });

  it("starts the grace over each time the transcript moves", () => {
    const probe = mountIdle({ serverGenerating: false, sending: false, activity: 1 });
    wait(GRACE_MS * 0.75);
    probe.update({ serverGenerating: false, sending: false, activity: 2 });
    wait(GRACE_MS * 0.75);
    // 1.5 graces since the start, but under one since the transcript moved.
    expect(probe.read()).toBe(false);
    wait(GRACE_MS);
    expect(probe.read()).toBe(true);
    probe.unmount();
  });

  it("stops saying idle the moment a send goes out, and waits a full grace after it", () => {
    const probe = mountIdle({ serverGenerating: false, sending: false, activity: 1 });
    wait(GRACE_MS * 1.5);
    expect(probe.read()).toBe(true);
    probe.update({ serverGenerating: false, sending: true, activity: 1 });
    expect(probe.read()).toBe(false);
    probe.update({ serverGenerating: false, sending: false, activity: 1 });
    expect(probe.read()).toBe(false);
    wait(GRACE_MS * 1.5);
    expect(probe.read()).toBe(true);
    probe.unmount();
  });

  it("never says idle while the server says a turn runs, or says nothing", () => {
    const probe = mountIdle({ serverGenerating: true, sending: false, activity: 1 });
    wait(GRACE_MS * 1.5);
    expect(probe.read()).toBe(false);
    probe.update({ serverGenerating: undefined, sending: false, activity: 1 });
    wait(GRACE_MS * 1.5);
    expect(probe.read()).toBe(false);
    probe.unmount();
  });
});
