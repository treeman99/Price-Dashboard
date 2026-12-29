import type { StockPoint, StockPriorClose } from "../../shared/types.ts";
import { lastUsSessionDate, nyseSession } from "./calendar.ts";

/**
 * 미국 시세를 **마감된 거래일까지만** 남긴다.
 *
 * 네이버 일별 차트는 뉴욕장이 열려 있으면 마지막 줄이 오늘이고 closePrice 가 현재가다. 브리핑의 화면·메일·지시문은
 * 모두 마감 값을 전제로 해서, 밤에 갱신하거나 놓친 17:00 회차를 보충하면 장중 값이 '종가'로 적혔다(2026-12-28 확인).
 * 08:00·17:00 에는 뺄 줄이 없어 아무것도 달라지지 않는다.
 *
 * ⚠️ quote.ts 가 아니라 브리핑(stock.ts)에서만 쓴다. 보유 종목 화면과 펄스는 '현재가'라 장중 값이 맞다.
 */
export interface UsClose {
  /** 오늘 줄을 뺀 뒤 마지막 days 개. 한 개 더 받아 와야(days + 1) 20일선이 비지 않는다. */
  settle(points: StockPoint[], days: number): StockPoint[];
  /** 지금까지 뺀 줄이 있으면 화면·메일·지시문에 실을 안내, 없으면 null. */
  prior(): StockPriorClose | null;
}

/** 기준 시각은 회차 시작 때 한 번 정한다 — 조사하는 몇 분 사이 장이 열리거나 닫혀도 한 브리핑 안의 기준일이 갈리지 않는다. */
export async function usClose(now: Date): Promise<UsClose> {
  const last = await lastUsSessionDate(now);
  const { date: session, open } = await nyseSession(now);
  let asOf: string | null = null;
  return {
    settle(points, days) {
      const kept = points.filter((p) => p.date <= last);
      const end = kept.at(-1)?.date;
      if (kept.length < points.length && end && (!asOf || end > asOf)) asOf = end;
      return kept.slice(-days);
    },
    prior: () => (asOf ? { asOf, session, trading: open } : null),
  };
}
