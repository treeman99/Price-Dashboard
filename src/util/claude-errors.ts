/**
 * **지금 Claude 를 쓸 수 없다**는 뜻의 오류(구독 한도 소진·로그인 풀림). codex-query 의 CodexUnavailableError 와 짝이다.
 *
 * 2026-12-20 부터 공용 기본 모델이 Opus 5.5 라, 호출부(agent-query)가 '그냥 실패'와 구분해 그 실행만 GPT 로 살리려면
 * 메시지 문자열이 아니라 타입으로 갈려야 한다.
 *
 * 여기에 드는 것은 **한도와 로그인뿐**이다(사용자 결정 2026-12-20). 시간 초과·서버 과부하(529)·5xx·턴 소진·응답 해석
 * 실패는 일반 Error 로 남아 그대로 실패한다 — 그것까지 대체로 넘기면 Claude 경로의 문제가 GPT 실행에 묻힌다.
 *
 * 메시지는 예전과 같은 `Agent API 오류: <원문>` 이다. 로또(isLottoUsageLimit·isLottoAuthFailure)와 보고서
 * (classifyFailure)가 이 원문을 읽어 분류하므로 모양을 바꾸지 않는다.
 */
export type ClaudeUnavailableKind = "limit" | "auth";

export class ClaudeUnavailableError extends Error {
  readonly kind: ClaudeUnavailableKind;
  constructor(message: string, kind: ClaudeUnavailableKind) {
    super(message);
    this.name = "ClaudeUnavailableError";
    this.kind = kind;
  }
}

/** 잡은 예외가 'Claude 를 지금 못 쓴다'(한도 소진·로그인 풀림)인지. */
export function isClaudeUnavailableError(e: unknown): e is ClaudeUnavailableError {
  return e instanceof ClaudeUnavailableError;
}

/**
 * 한도 문구. 앞의 셋은 운영 로그 실측(`You've hit your limit · resets 9am (Asia/Seoul)`, `You've hit your session limit · …`),
 * 나머지는 번들 CLI(2.1.346)에 들어 있는 문구다. 429 는 Codex 쪽 분류와 같은 기준으로 한도로 본다.
 */
const LIMIT_SIGNALS = new RegExp(
  [
    "hit your (?:[\\w'’-]+ ){0,3}limit",
    "usage limit reached",
    "spend limit reached",
    "out of (?:extra usage|usage credits)",
    "requires usage credits",
    "credit balance (?:is )?too low",
    "rate_limit_error",
    "api error:\\s*429\\b",
  ].join("|"),
  "i"
);

/**
 * 로그인 문구. `Invalid API key · Please run /login`, `API Error: 401 … authentication_error … Please run /login`,
 * `Failed to authenticate: OAuth session expired …` 는 운영 로그 실측이고, 나머지는 번들 CLI(2.1.346)의 문구다.
 */
const AUTH_SIGNALS = new RegExp(
  [
    "not logged in",
    "failed to authenticate",
    "please run \\/login",
    "invalid api key",
    "authentication_error",
    "oauth (?:session|token|access token) (?:has )?(?:been )?(?:expired|revoked)",
    "login (?:has )?expired",
    "login reached its time limit",
  ].join("|"),
  "i"
);

/** **실패한 실행의 원문**이 한도·로그인 문제인지. 아니면 null. 정상 결과 본문에는 쓰지 않는다(한도를 다룬 기사 요약이 걸린다). */
export function classifyClaudeFailureText(text: string): ClaudeUnavailableKind | null {
  // 로그인을 먼저 본다. `this login reached its time limit` 처럼 limit 이 섞인 로그인 문구가 있다.
  if (AUTH_SIGNALS.test(text)) return "auth";
  if (LIMIT_SIGNALS.test(text)) return "limit";
  return null;
}

/**
 * SDK 가 오류 응답 메시지에 붙이는 종류(SDKAssistantMessageError). 문구는 CLI 판본마다 바뀌므로 이 값이 있으면 먼저 쓴다.
 * 계정이 막혀 사람이 다시 로그인·확인해야 풀리는 것들은 로그인 문제로 묶는다. overloaded·server_error 등은 null 이다.
 */
export function classifySdkErrorCode(code: unknown): ClaudeUnavailableKind | null {
  switch (code) {
    case "rate_limit":
    case "billing_error":
      return "limit";
    case "authentication_failed":
    case "oauth_org_not_allowed":
    case "account_on_hold":
    case "verification_required":
      return "auth";
    default:
      return null;
  }
}
