// The relays of this agentbase: one per sandbox, each on the port its sandbox was given. A port is given once and kept in the port list,
// which is never pruned: a deleted sandbox keeps its port, so no other sandbox is given it. T3 Code keeps a sandbox's environment under
// the address it paired with, and would refuse a new pairing there.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MAX_PORT } from "../../../config.ts";
import type { RelaySettings } from "../settings.ts";
import { open, seal } from "../../../credentials/vault.ts";
import { Cache, Credential, startRelay, type Relay, type RelayOps } from "./relay.ts";
import { AppliedProjects } from "./projects.ts";

/** Files that hold a credential or the port list: readable only by this user. */
const PRIVATE_MODE = 0o600;
const PORTS_FILE = "ports.json";

const Ports = z.record(z.string(), z.number().int().min(1).max(MAX_PORT));

interface RelayHubOptions {
  /** The folder of the port list and of each sandbox's sealed credential. */
  dir: string;
  settings: RelaySettings;
  /** How long one call to T3 may take, in milliseconds. */
  callMs: number;
  /** The key that seals each credential (config's sealKey). */
  key: Buffer;
}

export class RelayHub {
  readonly settings: RelaySettings;
  private readonly dir: string;
  private readonly callMs: number;
  private readonly key: Buffer;
  private readonly running = new Map<string, Relay>();
  /** The port list is read and written one step at a time, so two new sandboxes are not given the same port. */
  private portsQueue: Promise<unknown> = Promise.resolve();

  constructor(options: RelayHubOptions) {
    this.settings = options.settings;
    this.dir = options.dir;
    this.callMs = options.callMs;
    this.key = options.key;
  }

  /** Whether the relay serves a desktop app at this version: the tested versions, or every version when `enabled` is "any". */
  takes(desktop: string): boolean {
    return this.settings.enabled === "any" || (this.settings.enabled === true && this.settings.testedVersions.includes(desktop));
  }

  /** Starts the sandbox's relay on its port, replacing one already running. */
  async start(sandbox: string, upstream: string, ops: RelayOps): Promise<Relay> {
    const port = await this.portOf(sandbox);
    await this.stop(sandbox);
    const relay = await startRelay({ port, upstream, settings: this.settings, callMs: this.callMs, ops, store: this.store(sandbox), projects: this.projectStore(sandbox), cache: this.cacheStore(sandbox) });
    this.running.set(sandbox, relay);
    return relay;
  }

  /**
   * Restores the sandbox's relay after the server restarted, on the port it was given, released and from its saved cache, so T3 Code's
   * connection and token carry over. Null when nothing was saved for it (it was never paired, or its cache is gone) or one already runs.
   */
  async restore(sandbox: string, ops: RelayOps): Promise<Relay | null> {
    if (this.running.has(sandbox)) return null;
    const saved = await this.cacheStore(sandbox).load();
    const port = (await this.readPorts())[sandbox];
    if (saved === null || port === undefined) return null;
    const relay = await startRelay({ port, upstream: saved.upstream, settings: this.settings, callMs: this.callMs, ops, store: this.store(sandbox), projects: this.projectStore(sandbox), cache: this.cacheStore(sandbox), restore: true });
    this.running.set(sandbox, relay);
    return relay;
  }

  /** The sandbox's cache (see Cache in relay.ts), sealed under the key. A cache that cannot be opened is none. */
  private cacheStore(sandbox: string) {
    const file = join(this.dir, `${createHash("sha256").update(sandbox).digest("hex")}.cache.sealed`);
    return {
      load: async (): Promise<Cache | null> => {
        try {
          return Cache.parse(JSON.parse(open(this.key, await readFile(file))));
        } catch {
          return null;
        }
      },
      save: async (cache: Cache): Promise<void> => {
        await mkdir(this.dir, { recursive: true });
        await writeFile(`${file}.tmp`, seal(this.key, JSON.stringify(cache)), { mode: PRIVATE_MODE });
        await rename(`${file}.tmp`, file);
      },
    };
  }

  /** Closes every relay. The held sockets end; the downstream ones are closed with them. */
  async close(): Promise<void> {
    await Promise.all([...this.running.keys()].map((sandbox) => this.stop(sandbox)));
  }

  /** Releases the sandbox's relay, if one runs, once the sandbox is paused (Relay.sleep): nothing reaches a paused sandbox. */
  sleep(sandbox: string): void {
    this.running.get(sandbox)?.sleep();
  }

  /** Stops the sandbox's relay, if one runs. Its port stays given to the sandbox. */
  async stop(sandbox: string): Promise<void> {
    const relay = this.running.get(sandbox);
    this.running.delete(sandbox);
    await relay?.close();
  }

  /** The sandbox's port: the one it was given, or the one after the highest port given so far. */
  portOf(sandbox: string): Promise<number> {
    const next = this.portsQueue.then(async () => {
      const ports = await this.readPorts();
      const given = ports[sandbox];
      if (given !== undefined) return given;
      const port = Math.max(this.settings.portBase - 1, ...Object.values(ports)) + 1;
      if (port > MAX_PORT) throw new Error("no port is left for a relay");
      await this.writePorts({ ...ports, [sandbox]: port });
      return port;
    });
    this.portsQueue = next.catch(() => undefined);
    return next;
  }

  /** A missing list is empty. A list that cannot be read is an error, so no port in it is given out again. */
  private async readPorts(): Promise<z.output<typeof Ports>> {
    try {
      return Ports.parse(JSON.parse(await readFile(join(this.dir, PORTS_FILE), "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
  }

  private async writePorts(ports: z.output<typeof Ports>): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, PORTS_FILE);
    await writeFile(`${file}.tmp`, JSON.stringify(ports), { mode: PRIVATE_MODE });
    await rename(`${file}.tmp`, file);
  }

  /** The sandbox's credential, sealed under the key. A credential that cannot be opened is paired again, and replaced at the next save. */
  private store(sandbox: string) {
    const file = join(this.dir, `${createHash("sha256").update(sandbox).digest("hex")}.sealed`);
    return {
      load: async (): Promise<Credential | null> => {
        try {
          return Credential.parse(JSON.parse(open(this.key, await readFile(file))));
        } catch {
          return null;
        }
      },
      save: async (credential: Credential): Promise<void> => {
        await mkdir(this.dir, { recursive: true });
        await writeFile(`${file}.tmp`, seal(this.key, JSON.stringify(credential)), { mode: PRIVATE_MODE });
        await rename(`${file}.tmp`, file);
      },
    };
  }

  /** The ids of the projects whose thread default the relay has set on this sandbox (projects.ts). A list that cannot be read is empty. */
  private projectStore(sandbox: string) {
    const file = join(this.dir, `${createHash("sha256").update(sandbox).digest("hex")}.projects.json`);
    return {
      load: async (): Promise<string[]> => {
        try {
          return AppliedProjects.parse(JSON.parse(await readFile(file, "utf8")));
        } catch {
          return [];
        }
      },
      save: async (ids: string[]): Promise<void> => {
        await mkdir(this.dir, { recursive: true });
        await writeFile(`${file}.tmp`, JSON.stringify(ids), { mode: PRIVATE_MODE });
        await rename(`${file}.tmp`, file);
      },
    };
  }
}
