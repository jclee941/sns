# Promptfoo 회귀 테스트

`src/content/writer.ts`의 실제 `writeReciprocityComment` 프롬프트 빌더를 그대로 호출해 생성 규칙(60자 제한, 중복 회피, `before-actions` 행동 완료 사칭 금지, 프롬프트 인젝션 방어)을 검증합니다.

## 실행

```bash
./evals/promptfoo/run.sh
```

결과 JSON은 `evals/promptfoo/results/`(Git 제외)에 저장됩니다. `personaContext`는 빈 스텁을 주입하므로 `/state`나 운영 자격증명을 읽지 않습니다.
