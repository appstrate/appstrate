// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { createLogger, type Logger } from "../src/logger.ts";

describe("createLogger", () => {
  it("returns an object with debug, info, warn, error methods", () => {
    const logger = createLogger("info");
    expect(typeof logger.debug).toBe("function");
    expect(typeof logger.info).toBe("function");
    expect(typeof logger.warn).toBe("function");
    expect(typeof logger.error).toBe("function");
  });

  it("accepts valid pino log levels", () => {
    expect(() => createLogger("debug")).not.toThrow();
    expect(() => createLogger("info")).not.toThrow();
    expect(() => createLogger("warn")).not.toThrow();
    expect(() => createLogger("error")).not.toThrow();
  });

  it("log methods accept msg and optional data", () => {
    const logger = createLogger("debug");
    expect(() => logger.info("test message")).not.toThrow();
    expect(() => logger.info("test message", { key: "value" })).not.toThrow();
  });
});

/** A failed query as Drizzle throws it, its driver's error under it. */
function failedQuery(...values: string[]): Error {
  const driver = Object.assign(new Error('violates foreign key constraint "entries_org_id_fk"'), {
    code: "23503",
    detail: `Failing row contains (${values.join(", ")}).`,
    params: values,
  });
  return Object.assign(
    new Error(`Failed query: insert into "entries" values ($1)\nparams: ${values.join(",")}`),
    { query: 'insert into "entries" values ($1)', params: values, cause: driver },
  );
}

describe("a failed query in a log line", () => {
  const TEXT = 'I said "no",\nC:\\path\\';

  /** What `log` writes, each line whole, and proof that none holds the text. */
  function written(log: (logger: Logger) => void): Array<Record<string, unknown>> {
    const lines: string[] = [];
    log(createLogger("debug", { write: (line) => void lines.push(line) }));
    expect(lines).not.toBeEmpty();
    for (const line of lines) {
      expect(line).toEndWith("}\n");
      expect(line).not.toContain("I said");
      expect(line).not.toContain("path");
    }
    return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("loses its parameters in every field that quotes it, and nothing else", () => {
    const err = failedQuery(TEXT);
    const [line] = written((logger) =>
      logger.error("write failed", {
        runId: "run_1",
        error: err.message,
        stack: err.stack,
        nested: { reasons: [`Could not store it: ${String(err)}`] },
        after: "kept",
      }),
    );
    const statement = 'Failed query: insert into "entries" values ($1)';
    expect(line).toMatchObject({
      msg: "write failed",
      runId: "run_1",
      error: statement,
      nested: { reasons: [`Could not store it: Error: ${statement}`] },
      after: "kept",
    });
    expect(line!.stack).toContain(statement);
  });

  it("loses them in the message of the line, and in JSON quoted in a field", () => {
    const err = failedQuery(TEXT);
    const [line] = written((logger) =>
      logger.warn(err.message, { body: JSON.stringify({ detail: err.message }), after: "kept" }),
    );
    expect(line!.msg).toBe('Failed query: insert into "entries" values ($1)');
    expect(line!.after).toBe("kept");
  });

  it("keeps its cause and its frames when it is logged as an object, alone or in a list", () => {
    const err = failedQuery(TEXT);
    const wrapped = new Error("could not store the entry", { cause: err });
    const [line] = written((logger) =>
      logger.error("write failed", { err, error: wrapped, args: [err, "kept"] }),
    );
    const message =
      'Failed query: insert into "entries" values ($1): violates foreign key constraint "entries_org_id_fk"';
    const logged = { type: "Error", message, stack: expect.stringContaining("logger.test.ts") };
    expect(line).toMatchObject({
      err: logged,
      error: { ...logged, message: `could not store the entry: ${message}` },
      args: [logged, "kept"],
    });
  });

  it("leaves any other line as it was", () => {
    const err = Object.assign(new Error("refused\nparams: a,b"), { code: "E_REFUSED" });
    const [line] = written((logger) => logger.error("call failed", { err, error: err.message }));
    expect(line).toMatchObject({
      err: { type: "Error", message: err.message, stack: err.stack, code: "E_REFUSED" },
      error: err.message,
    });
  });
});
