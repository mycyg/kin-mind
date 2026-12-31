/** Her tools over her calendar besides reading it (the preset's half of calendar.ts, mounted from preset.ts): reminders, daily plans, marking a stretch of days, and routines of her own. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { dayKey, daysOf, repeatOf } from './calendar.js'
import { DEFAULT_OWNER_NAME, OWNER } from './contact/people.js'
import { formatCycleLine } from './cycle.js'
import { stamp } from './render.js'
import type {} from './index.js'

export const name = 'kin-calendar-tools'
export const inject = ['kinCalendar', 'tools']

/** Each tool answers her in a few words. */
const answer = { schema: { type: 'string' } as const, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }

export function apply(ctx: Context) {
  const { kinCalendar } = ctx
  const owner = () => ctx.get?.('kin')?.nameOf?.(OWNER) || DEFAULT_OWNER_NAME
  const owners = () => ctx.get?.('kin')?.ownersLabel?.() || owner()

  ctx.tools.register(defineTool({
    name: 'kin_remind',
    description: '定一条一次性定时提醒（带提前提醒、对象隔离和日程编号；既适合近期提醒，也适合数周后的周期/复查/跟进提醒）。'
      + 'add 定一条，list 看看还没到点的提醒和编号，remove 按编号取消。'
      + '工具分工：一次性定时提醒用 kin_remind；单日可勾选打算用 kin_daily_plan；每天/每周重复习惯用 kin_routine；多天或整日备忘用 kin_calendar_mark。'
      + `提醒对象（recipient）不填时默认按当前对话的对象（在和${owner()}的对话里就是${owner()}，在自己对话里就是自己）；给别人或自己定提醒时务必写清 recipient。`,
    parameters: {
      action: { type: 'string', enum: ['add', 'list', 'remove'], required: true },
      at: { type: 'string', description: 'add：什么时候提醒，本地时间 YYYY-MM-DD HH:MM 或 ISO-8601 时间' },
      text: { type: 'string', description: 'add：要提醒什么，用你自己的话写一句' },
      recipient: { type: 'string', description: `add：可选，提醒谁；own/自己 表示提醒你自己，owner 表示${owner()}，也可填联系人/群名字或编号（如 person:person_a）` },
      remind_before_minutes: { type: 'integer', description: 'add：可选，提前多少分钟提醒（0-1440）' },
      id: { type: 'string', description: 'remove：那条提醒的编号' },
    },
    output: answer,
    async execute({ action, at, text, recipient, remind_before_minutes, id }, exec) {
      if (action === 'list') {
        const now = Date.now()
        const upcoming = kinCalendar.reminders().filter((item) => Date.parse(item.at) >= now)
        if (!upcoming.length) return '眼下没有还没到点的提醒。'
        return '还没到点的提醒：\n' + upcoming.map((item) => {
          const who = item.recipient && item.recipient !== 'own' ? `（给 ${kinCalendar.recipientLabel(item.recipient)}）` : '（给自己）'
          const lead = item.remindBeforeMinutes ? `，提前 ${item.remindBeforeMinutes} 分钟提醒` : ''
          return `- ${item.id}：${stamp(item.at)}${who}「${item.text}」${lead}`
        }).join('\n')
      }
      if (action === 'remove') {
        if (!id?.trim()) throw new Error('写上要取消的提醒编号')
        return await kinCalendar.unremind(id.trim()) ? '取消了。' : '没有这个编号的提醒。'
      }
      if (!at?.trim() || !text?.trim()) throw new Error('写上要提醒什么和具体时间')
      let defaultRecipient = 'own'
      const sessionId = exec.agent?.session.id
      const kin = ctx.get('kin')
      if (!recipient?.trim() && sessionId && kin) {
        const scope = kin.scopeOf(sessionId)
        defaultRecipient = scope.channel === 'own' ? 'own' : scope.recipient_person_id
      }
      const added = await kinCalendar.remind({
        at: at.trim(),
        text: text.trim(),
        recipient: recipient?.trim() || defaultRecipient,
        remindBeforeMinutes: remind_before_minutes,
        by: 'kin',
      })
      const who = added.recipient && added.recipient !== 'own' ? `（给 ${kinCalendar.recipientLabel(added.recipient)}）` : '（给自己）'
      const lead = added.remindBeforeMinutes ? `（提前 ${added.remindBeforeMinutes} 分钟提醒）` : ''
      return `定好了（编号 ${added.id}）：${stamp(added.at)}${who}「${added.text}」${lead}。`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_daily_plan',
    description: '管理你某一天（默认今天）的可勾选「今日打算」：具体要做的小安排或待办，可不填时间（全天）或填几点（HH:MM）并设提前提醒。'
      + '到点会在你自己的对话里提醒你，做完后可勾选完成（done）。'
      + '工具分工：单日可勾选打算用 kin_daily_plan；一次性定时提醒用 kin_remind；每天/每周重复习惯用 kin_routine；多天或整日备忘（出差、考试周）用 kin_calendar_mark。'
      + `如果这件事是给某个具体人的（比如${owners()}或联系人），填 recipient 标明对象，以免和自己的事混淆。`,
    parameters: {
      action: { type: 'string', enum: ['add', 'list', 'done', 'undone', 'remove'], required: true },
      day: { type: 'string', description: 'add/list：哪一天，YYYY-MM-DD；不填默认今天' },
      text: { type: 'string', description: 'add：打算做什么，用你自己的话写一句' },
      time: { type: 'string', description: 'add：可选，几点做，24 小时制 HH:MM；填了会到点提醒' },
      remind_before_minutes: { type: 'integer', description: 'add：可选，配合 time 使用，提前多少分钟提醒（0-1440）' },
      recipient: { type: 'string', description: `add：可选，给谁的；不填或 own/自己 表示你自己，也可填${owners()}、联系人/群名字或编号（如 person:person_a）` },
      id: { type: 'string', description: 'done/undone/remove：那条今日打算的编号' },
    },
    output: answer,
    async execute({ action, day, text, time, remind_before_minutes, recipient, id }) {
      if (action === 'list') {
        const items = kinCalendar.daily(day)
        if (!items.length) return day ? `${day} 还没有记今日打算。` : '今天还没有记今日打算。'
        return `${items[0]!.day} 的今日打算：\n` + items.map((item) => {
          const who = item.recipient && item.recipient !== 'own' ? `（给 ${kinCalendar.recipientLabel(item.recipient)}）` : ''
          const lead = item.remindBeforeMinutes ? `，提前 ${item.remindBeforeMinutes} 分钟提醒` : ''
          return `- [${item.done ? '✓' : ' '}] ${item.id}：${item.time ?? '全天'}「${item.text}」${who}${lead}`
        }).join('\n')
      }
      if (action === 'add') {
        if (!text?.trim()) throw new Error('写一句打算做什么')
        const added = await kinCalendar.addDaily({
          day,
          text,
          time,
          remindBeforeMinutes: remind_before_minutes,
          recipient,
          by: 'kin',
        })
        const who = added.recipient && added.recipient !== 'own' ? `（给 ${kinCalendar.recipientLabel(added.recipient)}）` : ''
        const when = added.time ? `${added.day} ${added.time}` : `${added.day} 全天`
        const lead = added.remindBeforeMinutes ? `（提前 ${added.remindBeforeMinutes} 分钟提醒）` : ''
        return `记下了（编号 ${added.id}）：${when}${who}「${added.text}」${lead}。`
      }
      if (!id) throw new Error('写上那条今日打算的编号')
      if (action === 'remove') return await kinCalendar.removeDaily(id) ? '去掉了。' : '没有这个编号的今日打算。'
      const updated = await kinCalendar.toggleDaily(id, action === 'done')
      if (!updated) return '没有这个编号的今日打算。'
      return action === 'done'
        ? `勾选完成了（${updated.id}）：「${updated.text}」。`
        : `改回未完成了（${updated.id}）：「${updated.text}」。`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_calendar_mark',
    description: '在你的日程上记下一段日子或整日备忘（出差、考试周、放假、出去玩等）。'
      + `记下的会铺在日程上那几天，你和${owners()}都看得见；正过着的那段，每次说话时你都会知道。`
      + '单日可勾选打算用 kin_daily_plan，重复习惯用 kin_routine，定时提醒用 kin_remind。'
      + '记：写 text 和 from（只有一天就不填 to）。去掉：remove 填它的编号。什么都不填：看看还记着哪些，连同编号。',
    parameters: {
      text: { type: 'string', description: `这段日子是什么，用你自己的话写一句，比如「${owner()}去杭州出差」` },
      from: { type: 'string', description: '从哪天开始，YYYY-MM-DD' },
      to: { type: 'string', description: '到哪天为止（含这天），YYYY-MM-DD；只有一天就不填' },
      remove: { type: 'string', description: '要去掉的那段日子的编号' },
    },
    output: answer,
    async execute({ text, from, to, remove }) {
      if (remove) return kinCalendar.unmark(remove) ? '去掉了。' : '没有这个编号的日子。'
      if (!text?.trim()) {
        const marks = kinCalendar.marks()
        return marks.length
          ? '日程上还记着的日子：\n' + marks.map((mark) => `- ${mark.id}：${daysOf(mark)}「${mark.text}」${mark.by === 'owner' ? `（${owners()}记的）` : ''}`).join('\n')
          : '日程上眼下没有记着的日子。'
      }
      if (!from) throw new Error('写上从哪天开始（YYYY-MM-DD）')
      const mark = kinCalendar.mark({ from, to, text, by: 'kin' })
      return `记下了（编号 ${mark.id}）：${daysOf(mark)}「${mark.text}」。`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_routine',
    description: '给你自己定一件按时重复的事：每天，或每周哪几天的某个时间，你想做的（写点东西、出门看看、想想某个人……）。'
      + '到时候会在你自己的对话里叫你一声，那一轮是你自己的，说的话不会发给任何人，除非你自己去说。'
      + 'add 定一件，list 看看定了哪些，remove 去掉一件。单日可勾选的打算用 kin_daily_plan，多天备忘用 kin_calendar_mark，一次性定时提醒用 kin_remind。',
    parameters: {
      action: { type: 'string', enum: ['add', 'list', 'remove'], required: true },
      what: { type: 'string', description: 'add：到时候想做的事，用你自己的话写' },
      time: { type: 'string', description: 'add：几点，24 小时制 HH:MM' },
      weekdays: { type: 'array', items: { type: 'integer' }, description: 'add：每周哪几天，1 是周一、7 是周日；不填就是每天' },
      id: { type: 'string', description: 'remove：那件事的编号' },
    },
    output: answer,
    async execute({ action, what, time, weekdays, id }) {
      if (action === 'remove') return id && await kinCalendar.unroutine(id) ? '去掉了。' : '没有这个编号的打算。'
      if (action === 'list') {
        const routines = await kinCalendar.routines()
        return routines.length
          ? '你给自己定的：\n' + routines.map((task) => `- ${task.id}：${task.title}（${repeatOf(task)?.words ?? '重复'}，${task.status === 'active' ? '下一次 ' + stamp(task.scheduledAt) : '停着'}）`).join('\n')
          : '你还没给自己定过。'
      }
      if (!what || !time) throw new Error('写上想做什么和几点')
      const task = await kinCalendar.routine(what, time, weekdays)
      return `定好了（编号 ${task.id}）：${repeatOf(task)?.words} ${time}「${task.title}」，第一次在 ${stamp(task.scheduledAt)}。`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_cycle',
    description: '追踪会按周期循环且需要自适应校准的事项（如生理期、定期复查、宠物驱虫、耗材更换等）。'
      + '用贝叶斯收缩 + 指数加权算法自动校准周期长度与波动范围（自动过滤漏记/异常间隔），并自动在日程上排好提前提醒和逾期未确认跟进提醒。'
      + 'add 新建周期追踪；log 记录最新确认的实际开始日期（自动重算周期并续排下一轮提醒）；unlog 撤销误记的日期并重算；list 查看所有周期事项和推算窗口；update 修改参数或暂停/恢复；remove 删除。',
    parameters: {
      action: { type: 'string', enum: ['add', 'log', 'unlog', 'list', 'update', 'remove'], required: true },
      id: { type: 'string', description: 'log/unlog/update/remove：周期编号（log/unlog 也可填事项标题）' },
      title: { type: 'string', description: 'add/update：周期事项名称，如「生理期」「猫驱虫」' },
      purpose: { type: 'string', enum: ['period', 'other'], description: 'add/update：可选，周期分类；生理期填 period，其他填 other' },
      recipient: { type: 'string', description: 'add/log/unlog/update：对象，own 表示自己，或填联系人名字/外号/编号（如 person:person_a）' },
      date: { type: 'string', description: 'add（可选最近一次开始日）/ log（必填实际开始日）/ unlog（必填要撤销的日期）：YYYY-MM-DD' },
      prior_days: { type: 'integer', description: 'add/update：先验周期天数（7–365，默认 28）' },
      duration_days: { type: 'integer', description: 'add/update：可选持续天数（如 5–7）' },
      lead_days: { type: 'integer', description: 'add/update：可选固定提前提醒天数（不填则根据个人周期波动自动决定 2–5 天）' },
      remind_time: { type: 'string', description: 'add/update：可选提醒时刻 HH:MM（默认 09:30）' },
      note: { type: 'string', description: 'add/update：可选简短提醒备注' },
      paused: { type: 'boolean', description: 'update：true 暂停追踪，false 恢复' },
    },
    output: answer,
    async execute({ action, id, title, purpose, recipient, date, prior_days, duration_days, lead_days, remind_time, note, paused }) {
      const today = dayKey(new Date())
      if (action === 'list') {
        const items = kinCalendar.cycles()
        if (!items.length) return '眼下还没有登记周期事项。'
        return '当前追踪的周期事项：\n' + items.map((item) => '- ' + formatCycleLine(item, kinCalendar.recipientLabel(item.recipient), today)).join('\n')
      }
      if (action === 'remove') {
        if (!id?.trim()) throw new Error('写上要删除的周期编号')
        return await kinCalendar.removeCycle(id.trim()) ? '删掉了，关联的周期提醒也已取消。' : '没有这个编号的周期事项。'
      }
      if (action === 'add') {
        if (!title?.trim()) throw new Error('写上周期事项名称')
        const added = await kinCalendar.addCycle({
          title: title.trim(),
          purpose: purpose as 'period' | 'other' | undefined,
          recipient,
          lastStart: date?.trim() || undefined,
          priorDays: prior_days,
          durationDays: duration_days,
          leadDays: lead_days,
          remindTime: remind_time,
          note,
          by: 'kin',
        })
        return '已建好周期追踪：\n- ' + formatCycleLine(added, kinCalendar.recipientLabel(added.recipient), today)
      }
      if (action === 'log') {
        const target = id?.trim() || title?.trim() || ''
        if (!target || !date?.trim()) throw new Error('写上周期编号（或名称）和实际开始日期 YYYY-MM-DD')
        const res = await kinCalendar.logCycle(target, date.trim(), recipient)
        const c = res.cycle
        const deltaNote = res.previousEstimatedDays !== c.estimatedDays
          ? `（周期已由 ${res.previousEstimatedDays} 天自动校准为 ${c.estimatedDays} 天）`
          : ''
        return `已记录 ${date.trim()} 并自动续排下一轮提醒${deltaNote}：\n- ` + formatCycleLine(c, kinCalendar.recipientLabel(c.recipient), today)
      }
      if (action === 'unlog') {
        const target = id?.trim() || title?.trim() || ''
        if (!target || !date?.trim()) throw new Error('写上周期编号（或名称）和要撤销的日期 YYYY-MM-DD')
        const res = await kinCalendar.unlogCycle(target, date.trim(), recipient)
        const c = res.cycle
        const deltaNote = res.previousEstimatedDays !== c.estimatedDays
          ? `（周期已由 ${res.previousEstimatedDays} 天重新计算为 ${c.estimatedDays} 天）`
          : ''
        return `已撤销 ${date.trim()} 并重新计算周期与提醒${deltaNote}：\n- ` + formatCycleLine(c, kinCalendar.recipientLabel(c.recipient), today)
      }
      if (!id?.trim()) throw new Error('写上要修改的周期编号')
      const updated = await kinCalendar.updateCycle(id.trim(), {
        title,
        purpose: purpose as 'period' | 'other' | undefined,
        recipient,
        priorDays: prior_days,
        durationDays: duration_days,
        leadDays: lead_days,
        remindTime: remind_time,
        note,
        paused,
      })
      if (!updated) return '没有这个编号的周期事项。'
      return '已更新周期追踪：\n- ' + formatCycleLine(updated, kinCalendar.recipientLabel(updated.recipient), today)
    },
  }))
}
