# Private Session E2EE 프로토콜 초안

2026-12-25 작성, 2026-12-28 Private 동기화·DO 스키마·D1/API 구체화. 구현 전 합의용 초안이다. 주요 결정은 14절에 정리했고, 남은 미세 구현 항목은 구현 중 확정한다.

## 1. 목적과 범위

- `Private` 세션은 클라이언트에서만 내용을 암호화한다. 서버는 내용 키 `K_s`와 평문 내용을 모른다.
- `Standard` 세션은 기존 서버 AES-GCM 방식을 유지한다. 서버가 읽을 수 있다.
- 모드는 세션마다 하나이고 공유 후 바꿀 수 없다. 바꾸려면 `sessions`에서 서버 공유본을 `remove`하고 새 모드로 다시 `share`한다.
- 웹 인박스에는 공유한 세션만 보인다. `Private` 세션은 동일한 잠금 아이템으로 표시하고, 클릭을 막거나 “웹에서는 볼 수 없다”는 모달을 띄운다. 상세 진입과 명령·승인 처리는 막는다.
- 명령의 책임을 분리한다.
  - `share`: 로컬 세션을 서버 공유본으로 올린다.
  - `link`: 새 PC를 승인된 키 보유 기기로 등록하고 공유 세션을 내려받아 로컬 폴더에 연결한다.
  - `approve`: 자동 승인 창을 띄울 수 없을 때 기존 PC에서 대기 중인 링크 요청을 TUI로 승인하는 폴백이다.
  - `recover`: 키 보유 기기 없이 복구 비밀번호로 기존 `K_s`를 꺼내 공유본을 복원한다.
  - `sessions`: 공유 세션 목록과 세션별 관리 메뉴를 보여준다. v1 기능은 서버 공유본 `remove`다.
  - `devices`: 승인된 기기 목록과 기기별 관리 메뉴를 보여준다. v1 기능은 기기 제거와 영향 세션 회전이다.
- 이번 범위에 포함하지 않는다.
  - 여러 사용자 사이의 세션 공유
  - 웹 브라우저에서의 복호화
  - 분실 기기의 원격 삭제
  - 공유하지 않은 로컬 세션, `remove`했거나 서버에서 삭제한 세션의 복구
  - 랜덤 복구 코드 발급(패스프레이즈 복구가 안정된 뒤 선택 기능)
  - 복구 비밀번호 변경 CLI/TUI(v1 이후. 프로토콜 절차만 8절에 기록)

## 2. 위협 모델과 보장 한계

### 보장하려는 것

- 서버, DB, Durable Object, 로그, 백업을 읽을 수 있는 공격자가 `Private` 세션 내용과 `K_s`를 읽지 못한다.
- 서버가 승인되지 않은 공개키를 기기 목록에 몰래 넣거나, `R_pub`을 바꿔치기해도 클라이언트가 이를 검증하고 거부한다.
- 오프라인 기기의 오래된 epoch 쓰기가 새 epoch를 덮어쓰지 못한다.
- 복구 비밀번호는 로컬에서만 사용한다. 서버는 복구 비밀번호로 `R_prv`를 복호화할 수 없다.

### 보장하지 않는 것

- 로컬 기기나 OS가 이미 침해된 경우. 기기에 있는 `K_s`, 기기 비밀키, 복호화된 세션은 공격자에게 노출될 수 있다.
- 복구 비밀번호를 잊거나 약하게 정한 경우. 서버가 `R_prv`를 대신 열어줄 수 없다.
- 분실 기기의 로컬 데이터 삭제. 회전은 서버 사본과 이후 데이터만 보호한다.
- 서버의 가용성 공격, 메시지 지연·삭제, 트래픽 분석.
- 서버가 서명된 최신 기기 목록을 일부 클라이언트에게만 숨기는 equivocation. v1은 `prev_hash` 사슬과 `roster_version` CAS, 클라이언트 최신 버전 거부로 rollback/fork를 완화하고, 투명성 로그는 후속 범위로 둔다.
- 로그인 계정 자체가 처음부터 탈취된 경우. 첫 기기의 신뢰는 TOFU이며, 복구 키 설정 이후에는 복구 키가 계정 밖의 추가 신뢰 기준이 된다.

## 3. 용어와 키 계층

| 이름 | 설명 | 저장 위치 |
| --- | --- | --- |
| `D_seed` | 기기별 32바이트 랜덤 시드 | 해당 기기 로컬만 |
| `D_enc_pk` | `D_seed`에서 파생한 X25519 공개키. `K_s` 봉투 수신용 | 서버 공개키 |
| `D_sign_pk` | `D_seed`에서 파생한 Ed25519 공개키. 로스터·epoch 서명 검증용 | 서버 공개키 |
| `K_s` | 세션 내용 키(32바이트 랜덤). 세션과 키 세대마다 하나 | 키 보유 기기 로컬 |
| `R_seed` | 복구용 32바이트 랜덤 시드 | 서버에는 비밀번호로 감싼 값만 |
| `R_enc_pk` / `R_sign_pk` | `R_seed`에서 파생한 X25519/Ed25519 공개키 | 서명된 로스터와 복구 레코드 |
| `P` | 복구 비밀번호. 로그인 비밀번호와 별개 | 사용자 기억/비밀번호 관리자만 |
| `KEK` | `Argon2id(P, salt)`로 유도한 32바이트 키 | 서버 저장 안 함 |
| `share_id` | 공유본마다 새로 발급하는 랜덤 ID | 서버 메타데이터, 암호문 AAD |
| `share_epoch` | 세션 공유본의 쓰기 fencing 세대 | 서버 메타데이터 |
| `key_version` | `K_s` 세대 번호. v1에서는 회전 시 epoch와 함께 증가 | 서버 메타데이터, 암호문 AAD |

기기와 복구 키는 하나의 랜덤 시드에서 도메인 분리 HKDF로 암호화 키와 서명 키를 파생한다. 시드는 로컬에만 저장한다.

```
D_enc_sk  = HKDF(D_seed, "localagents/e2ee/device-enc/v1")
D_sign_sk = HKDF(D_seed, "localagents/e2ee/device-sign/v1")

R_enc_sk  = HKDF(R_seed, "localagents/e2ee/recovery-enc/v1")
R_sign_sk = HKDF(R_seed, "localagents/e2ee/recovery-sign/v1")
```

- 복구 키는 세션이 아니라 계정에 하나다. 각 Private 세션은 복구 키로 감싼 복구 봉투를 항상 하나 갖는다.
- 첫 Private 공유에서 복구 비밀번호 설정이 필수이므로, 정상 상태에서 복구 키가 없는 Private 세션은 생기지 않는다.

## 4. 암호 프리미티브와 봉투 형식

구현 라이브러리와 파라미터는 다음과 같이 고정한다.

- X25519, Ed25519, HKDF-SHA256, AES-256-GCM: Node 내장 `node:crypto`
- Argon2id: `@noble/hashes` 2.5.0 (순수 TypeScript, 네이티브 빌드 없음). 구현 시 버전을 고정하고 테스트 벡터를 추가한다.
- 해시: SHA-256
- 난수: OS CSPRNG
- `crypto_version = 1`

비밀번호 규칙:

- Unicode NFC 정규화 후 그대로 사용한다. 앞뒤 공백도 제거하지 않는다.
- 최소 10자, 복잡도 규칙은 강제하지 않는다.
- 입력은 화면에 보이지 않게 받고 확인 입력을 한 번 더 받는다.
- 복구 비밀번호와 `R_seed` 평문은 저장하거나 로그에 남기지 않는다.

Argon2id 기본값은 메모리 64MiB(`m=65536`), 반복 3회(`t=3`), 병렬 1(`p=1`), 16바이트 랜덤 salt다. 서버와 클라이언트는 `m` 8192..262144, `t` 1..10, `p` 1..4, `m >= 8 * p` 범위를 검증하고 벗어난 파라미터를 거부한다. 파라미터는 복구 레코드에 저장하므로 후속 상향도 가능하다.

서명과 AAD 대상은 canonical JSON을 쓴다. 객체 키는 사전순 정렬, 공백 없음, UTF-8이며 `undefined`와 `NaN`/`Infinity`는 거부한다. 도메인 문자열은 각 AAD 입력 객체의 `domain` 필드에 포함한다.

### 내용 암호문

```json
{
  "v": 1,
  "alg": "AES-256-GCM",
  "flags": "-",
  "iv": "base64url",
  "ct": "base64url"
}
```

`flags`는 압축 여부를 나타낸다. `-`는 비압축, `g`는 암호화 전 gzip 압축이다. 내용 암호문의 `ct`는 AES-GCM 암호문과 16바이트 태그를 합친 값이다. AAD는 다음 canonical JSON 객체로 만든 UTF-8 바이트다.

- message: `{"domain":"localagents/e2ee/row/v1","user_id":"...","session_id":"...","share_id":"...","share_epoch":1,"key_version":1,"kind":"message","id":"..."}`
- part: 같은 필드에 `kind:"part"`, `message_id`, `ordinal`
- state: 같은 필드에 `kind:"state"`

행을 다른 세션·다른 공유본·다른 epoch·다른 행 ID/ordinal로 옮기면 복호화가 실패해야 한다.

### 키 봉투

```json
{
  "v": 1,
  "alg": "X25519-HKDF-SHA256-AES-256-GCM",
  "epk": "base64url",
  "iv": "base64url",
  "ct": "base64url"
}
```

수신자 유형은 `device` 또는 `recovery`다. 임시 X25519 키와 수신자 공개키로 `sharedSecret`을 만들고 `HKDF-SHA256(sharedSecret, salt=epk raw 32바이트, info="localagents/e2ee/envelope/v1", length=32)`로 AES-256-GCM 키를 유도한 뒤 `K_s`를 암호화한다. AAD는 다음 canonical JSON 객체다.

```json
{
  "domain": "localagents/e2ee/envelope/v1",
  "user_id": "...",
  "session_id": "...",
  "share_id": "...",
  "share_epoch": 1,
  "key_version": 1,
  "recipient_type": "device",
  "recipient_id": "device-id-or-recovery-key-id",
  "sender_device_id": "device-a"
}
```

### 복구 레코드

```json
{
  "v": 1,
  "recovery_key_id": "uuid",
  "kdf": {
    "name": "argon2id",
    "params": { "m": 65536, "t": 3, "p": 1 },
    "salt": "base64url"
  },
  "wrap": {
    "alg": "AES-256-GCM",
    "iv": "base64url",
    "ct": "base64url"
  },
  "enc_pub": "base64url",
  "sign_pub": "base64url"
}
```

- `ct`는 `KEK`로 감싼 `R_seed`와 16바이트 GCM 태그다.
- AAD는 `{"domain":"localagents/e2ee/recovery/v1","v":1,"user_id":"...","recovery_key_id":"...","kdf":{"name":"argon2id","params":{"m":65536,"t":3,"p":1},"salt":"..."},"enc_pub":"...","sign_pub":"..."}` canonical JSON이다.
- 클라이언트는 서버가 준 KDF 파라미터를 그대로 무한 신뢰하지 않고 상한을 둔다.
- `R_seed`를 복호화한 뒤 파생 공개키가 레코드·서명된 로스터와 맞는지 확인한다.
- 서버에는 비밀번호 검증 해시를 따로 저장하지 않는다. 잘못된 비밀번호는 AEAD 인증 실패로 판별한다.

## 5. 기기 신뢰와 서명된 로스터

서버에 공개키를 등록했다고 자동으로 신뢰 기기가 되지 않는다. `share`가 봉투를 만들 대상은 **서명된 로스터에서 활성 상태인 기기**뿐이다.

### 로스터 문서

```json
{
  "v": 1,
  "user_id": "user",
  "roster_version": 3,
  "prev_hash": "sha256",
  "devices": [
    {
      "device_id": "device-a",
      "enc_pub": "base64url",
      "sign_pub": "base64url",
      "status": "active",
      "approved_at": 0
    }
  ],
  "recovery": {
    "recovery_key_id": "uuid",
    "enc_pub": "base64url",
    "sign_pub": "base64url"
  },
  "issued_at": 0,
  "issued_by": { "type": "device", "id": "device-a" },
  "signature": "base64url"
}
```

- 각 로스터 버전은 이전 로스터 해시(`prev_hash`)를 포함한다. 서명은 직전 로스터에서 활성인 기기의 `sign_pk` 또는 활성 복구 키의 `R_sign_pk`로 검증한다.
- 서버는 `roster_version`을 단조 증가시키는 CAS 저장소 역할만 한다. 보안 검증은 클라이언트가 수행한다.
- 클라이언트는 로컬에서 본 최대 `roster_version`보다 낮은 로스터와 `prev_hash`가 맞지 않는 로스터를 거부한다.
- v1 결정: 활성 기기는 다른 기기를 추가·제거하는 로스터 갱신에 서명할 수 있다. quorum은 두지 않는다.
- 복구 키 최초 설정·교체는 활성 기기가 서명한다.

### 부트스트랩과 기존 로그인 기기

- 첫 Private `share` 시점에 로스터가 없으면 그 PC가 `D_seed`를 만들고, 복구 비밀번호를 설정한 뒤, 자기 공개키와 복구 공개키가 들어 있는 genesis 로스터를 자기 서명으로 만든다. 이 시점의 신뢰는 TOFU다.
- 이미 `login`해 둔 다른 PC들은 로그인만으로 승인 기기가 되지 않는다. E2EE 이전의 로그인은 암호화 키와 무관하다. 그 PC에서 Private 세션을 받으려면 `link` 승인이나 `recover`를 거쳐야 한다.
- `login`은 서버 토큰만 갱신하며 이미 활성인 기기의 암호화 공개키를 덮어쓰지 못한다. 같은 `device_id`로 새 `D_seed`를 만든 경우 그 공개키는 `pending`으로만 등록되고, 기존 활성 공개키는 유지된다.
- 기기 키를 잃은 PC는 분실 기기로 취급해 다른 활성 기기의 `devices`에서 제거·회전한 뒤, 새 키로 `link` 또는 `recover`해야 한다.
- 로스터가 이미 있는 계정에서 이 PC가 활성 기기가 아니면 Private `share`를 할 수 없다. 먼저 `link`로 승인을 받아야 한다. 로스터가 없는 첫 Private `share`만 genesis 예외다.
- 기존에 공유한 `Standard` 세션은 E2EE와 무관하게 유지한다.

### 롤백·포크 방지 비용

- 로스터 문서는 기기 수가 적으면 1KB 안팎이고 기기 추가·제거·복구 키 변경 때만 바뀐다. 메시지 동기화마다 오가지 않는다.
- `prev_hash` 검증은 작은 JSON에 SHA-256 한 번, `roster_version` CAS는 기기 변경 시 D1 조건부 쓰기 한 번뿐이다.
- 로스터 히스토리를 저장해도 기기 변경당 몇 KB라 전송량·처리 시간 부담이 사실상 없다.

### epoch 서명 문서

회전할 때 새 epoch가 누가 만든 것인지 검증하기 위해 서명된 epoch 설명을 함께 저장한다.

```json
{
  "v": 1,
  "user_id": "user",
  "session_id": "session",
  "share_id": "uuid",
  "base_epoch": 1,
  "epoch": 2,
  "key_version": 2,
  "manifest_hash": "sha256",
  "issued_by_device_id": "device-a",
  "issued_at": 0,
  "signature": "base64url"
}
```

- 서명자는 직전 로스터에서 활성인 기기여야 한다.
- 클라이언트는 암호문 AAD의 `share_id`, `share_epoch`, `key_version`과 서명 문서, 실제 봉투가 모두 일치하는지 확인한다.

## 6. `share`와 저장

### Standard

1. 기존 방식대로 업로드한다.
2. 서버 AES-GCM으로 저장한다.
3. 서버·웹이 읽을 수 있다. `K_s`, 기기 봉투, 복구 봉투가 없다.
4. `recover` 대상이 아니다.

### Private 최초 공유

1. `share`에서 `Private`를 선택한다. 모드는 고정된다.
2. 로스터가 이미 있고 이 PC가 활성 기기가 아니면 Private 공유를 거부하고 `localagents link`를 안내한다. 로스터가 없으면 이 PC가 genesis 로스터를 만든다.
3. 복구 비밀번호 설정이 필수다. 복구 키가 없으면 설정 화면을 띄우고, 취소하거나 거절하면 Private 공유를 중단하며 아무것도 업로드하지 않는다. 설정을 마치면 `R_seed`와 `KEK`를 만들고 복구 레코드를 서버에 올린다. genesis인 경우 복구 공개키를 포함한 로스터 갱신에 서명해 올린다.
4. 새 `share_id`(랜덤 UUID)와 32바이트 랜덤 `K_s`를 만든다.
5. 로컬의 최신 세션 전체를 `K_s`로 암호화해 `share_epoch = 1`, `key_version = 1`로 업로드한다. 내용 AAD에는 `share_id`를 포함한다.
6. 봉투를 만든다.
   - 로스터의 각 활성 기기 `D_enc_pk`로 `Wrap(D_enc_pk, K_s)`
   - 복구 키 `R_enc_pk`로 `Wrap(R_enc_pk, K_s)` (항상 포함)
7. 서버는 암호문, 봉투, 최소 메타데이터만 저장한다.
8. 이미 활성 기기인 다른 PC는 자기 봉투를 열어 `K_s`를 얻고 암호문을 복호화한다.
9. 웹에는 잠금 상태와 최소 메타데이터만 노출한다.

### Private 재공유·추가 공유

- 새 Private 세션마다 새 `share_id`와 새 `K_s`를 만든다.
- 현재 활성 기기 전부와 복구 키(항상)에 봉투를 만든다.
- 나중에 `link`하는 기기는 그 시점에 승인 기기가 기존 세션 봉투를 전달한다.
- `remove` 후 다시 공유하면 새 `share_id`를 발급한다. 예전 `share_id`의 캐시·커서·암호문은 새 공유본과 섞이지 않는다.

### share TUI 표시

로컬 세션 선택 목록은 이미 공유된 세션에 모드 배지를 붙인다.

```
> [Private] Fix auth bug · 3f2a9c1d
  [Standard] Landing page copy · 9b17d2e4
```

새로 공유할 때 모드 선택:

```
How should this session be shared?
> Standard
    Readable in the web inbox.
  Private
    Only linked PCs can read it. The web inbox shows a lock.
```

- “더 안전함” 같은 비교·마케팅 문구 대신 웹에서 읽을 수 있는지 없는지로 차이를 보여준다.
- 모드는 공유 후 바꿀 수 없다. 이미 공유된 세션은 현재 모드를 배지로 보여주고, 다른 모드로 바꾸는 선택지를 주지 않고 `sessions`에서 `remove` 후 재공유를 안내한다.
- 첫 Private 공유이고 복구 키가 없으면 복구 비밀번호 설정 화면을 띄운다. 건너뛰기는 없다.

```
Set a recovery password
You'll need this password if you lose all linked PCs. We can't reset it.

Recovery password (hidden, at least 10 characters):
Confirm recovery password (hidden):
```

- 비밀번호 입력은 화면에 표시하지 않고 확인 입력을 받는다. 취소하면 Private 공유를 중단한다.
- `share` 자체는 다른 기기가 온라인이어야 하지 않는다.
- 완료 화면은 모드에 따라 안내가 다르다. Private 예:

```
Encrypted and shared as Private.
The web inbox shows a locked session.
On another PC: localagents link

To open it on another PC, keep another PC that has shared or
linked the Private sessions online while approving it, or use
your recovery password.
```

- Private 공유 시 다른 PC에서 `link`하려면 승인 시점에 다른 승인 기기가 온라인이어야 함을 미리 안내한다.
  - 영문 문구 기준: “Private sessions can be opened on another PC after approval from a PC that has shared or linked them, or with your recovery password.”
- 로스터가 이미 있고 이 PC가 승인되지 않았는데 Private을 고르면:

```
This PC isn't linked to the Private sessions yet.

Turn on another PC that has shared or linked them, run
`localagents link` on this PC, then share again.
```

### Private 동기화와 DO 저장 스키마

`Standard`는 기존 `session_message`, `session_part`, `session_state`를 그대로 쓴다. `Private`은 SessionRoom DO에 별도 테이블을 둔다. 서버는 어떤 `Private` 필드 내용도 해석하지 않는다.

- `private_meta`: 단일 행(`id = 1`), `share_id`, `share_epoch`, `key_version`, `updated_at`
- `private_message`: `id TEXT PRIMARY KEY`, `time_created INTEGER NOT NULL`, `time_updated INTEGER`, `device_id TEXT NOT NULL`, `payload TEXT NOT NULL`
- `private_part`: `message_id TEXT NOT NULL`, `ordinal INTEGER NOT NULL`, `time_created INTEGER NOT NULL`, `time_updated INTEGER`, `device_id TEXT NOT NULL`, `payload TEXT NOT NULL`, PK(`message_id`, `ordinal`)
- `private_state`: 단일 행(`id = 1`), `updated_at INTEGER NOT NULL`, `device_id TEXT NOT NULL`, `payload TEXT NOT NULL`
- `session_version`: 기존 테이블을 그대로 공유한다. 버전 게이트·폴링 구조도 동일하다.

평문으로 남기는 값과 이유:

- `id`, `message_id`, `ordinal`: upsert와 파트 연결 키. 내용을 담지 않는 불투명 ID로 취급한다.
- `time_created`, `time_updated`, `updated_at`: 커서·정렬·newest-wins 충돌 비교.
- `device_id`: 기기별 업로드 워터마크와 자기 기기 쓰기 알림 제외.
- `share_id`, `share_epoch`, `key_version`: 이 공유본·이 세대에 대한 쓰기인지 검증.

행 전체를 하나의 암호문으로 묶는다. `type`이나 `call_id`를 평문으로 두지 않는다.

- message payload 평문(canonical JSON): `{ "type": "...", "data": "..." }`
- part payload 평문(canonical JSON): `{ "type": "...", "callId": "..." | null, "data": "..." }`
- state payload 평문(canonical JSON): `{ "title": ..., "directory": ..., "agent": ..., "model": ..., "revert": ..., "parentId": ..., "provider": ... }`
- 저장되는 `payload`는 4절 내용 암호문 형식(`v`, `alg`, `flags`, `iv`, `ct`)의 문자열이다.

AAD에는 다음을 묶는다.

- 도메인 문자열 `localagents/e2ee/row/v1`
- `user_id`, `session_id`, `share_id`, `share_epoch`, `key_version`
- 행 종류(`message`, `part`, `state`)
- message와 part는 각각 `id` 또는 `message_id`+`ordinal`

쓰기 규칙:

- message/part upsert는 Standard와 같은 newest-wins 조건(`coalesce(time_updated, time_created)`)을 쓴다. 서버는 payload를 파싱하지 않는다.
- state는 `updatedAt`이 기존 값 이상일 때만 갱신하고, payload는 보지 않는다.
- 업로드의 `share_id`/`share_epoch`/`key_version`이 `private_meta`와 다르면 409로 거부한다.
- `remove` 또는 재공유 시 `private_meta`와 Private 테이블을 비우고 새 `share_id`로 초기화한다. 새 공유본의 epoch는 1부터 시작한다.
- `session_version`은 append 때마다 갱신하고, `remove`/재공유 시 비우거나 새 시각으로 초기화해 다른 기기의 버전 게이트가 새 공유본을 감지하게 한다.

### Private 업로드·다운로드 형식

기존 `/api/daemon/session-messages` 경로를 모드로 분기한다. 서버는 `session_share.encryption_mode`를 먼저 확인한다.

Private 업로드 본문:

```json
{
  "sessionId": "...",
  "shareId": "uuid",
  "shareEpoch": 1,
  "keyVersion": 1,
  "messages": [
    {
      "id": "...",
      "timeCreated": 0,
      "timeUpdated": null,
      "deviceId": "...",
      "payload": "암호문"
    }
  ],
  "parts": [
    {
      "messageId": "...",
      "ordinal": 0,
      "timeCreated": 0,
      "timeUpdated": null,
      "deviceId": "...",
      "payload": "암호문"
    }
  ],
  "state": {
    "updatedAt": 0,
    "deviceId": "...",
    "payload": "암호문"
  }
}
```

- 서버는 payload를 해석하지 않고 DO에 저장만 한다.
- 업로드 후 `device_cursor`의 업로드 커서와 `session_share`의 활동 시각만 갱신한다. `sessions_meta`의 제목·통계 등 민감 필드는 쓰지 않는다.
- WebSocket 알림은 기존처럼 `kind: "log"`, `tabId`, `from`, 불투명 행 포인터만 보낸다. 서버는 `idle`이나 턴 종료를 모른다.

Private 다운로드 응답:

```json
{
  "shareId": "uuid",
  "shareEpoch": 1,
  "keyVersion": 1,
  "messages": [
    {
      "id": "...",
      "timeCreated": 0,
      "timeUpdated": null,
      "deviceId": "...",
      "payload": "암호문"
    }
  ],
  "parts": [
    {
      "messageId": "...",
      "ordinal": 0,
      "timeCreated": 0,
      "timeUpdated": null,
      "deviceId": "...",
      "payload": "암호문"
    }
  ],
  "state": {
    "updatedAt": 0,
    "deviceId": "...",
    "payload": "암호문"
  },
  "hasMore": false,
  "total": 0,
  "nextCursor": null
}
```

- 데몬은 응답의 `shareId`/epoch/version을 확인하고 로컬 보유 키로만 복호화한다. 복호화 실패 행은 로컬을 덮어쓰지 않고 다음 동기화에 맡긴다.
- `/shared` 항목에 `encryptionMode`, `shareId`, `shareEpoch`, `keyVersion`을 추가한다.
- `/shares` 항목에도 `encryptionMode`, `shareId`를 추가한다. Private 항목의 `title`은 null이고, 승인으로 `K_s`를 얻은 뒤 데몬이 state payload를 복호화해 제목을 표시한다.
- `device_cursor`는 `share_id`를 함께 저장한다. 응답의 `shareId`가 다르면 데몬은 기존 커서·버전 캐시를 버리고 전체 다운로드를 시작한다.
- 데몬의 repair·재시도·페이지 상한 구조는 유지한다. 행 내용만 클라이언트에서 암복호화한다.

### 메타데이터와 웹 표시

- 서버는 `Private` 세션의 제목, 본문, 파트, 도구 결과, 명령, 승인, 모델, 토큰/비용, 프로젝트 경로를 평문으로 저장하지 않는다.
- `sessions_meta`의 Private 행에는 실제 제목을 쓰지 않는다. API 응답에서는 `title`을 null로 내리고, 모드·수정 시각만 잠금 아이템 표시에 쓴다. `agent`, `model`, `cost`, 토큰 수, `parent_id` 등도 Private에서는 쓰지 않는다.
- `/api/daemon/sync`는 Private 세션의 민감한 헤더·통계 필드를 저장하지 않는다. Private `share`를 시작할 때 해당 `sessions_meta` 행은 최소 메타데이터로 초기화하고, `remove`는 그 행을 삭제한다.
- Private 세션에는 웹 명령·승인을 생성하지 않는다. `/api/daemon/sync`도 Private 세션의 `pending_approvals`를 저장하지 않고, 웹 명령·승인 API는 Private 세션에 대해 거부한다.
- 웹 `sessions` 목록은 모든 Private 공유 세션을 동일한 **Private 잠금 아이템**으로 보여준다. 제목은 없고 잠금 아이콘·“Private session”·수정 시각 정도만 표시한다.
- Private 아이템은 클릭 자체를 막거나, 클릭 시 “Private sessions can't be viewed in the web inbox.” 같은 모달을 띄운다. UI 구현 시 둘 중 하나를 택한다.
- `/sessions/[sessionId]`로 직접 들어와도 Private이면 없는 세션 처리하거나 `/sessions`로 리다이렉트한다. 상세·메시지·명령·승인 API는 Private 세션의 내용을 반환하지 않는다.
- 서버는 Private의 `idle` 여부를 알 수 없다. 데몬이 기존처럼 내려받아 복호화한 뒤 로컬에서 턴 종료를 판단하고 알림을 띄운다.

## 7. `link`와 기기 승인

`link`는 새 PC를 승인된 키 보유 기기로 등록하고 공유 세션을 내려받아 로컬 폴더에 연결한다. 세션을 새로 공유하지 않고 복구 키를 발급하지 않는다. **모드별로 링크 흐름을 나누지 않는다.** Private/Standard 구분은 세션 목록 배지와 키 처리에만 있다.

### 사전 조건

- 계정에 Private 공유 세션이 있고 이 PC가 아직 승인되지 않았으면, 승인 시점에 **다른 활성 승인 기기 하나 이상이 온라인**이어야 한다. v1에서는 활성 승인 기기 전부가 모든 Private 키를 보유한다.
- 온라인 승인 기기가 없어도 `link` 전체를 멈추지 않는다. 안내를 보여준 뒤 Standard 공유 세션 연결은 계속 진행하고, Private 세션은 이번에 연결하지 않는다. 나중에 다른 PC를 켜고 `localagents link`를 다시 실행하면 승인과 Private 연결을 진행한다.
- 승인 대기(`pending`) 기기, 제거된 기기, 키 없는 기기는 승인 주체가 될 수 없다.
- 계정에 Private 공유 세션이 없으면 별도 키 승인 없이 로그인 후 기존처럼 링크한다. 이후 다른 PC가 첫 Private 세션을 공유하면, 이 PC에서도 `localagents link`를 다시 실행해 E2EE 승인과 Private 연결을 진행한다. 새 명령은 필요 없다.
- 웹은 기기 비밀키가 없으므로 승인할 수 없다.

### 프로토콜 흐름

1. 새 기기 B가 계정 인증을 하고 `D_seed_B`를 만든다. 같은 `device_id`에 이미 활성 공개키가 있으면 덮어쓰지 않고 `pending` 키로만 올린다.
2. B가 자기 서명 키로 링크 요청을 서명해 올린다. 요청에는 `request_id`, B의 공개키·임시 X25519 키·nonce, TTL, 상태, B가 본 기준 `roster_version`이 포함된다.
3. 서버는 요청을 계정의 활성 승인 기기 중 온라인인 기기에 전달한다. 공유한 기기나 최근 활동 기기를 우선 전달하고, 나머지 온라인 활성 기기에도 같은 요청을 띄운다.
4. B와 승인 기기들은 같은 요청 transcript를 해시해 SAS 지문을 만든다. SAS에는 도메인 문자열, `request_id`, `user_id`, B의 `device_id`, `enc_pub`, `sign_pub`, 임시 X25519 공개키, nonce, 발급·만료 시각, 기준 로스터 버전을 묶는다. 표시는 짧은 base32 그룹(예: 16자)으로 하며 B와 모든 승인 기기가 같은 코드를 보여준다.
5. 사용자가 기존 기기 A에서 지문을 비교하고 승인한다. A는 B의 키를 포함한 로스터 갱신에 서명하고, 자기가 보유한 각 활성 Private 세션의 `K_s`를 `D_enc_pk_B`로 감싼 봉투를 만든다.
6. A가 `request_id`, 기준 `roster_version`, 서명된 로스터, B용 봉투를 제출한다. 서버는 요청이 `pending`이고 TTL이 유효하며 기준 `roster_version`이 현재 값과 같을 때만 조건부로 승인한다. 로스터 갱신, B 공개키 활성화, 봉투 저장, 요청 `approved` 처리는 하나의 D1 배치로 커밋한다. 조건이 맞지 않으면 409로 거절하고 패자는 최신 상태를 받아 창을 닫는다.
7. 서버는 링크 요청 해결을 WebSocket(실패 시 폴링)으로 다른 승인 기기에 전파한다. 다른 기기의 데몬은 열린 대화상자를 닫는다.
8. B는 서명된 로스터와 `prev_hash` 사슬을 검증하고, `D_seed_B`로 봉투를 열어 `K_s`를 얻고, 서버 암호문을 내려받아 복호화한다.
9. B는 활성 키 보유 기기가 된다. 이후 새 Private `share`의 봉투 대상에 자동 포함된다.
10. 두 기기가 거의 동시에 승인해도 서버의 조건부 업데이트로 먼저 유효하게 커밋한 하나만 성립한다. 완벽한 동시 클릭 방지를 위한 분산 락·합의는 두지 않는다.

- v1 결정: B는 계정의 모든 활성 Private 세션 키를 전달받는다. 세션별 선택 권한은 봉투를 생략하는 방식으로 후속 도입할 수 있다.
- Standard 세션은 키 전달 없이 로그인 후 서버 복호화 경로로 받는다.
- 키 보유 기기가 없거나 온라인이 아니면 `link` 대신 `recover`를 쓴다.

### 자동 승인 창과 `approve` 폴백

- 기본: 온라인 활성 승인 기기의 백그라운드 데몬이 링크 요청 이벤트(WebSocket, 실패 시 폴링)를 받아 OS 대화상자를 자동으로 띄운다. 기존 재시작 질문창과 같은 방식으로 `zenity`/`kdialog`/`yad`/`xmessage`/`osascript`를 쓴다.
- 링크 승인 창은 재시작 질문창과 별도 상태·별도 대화상자 프로세스로 관리한다. OpenCode 앱 실행 여부와 무관하게 뜨고, 요청별로 닫을 수 있어야 하며, 재시작 질문창의 쿨다운·단일 `promptOpen` 상태를 공유하지 않는다.
- 대화상자에는 새 PC 라벨, 같은 SAS 코드, `Cancel`/`Approve` 버튼을 둔다. 기본 버튼은 `Cancel`이며 자동 승인하지 않는다.
- GUI 창을 못 띄우거나 사용자가 놓치면 기존 PC에서 `localagents approve`를 실행해 같은 요청을 TUI로 보고 승인할 수 있다. 도움말에는 “Approve a pending PC link request”로 설명한다.
- `approve`는 폴백 전용이다. 정상 경로에서 사용자가 기존 PC에서 `link`를 실행할 필요는 없다.
- 링크 요청에는 TTL(초기 5분, 조정 가능)과 rate limit을 둔다. 한 사용자에게 대기 요청이 쌓이지 않게 한다.
- 한 기기가 승인하거나 새 PC가 취소하면 서버가 상태 변경을 WebSocket으로 전파하고, 다른 기기의 데몬은 해당 대화상자 프로세스를 종료한다. WebSocket을 놓친 기기는 다음 폴링에서 닫는다.
- 이미 해결된 요청에 뒤늦게 `Approve`를 누르면 서버 조건부 업데이트가 거절하고 창을 닫는다.
- 서버가 요청을 함부로 만들 수는 있지만, 사용자가 양쪽 SAS 코드를 비교하고 승인하기 전에는 키가 전달되지 않는다.

### link TUI 표시

- `Link Standard sessions only` 같은 모드별 선택지를 두지 않는다. `link`는 하나의 흐름이다.
- Private 공유 세션이 있고 이 PC가 승인 전인데 온라인 승인 기기가 없으면, 대기 화면으로 들어가기 전에 알리고 Standard 연결은 계속한다.

```
No PC that has shared or linked the Private sessions is online.

Standard sessions can still be linked.
To link Private sessions, turn on another PC that has shared or
linked them, then run `localagents link` again.
```

- Standard 공유 세션도 없으면 아무것도 링크하지 못하므로 이렇게 안내하고 끝낸다.

```
No PC that has shared or linked the Private sessions is online.

Turn on another PC that has shared or linked them, then run:
    localagents link

If you no longer have another PC, use:
    localagents recover
```
- 온라인 승인 기기가 있으면 대기 화면을 띄운다.

```
Waiting for approval on another PC...

Verify this code matches on one of your linked PCs:
    K7QF 2M9D X8RA 4VTC

Ctrl+C to cancel
```

- 승인 후 또는 이미 승인된 기기라면 공유 세션 목록을 보여준다. 승인 전에는 Private 제목을 복호화할 수 없으므로 Standard 세션만 선택 목록에 보여주고, 승인 후 다시 `link`하면 Private 세션이 로컬에서 복호화되어 `[Private]` 배지와 함께 표시된다.

```
Choose the sessions to link to this PC.
> [ ] [Private] Fix auth bug · 3f2a9c1d
  [ ] [Standard] Landing page copy · 9b17d2e4
```

- 승인 없이 Standard만 연결한 경우 완료 안내에 재시도 문구를 붙인다.

```
Private sessions weren't linked because no other linked PC was online.
Turn on a PC that has shared or linked them, then run:
    localagents link
```

- 이미 Standard 세션을 link한 PC에서 `localagents link`를 다시 실행하면 기존 폴더 처리는 유지하면서 E2EE 승인과 Private 연결을 진행한다.
- 세션 선택 후 폴더 선택은 선택한 세션 수만큼 순차적으로 진행한다. Private/Standard 동일하다.
- 각 세션마다 `Choose a project folder…`, `Clone the project first, then run link again`, `Link without a project folder (global project)`, `Skip this session` 메뉴를 보여주고, 여러 세션이면 `[n/N]`을 표시한다.
- `--dir`은 단일 세션을 선택했을 때만 허용한다.
- 같은 프로젝트 폴더를 쓰는 여러 세션이라도 현재처럼 세션마다 한 번씩 묻는다. 일괄 폴더 지정은 후속 개선으로 둔다.

## 8. `recover`

1. 새 기기 C가 계정 인증을 하고 `D_seed_C`를 만든다. 공개키를 `pending`으로 올린다.
2. 사용자가 복구 비밀번호 `P`를 입력한다. `P`는 로컬에서만 사용한다.
3. 서버에서 복구 레코드를 받아 salt와 KDF 파라미터를 검증하고 `KEK = Argon2id(P, salt)`를 유도한다.
4. `Enc(KEK, R_seed)`를 풀고 `R_enc_pk`/`R_sign_pk`를 파생해 복구 레코드와 서명된 로스터의 공개키와 대조한다.
5. `R_seed`로 각 Private 세션의 복구 봉투를 열어 기존 `K_s`를 얻는다.
6. `R_sign_sk`로 C를 활성 기기로 추가하는 로스터 갱신에 서명한다. 서버는 기준 `roster_version` CAS로 로스터를 갱신하고 C를 승인 기기로 등록한다.
7. C가 자기 `D_enc_pk_C`로 각 `K_s` 봉투를 만들어 올린다. 이 등록도 로스터 갱신과 같은 기준 버전 조건으로 커밋한다.
8. 서버 암호문을 내려받아 기존 `K_s`로 복호화하고 로컬 DB에 복원한다.
9. 로컬 DB가 이미 있으면 자동 덮어쓰기하지 않고 복원 전에 병합/교체 확인을 받는다.

- `recover`는 기존 `K_s`를 복구한다. 회전은 별도 단계다.
- 복구 비밀번호는 필수 설정이므로 정상 계정에는 복구 레코드와 모든 Private 세션의 복구 봉투가 있다. 복구 레코드가 없으면 Private 공유 세션이 없는지 안내한다.
- 복구 키 보유 기기가 이미 있으면 그 기기들은 계속 활성 상태다. `recover`가 자동으로 제거하지 않는다.
- 서버에 복구 봉투와 암호문이 남아 있는 세션만 복구한다. `remove`했거나 서버에서 삭제한 세션, 로컬 전용 세션은 복구하지 못한다.
- 복구 비밀번호가 틀리면 AEAD 복호화가 실패한다. 서버는 비밀번호 오류 횟수를 직접 검증할 수 없으므로 복구 레코드 조회에 rate limit을 둔다. 오프라인 대입은 Argon2id 강도에 의존한다.

### recover TUI

`recover`는 `link`와 완전히 분리된 새 명령·새 화면이다. 기존 선택 UI(`checkboxPick`, `radioPick`), 폴더 선택 메뉴, 진행률 표시는 재사용할 수 있지만 흐름은 별도로 만든다.

1. `localagents recover` 실행. 로그인 상태가 아니면 `localagents login`을 먼저 안내한다.
2. 경고 화면을 보여준다.
   - 서버에 남아 있는 공유 Private 세션만 복구 대상
   - 로컬 전용 세션, `remove`한 세션, 서버에서 삭제한 사본은 복구 불가
   - 기존 로컬 데이터는 자동 덮어쓰지 않음
   - `Standard` 세션은 복구 비밀번호 대상이 아니며 로그인·일반 링크 경로로 처리
3. 복구 비밀번호를 화면에 보이지 않는 입력으로 받는다. 현재 `askTyped`는 입력이 그대로 보이므로 no-echo 입력 프리미티브가 필요하다. 틀리면 AEAD 복호화 실패로 알리고 재시도하게 한다.
4. `R_seed`를 풀고 복구 봉투로 각 `K_s`를 얻은 뒤에만 복구 가능 세션의 제목을 복호화해 목록으로 보여준다.
5. 복구할 세션을 선택한다. 이미 로컬 DB에 같은 세션이 있으면 세션별로 `Merge`, `Replace local copy`, `Skip`을 묻고 자동으로 덮어쓰지 않는다.
6. 선택한 세션마다 폴더 메뉴를 순차적으로 보여준다. 프로젝트 경로는 서버에 없으므로 이 PC에서 다시 골라야 한다.
7. 복원을 마치면 결과와 함께 이 PC가 승인된 기기가 되었음을 알리고, 기존 기기들은 자동 제거되지 않으므로 분실 기기가 있으면 다른 활성 기기에서 `localagents devices`로 제거·회전이 필요하다고 안내한다.

### 복구 비밀번호 변경 (후속 범위)

v1 CLI에는 넣지 않고 프로토콜 절차만 남긴다. 활성 기기가 있는 경우:

1. 새 `R_seed'`/복구 키쌍을 만든다.
2. 새 비밀번호로 `KEK'`를 유도해 새 복구 레코드를 만든다.
3. 기존 `K_s`들을 새 `R_enc_pk'`으로 다시 감싼 봉투로 교체한다.
4. 로스터의 복구 키를 갱신하고 옛 복구 레코드·봉투를 삭제한다.

내용은 다시 암호화하지 않는다. 옛 복구 비밀번호나 `R_seed`가 유출됐다면 `K_s` 회전도 함께 해야 한다.

## 9. 회전과 epoch fencing

### 대상

- 기기 제거·분실·도난
- 기기 비밀키 유출 의심
- 복구 키/비밀번호 유출 의심

### `devices` 명령과 기기 제거

```
localagents devices

Approved devices:
> desktop-home · active · last seen 2m ago
  laptop-work · active · last seen 1h ago
  old-pc · active · last seen 12d ago

old-pc
> Remove device
  Back
```

- 목록에서 기기를 고르면 상세 메뉴를 보여준다. v1 상세 메뉴는 `Remove device`와 `Back`이다.
- 제거 확인 후 다음을 순서대로 처리한다.
  1. 마지막 남은 활성 기기는 제거하지 못하게 막고, 새 기기를 먼저 `link` 또는 `recover`하도록 안내한다.
  2. 서버의 `device_tokens`를 폐기하고 `devices.unlinked_at`을 기록하며 대기 명령·승인을 만료시킨다. 제거된 기기의 링크 요청·승인·재등록을 거부하고, 재로그인해도 활성 암호화 상태로 되돌리지 않는다.
  3. 활성 기기가 제거할 기기를 뺀 새 로스터에 서명하고 CAS로 저장한다.
  4. 그 기기가 읽을 수 있던 Private 세션들의 `K_s`를 회전한다.
- 서버는 비밀키 없이 로스터 서명·키 회전을 완료할 수 없으므로 v1에서는 활성 승인 PC의 `localagents devices`에서만 완전한 제거를 수행한다. 웹 `/devices`의 서버 토큰 해제는 E2EE 제거를 대신하지 않는다.
- 제거된 기기의 로컬 데이터는 지울 수 없다. 서버 사본과 이후 데이터만 끊는다.

### 회전 절차

1. 먼저 로스터에서 제거할 기기를 `revoked`로 바꾼 새 로스터를 활성 기기가 서명한다.
2. 회전을 시작하는 활성 기기 A가 현재 active epoch의 최신 데이터를 내려받아 로컬 변경과 합친다.
3. A가 `base_epoch = e`로 회전 준비를 요청한다. 서버는 CAS로 `e`를 회전 중 상태로 표시하고, 이후 `e`에 대한 새 쓰기를 거부한다.
4. A가 새 `K_{e+1}`을 만들고, 합친 전체 세션 데이터를 같은 `share_id`와 새 epoch로 암호화해 청크와 manifest를 올린다. 새 서명 epoch 문서도 올린다.
5. 새 봉투는 갱신된 로스터의 활성 기기 전부와 복구 공개키(항상)에만 만든다. 제거된 기기에는 만들지 않는다.
6. 모든 청크와 봉투가 업로드되면 A가 활성화를 요청한다. 서버는 `share_epoch = e+1`, `key_version = k+1`로 전환한다.
7. 새 epoch 검증이 끝나면 옛 epoch 암호문과 옛 봉투를 삭제한다.
8. 다른 기기는 버전 게이트로 새 epoch를 알고, 자기 봉투를 열어 `K_{e+1}`을 얻은 뒤 새 전체 스냅샷을 받아 교체한다.

실패 처리:

- 업로드 도중 A가 끊기면 서버는 회전 준비 상태에 TTL을 두고, 만료 시 기존 active epoch를 유지하거나 새 epoch를 재개할 수 있게 한다.
- 한 `base_epoch`에 대해 성공하는 전환은 하나만 허용한다. 동시 회전은 CAS에서 하나가 이기고 나머지는 409 후 최신 epoch를 받아 재시도한다.
- 회전 중 오프라인 기기 B가 옛 epoch 기준 미전송 로컬 변경을 갖고 돌아오면, 새 epoch 스냅샷을 받아 복호화한 뒤 로컬 변경을 기존 충돌 규칙으로 병합해 새 epoch에 업로드한다. 옛 epoch로는 업로드할 수 없다.

### link와의 관계

세션 키 회전은 기존 기기의 `link`를 다시 요구하지 않는다. 이미 승인된 기기의 공개키로 새 `K_n` 봉투만 배포한다. `link`나 `recover`가 다시 필요한 경우는 기기 키 자체가 바뀌었거나 새 기기를 추가할 때뿐이다.

## 10. `sessions`의 `remove`와 모드 변경

`localagents sessions`는 공유 중인 세션 목록을 보여주고, 세션을 고르면 세부 메뉴를 보여준다. v1 세부 메뉴는 `Remove from server`와 `Back`이다. 이후 세션 관리 기능이 늘어나면 이 메뉴에 추가한다.

```
Shared sessions:
> [Private] Fix auth bug · 3f2a9c1d
  [Standard] Landing page copy · 9b17d2e4

Fix auth bug
> Remove from server
  Back

Remove "Fix auth bug" from the server?
The local session stays on this PC. [y/N]
```

- `remove`는 서버의 공유 암호문, 봉투, epoch, 공유·연동·커서 메타데이터, 목록 레지스트리(`sessions_meta`)를 삭제하고 로컬 세션은 남긴다.
- 다른 PC는 더 이상 그 세션을 동기화하지 않고 웹 목록에서도 사라진다.
- `Standard`와 `Private` 사이 전환은 자동 변환하지 않는다. `remove` 후 새 모드로 `share`한다.
- 새로 `share`할 때는 새 `share_id`, 새 `K_s`, `share_epoch = 1`, `key_version = 1`을 쓴다. 예전 공유본의 캐시·커서·클라이언트 버전 게이트가 새 공유본과 섞이지 않는다.
- 회전은 같은 논리 세션 ID와 같은 `share_id`를 유지하고 `share_epoch`/`key_version`만 올린다. 새 세션 ID를 만들지 않는다.

명령 표면 정리:

| 명령 | 역할 |
| --- | --- |
| `share` | 새 세션 공유 및 모드 선택 |
| `link` | 이 PC 연결, 필요 시 Private 기기 승인 포함 |
| `approve` | 자동 승인 창을 못 쓸 때 수동 승인 |
| `recover` | 복구 비밀번호로 복원 |
| `sessions` | 공유 세션 목록 → 세션별 관리. v1은 `Remove from server` |
| `devices` | 승인 기기 목록 → 기기별 관리. v1은 `Remove device`와 회전 |

구현 참고:

- 현재 숨김 진단용 `localagents sessions`(현재는 `--jaeholee` 필요)는 사용자 명령과 이름이 겹치므로 다른 숨김 이름으로 옮긴다.
- 현재 서버의 `DELETE /share`는 D1의 `session_link`, `session_share`, `device_cursor`만 지우고 DO 본문과 `sessions_meta`를 남긴다. `remove` 구현 시 DO 본문·봉투·메타데이터까지 지우도록 확장한다.

## 11. 서버에 남는 메타데이터

서버가 `Private`에서도 알아야 하는 최소 항목이다.

| 항목 | 평문 저장 | 이유·노출 |
| --- | --- | --- |
| `user_id`, `session_id` | 예 | 소유권·라우팅. 세션 개수 노출 |
| `share_id` | 예 | 공유본 식별·캐시 무효화 |
| `encryption_mode` | 예 | 모드 분기, UI 잠금 표시 |
| `crypto_version` | 예 | 프로토콜 버전 |
| `share_epoch`, `key_version` | 예 | 쓰기 fencing·키 세대 |
| 회전/공유 상태 | 예 | 동시성 제어 |
| 생성·수정·마지막 활동 시각 | 예 | 정렬·동기화. 활동 시간대 노출 |
| 행 버전/커서, 행 수, 암호문 바이트 길이 | 예 | 동기화·저장. 대화량·활동량 노출 |
| 행 ID, part ordinal, 작성 기기 ID | 예 | 서버 upsert·파트 연결·기기별 워터마크. 작성 기기 단위 활동 노출 |
| 행 테이블 구분(`message`/`part`/`state`) | 예 | DO 테이블 분리. 메시지 종류(`user`/`assistant`/`idle` 등)는 암호문 안 |
| 기기 공개키·로스터·서명 | 예 | 공개 정보 |
| 복구 공개키·KDF 파라미터·암호화된 `R_seed` | 예 | 복구에 필요. 비밀번호 없이는 `R_seed` 복호화 불가 |
| 키 봉투 | 예 | 불투명 암호문 |
| 메시지·파트 `type`, `call_id`, 본문, 도구 결과 | 아니오 | 행 payload 암호문 안 |
| 제목, 프로젝트 경로, 모델, 비용, 토큰 수 | 아니오 | state/행 payload 암호문 안. `sessions_meta`에도 실제 값 저장 안 함 |
| 명령, 승인 내용 | 아니오 | v1 Private은 웹 명령·승인 미지원. 저장하지 않음 |
| `Standard` 세션 내용 | 기존과 동일 | 서버가 읽을 수 있음 |

- 기존에 Private 공유 세션은 없다. 지금 도입하는 구조이므로 과거 Private 평문 정리·마이그레이션은 없다.
- Private으로 공유되는 시점에 `sessions_meta` 행은 최소 메타데이터로 초기화한다. Standard → `remove` → Private 재공유도 `remove`가 기존 `sessions_meta`와 연동 정보를 삭제하므로 평문이 남지 않는다.
- 웹 목록은 Private 항목을 동일한 잠금 아이템과 최소 표시(예: “Private session”, 수정 시각)로 통일한다.
- 웹 아이템은 클릭을 막거나, 클릭 시 Private 세션은 웹에서 볼 수 없다는 모달을 띄운다. 직접 URL 진입은 없는 세션 처리 또는 `/sessions` 리다이렉트로 막는다.
- IP, 인증 로그, 요청 시각, 요금제 정보는 기존 서비스 운영상 별도로 남을 수 있으며 이 문서의 암호화 범위가 아니다.

## 12. 서버 저장소·API 설계

정확한 라우트 이름은 구현 시 기존 Hono/D1/DO 구조에 맞춘다. 새 E2EE 경로와 UI는 feature flag 뒤에 두고, 기존 Standard 공유·동기화·웹 목록은 flag와 무관하게 유지한다.

### D1 레지스트리

- `device_crypto_keys`
  - `device_id`, `user_id`, `enc_pub`, `sign_pub`, `status(pending|active|revoked)`, `created_at`, `approved_at`, `revoked_at`
  - `device_id` 기준 1행. `login`만으로 활성 행의 공개키를 덮어쓰지 못하고, 기존 활성 키가 있으면 `pending` 키로만 등록한다.
- `device_link_requests`
  - `request_id`, `user_id`, `new_device_id`, `enc_pub`, `sign_pub`, `ephemeral_pub`, `nonce`, `base_roster_version`, `signed_request`, `status(pending|approved|cancelled|expired)`, `expires_at`, `created_at`, `resolved_at`, `resolved_by_device_id`
  - 인덱스: `(user_id, status, expires_at)`. TTL 5분, 대기 요청 수·생성 빈도 제한.
- `device_rosters`
  - PK `(user_id, roster_version)`, `prev_hash`, `document`, `document_hash`, `signer_type`, `signer_id`, `created_at`
  - 서버는 `roster_version` CAS 저장만 수행하고, 클라이언트가 서명 사슬과 `prev_hash`를 검증한다.
- `recovery_keys`
  - `recovery_key_id`, `user_id`, `enc_pub`, `sign_pub`, `kdf_params`, `salt`, `wrap_nonce`, `wrap_ciphertext`, `status(active|retired)`, `created_at`, `retired_at`
  - 비밀번호·`R_seed` 평문은 저장하지 않는다.
- `session_epochs`
  - PK `(session_id, share_id, share_epoch)`, `key_version`, `status(staging|active|retired)`, `base_epoch`, `manifest_hash`, `signed_document`, `created_at`, `activated_at`
- `session_key_envelopes`
  - PK `(session_id, share_id, share_epoch, key_version, recipient_type, recipient_id)`, `envelope`, `created_at`
  - `recipient_type`은 `device|recovery`. 조회는 인증된 기기 자신의 봉투 또는 복구 흐름의 복구 봉투만 허용한다.
- `session_share` 확장
  - 기존 `session_id`, `user_id`, `created_at`에 추가: `share_id TEXT NOT NULL UNIQUE`, `encryption_mode TEXT NOT NULL DEFAULT 'standard'`, `crypto_version INTEGER`, `share_epoch INTEGER NOT NULL DEFAULT 1`, `key_version INTEGER NOT NULL DEFAULT 1`, `rotation_state TEXT`, `updated_at INTEGER`
  - Private으로 공유할 때 `share_id`를 새로 발급한다.
- `device_cursor` 확장
  - `share_id` 컬럼을 추가한다. 오래된 `share_id`의 커서는 새 공유본에 쓰지 않고 삭제·초기화한다.
- `sessions_meta`
  - Private 행에는 실제 제목·agent·model·비용·토큰 수·parent_id 등을 저장하지 않는다. `title`은 빈 값 또는 일반 표시로 두고 API 응답에서 null 처리하며, 모드·수정 시각만 노출한다.
  - Private 공유 시작 시 최소 행으로 초기화하고, `remove` 시 삭제한다.
- `commands`, `pending_approvals`
  - v1 Private은 웹 명령·승인을 지원하지 않는다. Private 세션에 대한 명령·승인 행을 저장·생성·처리하지 않는다.

### SessionRoom DO와 콘텐츠 API

- 6절의 `private_message`, `private_part`, `private_state`, `private_meta` 테이블을 사용한다.
- DO 내부 엔드포인트(논리):
  - `POST /append-private`: `private_meta`의 `share_id`/`share_epoch`/`key_version`을 확인하고 행 upsert, `session_version` 갱신.
  - `GET /list-private?sinceTime=&sinceId=&limit=`: 암호문 행과 상태, 커서, total 반환. payload를 파싱하지 않는다.
  - `POST /reset-private`: Private 테이블과 `private_meta`를 비우고 버전을 초기화. `share`/`remove`에서 호출.
  - 기존 `/version`은 공유한다.
- Worker 데몬 API:
  - `POST /api/daemon/session-messages`: `session_share.encryption_mode`로 분기. Private 본문은 6절 형식이며 `shareId`, `shareEpoch`, `keyVersion`이 현재 값과 다르면 409. Standard 요청이 Private 세션에 오거나 그 반대도 거부한다.
  - `GET /api/daemon/session-messages?sessionId=&sinceTime=&sinceId=&limit=`: Private이면 `shareId`, `shareEpoch`, `keyVersion`과 암호문 payload를 반환. 서버는 복호화하지 않는다.
  - `GET /api/daemon/session-messages/shares`: `encryptionMode`, `shareId`, `shareEpoch`, `keyVersion`을 포함. Private은 `title: null`.
  - `GET /api/daemon/session-messages/shared`: 연동된 공유 세션 목록에 같은 필드를 포함.
  - `POST /api/daemon/session-messages/share`: 요청에 `mode`와 Private이면 새 `shareId`를 포함. 서버는 `session_share`와 `sessions_meta` 최소 행을 준비하고, Private이면 `private_meta`를 초기화한다.
  - `DELETE /api/daemon/session-messages/share?sessionId=`: `remove`. DO의 Standard 행 또는 Private 테이블·메타를 비우고, D1의 `session_key_envelopes`, `session_epochs`, `session_share`, `session_link`, `device_cursor`, `sessions_meta`를 삭제한다. 로컬 세션은 건드리지 않는다.

### 기기·링크·복구·회전 API

- 기기 키·로스터:
  - `POST /api/daemon/e2ee/device-keys`: 기기 공개키 등록. 기존 활성 키가 있으면 `pending`으로만 등록하고 덮어쓰지 않는다.
  - `GET /api/daemon/e2ee/roster`: 최신 로스터 및 요청한 버전 이후 문서 조회.
  - `PUT /api/daemon/e2ee/roster`: `base_roster_version`과 `prev_hash` 조건 CAS 저장. 서버는 클라이언트 서명 검증 결과를 강제하지 않더라도 조건에 맞지 않으면 409.
- 링크 요청:
  - `POST /api/daemon/e2ee/link-requests`: 새 기기의 서명 요청 생성. TTL·rate limit 적용.
  - `GET /api/daemon/e2ee/link-requests?status=pending`: 기존 활성 기기의 대기 요청 목록. 새 기기 자신의 요청 조회도 허용한다.
  - `POST /api/daemon/e2ee/link-requests/:id/cancel`: 새 기기 취소. 상태를 `cancelled`로 바꾸고 WS `link-resolved`를 보낸다.
  - `POST /api/daemon/e2ee/link-requests/:id/approve`: 본문에 `baseRosterVersion`, 서명 로스터, 기기 봉투 목록. 요청 `pending`·TTL 유효·기준 `roster_version` 일치를 조건으로 로스터·기기 키 active·봉투·요청 `approved`를 하나의 D1 배치로 커밋한다. 실패는 409이며 다른 승인 기기에 `link-resolved`를 보낸다.
- 승인 알림:
  - NotificationRoom 이벤트에 `link-request`, `link-resolved`를 추가한다. DeviceVariables의 인증된 기기만 해당 사용자 방의 이벤트를 받는다.
  - WebSocket을 놓친 기기는 링크 요청 목록 폴링으로 해결 상태를 확인한다.
- 복구:
  - 복구 레코드 조회·저장. 복구 비밀번호는 서버로 보내지 않고 클라이언트가 `R_seed`를 복호화한다.
  - `R_sign`으로 서명한 복구 로스터 갱신은 기준 `roster_version` CAS로 커밋하고, 새 기기의 공개키 활성화와 봉투 등록을 같은 조건으로 처리한다.
- 봉투:
  - `GET /api/daemon/e2ee/envelopes?sessionId=&shareId=&shareEpoch=&keyVersion=`: 자기 기기 봉투만 조회.
  - `PUT /api/daemon/e2ee/envelopes`: 활성 기기가 해당 공유본·epoch의 봉투를 저장. 키·세대가 현재 상태와 맞지 않으면 거부.
- 회전:
  - `POST /api/daemon/e2ee/sessions/:sessionId/rotate/prepare`: `base_epoch` CAS로 `staging` 전환, 이후 이전 epoch 쓰기 거부.
  - 청크·manifest·서명 epoch 문서·새 봉투 업로드 후 `POST .../activate`: `share_epoch`/`key_version` 조건부 전환. 성공 후 이전 epoch 암호문·봉투 삭제.
- 기기 제거:
  - 활성 PC가 보내는 제거 요청에서 토큰 폐기·`unlinked_at`·대기 명령 만료·로스터 revoke·영향 세션 회전을 처리한다. 제거된 기기의 링크 요청·승인·재등록을 거부한다.
  - 웹 `/devices`는 서버 토큰만 해제해 E2EE 제거가 불완전해지므로, Private 공유가 있는 계정의 E2EE 활성 기기는 웹에서 제거하지 못하게 막고 `localagents devices`로 안내한다.

### 웹 API와 화면

- `GET /api/web/sessions`: `encryptionMode`를 포함해 반환한다. Private 항목은 `title: null`과 수정 시각 등 최소 필드만 내린다.
- 웹 `sessions` 목록은 Private 항목을 동일한 잠금 아이템으로 렌더링한다. 클릭을 막거나, 클릭 시 “Private sessions can't be viewed in the web inbox.” 모달을 띄운다.
- `GET /api/web/sessions/:id`, `GET /api/web/messages?tabId=`, 웹 명령·승인 API는 Private 세션에 대해 404(없는 세션 처리) 또는 403으로 거부하고 내용을 반환하지 않는다.
- `/sessions/[sessionId]` 직접 진입 시 Private이면 없는 세션 페이지 또는 `/sessions` 리다이렉트로 보낸다.
- Private 세션에 대한 웹 명령 생성·승인 처리 경로는 구현하지 않는다.

서버는 어떤 요청에서도 `K_s`, `D_seed`, `R_seed`, 복구 비밀번호를 받지 않는다. 링크·복구·회전 요청에는 rate limit, 크기 제한, idempotency key를 둔다.

### 로컬 저장

- 기기 시드와 보유 `K_s`는 로컬 키 저장소에 둔다. v1은 로컬 파일 `0600`, 상위 디렉터리 `0700`으로 두고 로그에 남기지 않는다. OS 키체인은 후속 범위다.
- 복구 비밀번호와 `R_seed` 평문은 기기에 상시 저장하지 않는다.
- `logout`은 로컬 키를 유지한다. `uninstall`은 확인 후 로컬 키와 저장 상태를 삭제한다.
- `uninstall`이 서버 토큰만 폐기하더라도 E2EE 로스터 제거·회전은 `devices`에서 별도로 처리한다는 점을 안내한다.

## 13. 구현 단계와 검증

1. 프로토콜 문서 확정 및 테스트 벡터 작성
2. 로컬 암호 모듈: `node:crypto` 기반 시드 파생·내용 암호화·봉투·서명, `@noble/hashes` 2.5.0 기반 Argon2id, canonical JSON과 테스트 벡터
3. D1/DO 스키마와 서버 API를 feature flag 뒤에 추가
4. `share` Private, 복구 비밀번호 필수 설정, Private DO 저장·동기화, 웹 잠금, `sessions`의 `remove`
5. `link` SAS, 자동 승인 창, `approve` 폴백, 키 전달, 온라인 기기 없을 때 Standard 계속·Private 재시도 안내
6. `recover` 별도 TUI와 no-echo 비밀번호 입력
7. `devices` 기기 제거, 회전, epoch fencing
8. dev에서 교차 기기 검증 후 문구·FAQ 수정

검증 항목:

- 봉투·내용·복구 레코드 변조, 잘못된 키, 잘못된 AAD(다른 `share_id`·epoch·필드·행 ID·ordinal) 실패
- 로스터 서명 사슬·`prev_hash`, 공개키 바꿔치기·rollback/fork 거부
- 기존 로그인 기기가 같은 `device_id`로 활성 공개키를 덮어쓰지 못함
- 첫 Private `share`에서 복구 비밀번호 필수, 취소 시 업로드 없음
- 승인되지 않은 PC의 Private `share` 거부(genesis 예외)
- Private 업로드의 `share_id`/`share_epoch`/`key_version` 불일치 거부
- Private payload를 서버가 파싱하지 않고, `sessions_meta`·`commands`·`pending_approvals`에 평문/행이 없는지 확인
- 두 기기 동시 승인·동시 회전의 조건부 업데이트 승자 하나, 패자 창 닫힘
- 온라인 승인 기기 자동 창, `approve` 폴백, 한 기기 승인 시 다른 창 종료, 취소·TTL·만료 처리
- 온라인 승인 기기가 없을 때 Standard는 계속 link되고 Private 재시도 안내가 표시됨
- 이미 link한 PC에서 `link` 재실행 시 Private 승인·연결
- `remove`가 DO Private 테이블·Standard 행·봉투·epoch·커서·목록 메타데이터를 모두 삭제하고 로컬 세션은 유지
- `remove` 후 재공유가 새 `share_id`를 발급하고 예전 캐시·커서와 섞이지 않음
- 웹 `sessions` 목록의 동일한 Private 잠금 아이템, 클릭 차단 또는 모달, 상세 직접 URL 차단, 상세·메시지·명령·승인 API 거부
- `recover` 후 새 기기 등록과 기존 기기 유지, 기존 로컬 세션 덮어쓰기 방지
- `devices` 제거 시 토큰 폐기·로스터 제거·영향 세션 회전, 마지막 활성 기기 제거 차단
- 회전 후 제거 기기가 새 서버 데이터를 열지 못함
- 오프라인 기기의 옛 epoch 쓰기 거부와 새 epoch 병합
- 서버 로그·DB·DO에 `Private` 평문과 비밀이 없는지 확인
- UI 동작은 구현 후 사장님이 직접 확인

## 14. 확정된 결정과 후속 범위

1. 새 `share` 기본 모드: `Standard` 기본, `Private` 선택
2. 기존 공유 세션: 자동 변환 없이 `Standard` 유지
3. 첫 Private `share`: 복구 비밀번호 설정 필수. 거절·취소 시 Private 공유 취소
4. 복구 비밀번호: Unicode NFC, 앞뒤 공백 유지, 최소 10자, 복잡도 없음, 숨김 입력+확인. Argon2id `m=65536`, `t=3`, `p=1`, salt 16바이트, 서버 파라미터 상한
5. v1 기기 권한: 승인된 모든 활성 기기가 모든 Private 세션 키 보유
6. 기기 추가·제거 서명 권한: 활성 기기 누구나 가능, 복구 키도 가능, quorum 없음
7. 회전 시작 권한: 활성 기기 누구나 가능. 서버 조건부 업데이트·CAS로 충돌 해결, 분산 락 없음
8. 로컬 시드 저장: v1은 파일 `0600`, 상위 디렉터리 `0700`. OS 키체인은 후속
9. v1 기기 제거 범위: 토큰 폐기 + 로스터 제거 + 세션 회전. 원격 로컬 삭제 없음. 마지막 활성 기기 제거 차단
10. 랜덤 복구 코드: v1 제외, 후속 옵션
11. 복구 비밀번호 변경 CLI/TUI: v1 제외, 후속. 프로토콜 절차만 유지
12. 암호 라이브러리: `node:crypto` + `@noble/hashes` 2.5.0, 버전 고정과 테스트 벡터 추가
13. 승인 창: 재시작 질문창과 분리, OpenCode 실행 여부 무관, 요청별 상태·종료
14. 명령 표면: `share`, `link`, `approve`, `recover`, `sessions`, `devices`. `remove`는 `sessions` 하위, `devices` 제거는 `devices` 하위
15. 동기화: 기존 커서·버전 게이트·repair 구조 재사용. Private은 DO 별도 테이블에 행 전체를 하나의 암호문 payload로 저장하고, 서버는 upsert·정렬·커서용 ID/시각/작성 기기만 평문으로 둔다. 별도 `e2ee-sync.md`는 만들지 않고 6·11·12절에 반영
16. Private 안내 문구는 원인·주체 설명보다 상황과 다음 행동을 보여준다. 승인 기기가 없으면 “No PC that has shared or linked the Private sessions is online.”로 알리고, 켠 뒤 `localagents link`를 다시 실행하게 한다. 승인되지 않은 PC의 `share`도 `localagents link` 후 다시 시도하게 안내한다.
17. 웹 Private 표시: 모든 Private 공유 세션을 동일한 잠금 아이템으로 표시한다. 클릭을 막거나 “Private sessions can't be viewed in the web inbox.” 모달을 띄우고, 직접 URL·상세·메시지·명령·승인 API를 막는다.
18. v1 Private에서는 웹 명령·승인을 지원하지 않고 저장하지 않는다. 기존에 Private 공유 세션은 없으므로 과거 Private 평문 정리 마이그레이션은 없다. Standard → `remove` → Private 재공유 시 `remove`가 기존 `sessions_meta`와 연동 정보를 삭제한다.
