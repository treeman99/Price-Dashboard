import type { PulseDirection, PulseImpact, PulseSeverity } from "./types.ts";

/**
 * 펄스(시간당 실시간 취합)의 순수 규칙 — 지문·강도·표기.
 * 서버 원장과 알림 포맷터가 같은 함수를 쓴다(shared/holdings.ts 상단 주석과 같은 이유).
 */

/**
 * 강도 순위. **문자열 비교를 쓰면 안 된다** — 사전순으로는 "important" < "info" < "urgent" 라
 * info 가 important 보다 높게 나온다. 중복 억제의 '강도 상승 시 재발송' 규칙이 정확히 이 비교에
 * 걸려 있어서, 여기가 틀리면 참고 등급 알림이 중요 등급을 밀어내고 재발송된다.
 */
const SEVERITY_RANK: Record<PulseSeverity, number> = { info: 0, important: 1, urgent: 2 };

export function severityRank(s: PulseSeverity): number {
  return SEVERITY_RANK[s] ?? 0;
}

export function isAtLeast(s: PulseSeverity, min: PulseSeverity): boolean {
  return severityRank(s) >= severityRank(min);
}

export const SEVERITY_LABEL: Record<PulseSeverity, string> = {
  urgent: "긴급",
  important: "중요",
  info: "참고",
};

export const DIRECTION_LABEL: Record<PulseDirection, string> = {
  positive: "긍정",
  negative: "부정",
  neutral: "중립",
};

/** 문자 본문 머리의 부호 이모지. 브리핑의 verdict 이모지와 같은 어휘를 쓴다. */
export const DIRECTION_EMOJI: Record<PulseDirection, string> = {
  positive: "📈",
  negative: "📉",
  neutral: "➡️",
};

/**
 * 펄스 시각 표기 — 한국 시각 "MM-DD HH:mm". 구간이 며칠에 걸칠 수 있어 날짜를 함께 적는다.
 * 저장된 시각은 UTC ISO 다. 실행 환경의 시간대를 믿지 않고 +9시간으로 계산한다(한국은 서머타임이 없다).
 */
export function pulseTimeLabel(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "시각 미상";
  return new Date(ms + 9 * 3_600_000).toISOString().slice(5, 16).replace("T", " ");
}

/** 브리핑 모델에 넘기는 펄스 한 줄의 머리. 모델이 UTC 로 읽지 않도록 시간대를 밝힌다. */
export function pulseStamp(iso: string): string {
  return `[${pulseTimeLabel(iso)} KST]`;
}

/** 브리핑이 읽은 펄스 구간의 이름. 프롬프트·메일·화면이 같은 말을 쓴다. 시작 시각이 없으면(미국·예전 스냅샷) 24시간 창이다. */
export function pulsePeriodLabel(since?: string | null): string {
  return since ? `직전 브리핑(${pulseTimeLabel(since)}) 이후` : "지난 24시간";
}

/** 뉴스에 실리지 않은 거시·섹터 펄스 칸의 제목과 안내. 메일과 화면이 같은 말을 쓴다. */
export const UNREPORTED_PULSE_TITLE = "뉴스에 없는 거시 펄스";
export function unreportedPulseNote(since?: string | null): string {
  return `${pulsePeriodLabel(since)} 매시간 실시간 취합(펄스)이 잡았지만 이번 뉴스에는 실리지 않은 거시·섹터 소식입니다.`;
}
export function unreportedPulseMore(more: number): string {
  return `이 밖에 뉴스에 없는 거시 펄스가 ${more}건 더 있습니다.`;
}

export const TRIGGER_LABEL: Record<PulseImpact["trigger"], string> = {
  person: "인물 발언",
  company: "종목 직격",
  macro: "거시·섹터",
};

/** 허용 목록 밖이면 가장 보수적인 값으로 접는다(참고/중립). */
export function normalizeSeverity(v: unknown): PulseSeverity {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "urgent" || s === "긴급") return "urgent";
  if (s === "important" || s === "중요") return "important";
  return "info";
}

export function normalizeDirection(v: unknown): PulseDirection {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "positive" || s === "긍정") return "positive";
  if (s === "negative" || s === "부정") return "negative";
  return "neutral";
}

export function normalizeTrigger(v: unknown): PulseImpact["trigger"] {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "person" || s === "인물") return "person";
  if (s === "macro" || s === "거시") return "macro";
  return "company";
}

/**
 * 지문 토큰화. 한글·영문·숫자만 남기고 2글자 미만 토큰은 버린다.
 *
 * 조사·불용어는 **의도적으로 제거하지 않는다.** 한국어 조사 제거는 형태소 분석 없이는
 * 오탐이 크고("관세" vs "관세는"은 여기서 다른 토큰이 된다), 아래 유사도 판정이 정확
 * 일치가 아니라 **비율** 기준이라 토큰 몇 개가 어긋나도 흡수된다. 어설픈 정규화로
 * 서로 다른 사건을 같은 지문으로 뭉치는 쪽이 훨씬 위험하다(진짜 긴급 건이 조용히 삼켜진다).
 */
export function tokenize(text: string): string[] {
  return (text ?? "")
    .toLowerCase()
    .replace(/[^0-9a-z가-힣\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * 이슈 지문. `symbol`(없으면 "macro") + 정규화된 이슈 키로 만든다.
 *
 * 이슈 키는 LLM 이 낸 `issueKey` 를 우선 쓰고, 없으면 headline 으로 대체한다. LLM 키를
 * 우선하는 이유는 **표현이 흔들려도 사건이 같으면 같은 키가 나오길 기대**하기 때문이다
 * (headline 은 실행마다 문장이 바뀐다). 다만 LLM 키도 드리프트하므로 정확 일치만으로는
 * 부족하고, isSimilarIssue 의 토큰 유사도가 2차 방어선이다.
 */
export function fingerprint(symbol: string | null, issueKey: string): string {
  const scope = (symbol ?? "macro").toUpperCase();
  const key = tokenize(issueKey).sort().join("-");
  return `${scope}:${key || "unknown"}`;
}

/**
 * 두 이슈가 같은 사건인지 (지문 정확 일치의 2차 방어선).
 *
 * Jaccard 유사도 0.6 이상이면 같은 사건으로 본다. 임계값 근거: 같은 사건을 두 번 서술하면
 * 핵심 명사(주체·행위·대상)가 공유되어 보통 0.6~0.9 가 나오고, 다른 사건은 공통 토큰이
 * 시장·종목명 정도라 0.3 을 넘기 어렵다. 애매한 구간(0.4~0.6)은 **보내는 쪽**으로 판정한다 —
 * 중복 한 통이 진짜 긴급 건 누락보다 낫다.
 */
export function isSimilarIssue(a: string, b: string, threshold = 0.6): boolean {
  const A = new Set(tokenize(a));
  const B = new Set(tokenize(b));
  if (!A.size || !B.size) return false;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  const union = A.size + B.size - inter;
  return union > 0 && inter / union >= threshold;
}

/**
 * 액션 표현 검열기.
 *
 * 사용자가 인터뷰에서 **'영향도 판정까지만'** 을 선택했다. 프롬프트로도 금지하지만
 * 프롬프트는 확률적 방어라 새는 날이 있고, 새면 그대로 문자로 나간다. 발송 직전에
 * 결정론적으로 한 번 더 막는다.
 *
 * ⚠️ 여기 걸린 항목은 **버리지 않고 문구만 표시**한다. 판정 자체(방향·강도·출처)는 유효한데
 *    서술 한 줄 때문에 재료를 통째로 잃으면 그게 더 큰 손실이다. 호출부가 이 결과를 보고
 *    해당 문장을 잘라내거나 경고 라벨을 붙인다.
 */
const ACTION_PATTERNS: RegExp[] = [
  /매수(하|를|해|가|\s|$)/,
  /매도(하|를|해|가|\s|$)/,
  // 목적격 조사(을/를)만 허용한다. 주격(이/가)까지 넣으면 "지수 내 비중이 축소됐다" 같은
  // **사실 서술**이 매매 지시로 오인돼 멀쩡한 근거 문장이 잘려 나간다.
  /비중[을를]?\s*(확대|축소|조절|조정)/,
  /(사|팔)(라|아라|세요|십시오)/,
  /추천\s*(종목|매매)/,
  /목표\s*주?가\s*(제시|설정|는)/,
  /\b(buy|sell|overweight|underweight)\b/i,
  // 위 목록이 놓치던 권유(2026-12-25).
  /(적극|전량|분할|추격|저가|즉시|신규|추가|일부)\s*매[수도](?![가-힣])|(^|[,:]\s*)매[수도]\s*([,:.!]|$)/,
  /(익절|손절)[을를은이]?\s*(하|해|를|권|추천|고려|시점|구간|타이밍|기회|필요|유효|전략|대응)/,
  /매[수도](할|하기에?|에)\s*(때|만|시점|타이밍|기회|구간|좋|적절|유리|나서|나설)/,
  /매[수도][는은로]?\s*(관점|전략|타이밍|기회|시점|적기|추천|권고|권장|유효|접근)/,
  /(담아|사들여|팔아치워|털어내|갈아타|올라타)(라|야|세요|십시오)|담(으세요|으십시오|을\s*(때|만))/,
  /비중[을를은]?\s*(늘려|늘리|줄여|줄이|높여|높이|낮춰|낮추|채워|실어)(라|야|세요|십시오|자|시|는\s*(게|것|편)|길)/,
  /(매입|처분|보유|진입|차익\s*실현)[을를]?\s*(하라|하세요|하십시오|해라|하시|권한|권합|권장|추천)/,
  /(살|팔)\s*(때(다|이|입|가)|타이밍|기회)/,
];

/** 매매와 상관없는 같은 글자. 언제나 지우고 본다: "사라지다", "회사라서", "프로그램 매매도", "팔라듐", "sell-off". */
const NOT_TRADING =
  /사라(?=[지진질집짐져졌])|(?:회|기|행|인|조|검|증권|운용|제조|고객|통신|항공|경쟁|협력)사라(?=서|고|는|며|면|도|[\s,.]|$)|매매도(?=\s)|팔라듐|\bsell-off\b/gi;

/**
 * 권유로 읽힐 수 있는 신호. 한 문장에 하나라도 있으면 아래 사실 예외를 **쓰지 않는다.**
 * 넓게 잡는다 — 잘못 걸려도 예전처럼 거를 뿐이고, 놓치면 권유가 샌다.
 */
const ADVICE_SIGNAL = new RegExp(
  [
    "[하해아어여려으마말]라(?![가-힣])|[하해아어여려으마말]라(고|는|며)|세요|십시오|시오|시길|바랍|바란다|[두리하가보]자(?![가-힣])|읍시다|합시다",
    "권(한|합|하|해|고|유|장|할)|추천|조언|바람직|좋(다|겠|습|은|을|아)|낫다|나을|유리|유효|유망|적절|현명|매력|맞다|맞습",
    "적기|타이밍|찬스|기회|(매수|매도|진입|지금이|지금)\\s*시점|시점(이다|입니다)|(할|살|팔|볼|담을)\\s*(때|만|구간|자리)|때(다|이다|입니다)|구간",
    "[해아어여]야|필요|고려|검토|전략|관점|접근|대응|동참|편승|진입|노리|노려|노릴|서두르|서둘|늦기|늦지|추격|분할|저가|눌림|지금|당장|이참에",
    "따라\\s*(사|가|매|담)|따라가|담(아|을|자|는|기)|[을할볼살팔]\\s*만|[해아어여]도\\s*(된|되|괜찮|좋)|투자자라면|답이|정답",
  ].join("|")
);

const ACTOR =
  "(?:외국인|외인|외국계|기관|개인|연기금|국민연금|금융투자|투신|사모펀드|프로그램|수출업체|수출기업)(?:\\s*투자자)?";
/** 이름을 밝힌 증권사가 주어일 때만 의견 전달로 본다. "증권가"·"증권주"는 출처가 아니다. */
const BROKER =
  "(?:[가-힣A-Za-z]+증권|제프리스|골드만삭스|모건스탠리|JP\\s?모[건간]|UBS|씨티(?:그룹)?|노무라|맥쿼리|CLSA|번스타인|BofA|뱅크오브아메리카|HSBC|바클레이스|웨드부시|에버코어|미즈호)(?:\\([^)]*\\))?";
const RATING = "(?:매수|매도|비중\\s?확대|비중\\s?축소|buy|sell|overweight|underweight)";

/** 사실을 전하는 표현. 권유 신호가 없는 문장에서만 지우고 본다. 여기 없는 표현은 예전처럼 거른다. */
const FACTS: RegExp[] = [
  // 수급 통계·시장 용어: 순매수·순매도, 공매도, 과매수·과매도, 공개매수
  /(순|공|과|공개)매[수도]/g,
  // 시장 상태를 가리키는 명사: "매도 물량", "매도 우위", "국채 매도 블록 거래"
  /매[수도]\s+(물량|압력|압박|우위|강도|규모|잔고|공세|행렬|상위|사이드카|블록)/g,
  // '매수가/매도가'가 가격이 아니라 주어인 경우: "매도가 집중됐다"
  /매[수도]가\s*(이어[지졌진]|집중[되돼됐된]|몰[렸리린]|늘었|늘어났|줄었|줄어들|멈추|멈췄|둔화|쏟아|유입)/g,
  // 투자 주체의 매매: "외국인 매도 지속", "기관의 코스피 매수가", "수출기업의 연말 달러 매도"
  new RegExp(
    `${ACTOR}(들)?(의)?\\s*((코스피|코스닥|국내|한국|주식|반도체|대형주|현물|선물|달러|연말|연속|동반|대량|추가)\\s*){0,3}매[수도]`,
    "g"
  ),
  // "기관이 2,000억원을 매수하며"
  new RegExp(`${ACTOR}(들)?[이은는]\\s[^.,:;]{0,25}매[수도](하며|하고|하면서|해\\s)`, "g"),
  // 증권사 의견 전달: "제프리스는 매수 의견을 유지했다", "○○증권이 투자의견 매수를 제시했다"
  new RegExp(
    `${BROKER}(?:[은는이가도]|,)\\s[^.]{0,40}?(?:${RATING}['"’”]?\\s*(?:투자)?(?:의견|등급)|투자의견[은을]?\\s*['"‘“]?${RATING})['"’”]?(?:\\([A-Za-z ]+\\))?` +
      `(?:[을를도]|으로|로)?\\s*(?:유지|제시|부여|재확인|상향|하향)`,
    "gi"
  ),
  // 증권사 목표주가 전달과, 사용자가 직접 입력한 목표가 언급
  new RegExp(`(${BROKER}(의|이|가)\\s([^.,]{0,20}\\s)?|증권사(들의)?\\s*평균\\s*)목표\\s*주?가(는|\\s*제시)`, "g"),
  /(사용자가\s*설정|입력)(한|된|해\s*둔|해\s*놓은)\s*목표가는/g,
  // 제품 구성 변화: "HBM4 비중 확대로 매출이"
  /(HBM[0-9A-Z]*|D램|낸드|칩|제품|고부가|서버용?|수출)\s*비중\s*(확대|축소)(로|에\s*따른|에\s*따라)\s/g,
];

const SENTENCE_BREAK = /(?<=[.!?。])\s+|\n+/;

export function splitSentences(text: string): string[] {
  return (text ?? "").split(SENTENCE_BREAK);
}

/** 권유 표현 찾기. 문장마다 따로 본다 — 앞 문장의 사실 서술이 뒤 문장의 권유를 가려서는 안 된다. */
export function findActionPhrases(text: string): string[] {
  const hits = new Set<string>();
  for (const sentence of splitSentences(text)) {
    let s = sentence.replace(NOT_TRADING, "○");
    if (!ADVICE_SIGNAL.test(s)) for (const fact of FACTS) s = s.replace(fact, "○");
    for (const re of ACTION_PATTERNS) {
      const m = re.exec(s);
      if (m) hits.add(m[0].trim());
    }
  }
  return [...hits];
}

export function hasActionPhrase(text: string): boolean {
  return findActionPhrases(text).length > 0;
}
