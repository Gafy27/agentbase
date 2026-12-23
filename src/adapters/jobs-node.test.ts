import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeJobs } from "./jobs-node.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a scheduled job runs once, at its time, with its handler", async () => {
  const jobs = nodeJobs();
  const ran: number[] = [];
  jobs.on("tick", () => void ran.push(1));
  jobs.schedule("tick", Date.now() + 5);
  await wait(40);
  assert.deepEqual(ran, [1]);
  jobs.stop();
});

test("scheduling a name again moves it, and cancel drops it", async () => {
  const jobs = nodeJobs();
  const ran: string[] = [];
  jobs.on("moved", () => void ran.push("moved"));
  jobs.on("dropped", () => void ran.push("dropped"));
  jobs.schedule("moved", Date.now() + 5);
  jobs.schedule("moved", Date.now() + 25);
  jobs.schedule("dropped", Date.now() + 5);
  jobs.cancel("dropped");
  await wait(12);
  assert.deepEqual(ran, [], "the first time was replaced, and the cancelled job did not run");
  await wait(40);
  assert.deepEqual(ran, ["moved"]);
  jobs.stop();
});

test("a job name that is not lowercase words is refused before anything is scheduled", () => {
  const jobs = nodeJobs();
  assert.throws(() => jobs.schedule("Not A Name", Date.now()));
  jobs.stop();
});

test("a failing handler is reported to onError, and the process is not failed", async () => {
  const failures: [string, string][] = [];
  const jobs = nodeJobs((name, err) => failures.push([name, (err as Error).message]));
  jobs.on("boom", () => {
    throw new Error("kaput");
  });
  jobs.schedule("boom", Date.now());
  await wait(20);
  assert.deepEqual(failures, [["boom", "kaput"]]);
  jobs.stop();
});
