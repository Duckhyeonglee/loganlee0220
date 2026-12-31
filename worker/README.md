# Logan Lee 음악 라운지 — Pi U2A 결제 Worker (Cloudflare Workers)

Pi Network `user_to_app`(U2A) 결제의 **서버 승인(approve)·완료(complete)·미완료 복구(incomplete)** 를 처리하는 Cloudflare Workers 무료 백엔드입니다. 외부 npm 패키지가 없어 `worker.js` 한 파일을 Cloudflare 대시보드 에디터에 그대로 붙여넣어도 바로 동작합니다.

## 파일

| 파일 | 설명 |
| --- | --- |
| `worker.js` | Worker 본체 (단일 파일, 의존성 0) |
| `wrangler.toml` | Wrangler 배포 설정 (`name = "logan-lee-pi-payments"`) |
| `test.mjs` | 단위 테스트 (mock `fetch`, `node worker/test.mjs`) |

## 엔드포인트

| 메서드 | 경로 | 요청 본문 | 하는 일 |
| --- | --- | --- | --- |
| GET | `/health` | – | `{ ok, service: "logan-lee-pi-payments", configured }` — `configured`는 `PI_NETWORK_API_KEY` 등록 여부 |
| POST | `/api/payments/approve` | `{ paymentId }` | Pi API에서 결제를 다시 조회해 `direction`·`metadata.productId`·`amount`를 서버 카탈로그와 대조한 뒤 approve |
| POST | `/api/payments/complete` | `{ paymentId, txid }` | 같은 대조 후 `transaction.txid`와 요청 `txid` 일치 확인 → complete |
| POST | `/api/payments/incomplete` | `{ payment: { identifier, transaction? } }` | `payment.identifier`로 서버 재조회 → 미승인이면 approve, `txid`가 있으면 complete (각각 멱등) |

모든 approve/complete는 이미 처리된 결제면 Pi API를 다시 부르지 않고 `alreadyApproved: true` / `alreadyCompleted: true`로 성공을 돌려줍니다.

### 서버 소유 상품 카탈로그 (`CATALOG`)

프론트엔드가 보내는 금액은 믿지 않습니다. Pi 결제의 `metadata.productId`가 아래 키 중 하나이고, Pi가 돌려준 `amount`가 카탈로그 금액과 같아야만 승인/완료합니다.

| `metadata.productId` | `amount` (Pi) | `memo` |
| --- | --- | --- |
| `tip-0.1` | 0.1 | Logan Lee 음악 라운지 응원 (0.1 Pi) |
| `tip-0.5` | 0.5 | Logan Lee 음악 라운지 응원 (0.5 Pi) |
| `tip-1` | 1 | Logan Lee 음악 라운지 응원 (1 Pi) |
| `custom-song-3` | 3 | Logan Lee 맞춤 노래 제작 신청 (3 Pi) |

### 허용 CORS Origin

`Access-Control-Allow-Origin`은 요청 `Origin`이 아래와 일치할 때만 그 값을 그대로 돌려줍니다(`*`는 반환하지 않음, `Vary: Origin` 항상 포함).

- `https://duckhyeonglee.github.io` (GitHub Pages 원본)
- `https://loganlee8912.pinet.com` (Pi App Studio 앱 주소)
- `https://*.pinet.com`, `https://*.minepi.com` (https, 기본 포트만; apex 도메인 포함)

목록에 없는 브라우저 Origin은 preflight `OPTIONS`와 일반 요청 모두 403 `ORIGIN_NOT_ALLOWED`로 거절합니다. `Origin` 헤더가 없는 서버 간 호출은 통과합니다.

## 배포 방법

### 방법 A — Cloudflare 대시보드에 붙여넣기 (가장 간단)

1. https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker**
2. 이름을 `logan-lee-pi-payments` 로 정하고 Deploy
3. **Edit code** → 기존 코드를 모두 지우고 `worker/worker.js` 내용을 그대로 붙여넣기 → **Deploy**
4. 그 Worker의 **Settings → Variables and Secrets → Add**
   - Type: **Secret**
   - Variable name: **`PI_NETWORK_API_KEY`**
   - Value: Pi App Studio / Pi Developer Portal에서 발급받은 서버 API 키
   → **Deploy**
5. `https://logan-lee-pi-payments.<서브도메인>.workers.dev/health` 접속 →
   `{"ok":true,"service":"logan-lee-pi-payments","configured":true}` 확인

### 방법 B — Wrangler CLI

```bash
cd worker
npx wrangler deploy
npx wrangler secret put PI_NETWORK_API_KEY   # 실행 후 키를 입력 (파일·코드에 적지 않음)
```

## 테스트

```bash
node worker/test.mjs            # 또는  node --test worker/test.mjs
```

- 요구: Node.js 18 이상 (내장 `fetch`/`Request`/`Response` 사용, 추가 패키지 없음)
- Pi API(`https://api.minepi.com/v2`)는 테스트 안의 mock `fetch`가 대신 응답합니다. 테스트에 들어 있는 키 문자열은 가짜 `dummy-test-key-not-real` 이며 실제 키가 아닙니다.

## 보안 메모

- **비밀값은 `PI_NETWORK_API_KEY` Secret 하나뿐**입니다. `worker.js`·`wrangler.toml`·테스트·로그 어디에도 키 값을 적지 않았고, 응답·에러 메시지·`console.error`에도 키를 출력하지 않습니다.
- 결제 승인/완료는 항상 Pi API에서 결제를 **다시 조회해** 방향(`user_to_app`)·상품(`metadata.productId`)·금액·`txid`를 서버 카탈로그 기준으로 검증한 뒤에만 진행합니다.
- `paymentId`·`txid`는 영문·숫자·`_`·`-` 8~128자만 허용해 URL 경로 조작을 막습니다. 요청 본문은 64KB로 제한합니다.

## 다음 단계 — 프론트엔드(`index.html`) 연결

Worker 배포로 URL이 확정되면 라이브 `index.html`에서 다음을 채우고 `PI_PAYMENTS_ENABLED = true`로 바꿉니다. (그 전까지는 `PI_PAYMENTS_ENABLED = false` 유지 → 가짜 결제 없음)

1. Worker 주소 상수 추가: `const PI_PAYMENT_API_BASE = "https://logan-lee-pi-payments.<서브도메인>.workers.dev";`
2. CSP `connect-src`에 Worker 주소 추가.
3. `Pi.createPayment`의 `metadata`를 카탈로그 키로 맞춤: `metadata: { productId: "tip-0.1" }` (0.1 / 0.5 / 1 Pi 각각 `tip-0.1` / `tip-0.5` / `tip-1`, 맞춤 노래 3 Pi는 `custom-song-3`). 현재 초안의 `metadata: { kind: "tip", amount }` 는 Worker가 `UNKNOWN_PRODUCT`로 거절하므로 반드시 `productId`로 바꿔야 합니다.
4. 콜백 연결:
   - `onReadyForServerApproval(paymentId)` → `POST {PI_PAYMENT_API_BASE}/api/payments/approve` body `{ paymentId }`
   - `onReadyForServerCompletion(paymentId, txid)` → `POST {PI_PAYMENT_API_BASE}/api/payments/complete` body `{ paymentId, txid }`
   - `onIncompletePaymentFound(payment)` → `POST {PI_PAYMENT_API_BASE}/api/payments/incomplete` body `{ payment }`
5. Pi App Studio의 Pi Payments 설정에서 수신 서버/콜백 URL이 필요하면 같은 Worker 주소를 사용.
