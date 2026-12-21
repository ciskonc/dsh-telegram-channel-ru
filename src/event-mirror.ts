/**
 * event-mirror.ts —— 会话事件镜像（Track R 阶段 2，迁自 bridge.ts 的 onSessionEvent）。
 *
 * 职责：
 * - onSessionEvent 的事件归一化：turn/start、turn/end、step/end、tool/call、
 *   assistant/message、assistant/chunk（运行时存在但不在收窄的 SessionEvent
 *   联合里，故 widen 一次）、tool/result、todo/write；
 * - pushMode 三模式的内容编排：stream（每步独立消息）、edit（打字机卡）、
 *   result（静默卡 + 结束时投递）；
 * - 推理镜像（reasoningBuffers 缓冲 + flushReasoning 兜底）、工具调用镜像
 *   （callNames 记录、SUBAGENT_TOOLS  bookkeeping 不上手机）、thinking 指示器；
 * - 生命周期通知的触发点（completionNotice / turnNoticeKeyboard 经回调交给
 *   bridge——它们属阶段 3 notice-actions 范围）。
 *
 * 状态所有权（避免共享黑板，显式注入）：
 * - 移入本模块：reasoningBuffers / thinkingSessions / callNames / chunkShapes；
 * - bridge 保留并注入引用：turnCounters（scheduleCompletionNotice 阶段 3 还要读）、
 *   busySessions（deliverPrompt/requestCompact/sendMission 共读）、lastTodos
 *   （/mission 读）；
 * - 回调注入：isStopped / isSubagentSession / targetsFor / lifecycleTargetsFor /
 *   心跳 / showReasoning / notificationMode / scheduleCompletionNotice /
 *   turnNoticeKeyboard / sessionLabelFor / catalogHasSession / prefetchCatalog /
 *   enqueueNotice / deliver / sendHtml。
 *
 * 约束：本模块不得 import bridge（避免循环依赖）。
 */
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { InlineKeyboardMarkup } from './client.js'
import type { PushMode } from './config.js'
import type { ActivityCardBoard } from './activity-card.js'
import { contentToText, reasoningToText } from './content.js'
import { debugLog } from './host-api.js'
import { spoilerBlock } from './render.js'
import { MSG } from './commands.js'
import { boundedSet, CACHE_LIMIT } from './bounded.js'
import { convKey, type ChatRef } from './topic-key.js'

/** 会话事件源的结构镜像（只读 id；bridge 经 cordis 'session/event' 传入）。 */
export interface MirroredSession {
  id: unknown
}

/**
 * Tools whose only job is to run / steer / list subagents. Their calls are the
 * parent's private bookkeeping about child agents: the phone asked for the
 * conversation, not for "subagent started / finished / message delivered"
 * reports, so these calls are never mirrored into Telegram. Everything else
 * (including `job_*` background jobs and `workflow`) keeps its spoiler.
 */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'subagent',
  'subagent_fork',
  'send_message',
  'list_agents',
  'interrupt_agent',
])

/** Human explanation for a failed turn, with a hint for the usual causes. */
function describeTurnError(error?: { message?: string; code?: string }): string {
  const raw = String(error?.message ?? '').replace(/\s+/g, ' ').trim()
  const code = String(error?.code ?? '').trim()
  const probe = `${code} ${raw}`.toLowerCase()
  let hint = ''
  if (/quota|credit|balance|insufficient|402|payment|token.?limit/.test(probe)) {
    hint = '看起来是 Token 或供应商额度用完了'
  } else if (/429|rate.?limit|too many requests|overload/.test(probe)) {
    hint = '看起来是触发了请求频率限制 —— 请稍后再试'
  } else if (/404|model.?not.?found|no such model|model.*(unavailable|not available|disabled)/.test(probe)) {
    hint = '看起来是模型不可用 —— 请用 /model 更换'
  } else if (/context|too long|maximum.*token|overflow/.test(probe)) {
    hint = '看起来是上下文已满 —— 可用 /compact 压缩'
  } else if (/timeout|timed out|econnreset|econnrefused|network|fetch failed|dns/.test(probe)) {
    hint = '看起来是网络异常或供应商不可达'
  } else if (/401|403|unauthor|forbidden|api.?key|credential/.test(probe)) {
    hint = '看起来是密钥或供应商访问权限未被接受'
  }
  const tail = [code ? `代码：${code}` : '', hint ? `看起来：${hint}` : ''].filter(Boolean).join(' · ')
  const head = raw || code || '未说明原因'
  return `⚠️ 会话失败：${head}${tail ? `\n${tail}` : ''}`
}

export interface EventMirrorDeps {
  /** How progress and the final answer reach the chat (fixed at construction). */
  pushMode: PushMode
  /** The live-card board (activity-card.ts); card reads/updates go through it. */
  activity: ActivityCardBoard
  /** bridge-owned turn counters (scheduleCompletionNotice reads them in 阶段 3). */
  turnCounters: Map<string, { ends: number; starts: number }>
  /** bridge-owned busy set (deliverPrompt/requestCompact/sendMission share it). */
  busySessions: Set<string>
  /** bridge-owned latest todo snapshot per session (/mission reads it). */
  lastTodos: Map<string, Array<{ content?: string; status?: string }>>
  /** M1: bridge stop flag — events after stop() are dropped. */
  isStopped: () => boolean
  /** Is this the log of a subagent's own run (bridge subagentSessions/catalog). */
  isSubagentSession: (sessionId: string, session?: unknown) => boolean
  /** Conversations bound to a session (content mirror audience; 阶段 2 话题化，带 threadId）. */
  targetsFor: (sessionId: string) => ChatRef[]
  /** Conversations that must hear lifecycle events (bound + /notify every; 带 threadId）. */
  lifecycleTargetsFor: (sessionId: string) => ChatRef[]
  startTypingHeartbeat: (ref: ChatRef) => void
  stopTypingHeartbeat: (ref: ChatRef) => void
  /** Whether this chat mirrors the model's reasoning (bridge reasoningPrefs). */
  showReasoning: (chatId: number) => boolean
  /** Per-chat notification mode (bridge notifyPrefs). */
  notificationMode: (chatId: number) => 'all' | 'errors' | 'off'
  /** Announce "session completed" after the idle window (bridge, 阶段 3). */
  scheduleCompletionNotice: (sessionId: string, ref: ChatRef, label: string, startsAtSchedule: number) => void
  /** Notification keyboard with opaque nonce buttons (bridge, 阶段 3). */
  turnNoticeKeyboard: (sessionId: string, kind: 'error' | 'completed' | 'max-tokens', ref: ChatRef) => InlineKeyboardMarkup | undefined
  /** Human name of a session for lifecycle notices (bridge catalog/bindings). */
  sessionLabelFor: (sessionId: string) => Promise<string>
  /** Whether the catalog already knows this session (bridge lastCatalog). */
  catalogHasSession: (sessionId: string) => boolean
  /** Warm the catalog when a finished session is unknown to it (bridge). */
  prefetchCatalog: () => void
  /** Serialized per-chat notice chain (bridge DeliveryLayer); thread-aware. */
  enqueueNotice: (ref: ChatRef, text: string, keyboard?: InlineKeyboardMarkup) => Promise<void>
  /** Deliver rendered markdown as a notifying message (bridge deliver); thread-aware. */
  deliver: (ref: ChatRef, markdown: string) => Promise<void>
  /** Send pre-rendered HTML (bridge DeliveryLayer.sendHtml); thread-aware. */
  sendHtml: (ref: ChatRef, html: string) => Promise<void>
}

/**
 * The event mirror: normalizes host session events and mirrors lifecycle,
 * tool calls and reasoning into the bound chats according to pushMode.
 */
export class EventMirror {
  private readonly deps: EventMirrorDeps
  /** sessionId → накопленные рассуждения текущего шага (уходят спойлером). */
  private readonly reasoningBuffers = new Map<string, string>()
  /** sessionId → thinking indicator state (one notice per reasoning phase). */
  private readonly thinkingSessions = new Map<string, boolean>()
  /** callId → tool name (tool/result failure notices). */
  private readonly callNames = new Map<string, string>()
  /** Sampled `assistant/chunk` shapes, for diagnosing the host's stream format. */
  private readonly chunkShapes = new Set<string>()

  constructor(deps: EventMirrorDeps) {
    this.deps = deps
  }

  /** stop() cleanup: drop turn-level mirror state (bridge ran these clears). */
  clearEventMirrors(): void {
    this.thinkingSessions.clear()
    this.callNames.clear()
  }

  /** The former bridge.onSessionEvent — semantics unchanged. */
  async handle(session: MirroredSession, event: SessionEvent): Promise<void> {
    if (this.deps.isStopped()) return
    const id = String(session.id)
    // Count turns before anything can await: the events interleave across
    // awaits, so "did another turn start since this one ended" has to be
    // decided on counters, not on arrival order.
    const counter = this.deps.turnCounters.get(id) ?? { ends: 0, starts: 0 }
    this.deps.turnCounters.set(id, counter)
    // Snapshot how many turns had started when this event arrived. A later
    // turn/start means the session kept working, so no "completed" notice.
    const startsAtEntry = counter.starts
    if (event.type === 'turn/start') counter.starts += 1
    if (event.type === 'turn/end') counter.ends += 1
    // A subagent's session is the parent's private machinery: its turns, tool
    // calls and lifecycle are never mirrored into any chat. Nothing is bound to
    // it either, so this is also what keeps `lifecycleTargets` from broadcasting
    // "subagent finished" to every chat that follows all sessions.
    if (this.deps.isSubagentSession(id, session)) return
    const targets = this.deps.targetsFor(id)
    const lifecycle = this.deps.lifecycleTargetsFor(id)
    // Content (assistant text, tool progress) stays bound-only; lifecycle goes wider.
    if (targets.length === 0 && !(lifecycle.length > 0 && event.type === 'turn/end')) return

    if (event.type === 'turn/start') {
      // Typing heartbeat — one sendChatAction expires in ~5s, so refresh it
      // for the whole turn instead of only at start.
      this.deps.busySessions.add(id)
      for (const b of targets) {
        // `stream` mode has no card; it sends per-process messages instead.
        if (this.deps.pushMode !== 'stream') this.deps.activity.startActivity(b, '⏳ 思考中…')
        this.deps.startTypingHeartbeat(b)
      }
      return
    }

    if (event.type === 'turn/end') {
      await this.flushReasoning(id)
      this.deps.busySessions.delete(id)
      this.thinkingSessions.delete(id)
      for (const b of targets) this.deps.stopTypingHeartbeat(b)
      if (!this.deps.catalogHasSession(id)) this.deps.prefetchCatalog()
      const label = await this.deps.sessionLabelFor(id)
      // Abnormal endings (API failure / abort / crash-recovery) must be
      // visible on the phone — previously they ended in silence.
      const reason = event.data?.reason as { kind?: string; error?: { message?: string; code?: string }; reason?: { kind?: string } } | undefined
      const kind = reason?.kind
      // 阶段 2 话题化：lifecycle 目标是 ChatRef[]（notice-actions 已按 convKey 去重）；
      // 这里再按 convKey 防御性去重，保证同一对话只收一条通知。
      const lifecycleSet = new Map<string, ChatRef>()
      for (const t of lifecycle) lifecycleSet.set(convKey(t.chatId, t.threadId), t)
      for (const target of lifecycleSet.values()) {
        // Card modes finish here: drop the silent progress card and send the
        // accumulated answer as one notifying message (Markdown rendered).
        if (this.deps.pushMode !== 'stream') {
          const card = this.deps.activity.get(target)
          if (card !== undefined) {
            const finalText = card.stream
            // Snapshot the collected reasoning BEFORE disposeCard drops the
            // card object. In `edit` mode the reasoning spoilers are re-sent
            // as durable messages here: fast turns (no tool calls) end almost
            // together with assistant/message, so the card's throttled edits
            // never became visible before the card was deleted — without this
            // the user never sees the thought at all.
            const reasoningBlocks = card.reasoningBlocks.slice()
            await this.deps.activity.disposeCard(target)
            if (this.deps.pushMode === 'edit') {
              for (const html of reasoningBlocks) await this.deps.sendHtml(target, html)
            }
            if (finalText.trim().length > 0) await this.deps.deliver(target, finalText)
          }
        }
        const mode = this.deps.notificationMode(target.chatId)
        if (mode === 'off') continue
        if (kind === 'error') {
          void this.deps.enqueueNotice(target, `${describeTurnError(reason?.error)}\n会话：${label}`, this.deps.turnNoticeKeyboard(id, 'error', target))
        } else if (kind === 'completed') {
          if (mode === 'all') this.deps.scheduleCompletionNotice(id, target, label, startsAtEntry)
        } else if (kind === 'max-tokens') {
          void this.deps.enqueueNotice(target, `⚠️ 已达到输出 Token 上限 —— 本轮已结束\n会话：${label}`, this.deps.turnNoticeKeyboard(id, 'max-tokens', target))
        } else if (kind === 'blocked') {
          void this.deps.enqueueNotice(target, `⛔ 本轮被宿主阻止（会话已归档或工作已停止）\n会话：${label}`)
        } else if (kind === 'aborted') {
          const manual = reason?.reason?.kind === 'user'
          if (mode === 'all') void this.deps.enqueueNotice(target, manual ? `⏹ 本轮已手动停止 — ${label}` : `⏹ 本轮已中断 — ${label}`)
        } else if (kind === 'interrupted') {
          void this.deps.enqueueNotice(target, `⚠️ 会话意外中断：异常终止（崩溃后恢复），本轮标记为中断\n会话：${label}`)
        }
      }
      return
    }

    if (event.type === 'step/end') {
      await this.flushReasoning(id)
      return
    }
    if (event.type === 'tool/call') {
      // Progress summary; ask_user is owned by the provider hook (avoids duplicates).
      const name = event.data?.name ?? 'tool'
      if (name === 'ask_user_question') return
      boundedSet(this.thinkingSessions, id, false, CACHE_LIMIT)
      if (event.data?.callId !== undefined) {
        boundedSet(this.callNames, String(event.data.callId), String(name), CACHE_LIMIT)
      }
      // Subagent bookkeeping (spawn / steer / list / stop) stays off the phone:
      // the owner asked not to be told about subagent status, and the spoiler
      // would dump the whole subagent prompt into the chat. Recorded above so a
      // later error notice can still name the tool, then dropped here.
      if (SUBAGENT_TOOLS.has(String(name))) return
      const rawArgs = typeof event.data?.arguments === 'string'
        ? event.data.arguments
        : JSON.stringify(event.data?.arguments ?? {}, null, 2)
      const callId = event.data?.callId !== undefined ? String(event.data.callId) : undefined
      const detail = rawArgs?.trim() ? rawArgs : '（无参数）'
      for (const b of targets) {
        if (this.deps.pushMode === 'stream') {
          // Per-process mode: every tool call is its own message.
          await this.deps.sendHtml(b, spoilerBlock(`🛠 ${String(name)}`, detail))
        } else if (this.deps.pushMode === 'edit') {
          // One line first; the result fills in the summary when it arrives.
          await this.deps.activity.addActivityBlock(b, spoilerBlock(`🛠 ${String(name)}`, detail), callId, detail)
          this.deps.activity.activityFor(b).toolCount += 1
        } else {
          // result mode: the card stays a single silent status line.
          const card = this.deps.activity.get(b)
          if (card !== undefined) card.toolCount += 1
        }
      }
      return
    }

    if (event.type === 'assistant/message') {
      const content = event.data.message.content
      const text = contentToText(content)
      boundedSet(this.thinkingSessions, id, false, CACHE_LIMIT)
      // Reasoning rides on the finalized message (see `reasoningToText`); a
      // streamed prefix in the buffer is the fallback, never both at once.
      const streamed = this.reasoningBuffers.get(id)
      this.reasoningBuffers.delete(id)
      const reasoning = reasoningToText(content).trim() || (streamed ?? '').trim()
      if (reasoning.length > 0) {
        for (const b of targets) {
          if (!this.deps.showReasoning(b.chatId)) continue
          if (this.deps.pushMode === 'stream') {
            await this.deps.sendHtml(b, spoilerBlock(MSG.REASONING_TITLE, reasoning))
          } else if (this.deps.pushMode === 'edit') {
            const html = spoilerBlock(MSG.REASONING_TITLE, reasoning)
            await this.deps.activity.addActivityBlock(b, html)
            this.deps.activity.activityFor(b).reasoningCount += 1
            // Keep a copy: turn/end re-sends these as durable messages in edit
            // mode (the silent card and its throttled edits are removed there).
            this.deps.activity.activityFor(b).reasoningBlocks.push(html)
          } else {
            const card = this.deps.activity.get(b)
            if (card !== undefined) card.reasoningCount += 1
          }
        }
      }
      if (!text) return
      if (this.deps.pushMode === 'stream') {
        // Per-process mode: the answer is its own notifying message, right away.
        await Promise.all(targets.map((b) => this.deps.deliver(b, text)))
        return
      }
      // Card modes: the text rides on the silent card (typewriter in `edit`) and
      // is delivered as a notifying message once the turn ends (see turn/end).
      for (const b of targets) {
        const card = this.deps.activity.get(b)
        if (card === undefined) continue
        card.stream = text
        if (this.deps.pushMode === 'edit') this.deps.activity.scheduleActivity(b)
      }
      return
    }

    // `assistant/chunk` and `todo/write` exist at runtime but are missing from the
    // narrowed SessionEvent union of @deepseek-ai/dsh-session, so widen once.
    if ((event.type as string) === 'assistant/chunk') {
      // Thinking indicator: once per reasoning phase, status only (no content).
      const chunk = (event as unknown as {
        data?: { chunk?: { type?: string; block?: { type?: string }; text?: unknown } }
      }).data?.chunk
      const ctype = String(chunk?.type ?? '')
      const btype = String(chunk?.block?.type ?? '')
      const isReasoning = ctype.includes('reasoning') || btype.includes('reasoning') || btype.includes('think')
      const delta = typeof chunk?.text === 'string' ? chunk.text : ''
      // Sample the chunk shapes once so the exact ctype/btype can be read off
      // a real host instead of guessed.
      if (delta.length > 0 && this.chunkShapes.size < 16) {
        const shape = `${ctype}/${btype}`
        if (!this.chunkShapes.has(shape)) {
          this.chunkShapes.add(shape)
          debugLog(`assistant/chunk shape: ctype="${ctype}" btype="${btype}" len=${delta.length}`)
        }
      }
      if (isReasoning) {
        if (delta.length > 0) {
          this.reasoningBuffers.set(id, (this.reasoningBuffers.get(id) ?? '') + delta)
        }
        if (this.thinkingSessions.get(id) !== true) {
          boundedSet(this.thinkingSessions, id, true, CACHE_LIMIT)
          for (const b of targets) this.deps.activity.setActivityStatus(b, '⏳ 思考中…')
        }
        return
      }
      // Text deltas grow the card like a typewriter — only in `edit` mode;
      // `result` keeps the card silent until the final answer, `stream` has none.
      if (delta.length > 0 && this.deps.pushMode === 'edit') {
        for (const b of targets) {
          const card = this.deps.activity.get(b)
          if (card === undefined) continue
          card.stream += delta
          this.deps.activity.scheduleActivity(b)
        }
      }
      return
    }

    if (event.type === 'tool/result') {
      const data = event.data as { error?: { name?: string; code?: string }; message?: { tool_use_id?: string; callId?: string } }
      const callKey = String(data?.message?.tool_use_id ?? data?.message?.callId ?? '')
      const name = this.callNames.get(callKey) ?? 'tool'
      // Subagent bookkeeping stays off the phone, like the call itself.
      if (SUBAGENT_TOOLS.has(name)) return
      if (data?.error) {
        const outcome = `错误：${String(data.error.name ?? 'Error')}${data.error.code ? `/${String(data.error.code)}` : ''}`
        for (const b of targets) this.deps.activity.updateActivityTool(b, callKey, `${name} —— 错误`, outcome)
      } else {
        // One line is enough: the folded detail keeps the arguments.
        for (const b of targets) this.deps.activity.updateActivityTool(b, callKey, `${name} → 完成`, '完成')
      }
      return
    }

    if ((event.type as string) === 'todo/write') {
      const todoData = (event as unknown as {
        data?: { todos?: Array<{ content?: string; status?: string }> }
      }).data
      const todos: Array<{ content?: string; status?: string }> = Array.isArray(todoData?.todos) ? todoData.todos : []
      boundedSet(this.deps.lastTodos, id, todos, CACHE_LIMIT)
      if (todos.length === 0) return
      const done = todos.filter((t) => t?.status === 'completed').length
      const current = todos.find((t) => t?.status === 'in_progress') ?? todos.find((t) => t?.status === 'pending')
      const cur = current ? String(current.content ?? '').slice(0, 50) : ''
      for (const b of targets)
        this.deps.activity.setActivityStatus(b, `⏳ 进度 ${done}/${todos.length}${cur ? `：${cur}` : ''}`)
      return
    }
  }

  /** Flush streamed reasoning of one session as a spoiler block (fallback path). */
  private async flushReasoning(sessionId: string): Promise<void> {
    const buffered = this.reasoningBuffers.get(sessionId)
    this.reasoningBuffers.delete(sessionId)
    if (!buffered || buffered.trim().length === 0) return
    const targets = this.deps.targetsFor(sessionId)
    for (const b of targets) {
      if (!this.deps.showReasoning(b.chatId)) continue
      const html = spoilerBlock(MSG.REASONING_TITLE, buffered.trim())
      if (this.deps.pushMode === 'stream') await this.deps.sendHtml(b, html)
      else if (this.deps.pushMode === 'edit') {
        await this.deps.activity.addActivityBlock(b, html)
        // Same durable copy as the assistant/message path: turn/end re-sends
        // the collected reasoning in edit mode after the card is removed.
        this.deps.activity.activityFor(b).reasoningBlocks.push(html)
      }
      // result mode does not surface reasoning during the turn.
    }
  }
}
