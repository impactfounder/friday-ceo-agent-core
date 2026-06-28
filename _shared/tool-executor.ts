// supabase/functions/_shared/tool-executor.ts
// 도구 실행기 — 추출 출처: ai-assistant/index.ts:335-895 (PRIORITY_MAP + executeTool)
// 시그니처/동작 동일. 모든 에이전트가 이 단일 실행기를 공유한다.

import { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2'

const PRIORITY_MAP: Record<string, number> = { '높음': 3, '보통': 2, '낮음': 1 }

export async function executeTool(
  supabase: SupabaseClient,
  userId: string,
  toolName: string,
  toolInput: any,
): Promise<any> {
  switch (toolName) {
    case 'create_task': {
      const priority = PRIORITY_MAP[toolInput.priority || '보통'] || 2
      let projectId = toolInput.project_id || null
      let matchedPerson: any = null

      // person_name으로 인맥 검색
      if (toolInput.person_name) {
        const { data: people } = await supabase
          .from('people')
          .select('id, name, company')
          .eq('user_id', userId)
          .is('deleted_at', null)
          .ilike('name', `%${toolInput.person_name}%`)
          .limit(5)

        if (people && people.length > 0) {
          matchedPerson = people.find((p: any) => p.name === toolInput.person_name) || people[0]
        }
      }

      // project_name으로 프로젝트 검색 (이름 기반 매칭)
      if (!projectId && toolInput.project_name) {
        const { data: projects } = await supabase
          .from('projects')
          .select('id, title')
          .eq('user_id', userId)
          .ilike('title', `%${toolInput.project_name}%`)
          .limit(5)

        if (projects && projects.length > 0) {
          // 정확한 매칭 우선, 없으면 첫 번째
          const exact = projects.find((p: any) => p.title === toolInput.project_name)
          projectId = exact ? exact.id : projects[0].id
        }
      }

      const { data, error } = await supabase
        .from('tasks')
        .insert({
          user_id: userId,
          title: toolInput.title,
          project_id: projectId,
          priority,
          due_date: toolInput.due_date || null,
          status: '할일',
        })
        .select('id, title, priority, due_date, status, project_id')
        .single()

      if (error) throw new Error(`업무 생성 실패: ${error.message}`)

      // 인맥 연결 (task_assignees)
      if (matchedPerson && data) {
        await supabase
          .from('task_assignees')
          .insert({
            task_id: data.id,
            person_id: matchedPerson.id,
          })
      }

      return {
        created: true,
        task: data,
        project_matched: !!projectId,
        person_matched: matchedPerson ? { name: matchedPerson.name, company: matchedPerson.company } : null,
      }
    }

    case 'list_tasks': {
      const filter = toolInput.filter || 'all'
      let query = supabase
        .from('tasks')
        .select('id, title, status, priority, due_date, project_id, projects:project_id(title)')
        .eq('user_id', userId)
        .is('deleted_at', null)
        .neq('status', '완료')
        .order('due_date', { ascending: true, nullsFirst: false })
        .limit(20)

      const today = new Date().toISOString().split('T')[0]

      if (filter === 'today') {
        query = query.eq('due_date', today)
      } else if (filter === 'this_week') {
        const weekEnd = new Date()
        weekEnd.setDate(weekEnd.getDate() + (7 - weekEnd.getDay()))
        query = query.lte('due_date', weekEnd.toISOString().split('T')[0]).gte('due_date', today)
      } else if (filter === 'overdue') {
        query = query.lt('due_date', today)
      }

      const { data, error } = await query
      if (error) throw new Error(`업무 조회 실패: ${error.message}`)

      // project_id를 프로젝트 이름으로 변환
      const tasks = (data || []).map((t: any) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority === 3 ? '높음' : t.priority === 1 ? '낮음' : '보통',
        due_date: t.due_date,
        project: t.projects?.title || null,
      }))

      return { tasks, count: tasks.length }
    }

    case 'search_people': {
      let query = supabase
        .from('people')
        .select('id, name, company, category, phone, email')
        .eq('user_id', userId)
        .limit(10)

      if (toolInput.query) {
        query = query.or(`name.ilike.%${toolInput.query}%,company.ilike.%${toolInput.query}%`)
      }
      if (toolInput.category) {
        query = query.eq('category', toolInput.category)
      }

      const { data, error } = await query
      if (error) throw new Error(`인맥 검색 실패: ${error.message}`)
      return { people: data || [], count: data?.length || 0 }
    }

    case 'get_financial_summary': {
      const period = toolInput.period || 'this_month'
      const now = new Date()
      let startDate: string
      let endDate: string

      if (period === 'last_month') {
        const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1)
        startDate = lastMonth.toISOString().split('T')[0]
        endDate = new Date(now.getFullYear(), now.getMonth(), 0).toISOString().split('T')[0]
      } else {
        startDate = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0]
        endDate = now.toISOString().split('T')[0]
      }

      const { data, error } = await supabase
        .from('transactions')
        .select('type, amount')
        .eq('user_id', userId)
        .gte('date', startDate)
        .lte('date', endDate)

      if (error) throw new Error(`재무 조회 실패: ${error.message}`)

      const summary = { income: 0, expense: 0, net: 0, count: data?.length || 0, period: period === 'last_month' ? '지난 달' : '이번 달' }
      for (const tx of data || []) {
        if (tx.type === 'income') summary.income += tx.amount
        else summary.expense += Math.abs(tx.amount)
      }
      summary.net = summary.income - summary.expense
      return summary
    }

    case 'search_grants': {
      const today = new Date().toISOString().split('T')[0]
      let query = supabase
        .from('grants')
        .select('id, title, organization, due_date, amount_label, biz_type')
        .gte('due_date', today)
        .limit(10)

      if (toolInput.keyword) {
        query = query.or(`title.ilike.%${toolInput.keyword}%,organization.ilike.%${toolInput.keyword}%`)
      }

      query = query.order('due_date', { ascending: true, nullsFirst: false })

      const { data, error } = await query
      if (error) throw new Error(`지원사업 검색 실패: ${error.message}`)
      return { grants: data || [], count: data?.length || 0 }
    }

    case 'create_grant_project': {
      const { grant_title, due_date, grant_id, template_type = 'general' } = toolInput

      // 1. 워크스페이스 생성
      const { data: space, error: spaceErr } = await supabase
        .from('spaces')
        .insert({ user_id: userId, name: grant_title, icon: '🏛' })
        .select('id, name')
        .single()
      if (spaceErr) throw new Error(`워크스페이스 생성 실패: ${spaceErr.message}`)

      // 2. 프로젝트 생성
      const { data: project, error: projErr } = await supabase
        .from('projects')
        .insert({
          user_id: userId,
          space_id: space.id,
          title: `${grant_title} 지원서 준비`,
          status: '진행중',
          due_date,
        })
        .select('id, title')
        .single()
      if (projErr) throw new Error(`프로젝트 생성 실패: ${projErr.message}`)

      // 3. 템플릿 로드
      const { data: template } = await supabase
        .from('grant_templates')
        .select('checklist')
        .eq('grant_type', template_type)
        .single()

      const checklist: { title: string; estimated_days: number; order: number }[] =
        (template?.checklist as any[]) || []

      // 4. 마감일 역산으로 업무 생성
      const dueDateObj = new Date(due_date)
      if (isNaN(dueDateObj.getTime())) {
        throw new Error(`마감일(due_date) 형식이 올바르지 않습니다: ${due_date}. 신청 기간이 범위면 종료일을 YYYY-MM-DD로 넘겨주세요.`)
      }
      const totalDays = checklist.reduce((sum, item) => sum + (item.estimated_days || 2), 0)
      let dayOffset = totalDays
      const createdTasks: string[] = []

      for (const item of checklist) {
        dayOffset -= (item.estimated_days || 2)
        const taskDue = new Date(dueDateObj)
        taskDue.setDate(taskDue.getDate() - Math.max(0, dayOffset))

        const { data: task } = await supabase
          .from('tasks')
          .insert({
            user_id: userId,
            project_id: project.id,
            title: item.title,
            status: '할일',
            priority: item.order <= 2 ? 3 : 2,
            due_date: taskDue.toISOString().split('T')[0],
            sort_order: item.order,
          })
          .select('id, title, due_date')
          .single()

        if (task) createdTasks.push(`${task.title} (${task.due_date})`)
      }

      // 5. grant_interests 연결
      if (grant_id) {
        await supabase.from('grant_interests').upsert({
          user_id: userId,
          grant_id,
          project_id: project.id,
          status: 'applied',
          progress: 0,
        }, { onConflict: 'user_id,grant_id' })
      }

      return {
        success: true,
        space: { id: space.id, name: space.name },
        project: { id: project.id, title: project.title },
        tasks_created: createdTasks.length,
        tasks: createdTasks,
        due_date,
        template_used: template_type,
      }
    }

    case 'create_contact_log': {
      const { person_name, contact_type, note, title, date } = toolInput
      const contactDate = date || new Date().toISOString().split('T')[0]

      // 이름으로 인맥 검색
      const { data: people } = await supabase
        .from('people')
        .select('id, name')
        .eq('user_id', userId)
        .ilike('name', `%${person_name}%`)
        .limit(5)

      if (!people || people.length === 0) {
        return { error: `"${person_name}"을(를) 인맥에서 찾을 수 없습니다. 정확한 이름을 알려주세요.` }
      }

      // 정확한 매칭 우선, 없으면 첫 번째
      const matched = people.find(p => p.name === person_name) || people[0]

      // 연락 기록 생성
      const { error: logErr } = await supabase
        .from('contact_logs')
        .insert({
          user_id: userId,
          person_id: matched.id,
          contact_type,
          contact_date: contactDate,
          title: title || null,
          note: note || null,
        })
      if (logErr) throw new Error(`연락 기록 생성 실패: ${logErr.message}`)

      // last_contact_date 자동 갱신
      await supabase
        .from('people')
        .update({ last_contact_date: contactDate })
        .eq('id', matched.id)

      return {
        success: true,
        person: matched.name,
        type: contact_type,
        date: contactDate,
        candidates: people.length > 1 ? people.map(p => p.name) : undefined,
      }
    }

    case 'create_transaction': {
      const { title, amount, type, counterparty, due_date, note, status = 'pending' } = toolInput
      const { data, error } = await supabase
        .from('transactions')
        .insert({
          user_id: userId,
          title,
          amount: Math.abs(amount),
          type,
          status,
          counterparty: counterparty || null,
          due_date: due_date || null,
          note: note || null,
        })
        .select('id, title, amount, type, status, due_date, counterparty')
        .single()

      if (error) throw new Error(`거래 생성 실패: ${error.message}`)
      return { created: true, transaction: data }
    }

    case 'update_transaction': {
      const { search_title, ...updates } = toolInput

      // 제목으로 검색
      const { data: txList } = await supabase
        .from('transactions')
        .select('id, title, amount, type, status')
        .eq('user_id', userId)
        .ilike('title', `%${search_title}%`)
        .limit(5)

      if (!txList || txList.length === 0) {
        return { error: `"${search_title}" 거래를 찾을 수 없습니다.` }
      }

      const matched = txList.find((t: any) => t.title === search_title) || txList[0]

      const updateData: Record<string, any> = {}
      if (updates.title) updateData.title = updates.title
      if (updates.amount) updateData.amount = Math.abs(updates.amount)
      if (updates.counterparty !== undefined) updateData.counterparty = updates.counterparty || null
      if (updates.due_date) updateData.due_date = updates.due_date
      if (updates.note !== undefined) updateData.note = updates.note || null
      if (updates.status) {
        updateData.status = updates.status
        if (updates.status === 'paid') {
          updateData.paid_date = new Date().toISOString().split('T')[0]
        }
      }

      const { error } = await supabase
        .from('transactions')
        .update(updateData)
        .eq('id', matched.id)

      if (error) throw new Error(`거래 수정 실패: ${error.message}`)
      return { updated: true, transaction: { ...matched, ...updateData }, candidates: txList.length > 1 ? txList.map((t: any) => t.title) : undefined }
    }

    case 'delete_transaction': {
      const { search_title } = toolInput

      const { data: txList } = await supabase
        .from('transactions')
        .select('id, title, amount, type')
        .eq('user_id', userId)
        .ilike('title', `%${search_title}%`)
        .limit(5)

      if (!txList || txList.length === 0) {
        return { error: `"${search_title}" 거래를 찾을 수 없습니다.` }
      }

      const matched = txList.find((t: any) => t.title === search_title) || txList[0]

      const { error } = await supabase
        .from('transactions')
        .delete()
        .eq('id', matched.id)

      if (error) throw new Error(`거래 삭제 실패: ${error.message}`)
      return { deleted: true, transaction: matched }
    }

    case 'update_task': {
      const { search_title, ...updates } = toolInput

      const { data: taskList } = await supabase
        .from('tasks')
        .select('id, title, status, priority, due_date, project_id')
        .eq('user_id', userId)
        .is('deleted_at', null)
        .ilike('title', `%${search_title}%`)
        .limit(5)

      if (!taskList || taskList.length === 0) {
        return { error: `"${search_title}" 업무를 찾을 수 없습니다.` }
      }

      const matched = taskList.find((t: any) => t.title === search_title) || taskList[0]

      const updateData: Record<string, any> = {}
      if (updates.title) updateData.title = updates.title
      if (updates.status) updateData.status = updates.status
      if (updates.priority) updateData.priority = PRIORITY_MAP[updates.priority] || 2
      if (updates.due_date) updateData.due_date = updates.due_date

      // 프로젝트 이름으로 매칭
      if (updates.project_name) {
        const { data: projects } = await supabase
          .from('projects')
          .select('id, title')
          .eq('user_id', userId)
          .ilike('title', `%${updates.project_name}%`)
          .limit(3)
        if (projects && projects.length > 0) {
          const exact = projects.find((p: any) => p.title === updates.project_name)
          updateData.project_id = exact ? exact.id : projects[0].id
        }
      }

      const { error } = await supabase
        .from('tasks')
        .update(updateData)
        .eq('id', matched.id)

      if (error) throw new Error(`업무 수정 실패: ${error.message}`)
      return { updated: true, task: { ...matched, ...updateData }, candidates: taskList.length > 1 ? taskList.map((t: any) => t.title) : undefined }
    }

    case 'delete_task': {
      const { search_title } = toolInput

      const { data: taskList } = await supabase
        .from('tasks')
        .select('id, title')
        .eq('user_id', userId)
        .is('deleted_at', null)
        .ilike('title', `%${search_title}%`)
        .limit(5)

      if (!taskList || taskList.length === 0) {
        return { error: `"${search_title}" 업무를 찾을 수 없습니다.` }
      }

      const matched = taskList.find((t: any) => t.title === search_title) || taskList[0]

      // soft delete
      const { error } = await supabase
        .from('tasks')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', matched.id)

      if (error) throw new Error(`업무 삭제 실패: ${error.message}`)
      return { deleted: true, task: matched }
    }

    case 'schedule_contact': {
      const { person_name, scheduled_date, scheduled_time, contact_type, note, remind_before } = toolInput

      // 이름으로 인맥 검색
      const { data: people } = await supabase
        .from('people')
        .select('id, name, company')
        .eq('user_id', userId)
        .ilike('name', `%${person_name}%`)
        .limit(5)

      if (!people || people.length === 0) {
        return { error: `"${person_name}"을(를) 인맥에서 찾을 수 없습니다. 인맥에 먼저 등록해주세요.` }
      }

      const matched = people.find((p: any) => p.name === person_name) || people[0]

      const isAllDay = !scheduled_time
      const summary = `${matched.name}${matched.company ? ` (${matched.company})` : ''} ${contact_type || '연락'}`
      const pad = (n: number) => String(n).padStart(2, '0')

      // ── 유효한 Google 캘린더 access token 확보 (만료 시 refresh) ──
      const { data: tok } = await supabase
        .from('calendar_tokens')
        .select('access_token, refresh_token, expires_at, selected_calendar_ids')
        .eq('user_id', userId)
        .single()

      let accessToken: string | null = tok?.access_token ?? null
      if (tok?.refresh_token) {
        const expMs = tok.expires_at ? new Date(tok.expires_at).getTime() : 0
        if (!accessToken || expMs <= Date.now() + 60000) {
          const gcId = Deno.env.get('GOOGLE_CLIENT_ID')
          const gcSecret = Deno.env.get('GOOGLE_CLIENT_SECRET')
          if (gcId && gcSecret) {
            try {
              const rr = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                  client_id: gcId, client_secret: gcSecret,
                  refresh_token: tok.refresh_token, grant_type: 'refresh_token',
                }),
              })
              if (rr.ok) {
                const rd = await rr.json()
                accessToken = rd.access_token
                await supabase.from('calendar_tokens').update({
                  access_token: rd.access_token,
                  expires_at: new Date(Date.now() + (rd.expires_in || 3600) * 1000).toISOString(),
                  ...(rd.refresh_token ? { refresh_token: rd.refresh_token } : {}),
                }).eq('user_id', userId)
              } else {
                accessToken = null
              }
            } catch {
              accessToken = null
            }
          }
        }
      }

      // ── Google 캘린더 이벤트 생성 (연결된 경우) — 시간은 Asia/Seoul 기준 ──
      if (accessToken) {
        const calendarId = (tok?.selected_calendar_ids && tok.selected_calendar_ids[0]) || 'primary'
        const TZ = 'Asia/Seoul'
        let start: Record<string, string>
        let end: Record<string, string>
        const [Y, M, D] = scheduled_date.split('-').map(Number)
        if (isAllDay) {
          const nd = new Date(Date.UTC(Y, M - 1, D) + 86400000) // 종일은 end.date 배타적 → +1일
          start = { date: scheduled_date }
          end = { date: `${nd.getUTCFullYear()}-${pad(nd.getUTCMonth() + 1)}-${pad(nd.getUTCDate())}` }
        } else {
          const [h, mi] = scheduled_time.split(':').map(Number)
          const e = new Date(Date.UTC(Y, M - 1, D, h, mi) + 3600000) // 기본 1시간
          const endDt = `${e.getUTCFullYear()}-${pad(e.getUTCMonth() + 1)}-${pad(e.getUTCDate())}T${pad(e.getUTCHours())}:${pad(e.getUTCMinutes())}:00`
          start = { dateTime: `${scheduled_date}T${scheduled_time}:00`, timeZone: TZ }
          end = { dateTime: endDt, timeZone: TZ }
        }
        const eventBody: Record<string, unknown> = { summary, start, end }
        if (note) eventBody.description = note
        if (remind_before) eventBody.reminders = { useDefault: false, overrides: [{ method: 'popup', minutes: remind_before }] }

        const gres = await fetch(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
          { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(eventBody) },
        )
        if (gres.ok) {
          const ev = await gres.json()
          return {
            success: true, calendarEvent: true,
            person: matched.name, company: matched.company || null,
            contact_type, scheduled_date, scheduled_time: scheduled_time || null,
            remind_before: remind_before || null, eventId: ev.id, htmlLink: ev.htmlLink || null,
            candidates: people.length > 1 ? people.map((p: any) => p.name) : undefined,
          }
        }
        console.error('[schedule_contact] Google event create failed:', gres.status, await gres.text().catch(() => ''))
        // 실패 시 아래 업무 폴백으로 진행
      }

      // ── 폴백: 캘린더 미연결/실패 → 업무로 등록 ──
      const dueDate = scheduled_time ? `${scheduled_date}T${scheduled_time}:00` : scheduled_date
      const { data: task, error: taskErr } = await supabase
        .from('tasks')
        .insert({
          user_id: userId,
          title: `[연락] ${matched.name}`,
          due_date: dueDate,
          start_date: scheduled_time ? dueDate : null,
          is_all_day: isAllDay,
          description: note || null,
          contact_type,
          priority: 2,
          status: '할일',
        })
        .select('id')
        .single()

      if (taskErr) throw new Error(`연락 일정 생성 실패: ${taskErr.message}`)

      await supabase.from('task_assignees').insert({ task_id: task.id, person_id: matched.id })

      if (remind_before) {
        const dueDt = isAllDay ? new Date(`${scheduled_date}T09:00:00`) : new Date(dueDate)
        const remindAt = new Date(dueDt.getTime() - remind_before * 60 * 1000)
        if (remindAt > new Date()) {
          await supabase.from('reminders').insert({
            user_id: userId, task_id: task.id, remind_at: remindAt.toISOString(),
            remind_before, is_sent: false, is_read: false,
          })
        }
      }

      return {
        success: true, calendarEvent: false, calendarNotConnected: !accessToken,
        person: matched.name, company: matched.company || null,
        contact_type, scheduled_date, scheduled_time: scheduled_time || null,
        remind_before: remind_before || null,
        candidates: people.length > 1 ? people.map((p: any) => p.name) : undefined,
      }
    }

    default:
      return { error: `알 수 없는 도구: ${toolName}` }
  }
}
