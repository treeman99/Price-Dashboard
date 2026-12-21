import { test } from "node:test";
import assert from "node:assert/strict";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  FALLBACK_TIMEOUT_MS,
  __setAgentQueryDepsForTest,
  isFailureSignal,
  preview,
  runAgentQueryText,
} from "./agent-query.ts";
import {
  CodexConnectionError,
  CodexTimeoutError,
  CodexUnavailableError,
  UsageLimitError,
} from "./codex-query.ts";
import { ClaudeUnavailableError } from "./claude-errors.ts";

test("isFailureSignal — '성공을 가장한 실패 통보'를 잡아낸다", () => {
  // SDK 가 subtype:"success" 의 본문으로 돌려주는 실패들. 그냥 통과시키면 호출부에서
  // "JSON 미발견" 으로만 보여 원인을 알 수 없다.
  assert.equal(isFailureSignal('API Error: 400 {"type":"error"}'), true);
  assert.equal(isFailureSignal("Claude AI usage limit reached|1763000000"), true);
  assert.equal(isFailureSignal("Credit balance is too low"), true);
  assert.equal(isFailureSignal("Invalid API key · Please run /login"), true);
  assert.equal(isFailureSignal("OAuth token has expired"), true);
  // 폴백 경로의 인증은 로컬 Claude 구독 OAuth 라 로그아웃이 실제로 일어난다. 정규식이 문두
  // 고정이라 `Please run /login` 항목만으로는 이 문장을 잡지 못했다(2026-09-05 실측).
  assert.equal(isFailureSignal("Not logged in · Please run /login"), true);
  assert.equal(isFailureSignal("Execution error"), true);
  // Claude CLI 의 짧은 한도 통보. 목록에 없던 동안 '성공'으로 통과해 빈 스냅샷만 남았다.
  assert.equal(isFailureSignal("You've hit your limit · resets 6pm (Asia/Seoul)"), true);
  // 앞쪽 공백/개행이 붙어도 잡아야 한다(스트림 조립 잔여물).
  assert.equal(isFailureSignal("\n  API Error: 500"), true);
  // 구독 OAuth 세션 만료 통보. 목록에 없던 동안 로또 전략 갱신이 "JSON 미발견" 으로 둔갑했다
  // (2026-10-04 실측 원문 그대로).
  assert.equal(
    isFailureSignal("Failed to authenticate: OAuth session expired and could not be refreshed"),
    true
  );
  assert.equal(isFailureSignal("OAuth session expired and could not be refreshed"), true);
});

test("isFailureSignal — 정상 결과는 통과시킨다", () => {
  assert.equal(isFailureSignal('{"categories":{"ai":[]}}'), false);
  assert.equal(isFailureSignal(""), false);
  // 본문 중간에 그 문구가 들어간 정상 JSON 을 실패로 오인하면 멀쩡한 수집을 버리게 된다.
  assert.equal(isFailureSignal('{"notes":"API Error: 를 다룬 영상"}'), false);
});

test("preview — 개행을 접고 길이를 제한한다", () => {
  assert.equal(preview("a\n\n  b\tc"), "a b c");
  const long = "x".repeat(500);
  const out = preview(long, 100);
  assert.equal(out.length, 101); // 100자 + 말줄임표
  assert.ok(out.endsWith("…"));
  // 한도 이내면 그대로.
  assert.equal(preview("짧음", 100), "짧음");
});

/* ------------------------------------------------------------------------- *
 * 폴백 경로 회귀 테스트
 *
 * 이 구역이 비어 있던 동안 폴백은 **구조적으로 단 한 번도 실행되지 않았다**
 * (2026-08-02 사고, 런타임 증거: data/model.json 의 fallback=null, 진입 이력 0회).
 * 정상 운영 중에는 절대 안 도는 코드라 "죽었는지" 알 방법이 테스트밖에 없다.
 *
 * 방향은 둘이다: GPT 를 골랐을 때 → Opus(아래), Opus 를 골랐을 때 → GPT(그다음 구역, 2026-12-20).
 * ------------------------------------------------------------------------- */

const CODEX_MODEL = "gpt-6.2-sol";
const OPUS_MODEL = "claude-opus-5-6"; // 공용 기본 모델(2026-12-22 부터, 그 전 이틀은 5.5)
const codexOptions = { model: CODEX_MODEL } as Omit<Options, "abortController">;

interface FakeCall {
  model: unknown;
  timeoutMs: number;
  label: string;
}

/** 하위 실행기·상태 저장을 전부 가짜로 갈아끼우고 호출 내역을 수집한다. */
function withFakeDeps(spec: {
  codex?: () => Promise<string>;
  claude?: () => Promise<string>;
}): {
  codexCalls: FakeCall[];
  claudeCalls: FakeCall[];
  recorded: { from: string; reason: string }[];
  cleared: number;
  clearedModels: string[];
  restore: () => void;
} {
  const state = {
    codexCalls: [] as FakeCall[],
    claudeCalls: [] as FakeCall[],
    recorded: [] as { from: string; reason: string }[],
    cleared: 0,
    clearedModels: [] as string[],
    restore: () => {},
  };
  state.restore = __setAgentQueryDepsForTest({
    runCodex: async (_prompt, options, timeoutMs, label) => {
      state.codexCalls.push({ model: options.model, timeoutMs, label });
      return spec.codex ? spec.codex() : '{"ok":true}';
    },
    runClaude: async (_prompt, options, timeoutMs, label) => {
      state.claudeCalls.push({ model: options.model, timeoutMs, label });
      return spec.claude ? spec.claude() : '{"fallback":true}';
    },
    // model.json 은 실제 운영 파일이다. 테스트가 건드리지 않도록 저장까지 가짜로 잡는다.
    recordFallback: (from, reason) => {
      state.recorded.push({ from, reason });
      return state.recorded.length === 1;
    },
    clearFallback: (model) => {
      state.cleared += 1;
      state.clearedModels.push(model);
      return true;
    },
  });
  return state;
}

test("Codex 타임아웃이면 폴백 모델로 **실제로** 재시도한다", async () => {
  // 핵심 회귀: 예전에는 타임아웃이 평범한 Error 였고(→ isCodexUnavailableError=false),
  // 설령 타입을 고쳐도 잔여 예산 계산 때문에 폴백 진입 직전에 무조건 건너뛰었다.
  const fake = withFakeDeps({
    codex: async () => {
      throw new CodexTimeoutError("Codex 응답 시간 초과(예산 3600s, 벽시계 3931s, 유효 50s)");
    },
  });
  try {
    const out = await runAgentQueryText("프롬프트", codexOptions, 3_600_000, "뉴스");
    assert.equal(out, '{"fallback":true}');
    assert.equal(fake.claudeCalls.length, 1, "폴백이 실제로 호출되어야 한다");
    assert.equal(fake.claudeCalls[0].model, OPUS_MODEL);
    assert.match(fake.claudeCalls[0].label, /임시 대체/);
    // 사유가 그대로 기록돼야 화면에서 "왜 Opus 로 돌았는지"를 설명할 수 있다.
    assert.equal(fake.recorded.length, 1);
    assert.equal(fake.recorded[0].from, CODEX_MODEL);
    assert.match(fake.recorded[0].reason, /벽시계 3931s/);
  } finally {
    fake.restore();
  }
});

test("폴백 예산은 원 타임아웃과 독립이다", async () => {
  // 원 예산이 4분이든 60분이든, 이미 소진된 뒤에 들어오는 경로라 잔여를 물려받으면 안 된다.
  for (const originalTimeout of [240_000, 600_000, 3_600_000]) {
    const fake = withFakeDeps({
      codex: async () => {
        throw new CodexTimeoutError(`Codex 응답 시간 초과(예산 ${originalTimeout / 1000}s)`);
      },
    });
    try {
      await runAgentQueryText("프롬프트", codexOptions, originalTimeout, "증시");
      assert.equal(fake.claudeCalls.length, 1);
      assert.equal(
        fake.claudeCalls[0].timeoutMs,
        FALLBACK_TIMEOUT_MS,
        `원 예산 ${originalTimeout}ms 와 무관하게 자체 예산이어야 한다`
      );
    } finally {
      fake.restore();
    }
  }
});

test("원 예산이 이미 다 지나간 뒤에도 폴백은 돈다", async () => {
  // ★ 예전 버그를 정확히 겨냥한 테스트. `remaining = timeoutMs - (Date.now() - startedAt)` 는
  // startedAt 이 Codex 호출 **전**에 찍히므로 타임아웃 케이스에서 항상 0 이하가 되고,
  // 바로 뒤의 `remaining < 60_000` 이 폴백을 무조건 건너뛰었다. 아래처럼 원 예산(50ms)보다
  // 오래 끈 뒤 타임아웃을 던지면 옛 코드는 폴백 없이 그대로 실패한다.
  const fake = withFakeDeps({
    codex: async () => {
      await new Promise((r) => setTimeout(r, 80));
      throw new CodexTimeoutError("Codex 응답 시간 초과(예산 0s, 벽시계 4000s, 유효 40s)");
    },
  });
  try {
    const out = await runAgentQueryText("프롬프트", codexOptions, 50, "팝업");
    assert.equal(out, '{"fallback":true}');
    assert.equal(fake.claudeCalls.length, 1, "원 예산 소진은 폴백을 막는 이유가 될 수 없다");
    assert.equal(fake.claudeCalls[0].timeoutMs, FALLBACK_TIMEOUT_MS);
  } finally {
    fake.restore();
  }
});

test("Codex 로그인 초기화·한도 소진도 폴백으로 살린다(기존 동작 회귀 방지)", async () => {
  for (const cause of [
    new CodexUnavailableError("Codex ChatGPT 정액제 로그인이 확인되지 않습니다"),
    new UsageLimitError("Codex 정액제 한도 소진 통보"),
  ]) {
    const fake = withFakeDeps({
      codex: async () => {
        throw cause;
      },
    });
    try {
      const out = await runAgentQueryText("프롬프트", codexOptions, 600_000, "유튜브");
      assert.equal(out, '{"fallback":true}');
      assert.equal(fake.claudeCalls.length, 1);
      assert.equal(fake.claudeCalls[0].model, OPUS_MODEL);
    } finally {
      fake.restore();
    }
  }
});

test("★ Codex 백엔드 연결 실패(04:00 증시 펄스)는 Opus 로 살린다", async () => {
  // 2026-11-28 부터 매일 04:00 펄스가 이 오류로 죽었다. 예전엔 일반 Error 라 폴백을 타지 않았다.
  const msg =
    "Codex 비정상 종료(code=1, signal=-) — Reconnecting... 5/5 (workspace routing discovery failed)";
  const fake = withFakeDeps({
    codex: async () => {
      throw new CodexConnectionError(msg);
    },
  });
  try {
    const out = await runAgentQueryText("프롬프트", codexOptions, 600_000, "증시 에이전트[pulse](04:00)");
    assert.equal(out, '{"fallback":true}');
    assert.equal(fake.claudeCalls.length, 1);
    assert.equal(fake.claudeCalls[0].model, OPUS_MODEL);
    assert.equal(fake.recorded.length, 1);
    assert.match(fake.recorded[0].reason, /workspace routing discovery failed/);
  } finally {
    fake.restore();
  }
});

test("strictModel(보고서)은 연결 실패여도 다른 모델로 바꾸지 않는다", async () => {
  const fake = withFakeDeps({
    codex: async () => {
      throw new CodexConnectionError("Codex 비정상 종료(code=1) — workspace routing discovery failed");
    },
  });
  try {
    await assert.rejects(
      () => runAgentQueryText("프롬프트", codexOptions, 600_000, "보고서", { strictModel: true }),
      CodexConnectionError
    );
    assert.equal(fake.claudeCalls.length, 0);
    assert.equal(fake.recorded.length, 0);
  } finally {
    fake.restore();
  }
});

test("진짜 실패는 폴백을 타지 않고 그대로 던진다(과잉 폴백 방지)", async () => {
  // 프롬프트 오류·파싱 실패까지 Opus 로 넘기면 Codex 경로의 버그가 영원히 드러나지 않는다.
  const fake = withFakeDeps({
    codex: async () => {
      throw new Error("Codex 최종 응답이 없습니다. 상세 오류 없음");
    },
  });
  try {
    await assert.rejects(
      () => runAgentQueryText("프롬프트", codexOptions, 600_000, "행사"),
      /Codex 최종 응답이 없습니다/
    );
    assert.equal(fake.claudeCalls.length, 0, "폴백이 호출되면 안 된다");
    assert.equal(fake.recorded.length, 0, "대체 기록도 남으면 안 된다");
  } finally {
    fake.restore();
  }
});

test("Codex 성공은 대체 상태를 해제하고, 대체 실행 성공은 해제하지 않는다", async () => {
  // 해제 조건은 오직 "Codex 가 실제로 한 번 답했다" 뿐이다(model-store 의 설계).
  const ok = withFakeDeps({ codex: async () => '{"ok":true}' });
  try {
    const out = await runAgentQueryText("프롬프트", codexOptions, 600_000, "뉴스");
    assert.equal(out, '{"ok":true}');
    assert.equal(ok.cleared, 1);
    assert.equal(ok.recorded.length, 0);
  } finally {
    ok.restore();
  }

  const down = withFakeDeps({
    codex: async () => {
      throw new UsageLimitError("한도 소진");
    },
  });
  try {
    await runAgentQueryText("프롬프트", codexOptions, 600_000, "뉴스");
    assert.equal(down.recorded.length, 1, "대체 진입은 기록되어야 한다");
    assert.equal(
      down.cleared,
      0,
      "대체 모델이 성공해도 해제하면 안 된다 — Codex 는 여전히 죽어 있고 화면 배지가 유일한 설명이다"
    );
  } finally {
    down.restore();
  }
});

test("대체 실행마저 실패하면 그대로 실패로 올린다", async () => {
  const fake = withFakeDeps({
    codex: async () => {
      throw new CodexTimeoutError("Codex 응답 시간 초과(예산 600s, 벽시계 4000s, 유효 40s)");
    },
    claude: async () => {
      throw new Error("Agent 응답 시간 초과(예산 1200s, 벽시계 1300s, 유효 1200s)");
    },
  });
  try {
    await assert.rejects(
      () => runAgentQueryText("프롬프트", codexOptions, 600_000, "로또"),
      /Agent 응답 시간 초과/
    );
    assert.equal(fake.claudeCalls.length, 1);
  } finally {
    fake.restore();
  }
});

test("Opus 가 정상이면 Codex 경로를 아예 타지 않고, 대체 상태를 푼다", async () => {
  const fake = withFakeDeps({});
  try {
    const out = await runAgentQueryText(
      "프롬프트",
      { model: OPUS_MODEL } as Omit<Options, "abortController">,
      600_000,
      "로또"
    );
    assert.equal(out, '{"fallback":true}');
    assert.equal(fake.codexCalls.length, 0);
    assert.equal(fake.claudeCalls[0].timeoutMs, 600_000, "직접 선택한 경로는 원 예산 그대로");
    assert.deepEqual(fake.clearedModels, [OPUS_MODEL]);
    assert.equal(fake.recorded.length, 0);
  } finally {
    fake.restore();
  }
});

/* ------------------------------------------------------------------------- *
 * Opus → GPT 대체 (2026-12-20, 공용 기본 모델이 Opus 로 바뀜)
 *
 * 한도 소진과 로그인 풀림만 대체한다. 진입점은 SDK 스트림이 준 실패를 ClaudeUnavailableError 로 올리는 곳이라,
 * runClaude 를 통째로 갈지 않고 sdkQuery 를 갈아 실제 해석 경로를 태운다.
 * ------------------------------------------------------------------------- */

/** 가짜 SDK 스트림 하나로 Opus 를 돌리고, GPT·상태 저장은 가짜로 잡는다. */
function withClaudeStream(stream: () => AsyncIterable<SDKMessage>, codex?: () => Promise<string>) {
  const calls = { codex: [] as FakeCall[], recorded: [] as { from: string; reason: string }[], cleared: [] as string[] };
  const restore = __setAgentQueryDepsForTest({
    sdkQuery: stream,
    runCodex: async (_prompt, options, timeoutMs, label) => {
      calls.codex.push({ model: options.model, timeoutMs, label });
      return codex ? codex() : '{"gpt":true}';
    },
    recordFallback: (from, reason) => calls.recorded.push({ from, reason }) === 1,
    clearFallback: (model) => {
      calls.cleared.push(model);
      return false;
    },
  });
  return { calls, restore };
}

/** SDK 가 오류 응답에 붙이는 종류(SDKAssistantMessageError)가 실린 assistant 메시지. */
function assistantMsg(error?: string): SDKMessage {
  return { type: "assistant", message: { content: [] }, ...(error ? { error } : {}) } as unknown as SDKMessage;
}

test("★ Opus 한도 소진·로그인 풀림이면 그 실행만 gpt-6.2-sol 로 살린다", async () => {
  for (const notice of [
    "You've hit your limit · resets 9am (Asia/Seoul)", // 운영 로그 실측
    "You've hit your session limit · resets 1pm (Asia/Seoul)", // 운영 로그 실측
    "You've hit your Opus limit · resets 3pm",
    "Not logged in · Please run /login",
    "Invalid API key · Please run /login", // 운영 로그 실측
    "Failed to authenticate: OAuth session expired and could not be refreshed", // 운영 로그 실측
  ]) {
    // CLI 는 같은 통보를 is_error 결과로도, 평범한 성공 결과의 본문으로도 준다. 둘 다 대체돼야 한다.
    for (const isError of [true, false]) {
      const { calls, restore } = withClaudeStream(fakeSdkStream([resultMsg(notice, isError)]));
      try {
        const out = await runAgentQueryText("프롬프트", claudeOptions, 900_000, "증시");
        assert.equal(out, '{"gpt":true}', notice);
        assert.deepEqual(calls.codex, [
          { model: CODEX_MODEL, timeoutMs: FALLBACK_TIMEOUT_MS, label: "증시(임시 대체)" },
        ]);
        assert.equal(calls.recorded.length, 1);
        assert.equal(calls.recorded[0].from, OPUS_MODEL);
        assert.ok(calls.recorded[0].reason.includes(notice), "화면 배지에 원문 사유가 남아야 한다");
        assert.deepEqual(calls.cleared, [], "GPT 가 성공했다고 Opus 대체 상태를 풀면 안 된다");
      } finally {
        restore();
      }
    }
  }
});

test("오류 문구를 몰라도 SDK 가 준 오류 종류로 한도·로그인을 알아본다", async () => {
  for (const code of ["rate_limit", "billing_error", "authentication_failed", "oauth_org_not_allowed"]) {
    // 문구 있는 오류 결과 / 결과 없이 프로세스가 죽은 경우.
    for (const stream of [
      fakeSdkStream([assistantMsg(code), resultMsg("Some brand-new wording", true)]),
      fakeSdkStream([assistantMsg(code)], new Error("Claude Code process exited with code 1")),
    ]) {
      const { calls, restore } = withClaudeStream(stream);
      try {
        assert.equal(await runAgentQueryText("프롬프트", claudeOptions, 600_000, "펄스"), '{"gpt":true}', code);
        assert.equal(calls.codex.length, 1);
      } finally {
        restore();
      }
    }
  }
});

test("결과 본문 없이 끝난 실행도 errors[]·예외 문구가 한도·로그인이면 대체한다", async () => {
  const notice = "Not logged in · Please run /login";
  const failed = { type: "result", subtype: "error_during_execution", is_error: true, errors: [notice] } as unknown as SDKMessage;
  for (const stream of [
    fakeSdkStream([failed]),
    fakeSdkStream([], new Error(`Claude Code returned an error result: ${notice}`)),
  ]) {
    const { calls, restore } = withClaudeStream(stream);
    try {
      assert.equal(await runAgentQueryText("프롬프트", claudeOptions, 600_000, "행사"), '{"gpt":true}');
      assert.equal(calls.codex.length, 1);
      assert.ok(calls.recorded[0].reason.includes(notice), "화면 배지에 원문 사유가 남아야 한다");
    } finally {
      restore();
    }
  }
});

test("한도·로그인이 아닌 Opus 실패는 GPT 로 넘기지 않는다", async () => {
  const maxTurns = { type: "result", subtype: "error_max_turns", is_error: true } as unknown as SDKMessage;
  const cases: [string, () => AsyncIterable<SDKMessage>, RegExp][] = [
    ["서버 과부하", fakeSdkStream([assistantMsg("overloaded"), resultMsg('API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}', true)]), /529/],
    ["서버 오류", fakeSdkStream([assistantMsg("server_error"), resultMsg("API Error: 500 Internal server error", true)]), /500/],
    ["턴 소진", fakeSdkStream([assistantMsg(), maxTurns]), /error_max_turns/],
    ["프로세스 종료", fakeSdkStream([], new Error("Claude Code process exited with code 1")), /code 1/],
    // 중간에 한 번 걸렸다가 풀린 429 는 최종 실패의 원인이 아니다.
    ["풀린 429 뒤 다른 실패", fakeSdkStream([assistantMsg("rate_limit"), assistantMsg(), maxTurns]), /error_max_turns/],
  ];
  for (const [name, stream, message] of cases) {
    const { calls, restore } = withClaudeStream(stream);
    try {
      await assert.rejects(() => runAgentQueryText("프롬프트", claudeOptions, 600_000, "행사"), message, name);
      assert.equal(calls.codex.length, 0, name);
      assert.equal(calls.recorded.length, 0, name);
    } finally {
      restore();
    }
  }
});

test("Opus 시간 초과도 GPT 로 넘기지 않는다(한도·로그인만 대체)", async () => {
  const { calls, restore } = withClaudeStream(() =>
    (async function* () {
      yield assistantMsg("rate_limit");
      await new Promise((r) => setTimeout(r, 3_000));
    })()
  );
  try {
    await assert.rejects(() => runAgentQueryText("프롬프트", claudeOptions, 50, "행사"), /Agent 응답 시간 초과/);
    assert.equal(calls.codex.length, 0);
  } finally {
    restore();
  }
});

test("★ 둘 다 막히면 서로 되부르지 않고 한 번씩만 부른 뒤 실패로 끝난다", async () => {
  // Opus 선택: Opus 한도 → GPT 한도.
  const opusFirst = withFakeDeps({
    claude: async () => {
      throw new ClaudeUnavailableError("Agent API 오류: You've hit your limit · resets 9am", "limit");
    },
    codex: async () => {
      throw new UsageLimitError("Codex 정액제 한도 소진 통보");
    },
  });
  try {
    await assert.rejects(() => runAgentQueryText("프롬프트", claudeOptions, 600_000, "증시"), UsageLimitError);
    assert.deepEqual(opusFirst.claudeCalls.map((c) => c.model), [OPUS_MODEL]);
    assert.deepEqual(opusFirst.codexCalls.map((c) => c.model), [CODEX_MODEL]);
    assert.deepEqual(opusFirst.recorded.map((r) => r.from), [OPUS_MODEL], "대체 모델의 실패는 기록하지 않는다");
    assert.equal(opusFirst.cleared, 0);
  } finally {
    opusFirst.restore();
  }

  // GPT 선택: GPT 로그인 풀림 → Opus 로그인 풀림.
  const gptFirst = withFakeDeps({
    codex: async () => {
      throw new CodexUnavailableError("Codex ChatGPT 정액제 로그인이 확인되지 않습니다");
    },
    claude: async () => {
      throw new ClaudeUnavailableError("Agent API 오류: Not logged in · Please run /login", "auth");
    },
  });
  try {
    await assert.rejects(() => runAgentQueryText("프롬프트", codexOptions, 600_000, "증시"), ClaudeUnavailableError);
    assert.equal(gptFirst.codexCalls.length, 1);
    assert.equal(gptFirst.claudeCalls.length, 1);
    assert.deepEqual(gptFirst.recorded.map((r) => r.from), [CODEX_MODEL]);
    assert.equal(gptFirst.cleared, 0);
  } finally {
    gptFirst.restore();
  }
});

test("고정 모델은 한도·로그인 문제여도 바꾸지 않는다(보고서 strictModel · 목록 밖 로또 모델)", async () => {
  const limited = {
    claude: async () => {
      throw new ClaudeUnavailableError("Agent API 오류: You've hit your limit · resets 9am", "limit");
    },
  };
  for (const [options, extra] of [
    [claudeOptions, { strictModel: true }],
    [{ model: "claude-fable-5-1" } as Omit<Options, "abortController">, {}],
  ] as const) {
    const fake = withFakeDeps(limited);
    try {
      await assert.rejects(
        () => runAgentQueryText("프롬프트", options, 600_000, "고정", extra),
        // 로또·보고서의 원인 분류가 읽는 문구(접두어 + 원문)가 그대로여야 한다.
        /^ClaudeUnavailableError: Agent API 오류: You've hit your limit/
      );
      assert.equal(fake.codexCalls.length, 0);
      assert.equal(fake.recorded.length, 0);
    } finally {
      fake.restore();
    }
  }
});

test("Codex 응답에 섞인 Claude 문구는 Claude 사용 불가로 보지 않는다", async () => {
  // GPT 가 이런 본문을 주면 그냥 실패다. Claude 오류로 분류해 Opus 로 넘기면 원인이 뒤바뀐다.
  const fake = withFakeDeps({ codex: async () => "Not logged in · Please run /login" });
  try {
    await assert.rejects(() => runAgentQueryText("프롬프트", codexOptions, 600_000, "증시"), /Agent API 오류/);
    assert.equal(fake.claudeCalls.length, 0);
  } finally {
    fake.restore();
  }
});

/* ------------------------------------------------------------------------- *
 * Claude 스트림 해석 — is_error 결과
 *
 * 2026-10-04 사고: 하위 CLI 가 `{subtype:"success", is_error:true, result:"Failed to authenticate:
 * …"}` 를 내보낸 뒤 "Claude Code returned an error result" 로 스트림을 끊었다. 예전 코드는 subtype
 * 만 보고 오류 문구를 결과로 담았고, 종료 오류 catch 의 '결과가 손에 있으니 살린다' 분기가 그것을
 * 그대로 살려 호출부에 "JSON 미발견" 만 남겼다. runClaude 를 통째로 갈면 이 해석 규칙이 빠지므로
 * SDK query 층(sdkQuery)을 갈아끼워 실제 해석 경로를 태운다.
 * ------------------------------------------------------------------------- */

const AUTH_EXPIRED = "Failed to authenticate: OAuth session expired and could not be refreshed";
const claudeOptions = { model: OPUS_MODEL } as Omit<Options, "abortController">;

/** SDK 결과 메시지. 해석에 쓰는 필드만 채운다(나머지는 해석 규칙과 무관). */
function resultMsg(result: string, isError: boolean): SDKMessage {
  return { type: "result", subtype: "success", is_error: isError, result } as unknown as SDKMessage;
}

/** 메시지들을 내보낸 뒤 endError 가 있으면 그것으로 스트림을 끊는 가짜 SDK query. */
function fakeSdkStream(messages: SDKMessage[], endError?: Error): () => AsyncIterable<SDKMessage> {
  return () =>
    (async function* () {
      for (const m of messages) yield m;
      if (endError) throw endError;
    })();
}

test("is_error:true 결과 + 스트림 종료 오류 → 오류 문구를 결과로 살리지 않고 인증 원문으로 실패한다", async () => {
  const restore = __setAgentQueryDepsForTest({
    sdkQuery: fakeSdkStream(
      [resultMsg(AUTH_EXPIRED, true)],
      new Error(`Claude Code returned an error result: ${AUTH_EXPIRED}`)
    ),
  });
  try {
    await assert.rejects(
      () => runAgentQueryText("프롬프트", claudeOptions, 600_000, "로또", { strictModel: true }),
      (e: Error) => {
        // 호출부의 원인 분류(isLottoAuthFailure 등)가 읽는 형태: 접두어 + 원문.
        assert.match(e.message, /^Agent API 오류: Failed to authenticate: OAuth session expired/);
        return true;
      }
    );
  } finally {
    restore();
  }
});

test("is_error:true 결과는 FAILURE_SIGNALS 에 없는 문구여도 실패다(정규식에 기대지 않는다)", async () => {
  // 목록은 늘 뒤처진다. 해석 규칙 자체가 is_error 를 보면 처음 보는 문구도 결과로 새지 않는다.
  for (const endError of [new Error("Claude Code returned an error result: boom"), undefined]) {
    const restore = __setAgentQueryDepsForTest({
      sdkQuery: fakeSdkStream([resultMsg("Some brand-new upstream failure", true)], endError),
    });
    try {
      await assert.rejects(
        () => runAgentQueryText("프롬프트", claudeOptions, 600_000, "로또"),
        /Agent API 오류: Some brand-new upstream failure/
      );
    } finally {
      restore();
    }
  }
});

test("정상 결과를 받은 뒤 프로세스가 code 1 로 죽으면 결과를 살린다(기존 구제 동작 유지)", async () => {
  const restore = __setAgentQueryDepsForTest({
    sdkQuery: fakeSdkStream(
      [resultMsg('{"ok":true}', false)],
      new Error("Claude Code process exited with code 1")
    ),
  });
  try {
    const out = await runAgentQueryText("프롬프트", claudeOptions, 600_000, "뉴스");
    assert.equal(out, '{"ok":true}');
  } finally {
    restore();
  }
});

test("결과 없이 스트림이 터지면 원래 오류를 그대로 올린다", async () => {
  const restore = __setAgentQueryDepsForTest({
    sdkQuery: fakeSdkStream([], new Error("Claude Code process exited with code 1")),
  });
  try {
    await assert.rejects(
      () => runAgentQueryText("프롬프트", claudeOptions, 600_000, "뉴스"),
      /exited with code 1/
    );
  } finally {
    restore();
  }
});
