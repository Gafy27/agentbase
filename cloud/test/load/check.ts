// P6.4 load check, API case: GET /machines at the launch rate, from test accounts, against a deployed Worker (staging, Workers Paid
// plan). Run by hand: `npm run load:check`. It is never part of `npm test`.
//
// Every number is read from the environment and has no default. The launch numbers are the owner's to give (SPEC §14).
//   AGENTBASE_LOAD_URL              the Worker's origin, for example https://staging.example.com
//   AGENTBASE_LOAD_TOKENS           comma-separated API tokens with machines:read, one per test account (one simulated user each)
//   AGENTBASE_LOAD_LIST_PER_SECOND  GET /machines requests per second, summed over all users
//   AGENTBASE_LOAD_SECONDS          how long to hold that rate
//
// This case creates no machines and no sandboxes, so there is nothing to delete. The turns and terminals cases (SPEC §7) need the
// P4 and P5 routes. When they are added, every sandbox they start is deleted in a finally, whatever happened.
//
// Pass: every answer is 2xx, or 429 (counted, and the rate limit is then the finding). Anything else fails the run: a 4xx other
// than 429, a 5xx, or no answer at all.
import { z } from "zod";

const env = z.object({
  AGENTBASE_LOAD_URL: z.url().transform((url) => url.replace(/\/+$/, "")),
  AGENTBASE_LOAD_TOKENS: z
    .string()
    .transform((list) => list.split(",").map((token) => token.trim()).filter(Boolean))
    .pipe(z.array(z.string().min(1)).min(1)),
  AGENTBASE_LOAD_LIST_PER_SECOND: z.coerce.number().positive(),
  AGENTBASE_LOAD_SECONDS: z.coerce.number().int().positive(),
});

type Config = z.infer<typeof env>;

/** status 0: no answer (the request threw). */
type Sample = { status: number; ms: number };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function listMachines(url: string, token: string): Promise<Sample> {
  const started = performance.now();
  try {
    const res = await fetch(`${url}/machines`, { headers: { authorization: `Bearer ${token}` } });
    await res.arrayBuffer();
    return { status: res.status, ms: performance.now() - started };
  } catch {
    return { status: 0, ms: performance.now() - started };
  }
}

/** Open loop: each request starts on its slot whether or not the earlier ones have answered, so the rate is the one asked for. */
async function hold({ AGENTBASE_LOAD_URL: url, AGENTBASE_LOAD_TOKENS: tokens, AGENTBASE_LOAD_LIST_PER_SECOND: perSecond, AGENTBASE_LOAD_SECONDS: seconds }: Config): Promise<Sample[]> {
  const total = Math.ceil(perSecond * seconds);
  const gap = 1000 / perSecond;
  const started = performance.now();
  const inFlight: Promise<Sample>[] = [];
  for (let i = 0; i < total; i++) {
    const wait = started + i * gap - performance.now();
    if (wait > 0) await sleep(wait);
    inFlight.push(listMachines(url, tokens[i % tokens.length]));
  }
  return Promise.all(inFlight);
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

async function main(): Promise<number> {
  const parsed = env.safeParse(process.env);
  if (!parsed.success) {
    // Names and rules only. A value never reaches the console.
    for (const issue of parsed.error.issues) console.error(`${String(issue.path[0])}: ${issue.code}`);
    return 1;
  }
  const config = parsed.data;
  const samples = await hold(config);

  const ms = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  const count = (test: (sample: Sample) => boolean) => samples.filter(test).length;
  const row = {
    sent: samples.length,
    ok: count((s) => s.status >= 200 && s.status < 300),
    limited: count((s) => s.status === 429),
    clientErrors: count((s) => s.status >= 400 && s.status < 500 && s.status !== 429),
    serverErrors: count((s) => s.status >= 500),
    noAnswer: count((s) => s.status === 0),
    p50: percentile(ms, 0.5).toFixed(1),
    p99: percentile(ms, 0.99).toFixed(1),
  };
  const passed = row.sent === row.ok + row.limited;

  console.log("| Case | Users | Rate/s | Seconds | Sent | 2xx | 429 | 4xx | 5xx | No answer | p50 ms | p99 ms | Result |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  console.log(
    `| API: GET /machines | ${config.AGENTBASE_LOAD_TOKENS.length} | ${config.AGENTBASE_LOAD_LIST_PER_SECOND} | ${config.AGENTBASE_LOAD_SECONDS} | ` +
      `${row.sent} | ${row.ok} | ${row.limited} | ${row.clientErrors} | ${row.serverErrors} | ${row.noAnswer} | ${row.p50} | ${row.p99} | ${passed ? "PASS" : "FAIL"} |`,
  );
  console.log("\nCPU and subrequest headroom for the same window comes from Workers analytics (P6.4 rule 1), not from this script.");
  return passed ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
});
