# context.md - local-agents

2026-12-09 03:21

## 프로젝트
- 폴더: `local-agents` 하나. 구 `cli-agents-dev`는 2026-11-04 삭제
- 저장소: `lht1324/local-agents` (GitHub)
- 서비스명 `localagents`, 도메인 `localagents.link`, dev 터널 `dev.localagents.link`
- 스택: **Vite 8 + React Router 8(library) + Hono on Cloudflare Workers**, TypeScript, Tailwind 4
- 버전: 웹 `1.0.0` · 데몬 소스 `1.0.14` · npm 배포본 `1.0.6` (npm 일시 밴, publish 중단)
- 레포는 분리하지 않는다. `daemon/` 하위 publishable 패키지.

## 사업 아이템 / 용어
- **본체 = PC↔PC 세션 이어받기**. 웹 인박스는 보조(폰에서 보기·지시·승인)
- 현재 OpenCode만 지원
- **session** = 대화(컨텍스트 사용량 구간). 사용자 노출 단위
- **tab** = 내부/DB 레거시 이름(`cloud_messages.tab_id` 등). 화면은 session으로 통일
- 전송은 **Neon raw sync**로 확정. R2/push/pull은 legacy(제거 예정)

## 현재 아키텍처
```
로컬 데몬(CLI) ── raw rows ──> Worker(Hono) ──> Neon
      │                          │
      └── WS <── Durable Object(NotificationRoom: 알림 버스 + 버전 게이트)
웹(Vite/React) ── /api/web/* ──> Worker ──> Neon(raw)
```
- raw 테이블: `session_message`, `session_part`, `session_state`, `session_share`, `session_link`, `device_cursor`
- 웹 세션 상세: **raw에서 최신 화면행 최대 200개** + 상단 `⋯`. 5초 폴링은 버전 게이트로 변경 없으면 행을 읽지 않음
- 웹 목록/헤더는 아직 legacy(`sessions_meta`, `handoffs`)

## 동기화 (2026-12 확정)
- `share`/`link`는 **기기당 1회**. link는 항상 폴더 선택 메뉴
  - 항목: 프로젝트 폴더 선택 / 먼저 clone 후 다시 link / global로 link / 건너뛰기
- project id는 OpenCode 규칙으로 **로컬에서 계산** (`.git/opencode` > `sha1("git-remote:host/path")` > 첫 커밋 > global). 없으면 project 행 생성
- 업로드: 완료된 assistant + 60초 stale 예외. newest-wins upsert, `device_id`는 첫 작성자 유지
- 다운로드: DO 버전 게이트. 버전 실패/60초 경과 시 강제 확인 (커서 폴백 교착 방지)
- 성능: 메시지 JSON을 SQL에서 압축(user displayText만), reasoning part 제외, 파트 100개 청크. `\u0000` 이스케이프는 캐스팅 전 치환
- **알림은 턴 종료(`idle`)에서만**. 자기 기기 행은 알림에서 제외. 데이터는 항상 조용히 동기화
- 재시작 질문: 앱 실행 중 + 앱 시작 2분 초과일 때만. 자동 닫힘 없음, 기본 Later, 앱 재시작/종료 감지 시 닫힘, 2분 쿨다운
- 알림: Linux는 `gdbus` 지속 1개(Close+Notify, id 파일 저장), macOS는 Notification Center(쿨다운 없음)

## 확인된 OpenCode 로컬 DB 사실
- `session_message.type`: `user`, `assistant`, `idle`, `system`, `synthetic`, `compaction`, `model-switched`, `location-switched`
- **`idle.outcome`**: `succeeded` 1,445 / `interrupted` 69 / `failed` 13 → 중단·실패도 `idle`로 종료 기록
- 전체 1,525턴 중 idle 없는 턴 3개(진행 중 1 + 과거 이상 2). 턴 종료 마커로 `idle` 사용 가능
- assistant 본문: 약 2026-11-25 이전은 `data.content[]` inline, 이후는 `session_part`
- user 본문: `data.metadata.displayText`
- compaction `data.summary`는 마크다운 요약

## dev 환경
- 단일 dev 서버 **3004** (`npm run dev`). Vite가 워커까지 같은 포트에서 실행. `strictPort`, `allowedHosts`
- **`wrangler.dev.jsonc`의 R2 `remote: true` 제거** (2026-12-09). remote는 remote preview session을 만들고 토큰 만료 시 Wrangler 인증 탭을 반복해서 연다
- dev/prod 구분은 실행 경로(`daemon/src/device.ts:baseUrl()`)
  - 저장소 직접 실행 → dev / npm·서비스 설치본 → prod / `LOCALAGENTS_BASE_URL`로 덮어쓰기
- 로그인 상태 파일 분리: prod `device.json`, dev `device.dev.localagents.link.json`
- **Linux `service install`은 재시작하지 않는다** (`enable --now`). 반드시 `systemctl --user restart localagents-dev`
- macOS 설치 중 launchd bootstrap 실패 시 고아 프로세스가 남는다. `launchctl bootstrap gui/$UID ~/Library/LaunchAgents/...plist`로 복구
- 데몬 SIGTERM 종료 지연은 `shutdownPrompts()`로 감시 타이머 정리하며 해결

## DB (Neon)
- production `br-red-morning-azc2kkl8` / development `br-solitary-tree-azkgbwbu`, 프로젝트 `patient-water-01729139`
- **dev 마이그레이션 26/26** (`0023`~`0026` raw sync 포함)
- **prod 20/26** — 0022 인덱스와 0023~0026 raw sync가 아직 없다
- `drizzle.config.ts`는 `DATABASE_URL`로 브랜치 덮어쓰기 가능
- dev 구독 데이터는 2026-11-04 초기화

## 화면
- `/` 랜딩, `/legal/*`, `/sessions`(목록), 세션 상세(대화+도구+승인+통계+Agent/Model/Variant+Subagents+Move), `/devices`, `/profile`, `/billing/locked`, `/auth/sign-in`
- 세션 상세 스레드는 raw 200행 + `⋯` + 버전 게이트 폴링
- ⚠️ 프리렌더 버그: `<head>` 메타만 바꾸고 body는 빈 `<div id="root">`를 복사한다 (prod `/`, `/legal/*` h1 0개)

## 다음 작업

### 우선순위
- [ ] **웹 목록/헤더를 raw 기준으로** (`sessions_meta`/`handoffs` 의존 제거). 세션 상세 첫 로드의 이중 스레드 조회도 정리
- [ ] **R2/push/pull 제거** + `session_state.directory` 컬럼 삭제 (legacy 정리 단계에서 함께)
- [ ] **prod 마이그레이션 0022~0026** 적용, prod 워커 배포
- [ ] Linux `service install`이 자동 재시작하도록
- [ ] `kdialog` 폴백 기본 버튼을 Later로 (zenity는 `--default-cancel` 적용됨)
- [ ] WS 반쯤 죽음 감지 (ping/pong 타임아웃 후 강제 재연결)
- [ ] Neon 일시 오류(`Network connection lost`) 재시도/503 처리

### 출시 전 필수
- [ ] live $9 실결제 1건 → `status=active`·`dodo_subscription_id` 확인 → 환불
- [ ] prod 로그인 상태에서 `/`·`/sessions`·`/profile` 렌더 확인
- [ ] prod Dodo 웹훅 URL 확인 (`https://localagents.link/api/webhook/dodo`)
- [ ] Dodo 브랜드에 법률 3 URL 등록, `support@` 수신 확인
- [ ] 프리렌더가 body까지 생성하도록 수정 (SEO)
- [ ] npm 밴 해제 후 `localagents@1.0.14` publish

### 다음 릴리스 (1.1.0, compaction 경계)
- `sessions_meta`에 `keep_message_id`, `keep_at` 추가, 데몬이 compaction keepID 전송
- 경계 이전 행 거부/조회 제한, 웹에 "압축됨 — 요약 보기" 블록, Cron으로 배치 삭제

### 출시 후
- [ ] Workers Builds 자동 배포 (master=production / develop=preview)
- [ ] `NEON_API_KEY` 프로젝트 스코프 교체
- [ ] API `tabId` → `sessionId` 개명 (DB 컬럼 포함 여부 결정)
- [ ] 명령 브로드캐스트 v2, heartbeat에 OpenCode 실행 여부
- [ ] Windows 서비스 등록(작업 스케줄러)
- [ ] 상세 모델 카탈로그 280KB 축소, 랜딩 실물 스크린샷·모바일 정합
- [ ] MoR: Fungies KYC 대기

## 이번 세션 커밋 (2026-12)
- `e0bc6ce` link가 항상 폴더를 확정하고 선택기 취소를 취소로 처리
- `2d0c34e` link가 고른 폴더의 OpenCode 프로젝트로 정확히 붙임
- `4bef05b` link 폴더 선택을 단일 선택 메뉴로, 폴더 없을 때 처리
- `68c2d9f` link 메뉴에서 현재 폴더 유지 제거
- `aa040c8` link에서 다른 PC 경로 제거
- `e684199` 웹 세션 상세가 raw 테이블을 읽게 함 (200행, ⋯, 버전 게이트)
- `9035af0` `\u0000` 이스케이프로 500 나던 문제
- `a2c4313` 상세 진입 시 스크롤 맨 아래
- `19896c7` 자기 업로드에 알림이 뜨지 않게
- `db64ea5` dev R2 remote 제거 (Wrangler 인증 탭)
- `a3a9534` 알림을 턴 종료(idle) 기준으로 한 번만
- `7e7f9e8` 부팅 직후 DISPLAY 없어 질문이 안 뜨던 문제
- `f48912c` 게이트 TTL 60초 + WS 전달 진단 로그
- `556374c` 질문창 자동 닫힘 제거 + 앱 상태 감시
- `e26b5cf` 질문창 감시 타이머가 데몬 종료를 막지 않게
- `0350f84` macOS 알림 2분 쿨다운 제거

## 아키텍처 요약
- 로컬 데몬(CLI) + 클라우드 제어서버(Workers + Neon) + 웹 인박스. 데몬은 아웃바운드 폴링 + WS 알림
- CLI 표면: `login`·`logout`·`status`·`whoami`·`share`·`link`·`uninstall` (+ `push`/`pull` legacy, `service install`)
- 토큰: `device_tokens`(해시·revoke·만료)
- OpenCode v1/v2 양방향 변환기 `daemon/src/convert.ts`
