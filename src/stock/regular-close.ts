import type { StockPoint } from "../../shared/types.ts";

/**
 * 한국 종목의 **정규장 종가**를 가려낸다(순수 함수, 네트워크 없음).
 *
 * 한국거래소가 2026-09-14 애프터마켓(16:00~20:00)을 연 뒤로 네이버 일별 차트의 closePrice 는
 * 정규장 종가가 아니라 **그날 마지막 체결가**다. 장이 끝난 뒤에도 20:00 까지 움직이고, 다음 날에도
 * 정규장 종가로 돌아오지 않는다(현대차 2026-12-21: 정규장 314,000 / 일별 320,000).
 * 거래소의 공식 종가와 다음 날 기준가는 여전히 정규장 종가라서, 그대로 쓰면 등락률의 분자·분모가 모두 틀린다.
 *
 * 30분봉의 15:30 봉은 종가 단일가(15:30)와 시간외 종가 매매(15:40~16:00, 종가 고정)만 담아
 * **시·고·저·종이 모두 정규장 종가**다. 애프터마켓은 16:00 봉부터라 섞이지 않는다.
 */

/** 거래소 애프터마켓 개설일. 이전 거래일은 일별 종가가 곧 정규장 종가다. */
const AFTER_MARKET_START = "2026-09-14";

/** 마감 직후 15:30 봉이 늦게 올 수 있는 시간(분). 이 안에는 '장중 값'으로 본다. */
export const SETTLE_MINUTES = 10;

/**
 * 지난 날짜의 정규장 종가와 일별 값이 이보다 벌어지면 붙이지 않는다. 액면분할·증자 뒤에는 일별 차트만
 * 수정주가로 바뀌어, 저장해 둔 종가를 얹으면 가짜 급등락이 생긴다.
 */
const MAX_GAP = 0.15;

export interface RawMinuteRow {
  localDateTime?: unknown;
  currentPrice?: unknown;
  openPrice?: unknown;
  highPrice?: unknown;
  lowPrice?: unknown;
}

interface Bar {
  hm: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface DailyClose {
  date: string;
  close: number | null;
  volume: number | null;
}

type SettledClose = DailyClose & { closeBasis: StockPoint["closeBasis"] };

/** 분봉 응답 → 날짜별 봉(시각 오름차순). 숫자가 하나라도 빠진 봉은 버린다. */
export function groupMinuteRows(rows: RawMinuteRow[]): Map<string, Bar[]> {
  const out = new Map<string, Bar[]>();
  for (const r of rows) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{4})/.exec(typeof r.localDateTime === "string" ? r.localDateTime : "");
    const nums = [r.openPrice, r.highPrice, r.lowPrice, r.currentPrice];
    if (!m || !nums.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)) continue;
    const [open, high, low, close] = nums as number[];
    const date = `${m[1]}-${m[2]}-${m[3]}`;
    const list = out.get(date) ?? [];
    list.push({ hm: Number(m[4]), open, high, low, close });
    out.set(date, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.hm - b.hm);
  return out;
}

const isFlat = (b: Bar | undefined): boolean => !!b && b.open === b.high && b.high === b.low && b.low === b.close;

/** 수능일(11월 셋째 목요일)은 10:00~16:30 이다. */
export function isExamDay(date: string): boolean {
  const d = new Date(`${date}T00:00:00Z`);
  const day = d.getUTCDate();
  return d.getUTCMonth() === 10 && d.getUTCDay() === 4 && day >= 15 && day <= 21;
}

/**
 * 그날 정규장의 시작·마감(HHmm). 연기된 수능처럼 날짜로 알 수 없는 날은 봉 모양으로 알아낸다:
 * 10시 전 거래가 없고, 15:30 봉은 가격이 움직였는데 16:30 봉이 한 가격이면 한 시간 늦은 날이다.
 * (새해 첫 거래일도 10시에 열지만 15:30 에 끝나고, 그날은 15:30 봉이 한 가격이라 걸리지 않는다.)
 */
function sessionHours(date: string, bars: Bar[]): { open: number; close: number } {
  const lateOpen = bars.length === 0 || bars[0].hm >= 1000;
  const at = (hm: number) => bars.find((b) => b.hm === hm);
  const shifted =
    lateOpen && (isExamDay(date) || (!!at(1530) && !isFlat(at(1530)) && isFlat(at(1630))));
  return shifted ? { open: 1000, close: 1630 } : { open: 900, close: 1530 };
}

/** 봉에서 정규장 종가를 꺼낸다. 확신할 수 없으면 null. */
function closeFromBars(bars: Bar[], closeHm: number, settled: boolean): number | null {
  const auction = bars.find((b) => b.hm === closeHm);
  // 한 가격이 아니면 우리가 아는 마감 구조가 아니다(시각 변경 등) — 추측하지 않는다.
  if (auction) return isFlat(auction) ? auction.open : null;
  // 종가 단일가 체결이 없으면 거래소 규칙대로 정규장 마지막 체결가가 종가다.
  if (!settled) return null;
  return bars.filter((b) => b.hm < closeHm).at(-1)?.close ?? null;
}

/** 서울 기준 날짜와 시각(HHmm). */
export function kstParts(now: Date): { date: string; hm: number } {
  const iso = new Date(now.getTime() + 9 * 3600_000).toISOString();
  return { date: iso.slice(0, 10), hm: Number(iso.slice(11, 13) + iso.slice(14, 16)) };
}

export function addMinutes(hm: number, n: number): number {
  const t = Math.floor(hm / 100) * 60 + (hm % 100) + n;
  return Math.floor(t / 60) * 100 + (t % 60);
}

/**
 * 일별 값을 정규장 종가로 바꾸고 각 점의 근거(closeBasis)를 붙인다.
 * · 오늘 개장 전: 오늘 점을 버린다(정규장 값이 아직 없다) → 마지막 점 = 직전 거래일 정규장 종가
 * · 오늘 장중: 현재가 그대로("live")
 * · 마감 뒤·지난 날짜: 30분봉 → 저장해 둔 정규장 종가 순으로 찾고, 없으면 일별 값을 "extended" 로 표시한다.
 *
 * @param stored 전에 확인해 저장해 둔 정규장 종가(날짜 → 값). 30분봉은 최근 7거래일치뿐이라 그 앞을 메운다.
 */
export function settleRegularCloses(
  daily: DailyClose[],
  bars: Map<string, Bar[]>,
  stored: ReadonlyMap<string, number>,
  now: Date
): SettledClose[] {
  const kst = kstParts(now);
  const out: SettledClose[] = [];
  for (const d of daily) {
    if (d.date < AFTER_MARKET_START) {
      out.push({ ...d, closeBasis: "regular" });
      continue;
    }
    const dayBars = bars.get(d.date) ?? [];
    const { open, close } = sessionHours(d.date, dayBars);
    const isToday = d.date === kst.date;
    if (isToday && kst.hm < open) continue;
    if (isToday && kst.hm < close) {
      out.push({ ...d, closeBasis: "live" });
      continue;
    }
    const settled = !isToday || kst.hm >= addMinutes(close, SETTLE_MINUTES);
    const regular = closeFromBars(dayBars, close, settled) ?? stored.get(d.date) ?? null;
    const plausible =
      regular != null && (isToday || d.close == null || Math.abs(d.close / regular - 1) <= MAX_GAP);
    if (plausible) out.push({ ...d, close: regular, closeBasis: "regular" });
    // 거래가 전혀 없던 날(거래정지)은 애프터마켓 체결도 없어 일별 값이 곧 종가다.
    else if (d.volume === 0) out.push({ ...d, closeBasis: "regular" });
    else out.push({ ...d, closeBasis: settled ? "extended" : "live" });
  }
  return out;
}
