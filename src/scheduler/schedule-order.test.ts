// 같은 시각에 예정된 국내증시·미국증시·통합 보고서가 늘 그 순서로 큐에 들어가는지 확인한다.
//
// 진짜 registerCrons·safeX·LLM 큐를 쓰되 **모델은 돌리지 않는다**: 첫 테스트 전에 끝나지 않는 작업으로
// 슬롯을 잡아 두고, 뒤에 줄 선 작업의 "LLM 큐 대기 시작" 로그 순서만 본다. cron 은 콜백만 모으는
// 가짜로 바꿔, 타이머가 울리는 순서를 테스트가 정한다. DB_PATH 는 임시 폴더다.

import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import cron from "node-cron";
import type { JobSchedule } from "../../shared/types.ts";

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-order-test-"));
process.env.DB_PATH = path.join(TMP_DIR, "price.db");
process.env.STOCK_KR_COLLECT_TIMES = "08:00,17:00";
process.env.STOCK_US_COLLECT_TIMES = "08:00,17:00";
process.env.REPORT_COLLECT_TIMES = "09:00,17:00";
const FILE = path.join(TMP_DIR, "schedule.json");

interface FakeTask {
  expr: string;
  name: string;
  stopped: boolean;
  fire: (at: Date | string) => void;
}
let registered: FakeTask[] = [];
mock.method(cron, "schedule", (expr: string, fn: (at: Date | string) => void, opts: { name: string }) => {
  const task: FakeTask = { expr, name: opts.name, stopped: false, fire: fn };
  registered.push(task);
  return { stop: () => (task.stopped = true), start: () => {} };
});

const lines: string[] = [];
for (const m of ["log", "warn", "error"] as const) {
  mock.method(console, m, (...a: unknown[]) => void lines.push(a.map(String).join(" ")));
}

const { __setCaffeinateSpawnerForTest } = await import("../util/power.ts");
__setCaffeinateSpawnerForTest(() => ({ once: () => {}, unref: () => {}, kill: () => {} }) as never);
const { __testing, rescheduleAll } = await import("./scheduler.ts");
const { saveSchedule, getSchedule } = await import("./schedule-store.ts");
const { scheduleInOrder, withLlmSlot } = __testing;

after(() => fs.rmSync(TMP_DIR, { recursive: true, force: true }));
beforeEach(() => {
  registered = [];
  lines.length = 0;
});

const daily = (...times: string[]): JobSchedule => ({ enabled: true, repeat: { kind: "daily" }, times });
/** 2026-12-29(화)의 그 시각. */
const at = (h: number, m = 0) => new Date(2026, 11, 29, h, m, 0);
const live = () => registered.filter((t) => !t.stopped);
const expr = (hhmm: string) => `${Number(hhmm.slice(3))} ${Number(hhmm.slice(0, 2))} * * *`;

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

/** 이름표만 남기는 세 잡. */
const three = (got: string[], over: Partial<Record<"kr" | "us" | "rp", JobSchedule>> = {}) => [
  { job: over.kr ?? daily("08:00", "17:00"), label: "국내", run: (t: string) => void got.push(`국내 ${t}`) },
  { job: over.us ?? daily("08:00", "17:00"), label: "미국", run: (t: string) => void got.push(`미국 ${t}`) },
  { job: over.rp ?? daily("09:00", "17:00"), label: "보고서", run: (t: string) => void got.push(`보고서 ${t}`) },
];

/** 등록된 것 중 그 시각에 맞는 타이머를 준 순서대로 울린다. */
const fireAt = (hhmm: string, order: FakeTask[] = live()) => {
  for (const t of order) if (t.expr === expr(hhmm)) t.fire(at(Number(hhmm.slice(0, 2)), Number(hhmm.slice(3))));
};

test("타이머가 어느 순서로 울려도 17:00 은 국내 → 미국 → 보고서, 08:00 은 국내 → 미국", () => {
  const got: string[] = [];
  scheduleInOrder("t", three(got));
  assert.equal(registered.length, 3, "시각마다 타이머 하나(08:00·09:00·17:00)");
  for (const order of permutations(registered)) {
    got.length = 0;
    fireAt("17:00", order);
    assert.deepEqual(got, ["국내 17:00", "미국 17:00", "보고서 17:00"]);
    got.length = 0;
    fireAt("08:00", order);
    assert.deepEqual(got, ["국내 08:00", "미국 08:00"]);
    got.length = 0;
    fireAt("09:00", order);
    assert.deepEqual(got, ["보고서 09:00"]);
  }
});

test("앞 작업이 던져도 뒤 작업은 그대로 시작한다", () => {
  const got: string[] = [];
  const jobs = three(got);
  jobs[0].run = () => {
    throw new Error("의도된 실패");
  };
  scheduleInOrder("t", jobs);
  fireAt("17:00");
  assert.deepEqual(got, ["미국 17:00", "보고서 17:00"]);
  assert.ok(lines.some((l) => /정시 국내 시작 오류 \(17:00\): 의도된 실패/.test(l)));
});

test("꺼진 잡과 실행일이 아닌 잡만 빠지고 나머지 순서는 같다", () => {
  const got: string[] = [];
  scheduleInOrder(
    "t",
    three(got, {
      kr: { ...daily("17:00"), enabled: false },
      // 화요일에는 쉬는 주간 일정
      us: { enabled: true, repeat: { kind: "weekly", days: [1], intervalWeeks: 1 }, times: ["17:00"] },
    })
  );
  fireAt("17:00");
  assert.deepEqual(got, ["보고서 17:00"]);
  assert.ok(lines.some((l) => /국내 꺼짐/.test(l)));
});

test("시각이 서로 다르면 각자 제시각에 돈다", () => {
  const got: string[] = [];
  scheduleInOrder("t", three(got, { kr: daily("17:10"), us: daily("17:05"), rp: daily("17:00") }));
  assert.deepEqual(registered.map((t) => t.expr).sort(), ["0 17 * * *", "10 17 * * *", "5 17 * * *"]);
  fireAt("17:00");
  assert.deepEqual(got, ["보고서 17:00"], "앞 일을 기다리지 않는다");
  fireAt("17:05");
  fireAt("17:10");
  assert.deepEqual(got, ["보고서 17:00", "미국 17:05", "국내 17:10"]);
});

// ── 진짜 등록 경로 + 진짜 큐 ────────────────────────────────────────────

const queued = () =>
  lines.flatMap((l) => /LLM 큐 대기 시작 \[(.+?\])\]/.exec(l)?.[1] ?? /LLM 큐 대기 시작 \[(직접 .)\]/.exec(l)?.[1] ?? []);

test("진짜 등록: 시각을 바꿔 다시 등록해도 순서가 지켜지고, 나머지 일정은 각자 타이머를 쓴다", () => {
  rescheduleAll();
  const names = live().map((t) => `${t.name}|${t.expr}`);
  assert.deepEqual(
    names.filter((n) => n.startsWith("dp-briefing")),
    ["dp-briefing-0|0 8 * * *", "dp-briefing-1|0 17 * * *", "dp-briefing-2|0 9 * * *"]
  );
  const s = getSchedule();
  assert.equal(live().filter((t) => t.name.startsWith("dp-stock-pulse-")).length, s.stockPulse.times.length);
  for (const n of ["dp-events-0", "dp-lotto-cycle-0", "dp-skills-cycle-0", "dp-retention"]) {
    assert.equal(live().filter((t) => t.name === n).length, 1, n);
  }

  // 서머타임에 맞춰 미국만 옮겼다가(16:00) 되돌리는 경우: 옛 타이머는 멈추고 새 구성만 남는다.
  const before = live();
  saveSchedule({ stockUs: daily("07:00", "16:00") });
  rescheduleAll();
  assert.ok(before.every((t) => t.stopped));
  assert.deepEqual(
    live().filter((t) => t.name.startsWith("dp-briefing")).map((t) => t.expr).sort(),
    ["0 16 * * *", "0 17 * * *", "0 7 * * *", "0 8 * * *", "0 9 * * *"]
  );
  saveSchedule({ stockUs: daily("08:00", "17:00") });
  rescheduleAll();
  assert.deepEqual(live().map((t) => `${t.name}|${t.expr}`), names);
  assert.equal(fs.existsSync(FILE), true);
});

test("진짜 큐: 세 정시 작업이 국내 → 미국 → 보고서로 줄 서고, 직접 누른 갱신은 누른 자리를 지킨다", async () => {
  // 끝나지 않는 작업이 슬롯을 쥐므로 뒤 작업은 시작하지 못한다(모델이 돌지 않는다).
  void withLlmSlot("막음", () => new Promise<void>(() => {}));
  await new Promise((r) => setImmediate(r));
  rescheduleAll();
  lines.length = 0;

  void withLlmSlot("직접 1", async () => {});
  for (const t of live()) {
    if (t.name.startsWith("dp-briefing") && t.expr === "0 17 * * *") t.fire(at(17));
  }
  void withLlmSlot("직접 2", async () => {});

  assert.deepEqual(queued(), [
    "직접 1",
    "증시(kr)[schedule 17:00]",
    "증시(us)[schedule 17:00]",
    "통합 보고서[schedule]",
    "직접 2",
  ]);
  const caps = lines.filter((l) => /대기 시작 \[(증시|통합)/.test(l));
  assert.ok(caps.every((l) => /대기 상한 45분/.test(l)), "정시 대기 상한 45분 그대로");

  // 같은 잡이 이미 줄 서 있으면 또 넣지 않는다(두 번 실행 방지).
  lines.length = 0;
  for (const t of live()) if (t.name.startsWith("dp-briefing") && t.expr === "0 17 * * *") t.fire(at(17));
  assert.deepEqual(queued(), []);
  assert.equal(lines.filter((l) => /→ schedule 건너뜀/.test(l)).length, 3);
});
