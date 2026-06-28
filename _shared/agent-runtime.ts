// supabase/functions/_shared/agent-runtime.ts
// 에이전트 런타임 — Pass 1(도구 호출) → 도구 실행 → Pass 2(최종 응답) 루프.
// 추출 출처: ai-assistant/index.ts Pass1/Pass2 (대화 동작 그대로 보존).
// 모든 에이전트(대화·디스패처)가 이 단일 런타임을 공유한다.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { callClaudeWithTools } from './claude.ts'
import { executeTool } from './tool-executor.ts'
import { chargeActual, getCreditBalance } from './credit-meter.ts'

export interface RunAgentParams {
  supabase: SupabaseClient
  anthropicApiKey: string
  model: string
  systemPrompt: string
  messages: { role: string; content: any }[]
  tools: any[] // Claude tool_use 스펙 (toClaudeToolSpec 결과)
  userId: string
  toolCredits?: Record<string, number> // 기본: 공유 TOOL_CREDITS
  maxTokens?: number
  temperature?: number
  creditLabelPrefix?: string // 크레딧 거래 라벨 접두 (기본 'AI 비서')
  skipCredits?: boolean // true면 크레딧 차감 생략(무료 일일캡 사용자)
  maxToolRounds?: number // 도구 호출 반복 상한(멀티스텝 에이전트). 기본 5.
}

export interface RunAgentResult {
  reply: string
  toolResults: { tool: string; result: any }[]
  creditsUsed: number
  creditsRemaining: number
  creditError?: { error: string; remaining: number } // 있으면 크레딧 부족으로 실행 중단됨
}

export async function runAgent(params: RunAgentParams): Promise<RunAgentResult> {
  const {
    supabase,
    anthropicApiKey,
    model,
    systemPrompt,
    messages,
    tools,
    userId,
    maxTokens = 1024,
    temperature = 0.7,
    creditLabelPrefix = 'AI 비서',
    skipCredits = false,
    maxToolRounds = 5,
  } = params

  const toolResults: { tool: string; result: any }[] = []
  const totalUsage = { input_tokens: 0, output_tokens: 0 }
  const addUsage = (u: { input_tokens?: number; output_tokens?: number } | undefined) => {
    totalUsage.input_tokens += u?.input_tokens ?? 0
    totalUsage.output_tokens += u?.output_tokens ?? 0
  }

  // 토큰 종량 차감(후불, 누적 usage 기준). 무료(skipCredits)는 차감 없이 잔액만 반환.
  const finalize = async (reply: string): Promise<RunAgentResult> => {
    if (skipCredits) {
      return { reply, toolResults, creditsUsed: 0, creditsRemaining: await getCreditBalance(supabase, userId) }
    }
    const charge = await chargeActual(supabase, userId, model, totalUsage, 'assistant_chat', creditLabelPrefix)
    return { reply, toolResults, creditsUsed: charge.credits, creditsRemaining: charge.remaining }
  }

  // ── 멀티스텝 루프: tool_use가 없을 때까지(또는 상한까지) 도구 실행→재호출 반복 ──
  let convo: { role: string; content: any }[] = [...messages]
  for (let round = 0; ; round++) {
    const resp = await callClaudeWithTools(
      anthropicApiKey, model, systemPrompt, convo, tools, maxTokens, temperature,
    )
    addUsage(resp.usage)

    const blocks = resp.content || []
    const toolUseBlocks = blocks.filter((b: any) => b.type === 'tool_use')
    const textBlocks = blocks.filter((b: any) => b.type === 'text')

    // 도구 호출 없음 OR 상한 도달 → 최종 응답
    if (toolUseBlocks.length === 0 || round >= maxToolRounds) {
      const reply = textBlocks.map((b: any) => b.text).join('\n')
        || (toolResults.length ? '도구를 실행했습니다.' : '응답을 생성할 수 없습니다.')
      return finalize(reply)
    }

    // 도구 실행 후 대화에 결과 추가하고 다음 라운드로
    const toolResultMessages: any[] = []
    for (const toolBlock of toolUseBlocks) {
      let toolResult: any
      try {
        toolResult = await executeTool(supabase, userId, toolBlock.name, toolBlock.input)
      } catch (toolError) {
        toolResult = { error: toolError instanceof Error ? toolError.message : '도구 실행 중 오류' }
      }
      toolResults.push({ tool: toolBlock.name, result: toolResult })
      toolResultMessages.push({
        type: 'tool_result',
        tool_use_id: toolBlock.id,
        content: JSON.stringify(toolResult),
      })
    }
    convo = [
      ...convo,
      { role: 'assistant', content: blocks },
      { role: 'user', content: toolResultMessages },
    ]
  }
}
