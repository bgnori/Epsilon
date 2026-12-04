import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const SERVER = "http://127.0.0.1:8080";
const RECORD_LIMIT = 16 * 1024 * 1024;
const POLL_INTERVAL = 750;

export async function analyze(file, output = `${file}.epsilon-reviewer.json`, server = SERVER) {
  const record = await readFile(file);
  if (record.length > RECORD_LIMIT)
    throw new Error("牌譜ファイルは16 MiB以下にしてください。");

  let cookie;
  async function request(path, options = {}) {
    const headers = { ...options.headers };
    if (cookie) headers.Cookie = cookie;
    let response;
    try {
      response = await fetch(`${server}${path}`, { ...options, headers });
    } catch (error) {
      throw new Error(`サーバーに接続できません (${server}): ${error.cause?.message ?? error.message}`, { cause: error });
    }
    const owner = response.headers.getSetCookie()
      .find((value) => value.startsWith("epsilon_reviewer_owner="));
    if (owner) cookie = owner.split(";", 1)[0];
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`サーバーエラー (${response.status}): ${body}`);
    }
    return response.json();
  }

  const catalog = await request("/api/models");
  const imported = await request("/api/records", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: record,
  });
  if (!cookie) throw new Error("サーバーからオーナーCookieを取得できませんでした。");
  const seats = imported.record.names.length;
  const usable = catalog.models.filter((model) => model.available && model.seats === seats);
  const model = catalog.defaultModels
    .map((key) => usable.find((item) =>
      item.modelId === key.modelId && item.revision === key.revision))
    .find(Boolean) ?? usable[0];
  if (!model) throw new Error(`${seats}人打ちに対応する利用可能なモデルがありません。`);

  const started = await request("/api/analyses", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      recordId: imported.recordId,
      modelId: model.modelId,
      revision: model.revision,
    }),
  });
  let resultId;
  while (!resultId) {
    const job = await request(`/api/jobs/${encodeURIComponent(started.jobId)}`);
    if (job.status === "completed") {
      if (!job.resultId) throw new Error("解析結果IDが返されませんでした。");
      resultId = job.resultId;
    } else if (job.status === "failed" || job.status === "cancelled") {
      throw new Error(`解析${job.status === "failed" ? "失敗" : "中止"}: ${job.error?.message ?? job.status}`);
    } else if (["queued", "running", "saving"].includes(job.status)) {
      await sleep(POLL_INTERVAL);
    } else {
      throw new Error(`不明な解析状態: ${job.status}`);
    }
  }
  const result = await request(`/api/results/${encodeURIComponent(resultId)}`);
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length < 3 || process.argv.length > 4 || process.argv[2] === "--help") {
    console.error("使い方: node tools/analyze.mjs <牌譜ファイル> [出力ファイル]");
    process.exitCode = process.argv[2] === "--help" && process.argv.length === 3 ? 0 : 1;
  } else {
    try {
      console.log(`解析結果を保存しました: ${await analyze(process.argv[2], process.argv[3])}`);
    } catch (error) {
      console.error(`解析できませんでした: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
