import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../config.ts";
import { shellAdapter, type Driver } from "./adapter.ts";
import { PortAddress } from "./port.ts";

const recipe = { image: "base" } as never;
const cfg = Config.parse({});

/** A fake driver: the calls every driver has, and a publish when it is given one. */
function driver(publish?: Driver["publishPort"]): Driver {
  return {
    create: async () => "s1", suspend: async () => undefined, resume: async () => undefined, destroy: async () => undefined,
    list: async () => [], exec: async () => "", ...(publish && { publishPort: publish }),
  } as unknown as Driver;
}

test("a provider that publishes a port gives the adapter a publish that returns its address", async () => {
  const seen: [string, number][] = [];
  const adapter = shellAdapter(driver(async (id, port) => { seen.push([id, port]); return PortAddress.parse({ url: `https://${port}-${id}.test`, port }); }), recipe, cfg);
  assert.ok(adapter.publishPort);
  assert.deepEqual(await adapter.publishPort!("s1", 3774), { url: "https://3774-s1.test", port: 3774 });
  assert.deepEqual(seen, [["s1", 3774]]);
});

test("a provider that cannot publish a port has no publish on its adapter", () => {
  assert.equal(shellAdapter(driver(), recipe, cfg).publishPort, undefined);
});

test("an address that is not a URL is refused by the port schema", () => {
  assert.equal(PortAddress.safeParse({ url: "not a url", port: 3774 }).success, false);
});
