import { fileURLToPath, URL } from "node:url";
import { defineConfig, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cloudflare } from "@cloudflare/vite-plugin";

// Dev에서는 로컬 Worker(workerd)를 띄우지 않는다.
// Vite는 UI(HMR)만 서빙하고, /api 요청은 배포된 Dev Worker로 프록시한다.
// 빌드할 때만 Cloudflare 플러그인으로 Worker 번들을 만든다.
const DEV_WORKER_URL = (process.env.DEV_WORKER_URL ?? "https://dev.localagents.link").replace(/\/$/, "");
const LOCAL_UI_ORIGIN = "http://localhost:3004";
// 빌드 대상 워커 설정. dev는 기본값, prod는 WRANGLER_CONFIG=./wrangler.jsonc로 넘긴다.
const WRANGLER_CONFIG = process.env.WRANGLER_CONFIG ?? "./wrangler.dev.jsonc";

function remoteApiProxy(): ProxyOptions {
    return {
        target: DEV_WORKER_URL,
        changeOrigin: true,
        secure: true,
        // Dev Worker가 dev.localagents.link용으로 심은 쿠키를 localhost에 저장되게 한다.
        cookieDomainRewrite: { "*": "" },
        configure: (proxy) => {
            proxy.on("proxyRes", (proxyRes) => {
                // OAuth 콜백이 배포 도메인으로 redirect하면 로컬 UI로 되돌린다.
                const location = proxyRes.headers.location;
                if (typeof location === "string" && location.startsWith(DEV_WORKER_URL)) {
                    proxyRes.headers.location = location.replace(DEV_WORKER_URL, LOCAL_UI_ORIGIN);
                }
            });
        },
    };
}

export default defineConfig(({ command }) => ({
    // 기존 클라 dev 포트 유지 (데몬 baseUrl·문서와 맞춤)
    // strictPort: 3004가 사용 중이면 다른 포트로 도망가지 않고 즉시 실패한다.
    server: {
        port: 3004,
        strictPort: true,
        allowedHosts: ["dev.localagents.link", ".localagents.link"],
        // dev(vite serve)에서만 프록시. 빌드 결과에는 영향이 없다.
        proxy: command === "serve" ? { "/api": remoteApiProxy() } : undefined,
    },
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    plugins: [
        react(),
        tailwindcss(),
        // 빌드할 때만 Worker 번들을 만든다.
        ...(command === "build"
            ? [cloudflare({ configPath: WRANGLER_CONFIG, viteEnvironment: { name: "worker" } })]
            : []),
    ],
    ...(command === "build" ? { environments: { worker: { build: { sourcemap: true } } } } : {}),
}));
