import { describe, expect, it } from "vitest";
import { statementsOf } from "../src/db";
import schema from "../src/schema.generated";

describe("schema splitting", () => {
  it("splits the real schema into one statement per DDL, ignoring commented semicolons", () => {
    const statements = statementsOf(schema);
    const creates = statements.filter((s) => /^CREATE/.test(s));
    expect(creates.length).toBe((schema.match(/^CREATE/gm) ?? []).length);
    expect(statements.every((s) => !s.includes("--"))).toBe(true);
  });
});
