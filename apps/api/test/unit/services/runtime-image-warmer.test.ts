// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the runtime-image warmer — the pass that keeps one pin
 * container per runtime image on the Docker host, so `docker image prune -a`
 * can't put a cold pull back on the run-boot critical path.
 *
 * Behaviours worth locking down: every image is offered to the pin reconciler
 * on every pass, one broken image never costs the others their pin, and only
 * a missing or stopped pin warns — a release's spec-drift replacement logs at
 * info. (That a pin holds the right image, converges, and survives the orphan
 * sweep is asserted against a real daemon in
 * `test/integration/services/docker-api.test.ts`.)
 */

import { describe, it, expect, spyOn } from "bun:test";
import { logger } from "../../../src/lib/logger.ts";
import {
  reconcileRuntimeImages,
  runtimeImageWarmerJob,
} from "../../../src/services/orchestrator/runtime-image-warmer.ts";

const IMAGES = [
  { image: "ghcr.io/appstrate/appstrate-pi:1.0.0", slot: "pi" },
  { image: "ghcr.io/appstrate/appstrate-sidecar:1.0.0", slot: "sidecar" },
];

describe("runtime image warmer", () => {
  it("offers every image to the pin reconciler and reports only what changed", async () => {
    const seen: Array<{ image: string; slot: string }> = [];
    const report = await reconcileRuntimeImages({
      images: IMAGES,
      ensureImagePin: async (image, slot) => {
        seen.push({ image, slot });
        // What a release bump looks like: the pi pin still held the old tag.
        return slot === "pi" ? "replaced" : "unchanged";
      },
    });

    expect(seen).toEqual(IMAGES.map(({ image, slot }) => ({ image, slot })));
    expect(report.pinned).toEqual(["pi"]);
  });

  it("reports nothing when every pin is already converged", async () => {
    const report = await reconcileRuntimeImages({
      images: IMAGES,
      ensureImagePin: async () => "unchanged",
    });

    expect(report.pinned).toEqual([]);
  });

  it("keeps sweeping the other images when one fails", async () => {
    const pinned: string[] = [];
    const report = await reconcileRuntimeImages({
      images: IMAGES,
      ensureImagePin: async (image, slot) => {
        if (image.includes("appstrate-pi")) throw new Error("docker daemon unreachable");
        pinned.push(slot);
        return "created";
      },
    });

    // A broken pi image must not cost the sidecar its pin — and the pass must
    // not throw: it runs on a timer with no caller to catch it.
    expect(pinned).toEqual(["sidecar"]);
    expect(report.pinned).toEqual(["sidecar"]);
  });

  it("warns only for a missing or stopped pin, not for one replaced after spec drift", async () => {
    // A replaced pin is every host's first pass after a release — warning
    // there is a false alarm; a created one (the pin was absent or stopped)
    // means a janitor struck.
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const info = spyOn(logger, "info").mockImplementation(() => {});
    try {
      const report = await reconcileRuntimeImages({
        images: IMAGES,
        ensureImagePin: async (_image, slot) => (slot === "pi" ? "created" : "replaced"),
      });

      expect(report.pinned).toEqual(["pi", "sidecar"]);
      expect(warn.mock.calls.map(([, data]) => data?.slot)).toEqual(["pi"]);
      expect(info.mock.calls.map(([, data]) => data?.slot)).toEqual(["sidecar"]);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });
});

describe("runtime image warmer job", () => {
  it("is no job at all when the interval disables it", () => {
    // `0` is the documented opt-out for operators who manage image lifetime
    // themselves: it must create no pin containers, not just skip the timer.
    expect(runtimeImageWarmerJob({ intervalSeconds: 0, images: IMAGES })).toBeNull();
  });

  it("sweeps at start, and leaves the images that follow once told to stop", async () => {
    // At start: a process that just booted may already be racing a prune that
    // happened while it was down.
    const stop = new AbortController();
    const seen: string[] = [];
    const job = runtimeImageWarmerJob({
      intervalSeconds: 300,
      images: IMAGES,
      ensureImagePin: async (_image, slot) => {
        seen.push(slot);
        stop.abort();
        return "unchanged";
      },
    })!;
    expect(job).toMatchObject({ everyMs: 300_000, runAtStart: true });
    await job.run(stop.signal);
    expect(seen).toEqual(["pi"]);
  });

  it("does not wait for a pull still going once told to stop, nor reports it failed", async () => {
    const stop = new AbortController();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const pass = reconcileRuntimeImages(
        { images: IMAGES, ensureImagePin: () => new Promise(() => {}) },
        stop.signal,
      );
      stop.abort();
      expect(await pass).toEqual({ pinned: [] });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
