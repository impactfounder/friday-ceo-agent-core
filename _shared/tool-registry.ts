// supabase/functions/_shared/tool-registry.ts
// 도구 카탈로그 — 모든 에이전트(대화·백그라운드)가 공유하는 행동 정의 + 위험도 메타.
// 도구 정의는 ai-assistant/index.ts:137-332(TOOLS)에서 이동, risk/category/credit_cost 메타 추가.
// 실행 로직은 tool-executor.ts(executeTool), 크레딧 차감은 credits.ts(deductCredits).

export type ToolRisk = 'read' | 'write' | 'danger'
export type ToolCategory = 'task' | 'people' | 'finance' | 'grant' | 'calendar'

export interface ToolDefinition {
  name: string
  description: string
  input_schema: Record<string, unknown>
  risk: ToolRisk
  credit_cost: number
  category: ToolCategory
}

// 도구 정의 순서는 기존 TOOLS와 동일하게 유지(행위 보존).
export const TOOL_CATALOG: ToolDefinition[] = [
  {
    name: 'create_task',
    risk: 'write',
    credit_cost: 2,
    category: 'task',
    description:
      '새 업무(태스크)를 생성합니다. 제목은 필수. 인맥 이름으로 담당자 연결, 프로젝트 이름으로 프로젝트 연결이 가능합니다. "홍길동에게 보고서 전달" → person_name="홍길동", title="보고서 전달".',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '업무 제목' },
        person_name: { type: 'string', description: '담당/관련 인맥 이름 (선택, 이름으로 자동 매칭하여 assignee로 연결)' },
        project_name: { type: 'string', description: '연결할 프로젝트 이름 (선택, 이름으로 자동 매칭)' },
        project_id: { type: 'string', description: '연결할 프로젝트 ID (선택, project_name 우선)' },
        priority: { type: 'string', enum: ['높음', '보통', '낮음'], description: '우선순위 (기본: 보통)' },
        due_date: { type: 'string', description: '마감일 (YYYY-MM-DD 형식, 선택). 기간이 "A ~ B" 범위로 주어지면 종료일 B를 사용.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'list_tasks',
    risk: 'read',
    credit_cost: 1,
    category: 'task',
    description: '사용자의 업무 목록을 조회합니다. 필터로 오늘, 이번 주, 지연, 전체를 선택할 수 있습니다.',
    input_schema: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['today', 'this_week', 'overdue', 'all'], description: '필터 (기본: all)' },
      },
    },
  },
  {
    name: 'search_people',
    risk: 'read',
    credit_cost: 1,
    category: 'people',
    description: '인맥(연락처)을 검색합니다. 이름이나 회사명으로 검색하거나, 카테고리로 필터링할 수 있습니다.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '검색어 (이름 또는 회사명)' },
        category: { type: 'string', enum: ['client', 'partner', 'network'], description: '카테고리 필터 (선택)' },
      },
    },
  },
  {
    name: 'get_financial_summary',
    risk: 'read',
    credit_cost: 1,
    category: 'finance',
    description: '재무 요약(수입/지출 합계)을 조회합니다.',
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['this_month', 'last_month'], description: '기간 (기본: this_month)' },
      },
    },
  },
  {
    name: 'search_grants',
    risk: 'read',
    credit_cost: 1,
    category: 'grant',
    description: '정부 지원사업을 검색합니다. 키워드 없이 호출하면 마감 임박한 지원사업을 보여줍니다.',
    input_schema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '검색 키워드 (선택, 비워두면 마감 임박순 전체 조회)' },
      },
    },
  },
  {
    name: 'create_grant_project',
    risk: 'write',
    credit_cost: 3,
    category: 'grant',
    description:
      '지원사업 공고를 기반으로 프로젝트를 자동 생성합니다. 워크스페이스, 업무 체크리스트, 마감일 역산 일정이 자동 설정됩니다. 사용자가 "지원사업 준비해줘", "NIPA SaaS 신청 준비", "GovTech 준비" 같은 요청을 하면 이 도구를 사용하세요.',
    input_schema: {
      type: 'object',
      properties: {
        grant_title: { type: 'string', description: '지원사업명 (예: NIPA SaaS 지원사업)' },
        due_date: { type: 'string', description: '접수 마감일 (YYYY-MM-DD). 신청/접수 기간이 "A ~ B" 범위면 반드시 종료일 B를 사용하고, 공고일·접수 시작일을 마감일로 쓰지 말 것.' },
        grant_id: { type: 'string', description: '지원사업 ID (grants 테이블, 선택)' },
        template_type: {
          type: 'string',
          enum: ['general', 'nipa_saas', 'govtech'],
          description: '템플릿 유형 (선택, 기본: general)',
        },
      },
      required: ['grant_title', 'due_date'],
    },
  },
  {
    name: 'create_contact_log',
    risk: 'write',
    credit_cost: 2,
    category: 'people',
    description:
      '인맥에 대한 연락 기록을 추가합니다. 통화, 미팅, 이메일 등의 기록을 남기고 last_contact_date를 자동 갱신합니다. 사용자가 "김대표님이랑 통화했어", "오늘 미팅 다녀왔어" 같은 말을 하면 이 도구를 사용하세요.',
    input_schema: {
      type: 'object',
      properties: {
        person_name: { type: 'string', description: '인맥 이름 (검색 후 자동 매칭)' },
        contact_type: { type: 'string', enum: ['전화', '미팅', '이메일', '식사', '기타'], description: '연락 유형' },
        note: { type: 'string', description: '메모 내용 (선택)' },
        title: { type: 'string', description: '제목 (선택)' },
        date: { type: 'string', description: '연락 일시 (YYYY-MM-DD, 기본: 오늘)' },
      },
      required: ['person_name', 'contact_type'],
    },
  },
  {
    name: 'create_transaction',
    risk: 'write',
    credit_cost: 2,
    category: 'finance',
    description:
      '거래를 생성합니다. 받을 돈(미수금)은 type=income, 나갈 돈(미지급금)은 type=expense. "사무실 월세 150만원 나갈돈으로 등록해줘", "A사한테 500만원 받을돈 추가해줘" 같은 요청에 사용.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '거래 제목 (예: 사무실 월세, A사 프로젝트 잔금)' },
        amount: { type: 'number', description: '금액 (양수)' },
        type: { type: 'string', enum: ['income', 'expense'], description: 'income=받을돈, expense=나갈돈' },
        counterparty: { type: 'string', description: '거래처명 (선택)' },
        due_date: { type: 'string', description: '마감일 (YYYY-MM-DD, 선택)' },
        note: { type: 'string', description: '메모 (선택)' },
        status: { type: 'string', enum: ['pending', 'paid'], description: '상태 (기본: pending). paid=이미 완료된 거래' },
      },
      required: ['title', 'amount', 'type'],
    },
  },
  {
    name: 'update_transaction',
    risk: 'write',
    credit_cost: 2,
    category: 'finance',
    description:
      '기존 거래를 수정합니다. 제목으로 검색하여 자동 매칭합니다. "사무실 월세 금액 200만원으로 변경해줘", "A사 잔금 입금 확인해줘" 같은 요청에 사용.',
    input_schema: {
      type: 'object',
      properties: {
        search_title: { type: 'string', description: '수정할 거래 제목 (검색용)' },
        title: { type: 'string', description: '새 제목 (선택)' },
        amount: { type: 'number', description: '새 금액 (선택)' },
        counterparty: { type: 'string', description: '새 거래처 (선택)' },
        due_date: { type: 'string', description: '새 마감일 (선택)' },
        status: { type: 'string', enum: ['pending', 'paid', 'overdue'], description: '상태 변경 (선택). paid=입금/지급 확인' },
        note: { type: 'string', description: '새 메모 (선택)' },
      },
      required: ['search_title'],
    },
  },
  {
    name: 'delete_transaction',
    risk: 'danger',
    credit_cost: 2,
    category: 'finance',
    description: '거래를 삭제합니다. 제목으로 검색하여 자동 매칭합니다. "사무실 월세 거래 삭제해줘" 같은 요청에 사용.',
    input_schema: {
      type: 'object',
      properties: {
        search_title: { type: 'string', description: '삭제할 거래 제목 (검색용)' },
      },
      required: ['search_title'],
    },
  },
  {
    name: 'update_task',
    risk: 'write',
    credit_cost: 2,
    category: 'task',
    description:
      '기존 업무를 수정합니다. 제목으로 검색하여 자동 매칭합니다. "태평양 업무 완료로 변경해줘", "회사소개서 마감일 4/15로 바꿔줘" 같은 요청에 사용.',
    input_schema: {
      type: 'object',
      properties: {
        search_title: { type: 'string', description: '수정할 업무 제목 (검색용)' },
        title: { type: 'string', description: '새 제목 (선택)' },
        status: { type: 'string', enum: ['할일', '진행중', '완료'], description: '상태 변경 (선택)' },
        priority: { type: 'string', enum: ['높음', '보통', '낮음'], description: '우선순위 변경 (선택)' },
        due_date: { type: 'string', description: '새 마감일 YYYY-MM-DD (선택)' },
        project_name: { type: 'string', description: '프로젝트 변경 (이름, 선택)' },
      },
      required: ['search_title'],
    },
  },
  {
    name: 'delete_task',
    risk: 'danger',
    credit_cost: 2,
    category: 'task',
    description: '업무를 삭제합니다. 제목으로 검색하여 자동 매칭합니다.',
    input_schema: {
      type: 'object',
      properties: {
        search_title: { type: 'string', description: '삭제할 업무 제목 (검색용)' },
      },
      required: ['search_title'],
    },
  },
  {
    name: 'schedule_contact',
    risk: 'write',
    credit_cost: 2,
    category: 'calendar',
    description:
      '특정 인물에게 연락할 일정을 캘린더에 등록합니다. 전화/미팅/이메일/식사 등의 방식과 날짜를 지정합니다. "이번 주 금요일에 김철수한테 전화해야지", "다음 주 월요일 이영희랑 점심 잡아줘", "박민준에게 내일 메일 보내야 해" 같은 요청에 사용하세요.',
    input_schema: {
      type: 'object',
      properties: {
        person_name: { type: 'string', description: '연락할 사람 이름 (인맥 DB에서 검색)' },
        scheduled_date: { type: 'string', description: '일정 날짜 (YYYY-MM-DD)' },
        scheduled_time: { type: 'string', description: '시간 (HH:MM, 선택, 없으면 종일)' },
        contact_type: { type: 'string', enum: ['전화', '미팅', '이메일', '식사', '기타'], description: '연락 방식' },
        note: { type: 'string', description: '메모 (선택)' },
        remind_before: { type: 'number', enum: [10, 30, 60, 1440], description: '알림: 분 단위 (10=10분전, 30=30분전, 60=1시간전, 1440=1일전, 선택)' },
      },
      required: ['person_name', 'scheduled_date', 'contact_type'],
    },
  },
]

// Claude tool_use 스펙으로 변환 (name/description/input_schema만 — risk/credit_cost/category는 내부 메타).
export function toClaudeToolSpec(
  tools: ToolDefinition[],
): { name: string; description: string; input_schema: Record<string, unknown> }[] {
  return tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }))
}

// 도구별 크레딧 비용 (카탈로그에서 파생 — 단일 출처).
export const TOOL_CREDITS: Record<string, number> = Object.fromEntries(
  TOOL_CATALOG.map((t) => [t.name, t.credit_cost]),
)

// allowlist + 위험도 거버넌스 필터 (Phase 4 런타임/디스패처에서 사용).
// - allowlist에 없는 도구 제외
// - 사용자 정의 에이전트는 danger 도구 항상 차단
// - auto(자동 실행) 모드는 danger 도구 차단 (시스템/사용자 공통 2차 방어)
export function filterToolsByAllowlist(
  allowlist: string[],
  outputMode: 'auto' | 'suggest',
  isUserDefined: boolean,
): ToolDefinition[] {
  return TOOL_CATALOG.filter((tool) => {
    if (!allowlist.includes(tool.name)) return false
    if (isUserDefined && tool.risk === 'danger') return false
    if (outputMode === 'auto' && tool.risk === 'danger') return false
    return true
  })
}
