import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  sendIMessage,
  IMessageError,
  READY_WAIT_MS,
  __setMessagesHostForTest,
  type MessagesHost,
} from "./imessage.ts";

// 실제 발송(osascript)은 하지 않는다. 입력 검증과, 모의 '메시지 앱 호스트'로 시간 초과·복구 흐름만 검증한다.

test("sendIMessage: 수신자 미지정이면 IMessageError", async () => {
  await assert.rejects(() => sendIMessage("본문", ""), IMessageError);
  await assert.rejects(() => sendIMessage("본문", "   "), IMessageError);
});

test("sendIMessage: 본문이 비면 IMessageError", async () => {
  await assert.rejects(() => sendIMessage("", "+821012345678"), IMessageError);
  await assert.rejects(() => sendIMessage("   ", "+821012345678"), IMessageError);
});

test("sendIMessage: macOS 가 아니면 IMessageError (darwin 외)", async (t) => {
  if (process.platform === "darwin") {
    t.skip("darwin 에서는 플랫폼 가드가 통과하므로 이 검증은 건너뜀");
    return;
  }
  await assert.rejects(() => sendIMessage("본문", "+821012345678"), IMessageError);
});

// ── 모의 메시지 앱 호스트 ────────────────────────────────────────────────────────────────

/** execFile 이 timeout 으로 osascript 를 죽였을 때의 오류 모양(stderr 비어 있음). */
function timeoutError(script: string, args: string[]): Error {
  return Object.assign(new Error(`Command failed: osascript -e ${script} ${args.join(" ")}\n`), {
    killed: true,
    signal: "SIGTERM",
    code: null,
    stderr: "",
  });
}

/** osascript 가 AppleScript 오류로 끝났을 때의 오류 모양. */
function scriptError(stderr: string, args: string[]): Error {
  return Object.assign(new Error(`Command failed: osascript -e … ${args.join(" ")}\n${stderr}`), {
    killed: false,
    signal: null,
    code: 1,
    stderr,
  });
}

/** ok: 성공(응답 확인이면 "true,connected"), timeout: 시간 초과, stderr: AppleScript 오류, out: 응답 확인 출력. */
type Step = "ok" | "timeout" | { stderr: string } | { out: string };

interface FakeHost extends MessagesHost {
  calls: { kind: "send" | "probe"; timeoutMs: number; args: string[]; script: string }[];
  signals: { pid: number; sig: string }[];
  slept: number[];
  /** 가상 시계(ms) — sleep·시간 초과만큼 흐른다. */
  clock: number;
}

/**
 * sends: 발송 시도마다의 결과, probes: 응답 확인마다의 결과(다 쓰면 "ok"), pids: 실행 중인 메시지 앱,
 * dieOn: 그 신호를 받으면 프로세스가 끝난다(기본 SIGTERM).
 */
function fakeHost(opts: { sends: Step[]; probes?: Step[]; pids?: number[]; dieOn?: "SIGTERM" | "SIGKILL" }): FakeHost {
  const sends = [...opts.sends];
  const probes = [...(opts.probes ?? [])];
  const living = new Set(opts.pids ?? []);
  const dieOn = opts.dieOn ?? "SIGTERM";
  const h: FakeHost = {
    calls: [],
    signals: [],
    slept: [],
    clock: 0,
    async osascript(script, args, timeoutMs) {
      const isProbe = args.length === 0;
      h.calls.push({ kind: isProbe ? "probe" : "send", timeoutMs, args, script });
      const step = (isProbe ? probes : sends).shift() ?? "ok";
      h.clock += 100;
      if (step === "ok") return isProbe ? "true,connected\n" : "";
      if (step === "timeout") {
        h.clock += timeoutMs;
        throw timeoutError(script, args);
      }
      if ("out" in step) return `${step.out}\n`;
      throw scriptError(step.stderr, args);
    },
    async messagesPids() {
      return [...living];
    },
    signal(pid, sig) {
      if (!living.has(pid)) return false;
      h.signals.push({ pid, sig });
      if (sig === dieOn || sig === "SIGKILL") living.delete(pid);
      return true;
    },
    alive(pid) {
      return living.has(pid);
    },
    async sleep(ms) {
      h.slept.push(ms);
      h.clock += ms;
    },
    now() {
      return h.clock;
    },
  };
  return h;
}

const TO = "+821012345678";
const BODY = "🗞️ IT 보고서 12. 3. 09:00 — 뉴스 45·영상 22\n• 요약 한 줄\nhttp://localhost:7777/#report";

afterEach(() => __setMessagesHostForTest(null));

test("정상: osascript 한 번(20초 제한)으로 끝나고 재시도·응답 확인을 하지 않는다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["ok"] });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  assert.deepEqual(
    h.calls.map((c) => [c.kind, c.timeoutMs]),
    [["send", 20_000]]
  );
  assert.deepEqual(h.calls[0].args, [TO, BODY], "수신자·본문은 보간 없이 argv 로 넘긴다");
  assert.equal(h.signals.length, 0);
});

test(
  "12/3 재현: 메시지 앱이 멈춰 20초 시간 초과 → 응답 확인도 초과 → 메시지 앱만 종료 후 1회 재발송 성공",
  { skip: process.platform !== "darwin" },
  async () => {
    const h = fakeHost({ sends: ["timeout", "ok"], probes: ["timeout"], pids: [84699] });
    __setMessagesHostForTest(h);
    await sendIMessage(BODY, TO);
    assert.deepEqual(
      h.calls.map((c) => [c.kind, c.timeoutMs]),
      [
        ["send", 20_000],
        ["probe", 10_000],
        ["probe", 10_000],
        ["send", 60_000],
      ],
      "재시작한 앱이 준비됐는지 확인한 뒤 재발송한다"
    );
    assert.deepEqual(h.signals, [{ pid: 84699, sig: "SIGTERM" }], "SIGTERM 으로 끝나면 SIGKILL 은 보내지 않는다");
  }
);

test("SIGTERM 에도 안 끝나는 멈춘 앱은 SIGKILL 로 정리한 뒤 재발송한다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["timeout", "ok"], probes: ["timeout"], pids: [500], dieOn: "SIGKILL" });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  assert.deepEqual(h.signals, [
    { pid: 500, sig: "SIGTERM" },
    { pid: 500, sig: "SIGKILL" },
  ]);
  assert.equal(h.calls.at(-1)?.kind, "send");
});

test("응답 확인이 되면(앱은 살아 있음) 메시지 앱을 종료하지 않고 재발송만 한다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["timeout", "ok"], probes: [{ out: "true,connected" }], pids: [42] });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  assert.equal(h.signals.length, 0);
  assert.deepEqual(
    h.calls.map((c) => c.kind),
    ["send", "probe", "send"]
  );
});

test(
  "재발송도 실패하면 IMessageError — 원인(시간 초과·재시작)을 적고, 명령·본문·수신자는 오류 문구에 싣지 않는다",
  { skip: process.platform !== "darwin" },
  async () => {
    const h = fakeHost({ sends: ["timeout", "timeout"], probes: ["timeout"], pids: [7] });
    __setMessagesHostForTest(h);
    const err = await sendIMessage(BODY, TO).then(
      () => assert.fail("실패해야 한다"),
      (e: unknown) => e as IMessageError
    );
    assert.ok(err instanceof IMessageError);
    assert.match(err.message, /응답하지 않/);
    assert.match(err.message, /다시 시작/);
    assert.equal(err.kind, "timeout");
    assert.equal(err.retryable, true, "시간 초과는 몇 분 뒤 다시 보내 볼 만하다");
    assert.doesNotMatch(err.message, /osascript -e|tell application|on run/, "스크립트 원문을 싣지 않는다");
    assert.doesNotMatch(err.message, /IT 보고서|요약 한 줄/, "문자 본문을 싣지 않는다");
    assert.doesNotMatch(err.message, /821012345678/, "수신자 번호를 싣지 않는다");
    assert.equal(h.calls.filter((c) => c.kind === "send").length, 2, "재발송은 한 번만");
  }
);

test("자동화 권한 없음(-1743)은 재시도·앱 종료 없이 바로 권한 안내로 실패한다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({
    sends: [{ stderr: "execution error: Not authorized to send Apple events to Messages. (-1743)" }],
    pids: [1],
  });
  __setMessagesHostForTest(h);
  const err = await sendIMessage(BODY, TO).then(
    () => assert.fail("실패해야 한다"),
    (e: unknown) => e as IMessageError
  );
  assert.equal(err.kind, "permission");
  assert.equal(err.retryable, false, "권한 문제는 다시 보내도 소용없다");
  assert.match(err.message, /-1743/);
  assert.match(err.message, /자동화/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.signals.length, 0);
});

test("그 밖의 AppleScript 오류는 stderr 마지막 줄만 싣고 재시도하지 않는다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({
    sends: [{ stderr: "157:203: execution error: 메시지에 오류 발생: participant id \"x\"을(를) 가져올 수 없습니다. (-1728)\n" }],
  });
  __setMessagesHostForTest(h);
  const err = await sendIMessage(BODY, TO).then(
    () => assert.fail("실패해야 한다"),
    (e: unknown) => e as IMessageError
  );
  assert.equal(err.kind, "script");
  assert.equal(err.retryable, false);
  assert.match(err.message, /-1728/);
  assert.equal(h.calls.length, 1);
});

test("앱이 막 종료돼 연결이 끊긴 오류(-609)는 앱 종료 없이 한 번 더 보낸다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: [{ stderr: "execution error: 메시지에 오류 발생: Connection is invalid. (-609)" }, "ok"], pids: [3] });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  assert.deepEqual(
    h.calls.map((c) => c.kind),
    ["send", "send"]
  );
  assert.equal(h.signals.length, 0);
});

test("동시에 두 건을 보내도 순서대로 하나씩 osascript 를 부른다(복구가 겹치지 않게)", { skip: process.platform !== "darwin" }, async () => {
  let active = 0;
  let maxActive = 0;
  const h = fakeHost({ sends: ["ok", "ok"] });
  const base = h.osascript.bind(h);
  h.osascript = async (s, a, t) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 5));
    try {
      return await base(s, a, t);
    } finally {
      active--;
    }
  };
  __setMessagesHostForTest(h);
  await Promise.all([sendIMessage("첫째", TO), sendIMessage("둘째", TO)]);
  assert.equal(maxActive, 1);
  assert.deepEqual(
    h.calls.map((c) => c.args[1]),
    ["첫째", "둘째"]
  );
});

// ── 2026-12-08 재실패 재현·회귀 ─────────────────────────────────────────────────────────────

test("응답 확인문은 앱이 직접 답해야 하는 질의다 — AppleScript 가 스스로 답하는 name·running·frontmost 를 쓰지 않는다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["timeout", "ok"], probes: ["timeout"], pids: [1] });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  const probeScript = h.calls.find((c) => c.kind === "probe")?.script ?? "";
  assert.match(probeScript, /account whose service type = iMessage/);
  assert.match(probeScript, /connection status/);
  assert.match(probeScript, /enabled of/);
  assert.doesNotMatch(probeScript, /\bget name\b|\bto get (name|running|frontmost|id)\b/, "얼린 앱에도 0.06초 만에 답하는 속성은 멈춤을 못 잡는다(12/8)");
});

test(
  "12/8 재현: 멈춘 앱이 응답 확인에도 답하지 않으면(예전 get name 은 늘 '응답함') 앱을 재시작하고, 준비되면 재발송한다",
  { skip: process.platform !== "darwin" },
  async () => {
    // 12/8 09:12 — 1차 20초 초과. 예전에는 확인이 0.1초 만에 '응답함'이라 재시작 없이 60초 재발송 → 실패.
    const h = fakeHost({
      sends: ["timeout", "ok"],
      probes: ["timeout", { stderr: "execution error: Messages got an error: Application isn't running. (-600)" }, { out: "true,connecting" }, { out: "true,connected" }],
      pids: [69957],
    });
    __setMessagesHostForTest(h);
    await sendIMessage(BODY, TO);
    assert.deepEqual(h.signals, [{ pid: 69957, sig: "SIGTERM" }]);
    assert.deepEqual(
      h.calls.map((c) => c.kind),
      ["send", "probe", "probe", "probe", "probe", "send"],
      "다시 띄운 앱이 뜨는 중(-600)·연결 중이면 기다렸다가 connected 가 된 뒤 보낸다"
    );
    assert.equal(h.calls.at(-1)?.timeoutMs, 60_000);
    assert.ok(h.slept.includes(3_000), "준비 확인은 3초 간격");
  }
);

test("재시작한 앱이 45초 안에 connected 가 되지 않아도 마감 뒤 그대로 한 번 보내 본다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({
    sends: ["timeout", "ok"],
    probes: ["timeout", ...Array.from({ length: 50 }, () => ({ out: "true,connecting" }) as Step)],
    pids: [5],
  });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  const readyProbes = h.calls.filter((c) => c.kind === "probe").length - 1;
  assert.ok(readyProbes >= 2 && readyProbes <= Math.ceil(READY_WAIT_MS / 3_000) + 1, `준비 확인 ${readyProbes}회 — 마감에서 멈춘다`);
  assert.equal(h.calls.at(-1)?.kind, "send");
});

test("restart: always(자동 재시도) — 응답 확인에 답해도 시간 초과면 앱을 재시작하고 준비되면 재발송한다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["timeout", "ok"], probes: [{ out: "true,connected" }], pids: [77] });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO, { restart: "always" });
  assert.deepEqual(h.signals, [{ pid: 77, sig: "SIGTERM" }]);
  assert.deepEqual(
    h.calls.map((c) => c.kind),
    ["send", "probe", "probe", "send"]
  );
});

test("기본(unresponsive)에서는 응답 확인에 답하면 앱을 재시작하지 않는다 — 계정이 아직 연결 중이면 준비될 때까지만 기다린다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["timeout", "ok"], probes: [{ out: "true,connecting" }, { out: "true,connected" }], pids: [8] });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  assert.equal(h.signals.length, 0);
  assert.deepEqual(
    h.calls.map((c) => c.kind),
    ["send", "probe", "probe", "send"]
  );
});

test("응답 확인이 자동화 권한 없음(-1743)이면 앱을 건드리지 않고 권한 안내로 끝낸다(재시도 대상 아님)", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({
    sends: ["timeout"],
    probes: [{ stderr: "execution error: Not authorized to send Apple events to Messages. (-1743)" }],
    pids: [9],
  });
  __setMessagesHostForTest(h);
  const err = await sendIMessage(BODY, TO).then(
    () => assert.fail("실패해야 한다"),
    (e: unknown) => e as IMessageError
  );
  assert.equal(err.kind, "permission");
  assert.equal(err.retryable, false);
  assert.equal(h.signals.length, 0);
  assert.equal(h.calls.filter((c) => c.kind === "send").length, 1);
});

test("재시작 뒤 재발송까지 실패하면 retryable 오류로 끝난다 — 사유에 재시작 사실을 싣는다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["timeout", "timeout"], probes: ["timeout", "ok"], pids: [10] });
  __setMessagesHostForTest(h);
  const err = await sendIMessage(BODY, TO).then(
    () => assert.fail("실패해야 한다"),
    (e: unknown) => e as IMessageError
  );
  assert.equal(err.retryable, true);
  assert.match(err.message, /다시 시작한 뒤 재발송했지만 실패/);
});

test("응답 확인문이 뜻밖의 AppleScript 오류로 끝나면(앱은 답함) 준비 대기 없이 바로 재발송한다 — 확인문 문제로 발송을 막지 않는다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({
    sends: ["timeout", "ok"],
    probes: [{ stderr: "execution error: Can’t make «constant ****conn» into type text. (-1700)" }],
    pids: [11],
  });
  __setMessagesHostForTest(h);
  await sendIMessage(BODY, TO);
  assert.equal(h.signals.length, 0, "기본 기준에서는 앱을 건드리지 않는다");
  assert.deepEqual(
    h.calls.map((c) => c.kind),
    ["send", "probe", "send"]
  );
  assert.deepEqual(h.slept, []);
});

test("재시작한 앱이 계속 답하지 않으면(다시 멈춤) 45초 마감에서 준비 대기를 끝내고 한 번 보내 본다", { skip: process.platform !== "darwin" }, async () => {
  const h = fakeHost({ sends: ["timeout", "timeout"], probes: Array.from({ length: 20 }, () => "timeout" as Step), pids: [12] });
  __setMessagesHostForTest(h);
  await assert.rejects(() => sendIMessage(BODY, TO), (e: unknown) => e instanceof IMessageError && e.retryable);
  const probes = h.calls.filter((c) => c.kind === "probe").length;
  assert.ok(probes <= 5, `응답 확인 ${probes}회 — 10초씩 걸려도 45초 마감 안에서 멈춘다`);
});
