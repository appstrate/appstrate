// SPDX-License-Identifier: Apache-2.0
//
// Injected into the page before the SPA loads (ui.ts): wraps `fetch` to stamp
// the moment the composer sends `POST /api/orgs/:orgId/chat` and the moment the live
// transcript carries the turn's `turn_end`, and watches the DOM for what the user
// sees. Plain JS because it runs in the browser, outside the scripts' Bun types.
// Mock upstream text: answer words are `lorem`.
/* global window, document, requestAnimationFrame, MutationObserver */
(() => {
  const b = (window.__bench = {
    sendAt: null,
    dotsAt: null,
    textAt: null,
    lastTextAt: null,
    streamEndAt: null,
    blank: 0,
    lastFrame: null,
    frames: [],
    longTasks: 0,
    longTaskMs: 0,
    textLength: 0,
  });
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init && init.method) || (input instanceof Request ? input.method : "GET");
    const isTurn = method.toUpperCase() === "POST" && /\/api\/orgs\/[^/]+\/chat$/.test(url);
    if (isTurn) b.sendAt = performance.now();
    const res = await originalFetch(input, init);
    if (url.includes("/api/realtime/transcript?") && res.ok && res.body) {
      // A tee'd copy: the SPA's own reader is left untouched.
      const reader = res.clone().body.getReader();
      void (async () => {
        const decoder = new TextDecoder();
        let text = "";
        while (b.streamEndAt === null) {
          const { done, value } = await reader.read();
          if (done) return;
          text += decoder.decode(value, { stream: true });
          if (text.includes('"type":"turn_end"')) b.streamEndAt = performance.now();
        }
        await reader.cancel();
      })().catch(() => {});
    }
    return res;
  };
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (b.sendAt === null || entry.startTime < b.sendAt) continue;
      b.longTasks++;
      b.longTaskMs += entry.duration;
    }
  }).observe({ type: "longtask" });
  const dotsSelector = '[data-testid="chat-thinking-status"]';
  const scan = () => {
    if (b.sendAt === null) return;
    const now = performance.now();
    const text = document.body.textContent || "";
    if (b.dotsAt === null && document.querySelector(dotsSelector)) b.dotsAt = now;
    const answer = text.split("lorem").length - 1;
    if (answer > 0) {
      if (b.textAt === null) b.textAt = now;
      if (answer !== b.textLength) {
        b.textLength = answer;
        b.lastTextAt = now;
      }
    }
  };
  new MutationObserver(scan).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  const frame = (t) => {
    if (b.sendAt !== null) {
      if (b.lastFrame !== null) {
        const delta = t - b.lastFrame;
        if (b.textAt === null) {
          if (document.querySelector(dotsSelector) === null) b.blank += delta;
        } else if (b.streamEndAt === null) {
          b.frames.push(delta);
        }
      }
      b.lastFrame = t;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})();
