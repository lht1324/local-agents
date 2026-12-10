import { getServerEnv } from "../env";

// D1 레지스트리(공유 1개). 세션 본문은 SessionRoom DO가 들고 있다.
// 이 DB에는 횡단 조회가 필요한 것만 둔다: 사용자 기기/토큰/구독, 세션 목록/공유/링크,
// 명령/승인, 모델 카탈로그, 세션 위치, 기기별 커서.
export function getD1(): D1Database {
    return getServerEnv().REGISTRY;
}
