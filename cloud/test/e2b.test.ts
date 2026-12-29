// The E2B driver's create: a sandbox with no image starts from the agentbase template, built on the account first when it is missing.
// The SDK is replaced by a fake, so these tests show what the Worker asks of E2B, not what E2B answers.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseRecipe } from "../../src/sandbox/image";
import DOCKERFILE from "../src/image.generated";
import { e2b } from "../src/e2b";

const fake = vi.hoisted(() => {
  const existing = new Set<string>();
  const built: string[] = [];
  const created: string[] = [];
  const builder = { fromDockerfile: () => builder, setStartCmd: () => builder };
  const Template = Object.assign(() => builder, {
    exists: async (name: string) => existing.has(name),
    build: async (_template: unknown, name: string) => {
      built.push(name);
      existing.add(name);
      return {};
    },
  });
  const createOptions: unknown[] = [];
  const Sandbox = {
    create: async (template: string, options: unknown) => {
      created.push(template);
      createOptions.push(options);
      return { sandboxId: `sbx_${created.length}` };
    },
  };
  return { existing, built, created, createOptions, Template, Sandbox };
});

vi.mock("e2b", () => ({ Template: fake.Template, Sandbox: fake.Sandbox }));

const KEY = "e2b_TEST_0123456789abcdef0123456789";
const options = { size: { cpu: null, memory_gib: null }, timeoutMinutes: 30, metadata: { machine: "m1" } };
const agentbase = parseRecipe(DOCKERFILE).image;

beforeEach(() => {
  fake.existing.clear();
  fake.built.length = 0;
  fake.created.length = 0;
  fake.createOptions.length = 0;
});

describe("e2b create", () => {
  it("a sandbox with no image starts from the agentbase template, which is built first when it is missing", async () => {
    expect(agentbase).toMatch(/^agentbase-[0-9a-f]{12}$/);
    await e2b.create(KEY, options);
    expect(fake.built).toEqual([agentbase]);
    expect(fake.created).toEqual([agentbase]);
  });

  it("an existing agentbase template is not built again", async () => {
    await e2b.create(KEY, options);
    await e2b.create(KEY, options);
    expect(fake.built).toEqual([agentbase]);
    expect(fake.created).toEqual([agentbase, agentbase]);
  });

  it("an explicit image is used as given, and no agentbase template is built", async () => {
    await e2b.create(KEY, { ...options, image: "my-image" });
    expect(fake.created).toEqual(["my-image"]);
    expect(fake.built).toEqual([]);
  });

  it("a sandbox is created with public traffic allowed, so its URLs need no E2B traffic access token", async () => {
    await e2b.create(KEY, options);
    expect(fake.createOptions).toHaveLength(1);
    expect(fake.createOptions[0]).toMatchObject({ network: { allowPublicTraffic: true } });
  });
});
