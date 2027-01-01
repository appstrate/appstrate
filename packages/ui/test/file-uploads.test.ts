// SPDX-License-Identifier: Apache-2.0

/** The addresses of the files a page uploaded: how long each serves, and what takes its place. */

import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { strippedDataUri } from "@appstrate/core/file-uri";
import { addressesIn, createUploads, outcomeOf, renewed, unknownAt } from "../src/files/uploads.ts";

const MINUTE = 60_000;
const file = new File(["x"], "contrat.pdf", { type: "application/pdf" });

afterEach(() => setSystemTime());
const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * MINUTE));

/** Uploads answered by hand; `asked` says for which file, in which space. */
function page() {
  const asked: { file: File; spaceId: string | undefined; signal?: AbortSignal }[] = [];
  const answers: PromiseWithResolvers<string>[] = [];
  const uploads = createUploads({
    lifeMs: 15 * MINUTE,
    upload: (given, spaceId, signal) => {
      const answer = Promise.withResolvers<string>();
      signal?.addEventListener("abort", () => answer.reject(signal.reason));
      asked.push({ file: given, spaceId, signal });
      answers.push(answer);
      return answer.promise;
    },
  });
  /** Answers the last upload asked. */
  const land = (uri: string) => answers.at(-1)!.resolve(uri);
  const staged = (uri: string) => {
    const stage = uploads.stage(file, "spc_a");
    land(uri);
    return stage;
  };
  return { uploads, asked, land, staged, fail: () => answers.at(-1)!.reject(new Error("offline")) };
}

describe("the address of an upload", () => {
  it("serves until a minute before its time is over", async () => {
    const { uploads, asked, staged } = page();
    await staged("upload://1");
    later(13.9);
    expect(await uploads.live("upload://1")).toBe("upload://1");
    expect(asked).toHaveLength(1);
  });

  it("is then that of a second upload of the same file, in the same space", async () => {
    const { uploads, asked, land, staged } = page();
    await staged("upload://1");
    later(14);
    const live = uploads.live("upload://1");
    land("upload://2");
    expect(await live).toBe("upload://2");
    expect(asked.map((each) => [each.file, each.spaceId])).toEqual([
      [file, "spc_a"],
      [file, "spc_a"],
    ]);
  });

  it("counts from the start of its upload, which the server's time follows", async () => {
    const { uploads, asked, land } = page();
    const stage = uploads.stage(file, "spc_a");
    later(10);
    land("upload://1");
    await stage;
    later(4);
    void uploads.live("upload://1");
    expect(asked).toHaveLength(2);
  });

  it("is replaced once, however many ask, at once or after", async () => {
    const { uploads, asked, land, staged } = page();
    await staged("upload://1");
    later(20);
    const both = Promise.all([uploads.live("upload://1"), uploads.live("upload://1")]);
    land("upload://2");
    expect(await both).toEqual(["upload://2", "upload://2"]);
    expect(await uploads.live("upload://1")).toBe("upload://2");
    expect(asked).toHaveLength(2);
    // The second one ends too.
    later(20);
    const third = uploads.live("upload://1");
    await Promise.resolve();
    land("upload://3");
    expect(await third).toBe("upload://3");
    expect(asked).toHaveLength(3);
  });

  it("is that of the second upload, however long it took", async () => {
    const { uploads, asked, land, staged } = page();
    await staged("upload://1");
    later(20);
    const live = uploads.live("upload://1");
    later(15);
    land("upload://2");
    // A third one is asked by then, or never.
    await Bun.sleep(1);
    expect(asked).toHaveLength(2);
    expect(await live).toBe("upload://2");
  });

  it("stays as it is when this page did not make it", async () => {
    const { uploads, asked } = page();
    expect(await uploads.live("appstrate://files/file_1")).toBe("appstrate://files/file_1");
    expect(asked).toEqual([]);
  });

  it("is asked again after a second upload that failed", async () => {
    const { uploads, land, staged, fail } = page();
    await staged("upload://1");
    later(20);
    const refused = uploads.live("upload://1");
    fail();
    await expect(refused).rejects.toThrow("offline");
    const live = uploads.live("upload://1");
    land("upload://2");
    expect(await live).toBe("upload://2");
  });
});

describe("what is sent with the addresses it holds", () => {
  it("has each that serves now in its place, however deep, and the rest as it was", async () => {
    const { uploads, land, staged } = page();
    await staged("upload://1");
    later(20);
    const launch = {
      message: { text: "compare upload://1", files: ["upload://1", "appfile://file_1"] },
      input: { invoice: "upload://1", limits: { max: 3 }, tags: ["a", 2], none: null },
      version: undefined,
    };
    const sent = renewed(launch, uploads.live);
    await Bun.sleep(1);
    land("upload://2");
    expect(await sent).toStrictEqual({
      ...launch,
      message: { ...launch.message, files: ["upload://2", "appfile://file_1"] },
      input: { ...launch.input, invoice: "upload://2" },
    });
  });
});

describe("the file of an address", () => {
  it("is the one that was chosen, in the space it is in, under its second address too", async () => {
    const { uploads, land, staged } = page();
    await staged("upload://1");
    later(20);
    const live = uploads.live("upload://1");
    land("upload://2");
    await live;
    for (const uri of ["upload://1", "upload://2"]) {
      expect(uploads.fileOf(uri)?.file).toBe(file);
      expect(uploads.fileOf(uri)?.spaceId).toBe("spc_a");
    }
    expect(uploads.fileOf("upload://none")).toBeUndefined();
  });

  it("is not known of an upload that failed", async () => {
    const { uploads, fail } = page();
    const stage = uploads.stage(file, "spc_a");
    fail();
    await expect(stage).rejects.toThrow("offline");
    expect(uploads.fileOf("upload://1")).toBeUndefined();
  });
});

describe("what stops an upload", () => {
  it("who asked for it, and that one alone", async () => {
    const { uploads, asked, land } = page();
    const stop = new AbortController();
    const [first, second] = [
      uploads.stage(file, "spc_a", stop.signal),
      uploads.stage(file, "spc_b"),
    ];
    stop.abort();
    expect(asked.map(({ signal }) => signal?.aborted)).toEqual([true, false]);
    await expect(first).rejects.toThrow();
    land("upload://2");
    expect(await second).toBe("upload://2");
  });

  it("the end of the page's organization, which forgets every address", async () => {
    const { uploads, asked, staged, land } = page();
    await staged("upload://1");
    const under = uploads.stage(file, "spc_a");
    uploads.clear();
    expect(asked.at(-1)!.signal?.aborted).toBe(true);
    await expect(under).rejects.toThrow();
    expect(uploads.fileOf("upload://1")).toBeUndefined();
    // What follows is another page's.
    later(20);
    expect(await uploads.live("upload://1")).toBe("upload://1");
    const next = uploads.stage(file, "spc_c");
    land("upload://2");
    expect(await next).toBe("upload://2");
    expect(asked.map(({ signal }) => signal?.aborted)).toEqual([true, true, false]);
  });
});

describe("how an upload ended", () => {
  it("is its address", async () => {
    expect(await outcomeOf(Promise.resolve("upload://1"))).toEqual({ uri: "upload://1" });
  });

  it.each([
    [
      "the code and the words of what refused it",
      Object.assign(new Error("slow down"), { code: "rate_limited" }),
      { code: "rate_limited", message: "slow down" },
    ],
    ["words alone when nothing answered", new TypeError("offline"), { message: "offline" }],
    // It has a code, a number.
    ["words alone when it was stopped", new DOMException("no", "AbortError"), { message: "no" }],
    ["nothing when nothing is said of it", undefined, { message: "" }],
  ])("is %s", async (_, error, said) => {
    expect(await outcomeOf(Promise.reject(error))).toEqual({
      refusal: { kind: "failed", ...said },
    });
  });
});

describe("the files of a value", () => {
  const INLINE = strippedDataUri("application/pdf", "bail signé.pdf");

  it("are the addresses it holds, one or a list, less what is none", () => {
    expect(addressesIn("upload://1")).toEqual(["upload://1"]);
    expect(addressesIn(["appfile://file_1", "https://x.test", 3, null, INLINE])).toEqual([
      "appfile://file_1",
      INLINE,
    ]);
    for (const none of [undefined, null, "", {}]) expect(addressesIn(none)).toEqual([]);
  });

  it("have the end of their address for a name, or the one it says", () => {
    expect(unknownAt("appfile://file_1")).toEqual({
      uri: "appfile://file_1",
      name: "file_1",
      type: "",
      size: 0,
    });
    expect(unknownAt(INLINE).name).toBe("bail signé.pdf");
  });
});
