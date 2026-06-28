// supabase/functions/agent-heartbeat/index.ts
// 에이전트 heartbeat — 매일 09:00 KST (Cron: UTC 00:00)
// 순수 DB 스캔 + 규칙 기반 감지 → 로그 저장 → AI 브리핑 생성 (하루 1회/user).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { pushToUser } from '../_shared/push.ts'
import { getSystemAgents, getUserModes, resolveMode, shouldRunAgent } from '../_shared/agent-registry.ts'
import { executeRecommendation, type RecommendationRow } from '../_shared/recommendation-executor.ts'
import { getOrCreateConsoleConversation, appendAssistantMessage } from '../_shared/console-thread.ts'
import { checkRateLimit } from '../_shared/rate-limit.ts'

// auto 모드에서 서버 자동 실행 대상 액션(보수·안전). 메일=발송 아닌 '업무 생성', generate_plan=사람 검토 제외.
const AUTO_EXECUTE_ACTIONS = ['create_task', 'send_email']
const AUTO_DAILY_CAP = 5 // 사용자당 하루 자동 실행 상한(폭주 방지)

// OS 디바이스 웹푸시(아침 브리핑) 비활성 — 2026-06-07 "인앱 알림 일원화" 결정.
// 브리핑은 daily_briefing에 저장되어 홈 위젯(DailyBriefingWidget/FocusNowSection)에 인앱 표시됨.
// 되살리려면 true로. (push.ts·서비스워커·구독 인프라는 그대로 보존)
const OS_PUSH_ENABLED = false

async function generateBriefing(logs: ActivityLog[]): Promise<string | null> {
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY')
  if (!apiKey) return null

  const alertLogs = logs.filter(l => l.activity_type !== 'scan')
  if (alertLogs.length === 0) return null

  const summary = alertLogs.map(l => {
    const label = l.agent_id === 'finance' ? '재무' : l.agent_id === 'customer' ? '고객' : '일정'
    return `[${label}] ${l.title} — ${l.description}`
  }).join('\n')

  const prompt = `당신은 1인 기업 대표의 AI 비서입니다. 오늘 비즈니스 스캔 결과를 바탕으로 "오늘 챙길 것"을 3개 이하로 간결하게 작성해주세요.

스캔 결과:
${summary}

규칙:
- 최대 3개 항목 (중요도 순)
- 형식: "• [행동] [대상]" 한 줄
- 금액, 기간 등 구체적 수치 포함
- 마크다운, 헤더, 번호 없이 불릿(•)만 사용`

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 200,
        messages: [{ role: 'user', content: prompt }],
      }),
    })
    if (!res.ok) return null
    const data = await res.json()
    return (data.content?.[0]?.text as string | undefined)?.trim() ?? null
  } catch {
    return null
  }
}

interface ActivityLog {
  user_id: string
  agent_id: string
  activity_type: string
  severity: string
  title: string
  description: string
  metadata: Record<string, unknown>
  // 매칭되는 권고 액션 (로그 저장 후 연결)
  _recommendation?: {
    title: string
    description: string
    action_type: string
    action_params: Record<string, unknown>
    credit_cost: number
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200 })
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabase = createClient(supabaseUrl, supabaseServiceKey)

    const now = new Date()
    const todayISO = now.toISOString().slice(0, 10)
    const weekFromNow = new Date(now.getTime() + 7 * 86400000).toISOString().slice(0, 10)
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000).toISOString()

    // 1. 활성 사용자 목록 조회 (starter 포함 — 브리핑은 무료, 도메인 추천은 plan 게이팅)
    const { data: activeUsers, error: usersError } = await supabase
      .from('subscriptions')
      .select('user_id, plan, status')
      .in('status', ['active', 'trialing'])

    if (usersError) throw usersError
    if (!activeUsers || activeUsers.length === 0) {
      return new Response(
        JSON.stringify({ success: true, processed: 0, message: 'No active users' }),
        { headers: { 'Content-Type': 'application/json' } }
      )
    }

    // 에이전트 레지스트리(시스템 에이전트) 1회 로드 — plan 게이팅/모드 판정용
    const systemAgents = await getSystemAgents(supabase)
    if (systemAgents.size === 0) {
      // 마이그레이션 후엔 항상 채워짐. 비어있으면 로드 실패 — 브리핑은 fallback 동작, 도메인 추천은 skip.
      console.warn('[heartbeat] agent_definitions 비어있음 — 도메인 추천 skip, 브리핑만 fallback 동작')
    }

    let totalLogs = 0
    let totalPushed = 0
    let totalAutopilot = 0

    // 2. 각 사용자별 에이전트 실행
    for (const sub of activeUsers) {
      const userId = sub.user_id as string
      const userPlan = sub.plan as string | undefined
      const userStatus = sub.status as string | undefined
      const userModes = await getUserModes(supabase, userId)
      const logs: ActivityLog[] = []

      // ══════════════════════════════
      // [finance] 💰 자금 관리 에이전트
      // ══════════════════════════════

      // a. 미수금 감지 (income + overdue)
      const { data: overdueReceivables } = await supabase
        .from('transactions')
        .select('id, title, amount, due_date, counterparty')
        .eq('user_id', userId)
        .eq('type', 'income')
        .eq('status', 'overdue')
        .order('due_date', { ascending: true })
        .limit(20)

      if (overdueReceivables && overdueReceivables.length > 0) {
        const totalOverdue = overdueReceivables.reduce((sum, t) => sum + (t.amount || 0), 0)
        const criticalCount = overdueReceivables.filter(t => {
          if (!t.due_date) return false
          const days = Math.floor((now.getTime() - new Date(t.due_date).getTime()) / 86400000)
          return days >= 60
        }).length

        // 각 미수금 건에 대해 이메일 독촉 권고 생성
        const topReceivable = overdueReceivables[0]
        logs.push({
          user_id: userId,
          agent_id: 'finance',
          activity_type: 'issue_found',
          severity: criticalCount > 0 ? 'critical' : 'warning',
          title: `미수금 ${overdueReceivables.length}건 감지 (₩${totalOverdue.toLocaleString()})`,
          description: criticalCount > 0
            ? `60일 이상 경과 ${criticalCount}건 포함. 즉시 회수 조치가 필요합니다.`
            : `연체된 미수금이 있습니다. 거래처에 확인을 권장합니다.`,
          metadata: {
            count: overdueReceivables.length,
            total_amount: totalOverdue,
            critical_count: criticalCount,
            items: overdueReceivables.slice(0, 5).map(t => ({ title: t.title, amount: t.amount, counterparty: t.counterparty })),
          },
          _recommendation: topReceivable?.counterparty ? {
            title: `${topReceivable.counterparty}에 미수금 독촉 이메일 발송`,
            description: `₩${topReceivable.amount?.toLocaleString()} 미수금 회수를 위한 이메일 초안을 생성합니다.`,
            action_type: 'send_email',
            action_params: { personId: topReceivable.person_id, amount: topReceivable.amount, counterparty: topReceivable.counterparty, daysPast: topReceivable.due_date ? Math.floor((now.getTime() - new Date(topReceivable.due_date).getTime()) / 86400000) : 0 },
            credit_cost: 2,
          } : undefined,
        })
      }

      // b. 이번 달 수입/지출 합계
      const monthStart = `${todayISO.slice(0, 7)}-01`
      const { data: monthlyIncome } = await supabase
        .from('transactions')
        .select('amount')
        .eq('user_id', userId)
        .eq('type', 'income')
        .eq('status', 'paid')
        .gte('paid_date', monthStart)

      const { data: monthlyExpense } = await supabase
        .from('transactions')
        .select('amount')
        .eq('user_id', userId)
        .eq('type', 'expense')
        .eq('status', 'paid')
        .gte('paid_date', monthStart)

      const incomeTotal = monthlyIncome?.reduce((s, t) => s + (t.amount || 0), 0) || 0
      const expenseTotal = monthlyExpense?.reduce((s, t) => s + (t.amount || 0), 0) || 0

      logs.push({
        user_id: userId,
        agent_id: 'finance',
        activity_type: 'scan',
        severity: 'info',
        title: `이번 달 수입 ₩${incomeTotal.toLocaleString()} / 지출 ₩${expenseTotal.toLocaleString()}`,
        description: `순이익 ₩${(incomeTotal - expenseTotal).toLocaleString()}`,
        metadata: { income: incomeTotal, expense: expenseTotal, profit: incomeTotal - expenseTotal },
      })

      // c. 마감 7일 이내 지원사업 공고
      const { data: upcomingGrants } = await supabase
        .from('grants')
        .select('id, title, due_date, organization')
        .gte('due_date', todayISO)
        .lte('due_date', weekFromNow)
        .limit(10)

      if (upcomingGrants && upcomingGrants.length > 0) {
        const topGrant = upcomingGrants[0]
        logs.push({
          user_id: userId,
          agent_id: 'finance',
          activity_type: 'alert_created',
          severity: 'warning',
          title: `마감 임박 지원사업 ${upcomingGrants.length}건`,
          description: upcomingGrants.slice(0, 3).map(g => `${g.title} (${g.due_date})`).join(', '),
          metadata: { count: upcomingGrants.length, grants: upcomingGrants.slice(0, 5) },
          _recommendation: {
            title: `"${topGrant.title}" 지원사업 전략 생성`,
            description: `마감 ${topGrant.due_date}. AI가 사업계획서를 자동 생성합니다.`,
            action_type: 'generate_plan',
            action_params: { grantId: topGrant.id, grantTitle: topGrant.title },
            credit_cost: 50,
          },
        })
      }

      // ══════════════════════════════
      // [customer] 👥 고객 관리 에이전트
      // ══════════════════════════════

      // a. 30일+ 미연락 고객 감지
      const { data: staleClients } = await supabase
        .from('people')
        .select('id, name, company, last_contact_date, tags')
        .eq('user_id', userId)
        .eq('person_category', 'client')
        .lt('last_contact_date', thirtyDaysAgo)
        .order('last_contact_date', { ascending: true })
        .limit(20)

      if (staleClients && staleClients.length > 0) {
        const vipClients = staleClients.filter(c => c.tags?.includes('VIP') || c.tags?.includes('vip'))

        if (vipClients.length > 0) {
          const topVip = vipClients[0]
          logs.push({
            user_id: userId,
            agent_id: 'customer',
            activity_type: 'issue_found',
            severity: 'critical',
            title: `VIP 고객 ${vipClients.length}명 30일+ 미연락`,
            description: vipClients.slice(0, 3).map(c => c.name).join(', ') + (vipClients.length > 3 ? ` 외 ${vipClients.length - 3}명` : ''),
            metadata: { count: vipClients.length, top_person_id: topVip.id, clients: vipClients.slice(0, 5).map(c => ({ name: c.name, company: c.company, last_contact: c.last_contact_date })) },
            _recommendation: {
              title: `${topVip.name}님에게 안부 이메일 발송`,
              description: `VIP 고객 ${topVip.name}님(${topVip.company || ''})과의 관계 유지를 위한 이메일 초안을 생성합니다.`,
              action_type: 'send_email',
              action_params: { personId: topVip.id, personName: topVip.name, company: topVip.company, purpose: 'follow_up' },
              credit_cost: 2,
            },
          })
        }

        const regularClients = staleClients.filter(c => !c.tags?.includes('VIP') && !c.tags?.includes('vip'))
        if (regularClients.length > 0) {
          logs.push({
            user_id: userId,
            agent_id: 'customer',
            activity_type: 'issue_found',
            severity: 'warning',
            title: `고객 ${regularClients.length}명 30일+ 미연락`,
            description: regularClients.slice(0, 3).map(c => c.name).join(', ') + (regularClients.length > 3 ? ` 외 ${regularClients.length - 3}명` : ''),
            metadata: { count: regularClients.length, top_person_id: regularClients[0].id },
          })
        }
      }

      // 고객 전체 스캔 결과
      const { count: totalClients } = await supabase
        .from('people')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId)
        .eq('person_category', 'client')

      logs.push({
        user_id: userId,
        agent_id: 'customer',
        activity_type: 'scan',
        severity: 'info',
        title: `고객 ${totalClients || 0}명 스캔 완료`,
        description: `미연락 ${staleClients?.length || 0}명 감지됨`,
        metadata: { total: totalClients || 0, stale: staleClients?.length || 0 },
      })

      // ══════════════════════════════
      // [schedule] 📋 일정 관리 에이전트
      // ══════════════════════════════

      // a. 마감 임박 업무 (오늘~이번 주, 완료 아닌 것)
      const { data: urgentTasks } = await supabase
        .from('tasks')
        .select('id, title, due_date, status, priority')
        .eq('user_id', userId)
        .neq('status', '완료')
        .gte('due_date', todayISO)
        .lte('due_date', weekFromNow)
        .is('deleted_at', null)
        .order('due_date', { ascending: true })
        .limit(20)

      if (urgentTasks && urgentTasks.length > 0) {
        const todayTasks = urgentTasks.filter(t => t.due_date?.startsWith(todayISO))
        if (todayTasks.length > 0) {
          logs.push({
            user_id: userId,
            agent_id: 'schedule',
            activity_type: 'alert_created',
            severity: 'warning',
            title: `오늘 마감 업무 ${todayTasks.length}건`,
            description: todayTasks.slice(0, 3).map(t => t.title).join(', '),
            metadata: { count: todayTasks.length, tasks: todayTasks.slice(0, 5).map(t => ({ title: t.title, due_date: t.due_date })) },
          })
        }

        const laterTasks = urgentTasks.filter(t => !t.due_date?.startsWith(todayISO))
        if (laterTasks.length > 0) {
          logs.push({
            user_id: userId,
            agent_id: 'schedule',
            activity_type: 'issue_found',
            severity: 'info',
            title: `이번 주 마감 업무 ${laterTasks.length}건`,
            description: laterTasks.slice(0, 3).map(t => `${t.title} (${t.due_date})`).join(', '),
            metadata: { count: laterTasks.length },
          })
        }
      }

      // b. 지연 업무 (due_date 경과 + 미완료)
      const { data: overdueTasks } = await supabase
        .from('tasks')
        .select('id, title, due_date, status')
        .eq('user_id', userId)
        .neq('status', '완료')
        .lt('due_date', todayISO)
        .is('deleted_at', null)
        .order('due_date', { ascending: true })
        .limit(20)

      if (overdueTasks && overdueTasks.length > 0) {
        const topOverdue = overdueTasks[0]
        logs.push({
          user_id: userId,
          agent_id: 'schedule',
          activity_type: 'issue_found',
          severity: 'warning',
          title: `지연 업무 ${overdueTasks.length}건 발견`,
          description: overdueTasks.slice(0, 3).map(t => t.title).join(', ') + (overdueTasks.length > 3 ? ` 외 ${overdueTasks.length - 3}건` : ''),
          metadata: { count: overdueTasks.length, tasks: overdueTasks.slice(0, 5).map(t => ({ title: t.title, due_date: t.due_date })) },
          _recommendation: {
            title: `"${topOverdue.title}" 마감일 재설정`,
            description: `마감일이 ${topOverdue.due_date}로 경과되었습니다. 새 마감일을 설정하세요.`,
            action_type: 'remind',
            action_params: { taskId: topOverdue.id, taskTitle: topOverdue.title, originalDueDate: topOverdue.due_date },
            credit_cost: 0,
          },
        })
      }

      // 스캔 요약
      logs.push({
        user_id: userId,
        agent_id: 'schedule',
        activity_type: 'scan',
        severity: 'info',
        title: `업무 스캔 완료`,
        description: `마감 임박 ${urgentTasks?.length || 0}건, 지연 ${overdueTasks?.length || 0}건`,
        metadata: { urgent: urgentTasks?.length || 0, overdue: overdueTasks?.length || 0 },
      })

      // ══════════════════════════════
      // 로그 + 권고 일괄 저장
      // ══════════════════════════════
      if (logs.length > 0) {
        // 권고가 있는 로그와 없는 로그 분리
        const logsWithRec = logs.filter(l => l._recommendation)
        const logsWithoutRec = logs.filter(l => !l._recommendation)

        // 권고 없는 로그 일괄 저장
        if (logsWithoutRec.length > 0) {
          const cleanLogs = logsWithoutRec.map(({ _recommendation, ...rest }) => rest)
          const { error: err } = await supabase.from('agent_activity_log').insert(cleanLogs)
          if (err) console.error(`Failed to insert logs for user ${userId}:`, err.message)
          else totalLogs += cleanLogs.length
        }

        // 권고 있는 로그는 개별 저장하여 ID 획득 → 권고 연결
        for (const log of logsWithRec) {
          const { _recommendation, ...logData } = log
          const { data: inserted, error: logErr } = await supabase
            .from('agent_activity_log')
            .insert(logData)
            .select('id')
            .single()

          if (logErr || !inserted) {
            console.error(`Failed to insert log for user ${userId}:`, logErr?.message)
            continue
          }
          totalLogs++

          // 실행 가능한 추천은 해당 도메인 에이전트가 자격(Pro)+모드(≠off)일 때만 생성.
          // (스캔/알림 로그 자체는 무료 브리핑 재료로 위에서 이미 저장됨)
          if (_recommendation) {
            const domainAgent = systemAgents.get(log.agent_id)
            const { run: domainEligible, mode } = shouldRunAgent(domainAgent, userPlan, userStatus, userModes)
            // 중복 제거: 같은 (user, agent, action_type)에 미해결 pending이 이미 있으면 새로 만들지 않음(매일 같은 추천 누적 방지)
            let dupPending = false
            if (domainEligible && domainAgent) {
              const { data: dupRows } = await supabase
                .from('agent_recommendations')
                .select('id')
                .eq('user_id', userId)
                .eq('agent_id', log.agent_id)
                .eq('action_type', _recommendation.action_type)
                .eq('status', 'pending')
                .limit(1)
              dupPending = !!(dupRows && dupRows.length > 0)
            }
            if (domainEligible && domainAgent && !dupPending) {
              const { data: recRow, error: recErr } = await supabase
                .from('agent_recommendations')
                .insert({
                  user_id: userId,
                  agent_id: log.agent_id,
                  activity_log_id: inserted.id,
                  title: _recommendation.title,
                  description: _recommendation.description,
                  action_type: _recommendation.action_type,
                  action_params: _recommendation.action_params,
                  credit_cost: _recommendation.credit_cost,
                  status: 'pending',
                })
                .select('*')
                .single()
              if (recErr || !recRow) {
                console.error(`Failed to insert recommendation:`, recErr?.message)
              } else {
                // 헤르메스+슬랙: 해당 에이전트 스레드에 게시. auto면 안전 액션 자동 실행 후 보고.
                const convId = await getOrCreateConsoleConversation(supabase, userId, domainAgent.id)
                let executed = false
                if (mode === 'auto' && AUTO_EXECUTE_ACTIONS.includes(_recommendation.action_type)) {
                  const cap = await checkRateLimit(supabase, userId, { maxRequests: AUTO_DAILY_CAP, windowSeconds: 86400, functionName: 'autopilot-auto' })
                  if (cap.allowed) {
                    const result = await executeRecommendation(supabase, userId, recRow as RecommendationRow, {})
                    if (result.ok) {
                      executed = true
                      totalAutopilot++
                      await supabase
                        .from('agent_recommendations')
                        .update({ status: 'executed', resolved_at: now.toISOString() })
                        .eq('id', recRow.id)
                      if (convId) await appendAssistantMessage(supabase, userId, convId, `✅ ${_recommendation.title}\n${result.resultSummary}`)
                      // 투명성: 자동 처리 로그
                      await supabase.from('agent_activity_log').insert({
                        user_id: userId, agent_id: log.agent_id, activity_type: 'alert_created', severity: 'info',
                        title: `AI 자동 처리: ${_recommendation.title}`, description: result.resultSummary, metadata: {},
                      })
                    }
                  }
                }
                // 자동 실행 안 했으면 제안 메시지 게시(프론트가 recommendation_id로 [실행]/[나중에] 렌더)
                if (!executed && convId) {
                  await appendAssistantMessage(
                    supabase, userId, convId,
                    `🔔 ${_recommendation.title}\n${_recommendation.description ?? ''}`,
                    recRow.id,
                  )
                }
              }
            }
          }
        }
      }

      // ── 아침 브리핑 (무료 baseline 에이전트) — briefing 모드가 off가 아니면 생성+푸시 ──
      // 레지스트리 미로드 시에도 브리핑은 기본 동작(무료 기본 에이전트 보장).
      const briefingDef = systemAgents.get('briefing')
      const briefingMode = briefingDef ? resolveMode(briefingDef, userModes) : 'suggest'
      const briefingText = briefingMode !== 'off' ? await generateBriefing(logs) : null
      if (briefingText) {
        await supabase.from('daily_briefing').upsert(
          { user_id: userId, briefing_date: todayISO, briefing_text: briefingText, generated_at: now.toISOString() },
          { onConflict: 'user_id,briefing_date' }
        )

        // ── 디바이스 푸시(아침 브리핑) — 인앱 알림 일원화로 비활성(상단 OS_PUSH_ENABLED) ──
        // 브리핑은 위 daily_briefing upsert로 저장되어 홈 위젯에 인앱 표시됨. 되살리려면 플래그만 true.
        if (OS_PUSH_ENABLED) {
          try {
            // 알림 본문은 한 줄로 압축(브라우저가 멀티라인을 ~120자에서 자르므로 불릿 기호 제거 후 ' · ' 연결)
            const pushBody = briefingText
              .split('\n')
              .map((l) => l.replace(/^[\s•\-]+/, '').trim())
              .filter(Boolean)
              .join(' · ')
            const { sent } = await pushToUser(supabase, userId, {
              title: '☀️ 오늘 챙길 것',
              body: pushBody || briefingText,
              url: '/',
              tag: `briefing-${todayISO}`,
            })
            totalPushed += sent
          } catch (pushErr) {
            console.error(`Push failed for user ${userId}:`, pushErr instanceof Error ? pushErr.message : pushErr)
          }
        }
      }
    }

    console.log(`Agent heartbeat: ${activeUsers.length} users, ${totalLogs} logs created, ${totalPushed} pushed, ${totalAutopilot} auto-executed`)

    return new Response(
      JSON.stringify({ success: true, processed: activeUsers.length, logs_created: totalLogs, pushed: totalPushed }),
      { headers: { 'Content-Type': 'application/json' } }
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Internal server error'
    console.error('agent-heartbeat error:', message)
    return new Response(
      JSON.stringify({ success: false, error: message }),
      { headers: { 'Content-Type': 'application/json' }, status: 500 }
    )
  }
})
