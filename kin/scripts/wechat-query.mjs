#!/usr/bin/env node
import { parseArgs } from 'node:util'

const string = { type: 'string' }
const boolean = { type: 'boolean' }

function parameters() {
  const { values } = parseArgs({
    options: {
      list: boolean, events: boolean, event: string, search: string, thread: string, file: string,
      query: string, status: string, from: string, to: string, limit: string, conv: string,
      sender: string, around: string, history: boolean,
    },
  })
  const commands = ['list', 'events', 'event', 'search', 'thread', 'file'].filter((name) => values[name] !== undefined)
  if (commands.length !== 1) throw new Error('请选一个查询方式：--list、--events、--event ID、--search 关键词、--thread 会话编号或 --file 文件名。')
  const [command] = commands
  const op = { event: 'event_detail', file: 'file_context' }[command] ?? command
  const limit = values.limit === undefined ? undefined : Number(values.limit)
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit 需要一个正整数。')
  return {
    op, query: values.search ?? values.query, status: values.status, start: values.from, end: values.to,
    event_id: values.event, conv_id: values.thread ?? values.conv, file_name: values.file,
    around_msg_id: values.around, sender: values.sender, include_history: values.history, limit,
  }
}

try {
  const body = JSON.stringify(parameters())
  const { KIN_WECHAT_URL: url, KIN_WECHAT_TOKEN: token } = process.env
  if (!url || !token) throw new Error('缺少 KIN_WECHAT_URL 或 KIN_WECHAT_TOKEN。请在当前任务中使用微信查询入口。')
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body,
  })
  const result = await response.json()
  if (!response.ok || result.error) throw new Error('HTTP ' + response.status + ' ' + (result.error ?? response.statusText))
  const text = JSON.stringify(result, null, 2)
  process.stdout.write(text.length < 24000 ? text + '\n' : text.slice(0, 23980) + '\n…（结果已截断）\n')
} catch (error) {
  console.error('微信查询失败：' + error.message)
  process.exitCode = 1
}
