/**
 * bundle.mjs 의 명령줄 옵션 해석. 파일 시스템을 건드리지 않는다.
 *
 * 왜 따로 두나: 예전에는 `--help` 나 오타를 무시하고 곧바로 운영 수집기를 덮어썼다(2026-12-20 실수).
 * 무엇을 할지 여기서 먼저 정하고, bundle.mjs 는 결과가 'build' 일 때만 쓰기를 시작한다.
 */
import path from "node:path";

/** `--out` 을 주지 않았을 때 쓰는 운영 수집기 폴더. */
export function defaultOutDir(home) {
  return path.join(home, ".orca", "bots", "it-news", "daily-news", "collector");
}

export function helpText(home) {
  return `통합 보고서 수집기를 한 파일로 묶어 저장소 밖 폴더에 배포한다.

사용법:
  node tools/daily-report/bundle.mjs [--out <폴더>]
  npm run daily:report:bundle [-- --out <폴더>]

옵션:
  --out <폴더>   결과를 쓸 폴더. 없으면 만든다.
  -h, --help     이 설명만 보여 주고 끝낸다(아무것도 쓰지 않는다).

쓰는 것:
  <폴더>/daily-report.mjs, <폴더>/BUILD.json 을 덮어쓰고 <폴더>/node_modules 를 지운 뒤 다시 만든다.

기본 폴더(운영 수집기):
  ${defaultOutDir(home)}
  ⚠️ --out 없이 실행하면 묻지 않고 바로 이 폴더를 덮어쓴다. 시험할 때는 반드시 --out 을 준다.

예시:
  npm run daily:report:bundle                            운영 배포
  npm run daily:report:bundle -- --out /tmp/collector    시험용 번들
  node tools/daily-report/bundle.mjs --out /tmp/collector

  ⚠️ npm 으로 옵션을 줄 때는 앞에 -- 를 넣는다. 빼면 npm 이 옵션을 가져가 이 도구에 전달되지 않는다.
     --out 과 --dry-run 은 알아채고 멈추지만, 다른 옵션은 알 수 없어 운영 배포로 이어진다.`;
}

/**
 * @param {string[]} args process.argv.slice(2)
 * @param {{ home: string, cwd: string, npmEnv?: Record<string, string | undefined> }} env npmEnv 는 process.env
 * @returns {{ kind: "help" } | { kind: "error", message: string } | { kind: "build", out: string }}
 */
export function parseBundleArgs(args, { home, cwd, npmEnv = {} }) {
  // 도움말은 다른 인자가 틀렸더라도 이긴다 — 설명을 보려던 사람이 배포하게 되는 일은 없어야 한다.
  if (args.includes("--help") || args.includes("-h")) return { kind: "help" };

  // `npm run daily:report:bundle --out=x` 처럼 -- 를 빼면 npm 이 옵션을 가져가 args 가 비고 운영 배포가 된다.
  // npm 이 남기는 환경 변수로 시험하려던 것이 분명한 두 가지만 막는다(나머지는 .npmrc 설정과 구분할 수 없다).
  for (const [key, option] of [["npm_config_out", "--out"], ["npm_config_dry_run", "--dry-run"]]) {
    if (npmEnv[key]) {
      return { kind: "error", message: `npm 이 ${option} 을 가져가 이 도구에 전달되지 않았습니다. 옵션 앞에 -- 를 넣습니다.` };
    }
  }

  let out = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--out") {
      if (out !== null) return { kind: "error", message: "--out 을 두 번 이상 줬습니다." };
      const value = args[++i];
      // 빈 값은 현재 폴더로 풀리고, '-' 로 시작하는 값은 대개 폴더를 빠뜨린 것이다.
      if (!value?.trim() || value.startsWith("-")) {
        return { kind: "error", message: "--out 뒤에 폴더가 없습니다(- 로 시작하는 폴더는 ./ 를 붙입니다)." };
      }
      out = value;
    } else if (arg.startsWith("-")) {
      const hint = arg.startsWith("--out=") ? " '--out <폴더>' 처럼 띄어 씁니다." : "";
      return { kind: "error", message: `모르는 옵션입니다: ${arg}.${hint}` };
    } else {
      return { kind: "error", message: `필요 없는 인자입니다: ${JSON.stringify(arg)}. 폴더는 --out 으로 줍니다.` };
    }
  }
  return { kind: "build", out: out === null ? defaultOutDir(home) : path.resolve(cwd, out) };
}
