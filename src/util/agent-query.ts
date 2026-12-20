import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { log } from "./log.ts";
import { isCodexModel, isCodexUnavailableError, runCodexQueryText } from "./codex-query.ts";
import { isAntigravityModel, runAntigravityQueryText } from "./antigravity-query.ts";
import {
  ClaudeUnavailableError,
  classifyClaudeFailureText,
  classifySdkErrorCode,
  isClaudeUnavailableError,
} from "./claude-errors.ts";
import { briefToolInput, emitQueryTrace } from "./agent-trace.ts";
import {
  createDeadline,
  formatDeadlineBudget,
  suggestTickMs,
  type Deadline,
} from "./deadline.ts";
import { clearModelFallback, fallbackModelFor, recordModelFallback } from "./model-store.ts";

/**
 * **대체 모델 실행에 주는 자체 예산.** 원 타임아웃과 완전히 독립이다.
 *
 * 왜 독립이어야 하나 (2026-08-02 사고의 두 번째 구멍):
 * 예전 코드는 `remaining = timeoutMs - (Date.now() - startedAt)` 로 **원 예산의 잔여분**을
 * 대체 실행에 넘겼다. 그런데 `startedAt` 은 Codex 호출 **전**에 찍히므로, 타임아웃으로 폴백에
 * 들어온 순간 잔여는 정의상 항상 0 이하다 → 바로 뒤의 `remaining < 60_000` 에 걸려 **무조건**
 * 건너뛰었다. 즉 폴백은 구조적으로 절대 실행되지 않았다(런타임 증거: data/model.json 의
 * fallback=null, 폴백 진입 이력 0회). 게다가 원 예산이 소진된 이유가 대개 '절전'이라
 * 잔여를 물려주는 것 자체가 무의미하다 — 대체 실행은 시계를 새로 재야 한다.
 *
 * 무한정은 곤란하므로 20분을 상한으로 못 박는다. 원 예산이 3600초든 240초든 대체 실행에는
 * 이 값을 그대로 준다.
 */
export const FALLBACK_TIMEOUT_MS = 20 * 60_000;

/**
 * 실행기 주입 지점. **테스트 전용**이다.
 *
 * 폴백 경로는 이 저장소에서 가장 조용히 썩기 쉬운 코드다 — 정상 운영 중에는 한 번도 안 돌고,
 * 죽은 채로 몇 달을 지나 정작 필요한 날(로그인 초기화·한도 소진·절전) 하루치를 통째로
 * 날린다. 실제로 그렇게 됐다. 회귀 테스트가 폴백 '진입'과 '실제 호출'을 검증하려면 하위
 * 실행기(Codex CLI·Claude SDK)와 상태 저장(model.json 쓰기)을 갈아끼울 수 있어야 한다.
 *
 * `sdkQuery` 는 한 층 더 아래 — Claude 경로가 SDK 스트림을 **어떻게 해석하는지**를 검증하는
 * 지점이다. runClaude 를 통째로 갈면 is_error 결과·종료 오류 같은 스트림 해석 규칙이 테스트에서
 * 빠진다(2026-10-04 사고가 정확히 그 해석 규칙의 구멍이었다).
 */
export interface AgentQueryDeps {
  runCodex: (
    prompt: string,
    options: Omit<Options, "abortController">,
    timeoutMs: number,
    label: string
  ) => Promise<string>;
  runClaude: (
    prompt: string,
    options: Omit<Options, "abortController">,
    timeoutMs: number,
    label: string
  ) => Promise<string>;
  runAntigravity: (
    prompt: string,
    options: Omit<Options, "abortController">,
    timeoutMs: number,
    label: string,
    jsonSchema?: Record<string, unknown>
  ) => Promise<string>;
  recordFallback: (fromModel: string, reason: string) => boolean;
  clearFallback: (model: string) => boolean;
  sdkQuery: (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;
}

const defaultDeps: AgentQueryDeps = {
  runCodex: runCodexQueryText,
  runClaude: runClaudeAgentQueryText,
  runAntigravity: runAntigravityQueryText,
  sdkQuery: query,
  recordFallback: recordModelFallback,
  clearFallback: clearModelFallback,
};

let deps: AgentQueryDeps = defaultDeps;

/** 테스트에서 실행기를 갈아끼운다. 반환된 함수로 반드시 원복할 것(운영 코드는 호출 금지). */
export function __setAgentQueryDepsForTest(patch: Partial<AgentQueryDeps>): () => void {
  const prev = deps;
  deps = { ...deps, ...patch };
  return () => {
    deps = prev;
  };
}

/** 로그용 한 줄 미리보기(개행 제거 + 길이 제한). 원문이 길어도 로그가 터지지 않게. */
export function preview(text: string, max = 400): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/**
 * 하위 CLI 가 "결과"(subtype:"success")로 돌려주지만 실제로는 실패 통보인 문자열들.
 * 이들은 JSON 이 아니라서 호출부에는 "JSON 미발견" 으로만 보이는데, 그 메시지만으로는
 * 원인(한도 소진/인증/크레딧)을 알 수 없어 원인 규명이 막힌다(실측: 실패 원문이 로그에
 * 전혀 남지 않아 반나절을 헤맴). 여기서 실패로 승격해 원문을 에러 메시지에 실어 보낸다.
 *
 * `Not logged in · Please run /login` 은 로그인이 풀렸을 때의 통보다. 목록에 `Please run /login`
 * 만 있던 동안에는 **정규식이 문두 고정**이라 이 33자짜리 결과가 통째로 '성공'으로 통과했다
 * (2026-09-05 실측: 폴백 경로를 강제로 태우다 발견). 이 경로의 인증은 API 키가 아니라 로컬
 * Claude 구독 OAuth 라서 만료·로그아웃이 실제로 일어나며, 조용히 통과하면 빈 스냅샷이 정상
 * 저장된다.
 *
 * `You've hit your limit · resets 6pm (Asia/Seoul)` 은 Claude CLI 의 한도 통보 형태다.
 * 목록에 없던 동안 이 47자짜리 결과가 '성공'으로 통과해 빈 스냅샷만 남겼다(로그 실측).
 * 공용 기본 모델이 Claude 이므로, 이 문구가 조용하면 GPT 대체도 발화하지 않는다.
 *
 * ⚠️ 한도 문구에는 **라벨이 붙는다.** Agent SDK 가 번들한 Claude Code CLI
 * 는 `You've hit your ${라벨}` 로 문장을 만들고, 라벨은 `limit` / `session limit`(5시간) /
 * `Opus limit`(주간 Opus) / `weekly limit` / `Sonnet limit` / `usage limit` 6종이다.
 * 예전 패턴 `You'?ve hit your limit` 은 **그중 첫 번째 하나만** 잡았고 나머지 5종은 전부
 * 통과했다(2026-07-29 실측: `isFailureSignal("You've hit your Opus limit · resets 3pm")` === false).
 * 그래서 라벨 자리를 낱말 2개까지 허용한다 — Codex 쪽 패턴과 같은 방식이다.
 * 이게 조용하면 한도 소진이 "JSON 미발견" 으로 둔갑해, 한도 기반 대기·전환 로직이 통째로
 * 발화하지 않는다(로또 실험의 4시간 자동 재개가 바로 이 경로에 걸려 있었다).
 *
 * `Failed to authenticate: OAuth session expired and could not be refreshed` 는 구독 OAuth
 * 세션이 만료돼 갱신까지 실패했을 때의 통보다. 이 72자가 목록에 없어 로또 전략 갱신이
 * "JSON 미발견" 으로 끝났다(2026-10-04 실측). 근본 원인은 is_error 결과를 성공으로 읽은
 * 스트림 해석(runClaudeAgentQueryText)이고 거기서 막지만, 이 목록은 방어 심층으로 함께 둔다.
 *
 * 이 목록은 '결과가 사실은 실패 통보인지'만 본다. 그 실패가 **한도·로그인**이라 다른 모델로 살릴 것인지는
 * claude-errors.ts 가 가른다.
 */
const FAILURE_SIGNALS =
  /^\s*(API Error:|Claude AI usage limit reached|You'?ve hit your (?:\w+ ){0,2}limit|Credit balance is too low|Invalid API key|Not logged in|OAuth token (?:has expired|revoked)|Failed to authenticate|OAuth session expired|Login expired|You'?re out of (?:extra usage|usage credits)|Please run \/login|Execution error)/i;

/** 결과 텍스트가 '성공을 가장한 실패 통보'인지. */
export function isFailureSignal(text: string): boolean {
  return FAILURE_SIGNALS.test(text);
}

/**
 * 선택 모델에 따라 Claude Agent SDK 또는 Codex CLI를 실행해 마지막 결과 텍스트를 반환한다.
 *
 * **실행할 때마다 고른 모델을 먼저 부르고**, 못 쓰는 상태면 그 실행만 다른 제공자의 모델로 살린다(Opus ↔ GPT,
 * model-store 의 fallbackModelFor). 사용자의 선택은 그대로 두고 다음 실행에서 다시 확인하므로 복귀 시점을
 * 달력에 고정할 필요가 없다 — 예전의 주간 복귀 cron 이 하던 일이다.
 *
 * '못 쓰는 상태'의 범위는 제공자마다 다르다.
 * - Claude: 한도 소진·로그인 풀림만(claude-errors.ts, 2026-12-20 사용자 결정).
 * - Codex: 로그인 초기화·CLI 없음·한도·시간 초과·백엔드 연결 실패(codex-query.ts).
 *
 * Claude 경로의 핵심: **타임아웃/중단 가드**. query 가 응답을 받지 못하고 멈추면(transport 정지 등)
 * `for await` 루프가 영원히 대기하고, 호출부의 `running` 플래그가 영구히 잠겨
 * 이후 모든 수집(수동 '지금 갱신' 포함)이 막힌다. timeoutMs 초과 시 AbortController 로
 * 하위 프로세스를 중단하고 에러를 던져, 호출부가 정상적으로 실패 처리(+running 해제)하게 한다.
 *
 * ⚠️ 여기서 말하는 timeoutMs 는 **유효 시간**(맥북이 자는 동안은 흐르지 않는다) 기준이다.
 * 벽시계 기준이던 시절, 덮개를 닫아 둔 하룻밤 사이 전 탭이 0턴 상태로 동시에 타임아웃했다
 * (2026-08-02). deadline.ts 참고.
 */
export interface AgentQueryExtra {
  /**
   * true 면 **요청 모델만** 쓴다: 그 모델을 못 써도 대체 모델로 넘어가지 않고 오류를 그대로
   * 던지며, model.json 의 대체 이력도 건드리지 않는다. 일일 보고서·로또처럼 "지정 모델을 다른 모델로
   * 바꾸지 않는다"가 계약인 호출부가 쓴다. 대시보드의 평소 수집은 기본값(false)으로 대체를 쓴다.
   */
  strictModel?: boolean;
  /**
   * 최종 응답을 이 JSON Schema 로 강제한다(src/util/llm-schemas.ts). **지금은 Gemini(agy) 경로만** 쓴다 — Codex·Claude
   * 경로는 무시하고 지금처럼 프롬프트의 형식 지시 + 관대 파서로 받는다(형식 오류 이력이 Gemini 에만 있었다, 2026-12-07 검토).
   */
  jsonSchema?: Record<string, unknown>;
}

export async function runAgentQueryText(
  prompt: string,
  options: Omit<Options, "abortController">,
  timeoutMs: number,
  label = "agent",
  extra: AgentQueryExtra = {}
): Promise<string> {
  if (isAntigravityModel(options.model)) {
    // Gemini 는 대체 경로가 없다 — 실패는 그대로 호출부의 실패다.
    return validateFinalText(await deps.runAntigravity(prompt, options, timeoutMs, label, extra.jsonSchema), label);
  }

  const model = String(options.model ?? "");
  let finalText: string;
  try {
    finalText = await runOnProvider(prompt, options, timeoutMs, label);
  } catch (e) {
    // 가용성 문제만 대체로 넘긴다. Codex 연결 실패는 runCodexQueryText 가 1분 뒤 한 번 더 시도한 뒤에야 여기로
    // 온다(04:00 증시 펄스 사고). 나머지(프롬프트 오류·파싱 실패 등)는 진짜 실패라 그대로 올린다 — 그것까지
    // 대체로 넘기면 고른 모델 쪽의 문제가 대체 실행에 묻혀 영원히 드러나지 않는다.
    const unavailable = isCodexUnavailableError(e) || isClaudeUnavailableError(e);
    const to = extra.strictModel || !unavailable ? null : fallbackModelFor(model);
    if (!to) throw e;
    return runOnFallbackModel(prompt, options, label, e as Error, to);
  }
  // 여기까지 왔다 = 고른 모델이 살아서 답했다. 대체 상태 해제는 오직 이 성공에만 걸어 둔다.
  // (대체 모델이 성공한 것으로는 풀지 않는다. 고른 모델은 여전히 막혀 있고, 화면의 '임시 대체'
  //  배지는 그 사실을 설명하는 유일한 근거다.)
  if (!extra.strictModel) deps.clearFallback(model);
  return finalText;
}

/** 모델의 제공자 실행기를 한 번 부르고 응답을 검증한다(Claude 경로는 안에서 검증한다). 대체 판단은 하지 않는다. */
async function runOnProvider(
  prompt: string,
  options: Omit<Options, "abortController">,
  timeoutMs: number,
  label: string
): Promise<string> {
  if (!isCodexModel(options.model)) return deps.runClaude(prompt, options, timeoutMs, label);
  return validateFinalText(await deps.runCodex(prompt, options, timeoutMs, label), label);
}

/**
 * 고른 모델을 쓸 수 없을 때 **이번 실행만** 대체 모델(`to`)로 살린다.
 *
 * 기록만 하고 던지면 그 수집은 통째로 빈 스냅샷이 된다 — 로그인은 아무 때나 풀리고 한도는
 * 정오에도 소진되므로 "다음 수집부터 정상"은 하루치 결과를 버리는 것과 같다.
 *
 * ⚠️ **대체의 대체는 없다.** 실행기를 바로 부르므로 대체 모델까지 막히면 그 오류로 끝난다. Opus 와 GPT 가 서로의
 * 대체라서, 여기서 runAgentQueryText 를 다시 부르면 둘 다 막힌 날 끝없이 되부른다.
 *
 * ⚠️ **예산은 원 타임아웃과 무관하게 새로 준다**(FALLBACK_TIMEOUT_MS 주석 참고). 예전의
 * "원 예산 잔여분을 넘기고 1분 미만이면 건너뜀" 규칙은 폴백을 100% 무력화하던 장본인이다.
 */
async function runOnFallbackModel(
  prompt: string,
  options: Omit<Options, "abortController">,
  label: string,
  cause: Error,
  to: string
): Promise<string> {
  const from = String(options.model);
  const first = deps.recordFallback(from, cause.message);
  const note = first
    ? `${from} 사용 불가 → 이번 실행은 ${to} 로 대체 (다음 실행에서 재확인)`
    : `${from} 사용 불가 지속 → 이번 실행도 ${to} 로 대체`;

  log.warn(
    `${label}: ${note} — 자체 예산 ${Math.round(FALLBACK_TIMEOUT_MS / 1000)}초로 즉시 재시도. ` +
      `원인: ${preview(cause.message, 300)}`
  );
  return runOnProvider(prompt, { ...options, model: to }, FALLBACK_TIMEOUT_MS, `${label}(임시 대체)`);
}

/**
 * Claude 모델은 기존 Agent SDK 스트리밍 경로를 그대로 사용한다.
 *
 * ⚠️ 타임아웃은 **슬립 내성 데드라인**이다. 이번 사고는 Codex 전용 문제가 아니었다 —
 * 로또 탭(Claude/Opus 경로, 600초 예산)도 0턴 상태로 똑같이 죽었다. 벽시계 setTimeout 하나로
 * 재는 한 제공자와 무관하게 같은 방식으로 무너진다.
 */
async function runClaudeAgentQueryText(
  prompt: string,
  options: Omit<Options, "abortController">,
  timeoutMs: number,
  label = "agent"
): Promise<string> {
  const ac = new AbortController();
  const q = deps.sdkQuery({ prompt, options: { ...options, abortController: ac } });

  let finalText = "";
  let timedOut = false;
  const deadline = createDeadline(timeoutMs, {
    label,
    tickMs: suggestTickMs(timeoutMs),
    onExpire: () => {
      timedOut = true;
      ac.abort();
      log.warn(
        `${label}: 응답 시간 초과(${formatDeadlineBudget(timeoutMs, deadline)}) → 중단 ` +
          `(${turns}턴, 도구 ${toolCalls}회 진행 중이었음)`
      );
    },
  });

  // 진행 상황 계측. 타임아웃으로 잘렸을 때 "멈춘 것"인지 "아직 일하는 중"인지 구분할 근거가
  // 없으면 타임아웃 값을 올려야 할지 작업량을 줄여야 할지 판단할 수 없다(실측: 30분 초과가
  // 반복됐는데 어디서 시간을 쓰는지 알 길이 없었다). 몇 분마다 한 줄만 남긴다.
  // 벽시계와 유효 경과를 함께 찍는 이유: 둘의 격차가 곧 절전 시간이라, 로그만 보고
  // "일을 오래 한 것"과 "맥이 자느라 시계만 흐른 것"을 구분할 수 있다.
  let turns = 0;
  let toolCalls = 0;
  let initModel: string | null = null;
  const traceTools: { name: string; input: string }[] = [];
  const startedAt = Date.now();
  const trace = (ok: boolean, error?: string) =>
    emitQueryTrace({
      runner: "claude",
      requestedModel: String(options.model ?? ""),
      actualModel: initModel,
      label,
      tools: traceTools,
      durationMs: Date.now() - startedAt,
      ok,
      ...(error ? { error: preview(error, 300) } : {}),
    });
  let nonSuccessSubtype: string | null = null;
  let nonSuccessDetail = "";
  // is_error:true 로 끝난 success 결과의 본문(= 오류 문구). 아래 catch 의 '결과 살리기' 분기가
  // 이것을 결과로 착각하지 않도록 finalText 와 따로 든다.
  let errorResultText: string | null = null;
  // 마지막 응답 메시지에 SDK 가 붙인 오류 종류(rate_limit·authentication_failed …). 정상 응답이 오면 지운다 —
  // 중간에 한 번 걸렸다가 CLI 재시도로 풀린 오류를 최종 실패의 원인으로 읽지 않기 위해서다.
  let lastErrorCode: string | null = null;
  const heartbeat = setInterval(
    () => {
      log.info(
        `${label}: 진행 중 — ${formatDeadlineBudget(timeoutMs, deadline)}, ${turns}턴, 도구 ${toolCalls}회`
      );
    },
    5 * 60 * 1000
  );

  // 근거 수집(agent-trace): 성공·실패 모두 한 번씩 남긴다. 문맥 밖이면 아무 일도 하지 않는다.
  try {
  try {
    for await (const msg of q) {
      if (msg.type === "system" && (msg as { subtype?: string }).subtype === "init") {
        const m = (msg as { model?: unknown }).model;
        if (typeof m === "string") initModel = m;
      }
      if (msg.type === "assistant") {
        turns += 1;
        lastErrorCode = msg.error ?? null;
        const content = (msg as { message?: { content?: unknown } }).message?.content;
        if (Array.isArray(content)) {
          for (const c of content as { type?: string; name?: string; input?: unknown }[]) {
            if (c?.type !== "tool_use") continue;
            toolCalls += 1;
            traceTools.push({ name: String(c.name ?? "tool"), input: briefToolInput(c.input) });
          }
        }
      }
      if (msg.type === "result") {
        if (msg.subtype === "success" && msg.is_error) {
          // ⚠️ subtype 이 success 여도 is_error:true 면 result 는 답이 아니라 **오류 문구**다(SDK
          // 계약: "with is_error true, the error text when the turn ended on an API error").
          // 예전엔 subtype 만 보고 finalText 에 담았고, 이어서 스트림이 "returned an error result"
          // 로 터지자 catch 의 '결과가 손에 있으니 살린다' 분기가 그 오류 문구를 결과로 살렸다
          // (2026-10-04 실측: `Failed to authenticate: OAuth session expired …` 72자가 로또 전략
          // 갱신의 응답으로 넘어가 "JSON 미발견" 으로 둔갑 → 인증 장애가 모델 출력 문제로 보였다).
          errorResultText = msg.result;
          log.warn(
            `${label}: 오류 결과 수신(is_error) — ${turns}턴, 도구 ${toolCalls}회: ${preview(msg.result)}`
          );
        } else if (msg.subtype === "success") finalText = msg.result;
        else {
          // success 가 아닌 종료(대표적으로 maxTurns 소진: "error_max_turns"). 결과 텍스트가
          // 없으므로 호출부에는 "결과가 비어 있습니다"로만 보여, 작업량이 상한을 넘었다는
          // 사실이 드러나지 않는다. 상한 조정 판단에 필요한 정보라 명시적으로 남긴다.
          nonSuccessSubtype = msg.subtype;
          nonSuccessDetail = (msg.errors ?? []).join(" · ");
          log.warn(
            `${label}: 비정상 종료 — subtype=${msg.subtype} (${turns}턴, 도구 ${toolCalls}회)` +
              (nonSuccessDetail && `: ${preview(nonSuccessDetail)}`)
          );
        }
      }
    }
  } catch (e) {
    if (timedOut) throw agentTimeoutError(timeoutMs, deadline, turns, toolCalls);
    // 오류 결과 뒤의 종료 오류는 '종료 단계 잡음'이 아니라 그 오류의 연장이다 — 하위 CLI 는 오류
    // 결과를 내보낸 뒤 "returned an error result" 로 스트림을 끊는다. 살릴 결과가 애초에 없다.
    if (errorResultText !== null) throw claudeApiError(errorResultText, lastErrorCode);
    // 이미 success 결과를 받아둔 뒤에 스트림이 터지는 경우가 실제로 있다(하위 CLI 프로세스가
    // 결과를 내보내고 나서 종료 코드 1로 죽는 사례를 실측). 그대로 rethrow 하면 멀쩡히 받아온
    // 큐레이션 결과를 통째로 버리고 빈 스냅샷으로 저하되는데, 결과가 손에 있는 이상 그건 손해다.
    // 종료 단계의 잡음은 경고만 남기고 결과를 살린다. 결과가 없으면 진짜 실패이므로 rethrow.
    if (!finalText) throw asClaudeUnavailable(e as Error, lastErrorCode);
    log.warn(
      `${label}: 결과 수신 후 스트림 종료 오류(무시하고 결과 사용) — ${(e as Error).message} · 수신 ${finalText.length}자: ${preview(finalText)}`
    );
  } finally {
    deadline.dispose();
    clearInterval(heartbeat);
  }

  // abort 가 예외 없이 스트림을 끝낸 경우도 타임아웃으로 처리
  if (timedOut) throw agentTimeoutError(timeoutMs, deadline, turns, toolCalls);
  // 스트림이 예외 없이 끝났어도 오류 결과는 실패다(종료 오류가 따라오는지는 CLI 판본에 달렸다).
  if (errorResultText !== null) throw claudeApiError(errorResultText, lastErrorCode);

  log.info(
    `${label}: 완료 — 유효 ${Math.round(deadline.elapsedMs() / 1000)}초` +
      `(벽시계 ${Math.round(deadline.wallElapsedMs() / 1000)}초), ` +
      `${turns}턴, 도구 ${toolCalls}회, 결과 ${finalText.length}자`
  );

  // 결과 없이 비정상 종료(maxTurns 소진 등)한 경우. "결과가 비어 있습니다"로 뭉뚱그리면 무엇을
  // 조정해야 할지(상한? 타임아웃? 작업량?) 알 수 없으므로 종료 사유와 소진량을 그대로 올린다.
  if (!finalText && nonSuccessSubtype) {
    throw asClaudeUnavailable(
      new Error(
        `Agent 비정상 종료(${nonSuccessSubtype}) — ${turns}턴, 도구 ${toolCalls}회 소진` +
          (nonSuccessDetail && ` · ${preview(nonSuccessDetail, 300)}`)
      ),
      lastErrorCode
    );
  }

  // ⚠️ SDK 가 API 오류를 subtype:"success" 결과의 **본문 문자열**로 감싸 돌려주는 경우가 있다
  // (실측: `API Error: 400 ... tool_use ids must be unique`, 사용량 한도 소진 통보 등). 그대로
  // 통과시키면 호출부는 "성공했는데 JSON 이 없네" 로 오해해 빈 결과를 정상 저장한다 — 조용한
  // 실패라 며칠간 아무도 모른다. 여기서 실패로 승격시켜 호출부의 저하 경로(빈 스냅샷 + notes)를
  // 타게 한다.
  if (isFailureSignal(finalText)) throw claudeApiError(finalText, lastErrorCode);
  const validated = validateFinalText(finalText, label);
  trace(true);
  return validated;
  } catch (e) {
    trace(false, (e as Error).message);
    throw e;
  }
}

/**
 * 타임아웃 오류 메시지. **예산 · 벽시계 경과 · 유효 경과** 3종을 반드시 병기한다.
 *
 * 이번 사고에서 남은 것은 "Agent 응답 시간 초과(600s)" 한 줄뿐이었고, 그 문장은 "600초 동안
 * 일했지만 못 끝냈다"로 읽힌다. 실제로는 맥이 자느라 몇십 초밖에 돌지 못했다. 세 숫자를
 * 나란히 두면 격차 자체가 절전의 증거가 되어, 다음번엔 로그 한 줄로 원인을 짚을 수 있다.
 * 진행량(턴·도구)까지 붙이는 이유는 "정지"와 "느림"을 구분하기 위해서다.
 */
function agentTimeoutError(
  timeoutMs: number,
  deadline: Deadline,
  turns: number,
  toolCalls: number
): Error {
  return new Error(
    `Agent 응답 시간 초과(${formatDeadlineBudget(timeoutMs, deadline)}) — ` +
      `${turns}턴, 도구 ${toolCalls}회 진행 중이었음`
  );
}

/**
 * 실패 통보를 호출부가 받는 단일 형태로 만든다. 접두어를 한 곳에 묶는 이유: 호출부의 원인
 * 분류(로또의 isLottoUsageLimit·isLottoAuthFailure 등)가 이 메시지에 실린 **원문**을 읽는다 —
 * is_error 결과와 '성공을 가장한 실패'가 서로 다른 모양으로 올라가면 한쪽 분류가 조용히 빠진다.
 */
function agentApiError(text: string): Error {
  return new Error(`Agent API 오류: ${preview(text, 300) || "(본문 없음)"}`);
}

/** Claude 경로의 실패 통보. 한도·로그인 문제면 대체 대상(ClaudeUnavailableError)으로 올린다. 메시지는 같다. */
function claudeApiError(text: string, sdkErrorCode: string | null): Error {
  const error = agentApiError(text);
  const kind = classifySdkErrorCode(sdkErrorCode) ?? classifyClaudeFailureText(text);
  return kind ? new ClaudeUnavailableError(error.message, kind) : error;
}

/** 결과 본문 없이 끝난 실행(스트림 예외·비정상 종료). SDK 오류 종류나 오류 문구가 한도·로그인일 때만 대체 대상으로 바꾼다. */
function asClaudeUnavailable(error: Error, sdkErrorCode: string | null): Error {
  const kind = classifySdkErrorCode(sdkErrorCode) ?? classifyClaudeFailureText(error.message);
  return kind ? new ClaudeUnavailableError(error.message, kind) : error;
}

/** 제공자와 무관하게 마지막 응답에 동일한 실패·JSON 진단 규칙을 적용한다. */
function validateFinalText(finalText: string, label: string): string {
  if (isFailureSignal(finalText)) {
    throw agentApiError(finalText);
  }
  // 호출부는 대부분 JSON 을 기대한다. 중괄호조차 없으면 파싱은 반드시 "JSON 미발견" 으로 실패하는데,
  // 그 메시지만 로그에 남으면 무엇이 왔는지 알 길이 없다(실측: 원인 규명에 실패). 원문을 남긴다.
  if (!finalText.includes("{")) {
    log.warn(`${label}: 응답에 JSON 이 없음 — ${finalText.length}자: ${preview(finalText)}`);
  }
  return finalText;
}
