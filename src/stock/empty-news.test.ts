// 뉴스 0건 브리핑 재조사(2026-12-20). 12-16·12-18 17:00 한국장이 검색을 건너뛰고(원인은 재현 못 함) 뉴스·관심 0건인데 성공으로 처리돼 메일까지 나갔다.
//
// ⚠️ DB_PATH 를 임시 디렉터리로 돌린 뒤 동적 import 한다(운영 data/ 를 건드리지 않게). 모델 호출·네트워크는 전부 스텁이다.
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TZ = "Asia/Seoul";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-empty-news-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
process.env.STOCK_FETCH_DELAY_MS = "0";

const { __setAgentQueryDepsForTest } = await import("../util/agent-query.ts");
const { fallbackModelFor, getAgentModel, saveAgentModel } = await import("../util/model-store.ts");
const { CodexUnavailableError } = await import("../util/codex-query.ts");
const { curateStock } = await import("./curate.ts");
const { refreshStock } = await import("./stock.ts");

const EMPTY = JSON.stringify({ indices: [], news: [], analyses: [], watchlist: [], notes: "확인된 뉴스 없음" });
const FULL = JSON.stringify({
  indices: [],
  news: [{ title: "코스피 마감", source: "연합뉴스", date: "2026-12-18", summary: "요약", link: null, bucket: "시황" }],
  analyses: [],
  watchlist: [],
  notes: null,
});

const calls: { model: unknown; prompt: string }[] = [];
let replies: string[] = [];
let codexDown = false;
const run = async (prompt: string, options: unknown): Promise<string> => {
  calls.push({ model: (options as { model?: string }).model, prompt });
  return replies[calls.length - 1] ?? EMPTY;
};
const runCodex: typeof run = async (prompt, options) => {
  const reply = await run(prompt, options);
  if (codexDown) throw new CodexUnavailableError("Codex 로그인이 확인되지 않습니다");
  return reply;
};
const restore = __setAgentQueryDepsForTest({ runClaude: run, runCodex, recordFallback: () => false, clearFallback: () => false });
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  throw new Error("테스트에서는 네트워크를 쓰지 않는다");
}) as typeof fetch;

after(() => {
  restore();
  globalThis.fetch = realFetch;
  mock.timers.reset();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
beforeEach(() => {
  calls.length = 0;
  replies = [];
  codexDown = false;
  saveAgentModel("claude-opus-5-6"); // 공용 기본 모델
});

const input = {
  market: "kr" as const,
  today: "2026-12-18",
  sessionDate: "2026-12-18",
  role: "both" as const,
  now: "2026-12-18 17:00",
  quotes: [],
  indices: [],
  exchangeRate: null,
};

test("뉴스가 있으면 한 번으로 끝난다", async () => {
  replies = [FULL];
  const s = await curateStock(input);
  assert.equal(s.source, "llm");
  assert.equal(s.news.length, 1);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].prompt, /직전 시도/);
});

test("뉴스 0건이면 같은 모델로 검색을 강조해 다시 조사하고, 채워지면 그 결과를 쓴다", async () => {
  replies = [EMPTY, FULL];
  const s = await curateStock(input);
  assert.equal(s.source, "llm");
  assert.equal(s.news.length, 1);
  assert.deepEqual(calls.map((c) => c.model), [getAgentModel(), getAgentModel()]);
  assert.ok(calls[1].prompt.startsWith(calls[0].prompt), "조사 내용은 그대로 두고 덧붙이기만 한다");
  assert.match(calls[1].prompt, /반드시 WebSearch 부터/);
});

test("★ 두 번째도 0건이면 다른 제공자의 모델로 조사한다(Opus 기본 → GPT, GPT 선택 → Opus)", async () => {
  for (const [picked, other] of [
    ["claude-opus-5-6", "gpt-6.2-sol"],
    ["claude-opus-5-5", "gpt-6.2-sol"],
    ["gpt-6.2-sol", "claude-opus-5-6"],
    ["gpt-6.1-sol", "claude-opus-5-6"],
  ]) {
    saveAgentModel(picked);
    calls.length = 0;
    replies = [EMPTY, EMPTY, FULL];
    const s = await curateStock(input);
    assert.equal(s.source, "llm");
    assert.equal(fallbackModelFor(picked), other);
    assert.deepEqual(calls.map((c) => c.model), [picked, picked, other]);
  }
});

test("마지막 재조사 모델이 막혀 있으면 0건이던 모델로 되돌아가지 않고 실패한다", async () => {
  codexDown = true;
  const s = await curateStock(input);
  assert.equal(s.source, "empty");
  assert.deepEqual(calls.map((c) => c.model), ["claude-opus-5-6", "claude-opus-5-6", "gpt-6.2-sol"]);
});

test("끝까지 0건이면 성공이 아니라 빈 스냅샷이다(발송하지 않고 catch-up 이 다시 시도)", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-18T17:00:00+09:00") });
  try {
    const s = await refreshStock({ market: "kr", trigger: "test", notify: false } as Parameters<typeof refreshStock>[0]);
    assert.equal(s.source, "empty");
    assert.match(s.notes ?? "", /뉴스가 0건/);
    assert.equal(calls.length, 3);
    const { getStockRun } = await import("../db/repo.ts");
    const r = getStockRun("2026-12-18", "kr");
    assert.equal(r?.ok, false, "실행 원장이 실패로 남아야 catch-up 이 다시 부른다");
  } finally {
    mock.timers.reset();
  }
});

test("휴장일은 모델을 부르지 않으므로 재조사에 걸리지 않는다", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-20T17:00:00+09:00") });
  try {
    const s = await refreshStock({ market: "kr", trigger: "test", notify: false } as Parameters<typeof refreshStock>[0]);
    assert.equal(s.source, "holiday");
    assert.equal(s.news.length, 0);
    assert.equal(calls.length, 0);
  } finally {
    mock.timers.reset();
  }
});
