import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultOutDir, parseBundleArgs } from "./options.mjs";

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), "bundle.mjs");
const env = { home: "/home/me", cwd: "/work" };

// 도구가 잘못돼 기본 폴더에 쓰더라도 운영이 아니라 이 임시 홈에 쓰게 한다.
let root, home, collector, work;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-options-"));
  home = path.join(root, "home");
  work = path.join(root, "work");
  collector = defaultOutDir(home);
  fs.mkdirSync(path.join(collector, "node_modules"), { recursive: true });
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(collector, "daily-report.mjs"), "운영 번들");
  fs.writeFileSync(path.join(collector, "BUILD.json"), "{}");
  fs.writeFileSync(path.join(collector, "node_modules", "keep.txt"), "keep");
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const run = (...args) => {
  const childEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete childEnv.npm_config_out;
  delete childEnv.npm_config_dry_run;
  // 임시 홈이 실제로 먹는지 먼저 확인한다. 아니면 도구를 부르지 않는다.
  const seen = spawnSync(process.execPath, ["-p", "os.homedir()"], { env: childEnv, encoding: "utf8" }).stdout.trim();
  assert.equal(seen, home);
  return spawnSync(process.execPath, [tool, ...args], { cwd: work, env: childEnv, encoding: "utf8" });
};

/** 임시 폴더 전체의 경로·종류·수정 시각·내용. */
const snapshot = () =>
  fs
    .readdirSync(root, { recursive: true })
    .sort()
    .map((rel) => {
      const p = path.join(root, rel);
      const st = fs.statSync(p);
      return [rel, st.mtimeMs, st.ino, st.isFile() ? fs.readFileSync(p, "utf8") : null];
    });

for (const args of [
  ["--help"],
  ["-h"],
  ["--out", "new", "--help"],
  ["--help", "--out", "new"],
  ["--out", "--help"],
  ["--ouput", "new", "-h"],
]) {
  test(`도움말만 보여 주고 아무것도 쓰지 않는다: ${args.join(" ")}`, () => {
    const prev = snapshot();
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, /--out <폴더>/);
    assert.match(r.stdout, /-h, --help/);
    assert.ok(r.stdout.includes(collector), "기본 폴더를 보여 준다");
    assert.deepEqual(snapshot(), prev);
  });
}

for (const [args, message] of [
  [["--dry-run"], /모르는 옵션입니다: --dry-run/],
  [["-x"], /모르는 옵션입니다: -x/],
  [["--ouput", "new"], /모르는 옵션입니다: --ouput/],
  [["--out=new"], /모르는 옵션입니다: --out=new.*띄어 씁니다/],
  [["--out", "new", "--force"], /모르는 옵션입니다: --force/],
  [["new"], /필요 없는 인자입니다: "new"/],
  [["--out", "new", "extra"], /필요 없는 인자입니다: "extra"/],
  [["--out"], /--out 뒤에 폴더가 없습니다/],
  [["--out", ""], /--out 뒤에 폴더가 없습니다/],
  [["--out", "--force"], /--out 뒤에 폴더가 없습니다/],
  [["--out", "a", "--out", "b"], /두 번 이상/],
]) {
  test(`멈추고 아무것도 쓰지 않는다: ${JSON.stringify(args)}`, () => {
    const prev = snapshot();
    const r = run(...args);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, message);
    assert.match(r.stderr, /--help/);
    assert.deepEqual(snapshot(), prev);
  });
}

test("옵션이 없으면 기본 폴더는 운영 수집기다(경로만 확인, 실행하지 않음)", () => {
  assert.deepEqual(parseBundleArgs([], env), {
    kind: "build",
    out: "/home/me/.orca/bots/it-news/daily-news/collector",
  });
});

test("npm 이 가져간 --out·--dry-run 은 운영 배포로 이어지지 않고 멈춘다", () => {
  for (const npmEnv of [{ npm_config_out: "/tmp/x" }, { npm_config_out: "true" }, { npm_config_dry_run: "true" }]) {
    const r = parseBundleArgs([], { ...env, npmEnv });
    assert.equal(r.kind, "error");
    assert.match(r.message, /옵션 앞에 -- 를/);
  }
  // 보통의 npm run 이 넣는 값은 막지 않는다.
  assert.equal(parseBundleArgs([], { ...env, npmEnv: { npm_config_user_agent: "npm/11" } }).kind, "build");
});

test("--out 은 현재 폴더 기준으로 풀린다", () => {
  assert.deepEqual(parseBundleArgs(["--out", "a/b"], env), { kind: "build", out: "/work/a/b" });
  assert.deepEqual(parseBundleArgs(["--out", "/x/y"], env), { kind: "build", out: "/x/y" });
});

test("정상 --out 은 그 폴더에만 번들을 만든다", () => {
  const prev = snapshot();
  const r = run("--out", "built");
  assert.equal(r.status, 0, r.stderr);
  // macOS 의 /var → /private/var 처럼 cwd 가 실제 경로로 풀릴 수 있다.
  const out = path.join(fs.realpathSync(work), "built");
  assert.equal(JSON.parse(r.stdout).out, out);
  assert.deepEqual(fs.readdirSync(out).sort(), ["BUILD.json", "daily-report.mjs", "node_modules"]);
  assert.ok(fs.existsSync(path.join(out, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json")));
  fs.rmSync(out, { recursive: true });
  const unrelated = (s) => s.filter(([rel]) => rel !== "work"); // work 는 built 를 만들었다 지워 수정 시각만 바뀐다
  assert.deepEqual(unrelated(snapshot()), unrelated(prev));
});
