# friday.ceo — 멀티에이전트 코어 (Showcase)

> **friday.ceo** = 국내 약 404만 1인 자영업자·프리랜서를 위한 **AI 비즈니스 OS**.
> AI가 도구가 아니라 **'팀'**으로 합류해, 재무·CRM·계약·일정·정부지원사업을 함께 운영합니다.
>
> 이 저장소는 전체 제품(비공개)에서 **가장 복잡한 부분 — 멀티에이전트 자동화 코어**만 발췌한 **읽기용 쇼케이스**입니다. (대표 정재욱 1인이 직접 설계·구현)

---

## 왜 이 코드인가 — "AI를 팀원처럼"

friday.ceo는 두 겹으로 'AI를 팀원처럼' 씁니다.

1. **제품 안에서**: 사용자에게 AI 이사회·매일 출근하는 AI 비서·오토파일럿이라는 'AI 팀'을 줍니다.
2. **빌드 과정에서**: 대표 1인이 Claude Code를 개발팀처럼 운용해, 2026년 1월 첫 커밋 이후 약 980 커밋으로 web·mobile·desktop과 두 번째 제품(move.zero)까지 구현했습니다.

아래 코드는 그 (1)을 가능하게 하는 엔진입니다. 역할별 에이전트가 **비즈니스 도구 13종 + AI 생성 기능 14종**을 function calling으로 호출·조합해, 단일 LLM 호출의 한계를 넘어 경영 업무를 *실행*합니다.

---

## 아키텍처

```
                          ┌──────────────────────────┐
   대화형 에이전트  ──────▶│   agent-runtime.ts       │  tool-use 2-pass 오케스트레이션
   (AI 비서·이사회)        │   (수집 → 통합 → 응답)    │
                          └────────────┬─────────────┘
                                       │ 공유
   백그라운드 에이전트 ─────────────────┤
   (heartbeat, 매일 09:00)             │
                                       ▼
            ┌──────────────────┐   ┌──────────────────┐   ┌──────────────────┐
            │ agent-registry   │   │ tool-registry    │   │ tool-executor    │
            │ plan·mode 게이팅 │   │ 도구 13종 + 위험도 │   │ 검증·실행·차감     │
            └──────────────────┘   └──────────────────┘   └──────────────────┘
```

| 파일 | 줄수 | 역할 |
|---|---|---|
| `_shared/tool-registry.ts` | 267 | **도구 카탈로그** — 비즈니스 도구 13종 정의(업무·거래·인맥·재무·지원사업·연락). 각 도구에 `risk(read/write/danger)`·`credit_cost`·`category` 메타. 대화형/백그라운드 에이전트가 **단일 소스**로 공유 |
| `_shared/tool-executor.ts` | 538 | **2-pass 실행기** — 도구별 입력 검증, 이름 기반 **퍼지 매칭**(인맥·프로젝트 자동 연결), DB 실행, 결과 통합. 위험도·모드로 **AI가 임의로 위험한 동작을 못 하게 차단** |
| `_shared/agent-registry.ts` | 100 | **에이전트 레지스트리** — 시스템/사용자 정의 에이전트 로드, **plan 게이팅**(요금제별 자격), **mode 해석**(off/suggest/auto), `shouldRunAgent()` 통합 판정 |
| `_shared/agent-runtime.ts` | 97 | **런타임** — Claude tool-use를 받아 도구를 수집·실행하고 결과를 다시 모델에 통합하는 2-pass 루프 |
| `agent-heartbeat/index.ts` | 492 | **선제적 백그라운드 에이전트** — 매일 09:00 KST(Cron) 재무·고객·일정을 규칙 스캔 → `activity_log` 저장 → **AI 브리핑 생성**(Claude) → `auto` 모드는 **서버에서 직접 실행**(하루 상한 캡으로 폭주 방지) |

---

## 핵심 설계 결정

- **능동 실행(조회 아님)**: heartbeat가 매일 사용자 없이도 경영을 점검하고 *먼저* 챙길 일을 보고합니다. 기존 SaaS의 '열어봐야 보이는' 모델과 반대.
- **다단계 안전장치**: 도구마다 `risk(read/write/danger)` + 에이전트 `mode(suggest/auto)`를 곱해 게이팅. `auto` 자동 실행은 보수적 액션(`create_task` 등)만 + **하루 상한 캡**.
- **단일 실행기 공유**: 대화형·백그라운드 모든 에이전트가 같은 `tool-registry` + `tool-executor`를 공유 → 일관성·유지보수성.
- **비밀은 코드 밖**: 모든 API 키는 `Deno.env`에서 읽습니다(이 저장소에 키·시크릿 없음).

---

## 기술 스택

- **런타임**: Deno (Supabase Edge Functions)
- **언어**: TypeScript
- **LLM**: Anthropic Claude (function calling / tool-use)
- **데이터**: Supabase Postgres + Row Level Security(사용자별 멀티테넌시 격리)
- **멀티플랫폼**: Turborepo 모노레포로 Web·Mobile(Expo)·Desktop(Electron)을 한 코드베이스에서 운영 (이 쇼케이스엔 백엔드 코어만 포함)

---

## 참고

- 본 저장소는 **읽기용 큐레이션 발췌**입니다. 일부 `import`는 전체 제품 저장소(비공개)의 다른 모듈(`recommendation-executor`, `console-thread`, `credits` 등)을 참조하므로, 이 발췌만으로는 빌드·실행되지 않습니다.
- 전체 저장소(커밋 이력 포함) 접근은 심사 시 요청에 따라 제공 가능합니다.
- 제품: https://friday.ceo · 회사: https://mvmt.city
