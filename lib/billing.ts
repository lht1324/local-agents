import { d1First, d1Run } from "./d1/client";

// 과금 게이트. 단일 플랜 + 30일 no-card 트라이얼 (PLAN-BILLING.md).
// - 구독 active: 통과.
// - trial_ends_at 없으면(첫 활동): 지금 + 30일로 초기화하고 통과.
// - 트라이얼 만료 후 유료 없음: 403.
//
// 저장소는 D1 레지스트리다. 시각은 epoch milliseconds.

export const TRIAL_DAYS = 30;

export type GateResult = { allowed: true } | { allowed: false; reason: "trial_ended" };

interface SubscriptionRow {
    status: string | null;
    trial_ends_at: number | null;
    cancel_at_period_end: number;
    current_period_end: number | null;
}

async function readSubscription(userId: string): Promise<SubscriptionRow | null> {
    return d1First<SubscriptionRow>(
        `SELECT status, trial_ends_at, cancel_at_period_end, current_period_end
         FROM subscriptions WHERE user_id = ?`,
        userId,
    );
}

export async function checkBillingGate(userId: string): Promise<GateResult> {
    const row = await readSubscription(userId);
    const now = Date.now();

    if (row?.status === "active") {
        // 해지 예약이 있고 기간이 이미 지났는데도 active로 남아 있으면 웹훅이 유실된 것이다.
        // 갱신되지 않는 구독을 계속 열어두지 않는다.
        const stale =
            row.cancel_at_period_end === 1 &&
            row.current_period_end !== null &&
            row.current_period_end < now;
        if (!stale) {
            return { allowed: true };
        }
    }
    if (!row || row.trial_ends_at === null) {
        // 첫 API 활동. 트라이얼 시계를 시작한다. heartbeat 제외 모든 엔드포인트가 여기로 온다.
        const trialEndsAt = now + TRIAL_DAYS * 24 * 60 * 60 * 1000;
        await d1Run(
            `INSERT INTO subscriptions (user_id, trial_ends_at, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
                trial_ends_at = excluded.trial_ends_at,
                updated_at = excluded.updated_at`,
            userId,
            trialEndsAt,
            now,
        );
        return { allowed: true };
    }
    if (row.trial_ends_at > now) {
        return { allowed: true };
    }
    return { allowed: false, reason: "trial_ended" };
}

// 헤더에 실어 보낼 남은 일수 (웹 배너·데몬 상태 표시용). 양수 = 트라이얼 중.
export async function trialDaysLeft(userId: string): Promise<number | null> {
    const row = await readSubscription(userId);
    if (row?.status === "active") {
        return null; // 유료. 카운트다운 불필요.
    }
    if (!row || row.trial_ends_at === null) {
        return TRIAL_DAYS;
    }
    return Math.max(0, Math.ceil((row.trial_ends_at - Date.now()) / (24 * 60 * 60 * 1000)));
}
