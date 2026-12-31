# Cloudflare Containers 운영 가이드

이 문서는 단일 VM Cloudflare Container + Durable Object(`SnsContainer`) + R2 V2 동기화 + 한국 상류 프록시 구성의 배포 및 운영 계약을 정리합니다.

## 구성 요약

- **Worker 이름**: `sns` (`cloudflare/wrangler.jsonc`)
- **커스텀 도메인**: 추적되지 않는 로컬 파일 `cloudflare/wrangler.local.jsonc`(`cloudflare/.gitignore`에 등록됨)에만 `routes`를 선언해 배포합니다.
- **내부 포트**: 컨테이너 HTTP 서비스는 `8790` 포트로 노출되며, `/_internal/*` 경로는 Worker에서 항상 `404`로 차단합니다.
- **동작 모드**: `SNS_CF_MODE`가 `active`가 아니면 fail-closed `standby`로 기동해 Threads/Slack/스케줄러를 실행하지 않습니다.

## 배포 절차

1. `cloudflare/wrangler.jsonc`를 `cloudflare/wrangler.local.jsonc`로 복사하고 `routes`에 운영 도메인을 추가합니다.
   ```jsonc
   "routes": [
     {
       "pattern": "sns.example.invalid",
       "custom_domain": true
     }
   ]
   ```
2. 아래 Worker 시크릿을 등록합니다(값은 저장소나 ConfigMap에 넣지 않습니다).
   - **관리/모드**: `SNS_CF_ADMIN_TOKEN`, `SNS_CF_MODE` (`standby` | `active`)
   - **R2 V2 상태 동기화**: `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_PREFIX`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
   - **상류 프록시(SOCKS5/HTTP)**: `SNS_UPSTREAM_PROXY_HOST`, `SNS_UPSTREAM_PROXY_SOCKS_PORT`, `SNS_UPSTREAM_PROXY_HTTP_PORT`, `SNS_UPSTREAM_PROXY_USER`, `SNS_UPSTREAM_PROXY_PASS`
   - **외부 연동 키**: `COUPANG_PARTNERS_ACCESS_KEY`, `COUPANG_PARTNERS_SECRET_KEY`, `DATA_GO_KR_SERVICE_KEY`, `SNS_DEAL_CHANNEL_ID`
   - **공개/런타임 설정**: `SNS_PUBLIC_BASE_URL`, `SNS_DEFAULT_LLM_BASE_URL` (예: `https://llm.example.invalid/v1`, LiteLLM 게이트웨이), `SNS_NO_PROXY_EXTRA` (게이트웨이 호스트명을 쉼표로 나열해 주거용 프록시 우회)
   - **T3 Code 결함 수신 웹훅(선택)**: `SNS_T3_DEFECT_WEBHOOK_ENABLED` (`true`), `SNS_T3_DEFECT_WEBHOOK_URL` (HTTPS), `SNS_T3_DEFECT_WEBHOOK_SECRET` (HMAC-SHA256) — `0600` `/run/sns-cf-secrets/t3-defect.env`로 분리해 `[program:report-health]`에만 전달하며, 워치독 결함 및 `/run/sns-r2-status.json`·`/run/sns-proxy-status.json` 연속 이상(2틱)을 서명된 `sns.defect` 이벤트로 발신합니다.
3. 배포 및 재기동:
   ```bash
   (cd cloudflare && bunx wrangler deploy --config wrangler.local.jsonc)
   ```
   `SNS_CF_MODE` 시크릿 또는 컨테이너 이미지 다이제스트가 변경되면 `SnsContainer`가 다음 요청·알람·크론에서 기존 컨테이너에 `SIGTERM`(R2 flush 포함)을 보내고 새 모드·이미지로 자동 재기동합니다.

시크릿은 컨테이너 기동 시 `0600` 개별 파일(`/run/sns-cf-secrets/{proxy,r2,coupang,public-data,runtime-config,t3-defect}.env`)로 분리된 뒤 환경에서 `unset`됩니다. Chromium 프로세스는 `NO_PROXY`, `no_proxy`, `SNS_PUBLIC_BASE_URL`, `SNS_DEFAULT_LLM_BASE_URL`, `SNS_NO_PROXY_EXTRA` 및 외부 연동 시크릿을 상속하지 않습니다.

## 페르소나 오버라이드 (`/state/personas.json`)

기본 코드(`src/config/personas.ts`)에는 합성 기본값(`demo_acct`, `우리 동네`)만 포함됩니다. 운영 페르소나는 `/state/personas.json`(또는 `SNS_PERSONAS_FILE`, 권한 `0600`)에 작성해 R2 V2로 동기화합니다.

```json
{
  "eunji": {
    "username": "example_handle",
    "weatherArea": "동네 이름",
    "weatherPoint": { "latitude": 37.57, "longitude": 126.98 },
    "cardNewsVoiceHint": "한 줄 힌트.",
    "aliases": ["은지", "은지님"],
    "life": [
      { "id": "item-1", "area": "work", "text": "일상 설정", "scenes": ["scene-a"] }
    ]
  }
}
```

- `eunji.username`은 앞선 `@` 제거·소문자화 후 `^[a-z0-9._]{1,30}$`를 통과해야 하며, 비객체 JSON이나 잘못된 핸들은 `PersonaConfigError("invalid_binding")`으로 즉시 중단합니다.
- `jieun.username`은 항상 `null`로 고정되며 `eunji`와 교차 바인딩할 수 없습니다.

## R2 V2 콘텐츠 주소화 오버레이 및 GC

오버레이 파일은 `blobs/<sha256>` 불변 키로 업로드되며 `manifest.json`의 `files[rel].blob`에 해시가 기록됩니다(기존 `files/<rel>` 레거시 항목도 복원 하위호환 유지). 중단된 플러시·`SIGKILL`이 발생해도 커밋된 `manifest.json`의 기존 blob은 덮어쓰지 않습니다.

- `r2-sync` 워처는 쿠키·설정·초안·웹훅 등 핵심 경로만 2초 디바운스로 즉시 반영(삭제 `ENOENT` 포함)하고, 고빈도 순환 경로(`Local Storage/leveldb`, `Session Storage`, `Sessions*`, `scheduler-outcomes`, `publish.queue/sequence`)는 60초 전체 스윕과 종료 `flush`에서 정리합니다. 대량 삭제 가드는 필수 파일 및 내구성 베이스 파일(쿠키·세션 메타데이터 포함)의 누적 손실과 단일 커밋 50% 초과 급감을 차단하되 순환 보존 경로(`threads-webhooks`, `persona-evidence`, 브라우저 `Local Storage`/`Session Storage`/`IndexedDB`/`Sessions*`/`PKIMetadata`)의 정상 만료는 허용하며, 스윕 실패 상태(`lastSweepOk`/`lastSweepError`)를 `/run/sns-r2-status.json`에 분리 노출합니다.
- `r2-sync` 워처는 1시간 주기로 `gcBlobs`(`r2-state.ts gc`, 회당 최대 5,000건·`SIGTERM` 시 즉시 중단)를 `syncChain` 안에서 직렬 실행해 현재 `manifest.json`에서 참조하지 않고 24시간 유예가 지난 고아 `blobs/*` 객체만 안전하게 삭제합니다. 운영 컨테이너가 실행 중일 때는 별도 수동 `r2-state.ts gc`를 동시에 실행하지 마십시오.
- **주의**: R2 버킷에 `blobs/` 대상 단순 기간 만료 라이프사이클 규칙(예: 7일 후 삭제)을 설정하지 마십시오. 장기 미변경 파일(`runtime.env`, `drafts/*`, `review-assets/*`)의 유효 blob까지 삭제되어 다음 복원이 `r2_object_missing`으로 실패합니다.

## 상류 프록시 헬스 프로브

`proxy-bridge`의 `127.0.0.1:8119/health`는 기본값으로 `https://cloudflare.com/cdn-cgi/trace`(우선) → `https://ipinfo.io/json`(429/5xx 등 일시 장애 시 폴백) 순서로 5분 캐시/주기로 출구 국가(`KR`)를 검증하고, `SNS_PROXY_STATUS_PATH`(`/run/sns-proxy-status.json`)에 최신 스냅샷을 원자 기록합니다. `SNS_PROXY_HEALTH_URL`을 명시하면 해당 단일 URL만 사용하며, 출구 국가 불일치(`country_mismatch`) 응답에는 폴백하지 않고 fail-closed 래치를 유지합니다.

## WAF / Security Level 예외 규칙

존 전체 `security_level`이 `under_attack`(IUAM)으로 전환되거나 Bot Fight Mode가 켜지면, Meta Graph 크롤러(`facebookexternalhit`), Meta 웹훅(`facebookexternalua`), 컨테이너 자체 `/media/once/*` 공개 검증 요청이 `403 managed_challenge`로 차단되어 이미지·캐러셀 게시와 웹훅 수신이 중단됩니다.

커스텀 도메인 존의 `http_request_firewall_custom` 규칙에 운영 호스트의 `/media/*`, `/webhook`, `/_cf/*`, `/`, `/health` 경로만 한정해 `securityLevel`/`http_request_sbfm`/`bic`/`hot`/`uaBlock` 스킵 규칙을 등록합니다(`/webhook`은 HMAC 서명, `/media/once/*`는 일회성 암호화 토큰, `/_cf/*`는 Bearer 토큰으로 별도 인증됨).

## 수동 배포 (GitHub Actions CD)

Cloudflare Containers 무료 한도 초과 방지를 위해 주 운영을 K3s로 복귀함에 따라 `push` 자동 배포는 비활성화되어 있으며, [`.github/workflows/cloudflare-deploy.yml`](../.github/workflows/cloudflare-deploy.yml)은 **`workflow_dispatch` 수동 실행 전용**으로만 동작합니다(`concurrency: cloudflare-deploy` 직렬화).

- **퍼블릭 저장소 안전 계약**: 커스텀 도메인 `routes`는 `cloudflare/wrangler.jsonc`에 커밋하지 않습니다. 워크플로는 실행 시점에만 `SNS_CF_ROUTE_PATTERN` 시크릿과 `SNS_GIT_SHA`/`SNS_BUILT_AT` 빌드 변수를 주입한 비추적 임시 파일 `cloudflare/wrangler.deploy.jsonc`를 생성해 배포하고, `if: always()` 단계에서 즉시 삭제합니다(도메인·토큰·진단 원문 로그 출력 금지).
- **Fail-closed 시크릿 게이트**: 아래 필수 시크릿 중 하나라도 미등록이면 배포를 실패 루프에 빠뜨리지 않고 `GITHUB_STEP_SUMMARY`에 누락된 시크릿 이름만 안내한 뒤 안전 종료합니다.
- **배포 및 검증 순서**: GHCR 로그인 → 사전 `POST /_cf/flush`(standby `409`는 정상 통과, 긴급 복구 시 `workflow_dispatch`의 `skip_pre_flush` 사용 가능) → `cloudflare/bun.lock` 고정 `wrangler`로 `SNS_GIT_SHA=${{ github.sha }}`·`SNS_BUILT_AT` 빌드 인자 포함 `wrangler deploy` → `GET /_cf/status?lite=1`에서 `running: true`, `ready: true`(active 모드는 `/run/sns-r2-restored` + `web` `8790` 응답 완료), `imageMismatch: false`, `modeMismatch: false`, `deployedCommit == github.sha` 확인(최대 600초 대기).

| GitHub Actions 시크릿 | 용도 | 예시(플레이스홀더) |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Workers / Containers 배포 권한이 있는 Cloudflare API 토큰 | `cf_api_token_placeholder` |
| `CLOUDFLARE_ACCOUNT_ID` | 대상 Cloudflare 계정 ID | `00000000000000000000000000000000` |
| `SNS_CF_ROUTE_PATTERN` | 운영 커스텀 도메인 호스트명(`custom_domain: true`) | `sns.example.invalid` |
| `SNS_CF_ADMIN_TOKEN` | `/_cf/flush`·`/_cf/status` 인증용 Bearer 토큰 | `admin_token_placeholder` |
| `SNS_GHCR_TOKEN` | `ghcr.io/jclee941/sns/*` 베이스 이미지 풀용 토큰 | `ghp_placeholder` |

## 관리 엔드포인트 (`Authorization: Bearer $SNS_CF_ADMIN_TOKEN`)

| 엔드포인트 | 메서드 | 설명 |
| --- | --- | --- |
| `/_cf/status?deep=1` | `GET` | 컨테이너 상태, `deployedCommit`/`builtAt`(`/etc/sns-build-info.json`, 미존재 시 `null`), `diagnostics.stdout`(Supervisor, 프록시, R2 V2, CDP, 뷰어) 출력 |
| `/_cf/exec` | `POST` | `{ "argv": ["..."] }` 형식으로 컨테이너 명령 실행(출력 최대 1 MiB) |
| `/_cf/flush` | `POST` | `active` 상태에서 현재 컨테이너 상태를 R2 V2로 즉시 flush |
| `/_cf/restart` | `POST` | `SIGTERM` 전송(R2 flush 포함) 후 컨테이너 재기동 |

## CI 참고

퍼블릭 저장소의 PR 머지는 필수 체크 `verify`(`ubuntu-latest`)만 요구하며, `ai-review`는 참고용(advisory)입니다.
