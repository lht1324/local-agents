// 워커 바인딩(Secret/Var)을 한 곳에서 읽는다.
// Workers에서는 process.env가 채워지지 않으므로 요청마다 c.env를 bindEnv로 넘긴다.
// 라이브러리(lib/*)는 process.env를 직접 읽지 않고 requireEnv를 쓴다.

export interface AppEnv {
    DATABASE_URL: string;
    NEON_AUTH_BASE_URL: string;
    NEON_AUTH_COOKIE_SECRET: string;
    DEVICE_PACKET_KEY?: string;
    DODO_PAYMENTS_API_KEY?: string;
    DODO_PAYMENTS_ENVIRONMENT?: string;
    DODO_PAYMENTS_WEBHOOK_KEY?: string;
    NEON_API_KEY?: string;
    NEON_PROJECT_ID?: string;
    NEON_BRANCH_ID?: string;
    INTERNAL_FIRE_AND_FORGET_API_SECRET?: string;
    ASSETS: Fetcher;
    /** 알림 버스. 사용자당 Durable Object 하나가 열린 WebSocket을 들고 있다. */
    ROOMS: DurableObjectNamespace;
    /** D1 레지스트리. 기기/구독/세션 목록/공유/링크/명령 등 횡단 데이터. */
    REGISTRY: D1Database;
    /** 세션별 SQLite DO. 세션 본문/상태/버전을 들고 있다. */
    SESSION_ROOM: DurableObjectNamespace;
    /** 세션 본문 암호화 마스터 키(64 hex). Worker secret으로만 둔다. */
    SESSION_DATA_KEY: string;
    /** Private Session E2EE 기능 플래그. "true" 또는 "1"일 때만 새 경로를 연다. */
    E2EE_ENABLED?: string;
}

let bound: AppEnv | null = null;

export function bindEnv(env: AppEnv): void {
    bound = env;
}

export function getServerEnv(): AppEnv {
    if (!bound) {
        throw new Error("env is not bound (bindEnv must run in a middleware first)");
    }
    return bound;
}

export function requireEnv<K extends keyof AppEnv>(key: K): string {
    const value = getServerEnv()[key];
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`${String(key)} is not set`);
    }
    return value;
}

export function optionalEnv<K extends keyof AppEnv>(key: K): string {
    const value = getServerEnv()[key];
    return typeof value === "string" ? value : "";
}

export function isE2eeEnabled(): boolean {
    const value = getServerEnv().E2EE_ENABLED;
    return value === "true" || value === "1";
}
