import fs from "node:fs";
import path from "node:path";
import { config } from "../config.ts";
import { log } from "./log.ts";
import type {
  AgentModelFallbackState,
  AgentModelOption,
  AgentModelSettings,
} from "../../shared/types.ts";

/** 사용자 선택 저장 위치 (schedule.json 과 같은 data 디렉터리). */
const STORE_PATH = path.join(path.dirname(config.dbPath), "model.json");

/**
 * 수집/큐레이션 에이전트가 쓸 수 있는 모델 목록.
 *
 * `claude-*`는 Claude Agent SDK, `gpt-*`는 Codex CLI로 라우팅한다.
 * id 는 각 실행기의 모델 옵션에 그대로 전달하므로 풀 모델 ID를 쓴다.
 *
 * ⚠️ 목록 **첫 항목이 기본값**이다(DEFAULT_AGENT_MODEL). 순서를 바꾸면 기본값도 바뀐다.
 *
 * 목록에서 뺀 모델 ID 가 data/model.json 에 남아 있어도 안전하다 — validModel 이 걸러
 * 기본값으로 fail-open 한다.
 *
 * `fallbackModel` 은 **그 모델을 지금 못 쓸 때 그 실행만 대신할 모델**이다. 제공자가 달라야 의미가 있어
 * Opus ↔ GPT 로 서로를 가리킨다. 대체의 대체는 없다(agent-query.ts runOnFallbackModel).
 *
 * ⚠️ Codex 모델은 **CLI 버전이 받쳐 줘야** 돈다. 구버전 CLI 는 모르는 모델에 HTTP 400
 * ("requires a newer version of Codex")을 돌려주고, 그 실패는 한도/로그인 신호가 아니라서
 * 폴백 없이 그대로 수집 실패가 된다. gpt-6.1-sol 은 codex-cli 0.159.1 부터 인식한다
 * (0.158.0 은 400 "not supported when using Codex with a ChatGPT account", 0.159.0·0.159.2 에서 실측). 모델 ID 를 올릴 때는 `codex --version` 도 같이 올려야 한다.
 * gpt-6.2-sol 은 codex-cli 0.172.0 에서 실제 취합으로 확인했다(2026-12-07). 0.177.4 에서도 확인(2026-12-13).
 *
 * ⚠️ Claude 모델도 **번들 CLI 버전이 받쳐 줘야** 돈다. Agent SDK 0.3.261(번들 Claude Code 2.1.261)은
 * claude-opus-5-5 에 HTTP 400 을 돌려준다("does not support this model; version 2.1.280 or newer is
 * required"). 0.3.280 에서 실측 확인했다. 모델을 바꿀 때는 package.json 의 @anthropic-ai/claude-agent-sdk 도 함께 본다.
 * 이 경로는 로컬 Claude 로그인(Max 구독 OAuth)으로 돈다 — .env 의 ANTHROPIC_API_KEY 는 비어 있어 종량
 * 과금이 아니다. 대신 **구독 한도**를 쓴다(통합 보고서의 Opus·편집기와 같은 한도다).
 *
 * 2026-12-13: 사용자 결정("모든 곳에서 모델을 맞춰줘")으로 기본값을 gpt-6.2-sol 로 올렸다. 6.3(Astra)은 쓰지 않는다.
 * 2026-12-20: 사용자 결정("기본을 gpt로 하고 있던걸 opus로 기본 설정하게 해줘")으로 **기본값을 claude-opus-5-5 로** 바꾸고,
 * Opus 를 못 쓸 때 gpt-6.2-sol 로 대신하는 방향을 더했다. GPT 로 되돌리려면 대시보드에서 고르면 된다(코드 배포 없이).
 * 2026-12-22: 사용자 결정("기본 opus 설정도 5.6으로 변경해줘")으로 기본값과 GPT 의 대체 모델을 claude-opus-5-6 으로 올렸다.
 * Agent SDK 0.3.346(번들 2.1.346)에서 응답을 실측했다(공식 문서의 권장은 Claude Code 2.1.354 이상). 5.5 는 되돌리기용으로 남긴다.
 * 통합 보고서의 Claude 는 이 목록과 무관하다(report/models.ts 의 REPORT_MODELS — 같은 날 따로 5.6 으로 올렸다).
 */
export const AGENT_MODEL_OPTIONS: AgentModelOption[] = [
  {
    id: "claude-opus-5-6",
    label: "Opus 5.6",
    description:
      "기본값 — Claude 구독 한도를 쓴다. 한도가 다 됐거나 로그인이 풀린 동안만 Codex 6.2 Sol로 임시 대체",
    fallbackModel: "gpt-6.2-sol",
  },
  {
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    description:
      "이전 세대 Opus — 5.6에 문제가 있을 때 고른다. 한도가 다 됐거나 로그인이 풀린 동안만 Codex 6.2 Sol로 임시 대체",
    fallbackModel: "gpt-6.2-sol",
  },
  {
    id: "gpt-6.2-sol",
    label: "Codex 6.2 Sol",
    description: "ChatGPT 정액제 Codex(통합 보고서의 GPT와 같은 모델) — 못 쓰는 동안만 Opus 5.6으로 임시 대체",
    fallbackModel: "claude-opus-5-6",
  },
  {
    id: "gpt-6.1-sol",
    label: "Codex 6.1 Sol",
    description: "이전 세대 Codex — 6.2에 문제가 있을 때 고른다. 못 쓰는 동안만 Opus 5.6으로 임시 대체",
    fallbackModel: "claude-opus-5-6",
  },
];

/** 기본 모델 = 목록 첫 항목(Opus 5.6). */
export const DEFAULT_AGENT_MODEL = AGENT_MODEL_OPTIONS[0].id;

/** 평상시 모델. 저장된 선택이 없을 때의 값이자 UI 의 '기본' 표식. */
export const PRIMARY_AGENT_MODEL = DEFAULT_AGENT_MODEL;

/**
 * 이 모델을 지금 쓸 수 없을 때 대신 실행할 모델. **목록에 없는 모델은 null** — 대체하지 않는다
 * (로또의 claude-fable-5-1 처럼 고정 모델로 도는 호출부가 조용히 GPT 로 바뀌지 않게).
 */
export function fallbackModelFor(model: string): string | null {
  return AGENT_MODEL_OPTIONS.find((o) => o.id === model)?.fallbackModel ?? null;
}

/**
 * data/model.json 의 스키마.
 *
 * ⚠️ `model` 은 **사용자가 고른 값 하나뿐**이다. 자동 대체는 이 값을 절대 덮어쓰지 않는다 —
 * 예전에는 한도 소진 시 여기를 Opus 로 바꿔 놓고 주간 cron(수요일 21:00)이 되돌렸는데,
 * 그 복귀 시각에 맥이 꺼져 있거나 Codex 가 예정보다 일찍/늦게 살아나면 선택이 실제 상태와
 * 어긋난 채 남았다(2026-08-01: Codex 로그인이 초기화되자 그대로 수집이 죽었다).
 * 지금은 실행할 때마다 고른 모델을 확인해 그 실행만 대체하므로 복귀에 달력이 필요 없다.
 *
 * `fallback.from` 은 늘 `model` 과 같다 — "고른 모델이 지금 막혀 있다"는 기록이기 때문이다.
 * `model` 만 있던 옛 파일도 그대로 읽힌다.
 */
interface ModelState {
  model: string;
  /** 고른 모델을 지금 못 써서 대체 실행 중이면 그 내역. 다시 성공하면 null 로 지운다. */
  fallback: AgentModelFallbackState | null;
}

/** id 가 허용 목록에 있으면 그대로, 아니면 null. */
function validModel(id: unknown): string | null {
  return typeof id === "string" && AGENT_MODEL_OPTIONS.some((o) => o.id === id) ? id : null;
}

/** 저장된 fallback 객체를 검증한다. 형태가 깨졌으면 '전환 중 아님'으로 접는다. */
function validFallback(raw: unknown): AgentModelFallbackState | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Record<string, unknown>;
  if (typeof f.from !== "string" || typeof f.at !== "string") return null;
  return { from: f.from, at: f.at, reason: typeof f.reason === "string" ? f.reason : "" };
}

/** 저장 파일에서 상태 로드. 없거나 깨졌거나 미허용 값이면 기본값(수집이 죽지 않게 fail-open). */
function readState(): ModelState {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(STORE_PATH, "utf8")) as Record<string, unknown>;
      const fallback = validFallback(raw?.fallback);
      let model = validModel(raw?.model) ?? DEFAULT_AGENT_MODEL;
      // 옛 스키마 이관: 2026-08-01 이전의 자동 전환은 `model` 자체를 Opus 로 덮어썼고 주간 cron 이
      // 되돌렸다. 그 cron 이 사라졌으므로 남아 있는 덮어쓰기를 원래 선택(fallback.from)으로 돌려놓는다.
      // ⚠️ 그 시절 파일에는 `lastWeeklyResetAt` 키가 늘 있고(값이 null 이어도) 지금 코드는 쓰지 않는다 — 이 키로만
      // 알아본다. "fallback 이 있고 model 이 대체 모델이면 되돌린다"로 보면, Opus 와 GPT 가 서로의 대체인 지금은
      // 사용자가 직접 고른 모델까지 from 으로 뒤집는다.
      if (fallback && "lastWeeklyResetAt" in raw) model = validModel(fallback.from) ?? model;
      // 고른 모델에 대한 기록이 아니면 낡은 기록이다(실행 도중 사용자가 모델을 바꾼 경우 등). 선택을 그대로 두고 기록만 버린다.
      return { model, fallback: fallback?.from === model ? fallback : null };
    }
  } catch (e) {
    log.warn(`model.json 읽기 실패 → 기본 모델 사용: ${(e as Error).message}`);
  }
  return { model: DEFAULT_AGENT_MODEL, fallback: null };
}

function writeState(state: ModelState): void {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(state, null, 2), "utf8");
}

/**
 * 사용자가 고른 모델 ID. 각 수집/큐레이션 실행 시작 시 호출해 최신 선택을 반영한다
 * (스케줄과 동일하게 파일에서 매번 새로 읽어, 서버 재시작 없이 **다음 수집부터** 적용).
 *
 * ⚠️ 이건 '선택'이지 '이번 실행에 실제로 쓰인 모델'이 아니다. 고른 모델이 막혀 있으면
 * runAgentQueryText 가 그 실행만 fallbackModelFor(선택) 로 돌린다(agent-query.ts).
 */
export function getAgentModel(): string {
  return readState().model;
}

/** GET 응답용: 현재 선택 + 선택지 목록 + 임시 대체 상태. */
export function getModelSettings(): AgentModelSettings {
  const state = readState();
  return {
    model: state.model,
    options: AGENT_MODEL_OPTIONS,
    primary: PRIMARY_AGENT_MODEL,
    fallbackModel: fallbackModelFor(state.model),
    fallback: state.fallback,
  };
}

/**
 * 모델 선택 저장. 허용 목록에 없는 id 면 throw(→ 라우트 400).
 *
 * 수동 선택은 임시 대체 상태를 **해제**한다. 그러지 않으면 사용자가 직접 다른 모델로 바꾼 뒤에도
 * UI 에 "임시 대체" 배지가 남아 현재 상태를 잘못 설명한다.
 */
export function saveAgentModel(id: unknown): AgentModelSettings {
  const model = validModel(id);
  if (!model) {
    const allowed = AGENT_MODEL_OPTIONS.map((o) => o.id).join(", ");
    throw new Error(`허용되지 않은 모델입니다. 가능한 값: ${allowed}`);
  }
  const state = readState();
  writeState({ ...state, model, fallback: null });
  log.info(`수집·큐레이션 에이전트 변경: ${model}`);
  return getModelSettings();
}

/**
 * 고른 모델을 못 쓴다는 사실을 기록한다(한도 소진·로그인 풀림 등).
 *
 * **선택 모델은 건드리지 않는다.** 실제 대체는 실행 시점에 한 번만 일어나고(agent-query),
 * 여기 남는 건 화면에 "지금 왜 다른 모델로 돌고 있는지"를 설명할 근거뿐이다.
 *
 * 실행 도중 사용자가 다른 모델을 골랐으면 기록하지 않는다 — 지금 선택과 무관한 사유가 화면에 남는다.
 *
 * 반환값은 '이번이 첫 기록인지'. 같은 모델에 대한 기록이 이미 있으면 `at`(처음 막힌 시각)을
 * 보존하고 사유만 갱신한다 — 매 실행마다 `at` 을 밀면 언제부터 막혔는지 알 수 없게 된다.
 */
export function recordModelFallback(fromModel: string, reason: string): boolean {
  const state = readState();
  if (state.model !== fromModel) return false;
  const first = !state.fallback;
  writeState({
    ...state,
    fallback: {
      from: fromModel,
      at: state.fallback?.at ?? new Date().toISOString(),
      reason: reason.slice(0, 300),
    },
  });
  if (first) {
    log.warn(
      `${fromModel} 사용 불가 감지 → 수집·큐레이션을 ${fallbackModelFor(fromModel)} 로 임시 대체 ` +
        `(다음 실행에서 ${fromModel} 를 다시 확인). 사유: ${reason.slice(0, 200)}`
    );
  }
  return first;
}

/**
 * 고른 모델(`model`)이 다시 응답했을 때 임시 대체 상태를 해제한다. 다른 모델의 성공으로는 풀지 않는다.
 *
 * 복귀 조건이 "달력상의 어떤 시각"이 아니라 "실제로 한 번 성공했다"인 것이 이 설계의 핵심이다.
 * 한도가 언제 리셋되든, 로그인을 언제 다시 하든, 다음 실행이 성공하는 순간 저절로 풀린다.
 */
export function clearModelFallback(model: string): boolean {
  const state = readState();
  if (state.fallback?.from !== model) return false;
  writeState({ ...state, fallback: null });
  log.info(`${model} 정상 응답 확인 → 임시 대체 상태 해제`);
  return true;
}
