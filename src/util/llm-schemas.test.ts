// Gemini(agy) JSON 스키마 강제 출력 — 스키마 모양·프롬프트와의 일치·agy 인자 배선 회귀 테스트(2026-12-07 검토 권고 4).
// ★ 실제 data/ 를 건드리지 않는다: 큐레이터 모듈은 import 시점에 DB_PATH 를 읽으므로 동적 import 전에 임시 경로를 심는다.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "price-llm-schemas-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");

const { newsOutputSchema, youtubeOutputSchema, channelDiscoverySchema, editorOutputSchema } = await import("./llm-schemas.ts");
const { buildAgyArgs, writeAgySchemaFile } = await import("./antigravity-query.ts");
const { buildPrompt: buildNewsPrompt } = await import("../news/curate.ts");
const { buildPrompt: buildYoutubePrompt } = await import("../youtube/curate.ts");
const { buildEditorPrompt } = await import("../report/pipeline.ts");
const { windowEndingAt } = await import("./recency.ts");

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

type Schema = Record<string, any>;

/** 테스트용 최소 검증기 — llm-schemas 가 쓰는 부분집합(object·array·string·null, required, additionalProperties:false)만. */
function validate(schema: Schema, v: unknown, at = "$"): string[] {
  const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  const actual = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  if (!types.includes(actual)) return [`${at}: ${types.join("|")} 이어야 하는데 ${actual}`];
  if (actual === "array") return (v as unknown[]).flatMap((x, i) => validate(schema.items, x, `${at}[${i}]`));
  if (actual !== "object") return [];
  const o = v as Record<string, unknown>;
  const errs: string[] = [];
  for (const k of schema.required ?? []) if (!(k in o)) errs.push(`${at}.${k}: 필수 필드 없음`);
  for (const [k, x] of Object.entries(o)) {
    const sub = schema.properties?.[k];
    if (!sub) {
      if (schema.additionalProperties === false) errs.push(`${at}.${k}: 정의되지 않은 필드`);
      continue;
    }
    errs.push(...validate(sub, x, `${at}.${k}`));
  }
  return errs;
}

/** 스키마에 나오는 모든 속성 이름. */
function schemaKeys(schema: Schema, out = new Set<string>()): Set<string> {
  for (const [k, sub] of Object.entries(schema.properties ?? {})) {
    out.add(k);
    schemaKeys(sub as Schema, out);
  }
  if (schema.items) schemaKeys(schema.items, out);
  return out;
}

/** 프롬프트 '출력 형식' 줄(마지막 JSON 예시)에 나오는 필드 이름. */
function promptKeys(formatText: string): Set<string> {
  return new Set([...formatText.matchAll(/"([A-Za-z_][\w]*)"\s*:/g)].map((m) => m[1]));
}

/** 모든 객체가 닫혀 있고(additionalProperties:false) 모든 필드가 required 인지 — Gemini 스키마 출력 실측 형태. */
function assertClosed(schema: Schema, at = "$"): void {
  const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  for (const t of types) assert.ok(["object", "array", "string", "null"].includes(t), `${at}: 쓰지 않기로 한 타입 ${t}`);
  if (types.includes("object")) {
    assert.equal(schema.additionalProperties, false, `${at}: additionalProperties:false 여야 한다`);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort(), `${at}: 모든 필드 required`);
    for (const [k, sub] of Object.entries(schema.properties)) assertClosed(sub as Schema, `${at}.${k}`);
  }
  if (types.includes("array")) assertClosed(schema.items, `${at}[]`);
}

const NEWS_KEYS = ["ai", "robotics"];

test("뉴스 스키마: 프롬프트 '출력 형식'과 필드가 같고, 정상 응답을 받는다", () => {
  const schema = newsOutputSchema(NEWS_KEYS);
  assertClosed(schema);
  const defs = NEWS_KEYS.map((key) => ({ key, label: key, emoji: "•", color: "#000" }));
  const prompt = buildNewsPrompt(defs as never, windowEndingAt(new Date("2026-12-07T08:00:00Z"), 24), "2026-12-07 17:00");
  const format = prompt.slice(prompt.lastIndexOf("출력 형식"));
  assert.deepEqual([...schemaKeys(schema)].sort(), [...promptKeys(format)].sort());

  const ok = {
    categories: {
      ai: [
        {
          title: "기사",
          source: "출처",
          date: "2026-12-07",
          publishedAt: null,
          summary: "요약",
          link: "https://example.com/a",
          related: [{ label: "관련", link: "https://example.com/b" }],
        },
      ],
      robotics: [],
    },
    notes: null,
  };
  assert.deepEqual(validate(schema, ok), []);
  // 2026-11-25 Gemini 사고 모양(notes 가 categories 안으로 들어감)은 스키마가 거부한다.
  assert.ok(validate(schema, { categories: { ...ok.categories, notes: "x" } }).length > 0);
});

test("유튜브 스키마: 프롬프트 '출력 형식'과 필드가 같다", () => {
  const keys = ["ai", "reviews"];
  const schema = youtubeOutputSchema(keys);
  assertClosed(schema);
  const defs = keys.map((key) => ({ key, label: key, emoji: "•", color: "#000", region: "kr" }));
  const prompt = buildYoutubePrompt(defs as never, "2026-12-07", "2026-12-06", 24, "2026-12-07 17:00", []);
  const format = prompt.slice(prompt.lastIndexOf("출력 형식"));
  assert.deepEqual([...schemaKeys(schema)].sort(), [...promptKeys(format)].sort());
  const video = {
    title: "영상",
    originalTitle: null,
    channel: "채널",
    channelHandle: "@ch",
    date: "2026-12-07",
    publishedAt: "2026-12-07T09:00+09:00",
    summary: "요약",
    url: "https://www.youtube.com/watch?v=abcdefghijk",
    views: null,
    duration: "12:34",
  };
  assert.deepEqual(validate(schema, { categories: { ai: [video], reviews: [] }, notes: null }), []);
});

test("채널 발굴·편집기 스키마", () => {
  const disc = channelDiscoverySchema(["ai", "game"]);
  assertClosed(disc);
  assert.deepEqual(validate(disc, { channels: { ai: ["@ITSub", "조코딩"], game: [] } }), []);

  const editor = editorOutputSchema();
  assertClosed(editor);
  // 교정 기록이 있는 편집기 프롬프트(category 포함)와 필드가 같다.
  const labels = { news: new Map([["ai", "AI"]]), youtube: new Map([["ai", "AI"]]) };
  const moves = {
    news: [{ title: "옮긴 기사", channel: "출처", toKey: "ai" }],
    youtube: [],
  };
  const prompt = buildEditorPrompt([], [], { moves, labels } as never);
  const format = prompt.slice(prompt.lastIndexOf("출력은 JSON"), prompt.lastIndexOf("항목:"));
  assert.deepEqual([...schemaKeys(editor)].sort(), [...promptKeys(format)].sort());
  assert.deepEqual(
    validate(editor, {
      groups: [{ ids: ["n1", "n2"], representative: "n1", reason: "같은 발표", conflict: "", category: null }],
      highlights: ["요약"],
    }),
    []
  );
});

test("agy 인자: 스키마 경로가 있을 때만 --json-schema 를 붙인다", () => {
  const plain = buildAgyArgs("gemini-4-neon-high", "p", "/s.json", 600_000);
  assert.equal(plain.includes("--json-schema"), false);
  const withSchema = buildAgyArgs("gemini-4-neon-high", "p", "/s.json", 600_000, "/schema.json");
  const i = withSchema.indexOf("--json-schema");
  assert.ok(i > 0);
  assert.equal(withSchema[i + 1], "/schema.json");
  // 나머지 인자(모델·샌드박스·stream-json)는 그대로다.
  assert.deepEqual(withSchema.slice(0, plain.length), plain);
});

test("스키마 파일은 내용 해시 이름이라 동시 실행이 서로 덮어쓰지 않는다", () => {
  const dir = path.join(tmpDir, "agy");
  const a = writeAgySchemaFile(newsOutputSchema(["ai"]), dir);
  const b = writeAgySchemaFile(youtubeOutputSchema(["ai"]), dir);
  const a2 = writeAgySchemaFile(newsOutputSchema(["ai"]), dir);
  assert.notEqual(a, b);
  assert.equal(a, a2);
  assert.deepEqual(JSON.parse(fs.readFileSync(a, "utf8")), newsOutputSchema(["ai"]));
});
