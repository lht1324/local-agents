import { getServerEnv } from "../env";

// D1 레지스트리(공유 1개). 세션 본문은 SessionRoom DO가 들고 있다.
// 이 DB에는 횡단 조회가 필요한 것만 둔다: 사용자 기기/토큰/구독, 세션 목록/공유/링크,
// 명령/승인, 모델 카탈로그, 세션 위치, 기기별 커서.
//
// D1은 bound parameter 100개/쿼리 제한이 있다. IN (...) 목록은 반드시 청크로 나눈다.

export function getD1(): D1Database {
    return getServerEnv().REGISTRY;
}

export async function d1All<T>(query: string, ...params: unknown[]): Promise<T[]> {
    const result = await getD1()
        .prepare(query)
        .bind(...params)
        .all<T>();
    return result.results ?? [];
}

export async function d1First<T>(query: string, ...params: unknown[]): Promise<T | null> {
    return (
        (await getD1()
            .prepare(query)
            .bind(...params)
            .first<T>()) ?? null
    );
}

export async function d1Run(query: string, ...params: unknown[]): Promise<void> {
    await getD1()
        .prepare(query)
        .bind(...params)
        .run();
}
