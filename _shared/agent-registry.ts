// supabase/functions/_shared/agent-registry.ts
// 에이전트 레지스트리 조회 헬퍼 — 백그라운드 함수(heartbeat/grant-hunter/weekly)가
// agent_definitions(시스템 에이전트) + agent_user_states(사용자별 모드) + plan 게이팅을
// 참조하기 위한 공통 유틸. 별도 dispatcher 없이 각 함수가 자기 에이전트를 담당한다.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

export type AgentMode = 'off' | 'suggest' | 'auto'

export interface AgentDefinitionRow {
  id: string
  slug: string
  name: string
  persona: string
  required_plan: 'starter' | 'pro'
  default_output_mode: AgentMode
  tool_allowlist: string[]
  enabled: boolean
}

/** 시스템 에이전트(enabled) 정의를 slug→def 맵으로 로드. 함수 시작 시 1회 호출. */
export async function getSystemAgents(supabase: SupabaseClient): Promise<Map<string, AgentDefinitionRow>> {
  const { data, error } = await supabase
    .from('agent_definitions')
    .select('id, slug, name, persona, required_plan, default_output_mode, tool_allowlist, enabled')
    .is('owner_id', null)
    .eq('enabled', true)

  const map = new Map<string, AgentDefinitionRow>()
  if (error || !data) {
    if (error) console.error('[agent-registry] getSystemAgents', error.message)
    return map
  }
  for (const a of data as AgentDefinitionRow[]) map.set(a.slug, a)
  return map
}

/** 대화 라우팅용 — id로 단일 에이전트(시스템 또는 사용자) 로드. 소유권 검증은 호출측. */
export interface LoadedAgent {
  id: string
  owner_id: string | null
  slug: string
  name: string
  persona: string
  tool_allowlist: string[]
  required_plan: 'starter' | 'pro'
}

export async function loadAgentById(supabase: SupabaseClient, agentId: string): Promise<LoadedAgent | null> {
  const { data, error } = await supabase
    .from('agent_definitions')
    .select('id, owner_id, slug, name, persona, tool_allowlist, required_plan, enabled')
    .eq('id', agentId)
    .maybeSingle()
  if (error || !data) {
    if (error) console.error('[agent-registry] loadAgentById', error.message)
    return null
  }
  if (!data.enabled) return null
  return data as LoadedAgent
}

/**
 * plan 자격 판정.
 * - required_plan='starter' → 활성(active|trialing) 사용자 전원
 * - required_plan='pro'     → pro + 활성
 */
export function isPlanEligible(
  plan: string | undefined,
  status: string | undefined,
  requiredPlan: 'starter' | 'pro',
): boolean {
  const active = status === 'active' || status === 'trialing'
  if (!active) return false
  if (requiredPlan === 'starter') return true
  return plan === 'pro'
}

/** 사용자별 (agent_definition_id → mode) 맵 로드. row 없으면 호출측에서 default 적용. */
export async function getUserModes(supabase: SupabaseClient, userId: string): Promise<Map<string, AgentMode>> {
  const { data } = await supabase
    .from('agent_user_states')
    .select('agent_definition_id, mode')
    .eq('user_id', userId)

  const map = new Map<string, AgentMode>()
  for (const r of (data ?? []) as { agent_definition_id: string; mode: AgentMode }[]) {
    map.set(r.agent_definition_id, r.mode)
  }
  return map
}

/** 특정 에이전트의 사용자 유효 모드 (state 없으면 default_output_mode). */
export function resolveMode(def: AgentDefinitionRow, userModes: Map<string, AgentMode>): AgentMode {
  return userModes.get(def.id) ?? def.default_output_mode
}

/**
 * 에이전트가 이 사용자에게 동작해야 하는지 한 번에 판정.
 * 반환: { run: boolean, mode } — run=false면 skip(미자격 또는 off 또는 미정의).
 */
export function shouldRunAgent(
  def: AgentDefinitionRow | undefined,
  plan: string | undefined,
  status: string | undefined,
  userModes: Map<string, AgentMode>,
): { run: boolean; mode: AgentMode } {
  if (!def) return { run: false, mode: 'off' }
  if (!isPlanEligible(plan, status, def.required_plan)) return { run: false, mode: 'off' }
  const mode = resolveMode(def, userModes)
  return { run: mode !== 'off', mode }
}
