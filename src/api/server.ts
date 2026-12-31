import express from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { config } from "../config.ts";
import { log } from "../util/log.ts";
import { originGuard } from "./origin-guard.ts";
import { api } from "./routes.ts";
import { settingsApi } from "./settings-routes.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const webDist = path.join(repoRoot, "web", "dist");

export function createApp() {
  const app = express();
  app.use(originGuard); // 맨 앞에 둔다 — 뒤에 붙는 것은 모두 이 검사를 거친다.
  app.use(express.json());

  // API
  app.use("/api", api);
  app.use("/api", settingsApi);

  // 정적 프론트 (web 빌드물). 빌드 전이면 안내 메시지.
  if (fs.existsSync(path.join(webDist, "index.html"))) {
    app.use(express.static(webDist));
    // SPA fallback (API 제외)
    app.get(/^\/(?!api\/).*/, (_req, res) => {
      res.sendFile(path.join(webDist, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res
        .status(200)
        .type("html")
        .send(
          `<h2>Daily Price Dashboard</h2><p>프론트가 아직 빌드되지 않았습니다. <code>npm run web:build</code> 후 새로고침하세요.</p><p>API는 <code>/api/health</code> 에서 동작 중입니다.</p>`
        );
    });
  }

  return app;
}

export function startServer() {
  const app = createApp();
  // 로그인이 없으므로 이 맥에서만 듣는다. 주소를 빼면 같은 네트워크의 모든 기기에 열린다.
  return app.listen(config.port, "127.0.0.1", () => {
    log.info(`API/대시보드 서버 시작: http://localhost:${config.port}`);
  });
}
