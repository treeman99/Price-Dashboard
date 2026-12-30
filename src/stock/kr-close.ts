import type { StockPoint, StockPriorClose } from "../../shared/types.ts";
import { isMarketClosed } from "./calendar.ts";
import { SETTLE_MINUTES, addMinutes, isExamDay, kstParts } from "./regular-close.ts";
import type { KrHours } from "./curate.ts";
import type { UsClose } from "./us-close.ts";

/**
 * 국내 시세를 **정규장 종가가 나온 거래일까지만** 남긴다(us-close.ts 의 국내판).
 *
 * 네이버 일별 차트는 장중이면 마지막 줄이 오늘이고 closePrice 가 현재가다. 장중에 갱신하거나 놓친 08:00 회차를
 * 보충하면 그 값이 화면과 메일에 '종가'로 적혔다. 08:00·17:00 에는 뺄 줄이 없어 아무것도 달라지지 않는다.
 *
 * ⚠️ 국내 브리핑(stock.ts)에서만 쓴다. 보유 종목 화면과 펄스는 '현재가'라 장중 값이 맞다.
 */
export interface KrClose extends UsClose {
  /** 마감 직후(SETTLE_MINUTES 분)에만 뜻이 있다: 등록 종목의 오늘 종가가 모두 확인됐으면 오늘 값을 쓰기로 정한다. settle 보다 먼저 부른다. */
  confirm(histories: StockPoint[][]): void;
  /** 이 날 정규장의 시작·마감(HHmm). 지시문의 거래 시간도 이 값을 쓴다. */
  hours: KrHours;
}

/** 새해 첫 거래일은 10:00 에 열고 15:30 에 끝난다(거래소 공시). */
async function isFirstSessionOfYear(date: string): Promise<boolean> {
  if (!date.slice(5).startsWith("01-")) return false;
  for (let day = Number(date.slice(8)) - 1; day > 0; day--) {
    if (!(await isMarketClosed("kr", `${date.slice(0, 8)}${String(day).padStart(2, "0")}`)).closed) return false;
  }
  return true;
}

/** 기준은 회차 시작 때 한 번 정한다 — 조사하는 몇 분 사이 장이 열리거나 닫혀도 한 브리핑 안의 기준일이 갈리지 않는다. */
export async function krClose(now: Date): Promise<KrClose> {
  const { date: session, hm } = kstParts(now);
  const closed = (await isMarketClosed("kr", session)).closed;
  const exam = isExamDay(session);
  const openHm = exam || (await isFirstSessionOfYear(session)) ? 1000 : 900;
  const closeHm = exam ? 1630 : 1530;

  const before = !closed && hm < openHm;
  const inSession = !closed && !before && hm < closeHm;
  const settling = !closed && hm >= closeHm && hm < addMinutes(closeHm, SETTLE_MINUTES);

  /** 오늘 값을 써도 되는가. */
  let useToday = !before && !inSession && !settling;
  let asOf: string | null = null;
  let sawToday = false;

  return {
    hours: { open: openHm, close: closeHm },
    confirm(histories) {
      if (!settling) return;
      const today = histories.flatMap((points) => points.filter((p) => p.date === session));
      useToday = today.length > 0 && today.every((p) => p.closeBasis === "regular");
    },
    settle(points, days) {
      if (useToday) {
        // 마감 직후 회차에서 뒤늦게 조회한 종목만 종가가 확인되지 않았으면, 확인 못 한 값임을 밝힌다.
        return points
          .map((p) => (settling && p.date === session && p.closeBasis === "live" ? { ...p, closeBasis: "extended" as const } : p))
          .slice(-days);
      }
      const kept = points.filter((p) => p.date < session);
      if (kept.length < points.length) sawToday = true;
      const end = kept.at(-1)?.date;
      if (end && (!asOf || end > asOf)) asOf = end;
      return kept.slice(-days);
    },
    // 개장 전에 시작한 회차는 08:00 과 같은 '개장 전' 브리핑이라 안내가 없다. '거래 중'은 오늘 값을 실제로 받았을 때만
    // 쓴다 — 달력이 모르는 임시 휴장이나 늦춰진 개장에는 시각만으로 거래 중이라고 할 수 없다.
    prior: (): StockPriorClose | null =>
      asOf && (inSession || settling) && !useToday ? { asOf, session, trading: inSession && sawToday } : null,
  };
}
