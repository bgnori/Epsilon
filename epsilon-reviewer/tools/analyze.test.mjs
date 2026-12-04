import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyze } from "./analyze.mjs";

async function fixture(t, { seats = 4, models, defaults, job } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "epsilon-reviewer-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "record.json");
  await writeFile(file, "record bytes");
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, cookie: req.headers.cookie, body: Buffer.concat(chunks).toString() });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/models") {
      res.end(JSON.stringify({
        models: models ?? [
          { modelId: "first", revision: "1", seats: 4, available: true },
          { modelId: "default", revision: "2", seats: 4, available: true },
        ],
        defaultModels: defaults ?? [{ modelId: "default", revision: "2" }],
      }));
    } else if (req.url === "/api/records") {
      res.setHeader("Set-Cookie", "epsilon_reviewer_owner=test-cookie; Path=/; HttpOnly");
      res.end(JSON.stringify({ recordId: "record-id", record: { names: Array(seats).fill("") } }));
    } else if (req.url === "/api/analyses") {
      res.end(JSON.stringify({ jobId: "job-id" }));
    } else if (req.url === "/api/jobs/job-id") {
      const state = Array.isArray(job) ? job.shift() : job;
      res.end(JSON.stringify(state ?? { status: "completed", resultId: "result-id" }));
    } else if (req.url === "/api/results/result-id") {
      res.end(JSON.stringify({ format: 6, rounds: [] }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return { file, calls, server: `http://127.0.0.1:${server.address().port}` };
}

test("imports a record, uses the matching default model and saves its result", async (t) => {
  const { file, calls, server } = await fixture(t);
  const output = await analyze(file, undefined, server);
  assert.equal(output, `${file}.epsilon-reviewer.json`);
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { format: 6, rounds: [] });
  assert.equal(calls.find((call) => call.path === "/api/records").body, "record bytes");
  const request = calls.find((call) => call.path === "/api/analyses");
  assert.equal(request.cookie, "epsilon_reviewer_owner=test-cookie");
  assert.deepEqual(JSON.parse(request.body), {
    recordId: "record-id", modelId: "default", revision: "2",
  });
  assert.equal(calls.find((call) => call.path === "/api/results/result-id").cookie, request.cookie);
  await assert.rejects(analyze(file, undefined, server), { code: "EEXIST" });
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { format: 6, rounds: [] });
});

test("falls back to the first available model for the record's player count", async (t) => {
  const models = [
    { modelId: "four", revision: "1", seats: 4, available: true },
    { modelId: "three", revision: "3", seats: 3, available: true },
    { modelId: "unavailable", revision: "2", seats: 3, available: false },
  ];
  const { file, calls, server } = await fixture(t, {
    seats: 3, models, defaults: [{ modelId: "unavailable", revision: "2" }],
  });
  await analyze(file, undefined, server);
  assert.equal(JSON.parse(calls.find((call) => call.path === "/api/analyses").body).modelId, "three");
});

test("polls until an analysis completes", async (t) => {
  const { file, calls, server } = await fixture(t, {
    job: [{ status: "running" }, { status: "completed", resultId: "result-id" }],
  });
  await analyze(file, undefined, server);
  assert.equal(calls.filter((call) => call.path === "/api/jobs/job-id").length, 2);
});

test("reports a failed analysis without creating a result file", async (t) => {
  const { file, server } = await fixture(t, {
    job: { status: "failed", error: { message: "The model is not available." } },
  });
  await assert.rejects(analyze(file, undefined, server), /The model is not available/);
  await assert.rejects(readFile(`${file}.epsilon-reviewer.json`), { code: "ENOENT" });
});

test("reports when no model supports the record's player count", async (t) => {
  const { file, calls, server } = await fixture(t, { seats: 3 });
  await assert.rejects(analyze(file, undefined, server), /3人打ち/);
  assert.equal(calls.some((call) => call.path === "/api/analyses"), false);
});

test("saves to the specified path without overwriting existing files", async (t) => {
  const { file, server } = await fixture(t);
  const output = join(file, "..", "custom result.json");
  assert.equal(await analyze(file, output, server), output);
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { format: 6, rounds: [] });
  await assert.rejects(analyze(file, output, server), { code: "EEXIST" });
  assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { format: 6, rounds: [] });
});
