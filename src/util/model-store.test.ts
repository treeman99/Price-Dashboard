import assert from "node:assert/strict";
import { test } from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// config 는 import 시점에 DB_PATH 를 읽는다. model-store 를 불러오기 전에 임시 경로로 격리해
// 실제 data/model.json(=사용자 설정)을 건드리지 않게 한다. dotenv 는 이미 설정된 env 를 덮어쓰지 않으므로 안전.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-store-test-"));
process.env.DB_PATH = path.join(tmpDir, "price.db");
const storePath = path.join(tmpDir, "model.json");

const {
  AGENT_MODEL_OPTIONS,
  DEFAULT_AGENT_MODEL,
  PRIMARY_AGENT_MODEL,
  clearModelFallback,
  fallbackModelFor,
  getAgentModel,
  getModelSettings,
  recordModelFallback,
  saveAgentModel,
} = await import("./model-store.ts");

const OPUS = "claude-opus-5-6";
const OPUS_OLD = "claude-opus-5-5"; // 되돌리기용 이전 세대
const GPT = "gpt-6.2-sol";
const GPT_OLD = "gpt-6.1-sol";

/** 각 테스트가 앞 테스트의 저장 상태에 오염되지 않도록 초기화한다. */
function resetStore() {
  fs.rmSync(storePath, { force: true });
}
/** 파일을 직접 쓴다(배포 전부터 있던 파일·옛 형식 재현). */
function writeRaw(content: unknown) {
  fs.writeFileSync(storePath, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}
const readRaw = () => JSON.parse(fs.readFileSync(storePath, "utf8"));

/* ---------------------------------- 기본값 ---------------------------------- */

test("기본 모델은 목록 첫 항목(Opus 5.6)", () => {
  // 2026-12-20 사용자 결정: "기본을 gpt로 하고 있던걸 opus로 기본 설정하게 해줘".
  // 2026-12-22 사용자 결정: "기본 opus 설정도 5.6으로 변경해줘".
  assert.equal(DEFAULT_AGENT_MODEL, OPUS);
  assert.equal(AGENT_MODEL_OPTIONS[0].id, DEFAULT_AGENT_MODEL);
  assert.equal(PRIMARY_AGENT_MODEL, OPUS);
});

test("선택지는 Opus 5.6(기본) · Opus 5.5 · 6.2 Sol · 6.1 Sol", () => {
  const ids = AGENT_MODEL_OPTIONS.map((o) => o.id);
  // GPT 를 빼면 대시보드에서 되돌릴 길이 없어진다(되돌리기는 화면에서 6.2 를 고르는 것).
  assert.deepEqual(ids, [OPUS, OPUS_OLD, GPT, GPT_OLD]);
  assert.ok(!ids.some((id) => id.startsWith("gpt-6.3")), "6.3(Astra)은 선택지에 넣지 않는다");
});

test("대체 모델은 서로 다른 제공자이고 선택지 안에 있다", () => {
  assert.equal(fallbackModelFor(OPUS), GPT);
  assert.equal(fallbackModelFor(OPUS_OLD), GPT);
  assert.equal(fallbackModelFor(GPT), OPUS);
  assert.equal(fallbackModelFor(GPT_OLD), OPUS);
  for (const o of AGENT_MODEL_OPTIONS) {
    // 같은 제공자로 대체하면 한도·로그인 문제를 그대로 다시 만난다.
    assert.notEqual(o.id.startsWith("gpt-"), o.fallbackModel.startsWith("gpt-"), o.id);
    // 목록에 없으면 임시 대체 중 화면이 실제 실행 모델의 이름을 표시하지 못한다.
    assert.ok(AGENT_MODEL_OPTIONS.some((x) => x.id === o.fallbackModel), o.id);
  }
});

test("목록에 없는 모델(로또의 고정 모델 등)은 대체 모델이 없다", () => {
  assert.equal(fallbackModelFor("claude-fable-5-1"), null);
  assert.equal(fallbackModelFor("gemini-helium-high"), null);
  assert.equal(fallbackModelFor(""), null);
});

test("화면 설명의 '기본값' 표기는 첫 항목(Opus)에만 붙는다", () => {
  // 화면은 primary 와 같은 항목에 '기본' 배지를 붙이고 description 을 그대로 보여 준다. 다른 항목 설명에
  // '기본값'이 남으면 배지와 설명이 서로 다른 모델을 기본이라 말한다.
  const withDefault = AGENT_MODEL_OPTIONS.filter((o) => /기본값/.test(o.description ?? "")).map((o) => o.id);
  assert.deepEqual(withDefault, [OPUS]);
  assert.equal(getModelSettings().primary, OPUS);
  // 설명이 말하는 대체 모델과 실제 대체 모델이 같아야 한다.
  for (const o of AGENT_MODEL_OPTIONS) {
    const label = AGENT_MODEL_OPTIONS.find((x) => x.id === o.fallbackModel)!.label;
    assert.ok(
      [`${label}로 임시 대체`, `${label}으로 임시 대체`].some((t) => o.description?.includes(t)),
      `${o.id}: ${o.description}`,
    );
  }
});

test("저장 전에는 기본값을 반환", () => {
  resetStore();
  assert.equal(getAgentModel(), OPUS);
  const s = getModelSettings();
  assert.deepEqual(s.options, AGENT_MODEL_OPTIONS);
  assert.equal(s.model, OPUS);
  assert.equal(s.fallbackModel, GPT);
  assert.equal(s.fallback, null);
});

test("저장 파일이 깨졌거나 목록 밖 모델이면 Opus(기본)로 fail-open", () => {
  for (const bad of ["{ 깨진 json", "", "null", "[]", {}, { model: null }, { model: "gpt-6.3-astra", fallback: null }]) {
    writeRaw(bad);
    assert.equal(getAgentModel(), OPUS, JSON.stringify(bad));
    assert.equal(getModelSettings().fallback, null);
  }
  resetStore();
});

/* -------------------------------- 사용자 선택 -------------------------------- */

test("GPT 를 고르면 저장·유지된다(기본값이 Opus 여도 자동으로 바꾸지 않음)", () => {
  for (const id of [GPT, GPT_OLD]) {
    resetStore();
    // 대시보드 PUT /api/model 과 같은 동작.
    const s = saveAgentModel(id);
    assert.equal(s.model, id);
    assert.equal(s.primary, OPUS); // '기본' 배지는 Opus 그대로, 선택만 GPT
    assert.equal(s.fallbackModel, OPUS);
    assert.equal(getAgentModel(), id);
    // 배포 전부터 있던 운영 파일도 사용자 선택으로 존중한다 — 코드 기본값이 바뀌었다고 덮어쓰지 않는다.
    writeRaw({ model: id, fallback: null });
    assert.equal(getAgentModel(), id);
  }
  assert.equal(saveAgentModel(OPUS).model, OPUS);
  assert.equal(getAgentModel(), OPUS);
});

test("허용 목록 밖 모델은 거부(throw)하고 저장값은 불변", () => {
  saveAgentModel(GPT);
  assert.throws(() => saveAgentModel("gpt-4o"), /허용되지 않은/);
  assert.throws(() => saveAgentModel(""), /허용되지 않은/);
  assert.throws(() => saveAgentModel(123), /허용되지 않은/);
  assert.equal(getAgentModel(), GPT); // 직전 유효 저장 유지
});

/* ------------------------------ 임시 대체 기록 ------------------------------ */

for (const [model, other] of [
  [OPUS, GPT],
  [GPT, OPUS],
] as const) {
  test(`${model} 사용 불가 기록은 사유를 남기되 **사용자 선택을 바꾸지 않는다**`, () => {
    resetStore();
    saveAgentModel(model);
    assert.equal(recordModelFallback(model, "You've hit your limit · resets 9am"), true);
    // 핵심 회귀: 예전에는 여기서 저장 모델이 대체 모델로 덮어써졌고, 되돌리는 유일한 장치가
    // 주간 cron 이었다. 선택이 그대로여야 다음 실행이 다시 고른 모델을 시도한다.
    assert.equal(getAgentModel(), model);
    const s = getModelSettings();
    assert.equal(s.fallback?.from, model);
    assert.equal(s.fallbackModel, other);
    assert.match(s.fallback?.reason ?? "", /hit your limit/);

    // 대체가 이어지는 동안 최초 시각은 보존하고 사유만 갱신한다.
    const at = s.fallback?.at;
    assert.equal(recordModelFallback(model, "로그인이 확인되지 않습니다"), false);
    assert.equal(getModelSettings().fallback?.at, at); // '언제부터 못 쓰나'가 밀리면 안 된다
    assert.match(getModelSettings().fallback?.reason ?? "", /로그인/); // 최신 원인은 보여야 한다

    // 대체 모델의 성공으로는 풀리지 않고, 고른 모델이 다시 답하면 풀린다(달력 아닌 성공이 복귀 조건).
    assert.equal(clearModelFallback(other), false);
    assert.equal(getModelSettings().fallback?.from, model);
    assert.equal(clearModelFallback(model), true);
    assert.equal(getModelSettings().fallback, null);
    assert.equal(getAgentModel(), model);
    // 풀 게 없으면 조용히 false — 성공할 때마다 파일을 다시 쓰지 않기 위한 것이다.
    assert.equal(clearModelFallback(model), false);
  });
}

test("저장 파일이 없을 때도 기본 모델(Opus)의 사용 불가를 기록할 수 있다", () => {
  resetStore();
  assert.equal(recordModelFallback(OPUS, "Not logged in · Please run /login"), true);
  assert.equal(getAgentModel(), OPUS);
  assert.equal(getModelSettings().fallback?.from, OPUS);
});

test("실행 도중 사용자가 모델을 바꿨으면 앞 모델의 실패를 기록하지 않는다", () => {
  // 23:00 에 GPT 로 시작한 실행이 도는 동안 사용자가 Opus 를 골랐다. 뒤늦게 올라온 GPT 실패가 파일에 남으면
  // 화면이 지금 안 쓰는 모델을 사유로 설명하고, 예전 이관 규칙은 선택까지 GPT 로 되돌렸다.
  for (const [started, picked] of [
    [GPT, OPUS],
    [OPUS, GPT],
  ]) {
    resetStore();
    saveAgentModel(started);
    saveAgentModel(picked);
    assert.equal(recordModelFallback(started, "한도"), false);
    assert.deepEqual(readRaw(), { model: picked, fallback: null });
    assert.equal(getAgentModel(), picked);
  }
});

test("수동 선택은 임시 대체 배지를 해제한다", () => {
  resetStore();
  recordModelFallback(OPUS, "한도");
  saveAgentModel(GPT);
  const s = getModelSettings();
  assert.equal(s.model, GPT);
  assert.equal(s.fallback, null);
});

/* -------------------------------- 옛 파일 이관 -------------------------------- */

test("옛 스키마({model}만 있는 파일)도 그대로 읽힌다", () => {
  for (const id of [OPUS, GPT]) {
    writeRaw({ model: id });
    assert.equal(getAgentModel(), id);
    assert.equal(getModelSettings().fallback, null);
  }
});

test("이관: 2026-08-01 이전 자동 전환이 덮어쓴 model 은 원래 선택으로 되돌린다", () => {
  // 주간 cron 이 사라졌으므로, 이관하지 않으면 고른 적 없는 대체 모델에 영원히 눌러앉는다.
  // 그 시절 파일에는 lastWeeklyResetAt 키가 늘 있다(기준선 미설정이면 null).
  for (const lastWeeklyResetAt of ["2026-07-15T12:00:00.000Z", null]) {
    writeRaw({
      model: OPUS,
      fallback: { from: GPT_OLD, at: "2026-07-20T12:00:00.000Z", reason: "한도" },
      lastWeeklyResetAt,
    });
    assert.equal(getAgentModel(), GPT_OLD);
    assert.equal(getModelSettings().fallback?.at, "2026-07-20T12:00:00.000Z");
  }
  // 전환 중이 아니던 옛 파일은 저장된 선택 그대로다.
  writeRaw({ model: OPUS, fallback: null, lastWeeklyResetAt: "2026-07-15T12:00:00.000Z" });
  assert.equal(getAgentModel(), OPUS);
});

test("★ 지금 형식의 파일은 기록된 from 이 무엇이든 사용자 선택을 뒤집지 않는다", () => {
  // Opus 와 GPT 가 서로의 대체라 "fallback 이 있고 model 이 대체 모델이면 from 으로" 규칙을 그대로 두면
  // 두 방향 모두 사용자가 고른 모델이 뒤집힌다. 선택은 두고 낡은 기록만 버린다.
  for (const [model, from] of [
    [OPUS, GPT],
    [GPT, OPUS],
    [GPT, GPT_OLD],
  ]) {
    writeRaw({ model, fallback: { from, at: "2026-12-20T14:00:00.000Z", reason: "한도" } });
    assert.equal(getAgentModel(), model);
    assert.equal(getModelSettings().fallback, null);
    // 새로 막히면 새 기록이다(시각 재설정).
    assert.equal(recordModelFallback(model, "한도"), true);
    assert.equal(getModelSettings().fallback?.from, model);
    assert.notEqual(getModelSettings().fallback?.at, "2026-12-20T14:00:00.000Z");
  }
});
