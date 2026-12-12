import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Loose session shape so tests and live Session both work. */
export interface SessionView {
  header?: { cwd?: string; origin?: string }
  meta?: { cwd?: string }
  events?: ReadonlyArray<{ type?: string; data?: { title?: string } }>
}

export interface AgentLabelParts {
  index: number
  title?: string
  cwd?: string
  workspace?: string
  idTail: string
  sessionId: string
}

const BUTTON_MAX = 64

export function readSessionCwd(session: unknown): string | undefined {
  const s = session as SessionView | undefined
  const cwd = s?.header?.cwd ?? s?.meta?.cwd
  if (typeof cwd !== 'string') return undefined
  const trimmed = cwd.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Durable session origin from the session header. The host writes
 * `origin: 'subagent'` for the child sessions it runs on behalf of a subagent
 * (and `delegationDepth` beside it), which is the one reliable way to tell a
 * child agent apart from a conversation — both are ordinary sessions otherwise.
 */
export function readSessionOrigin(session: unknown): string | undefined {
  const origin = (session as SessionView | undefined)?.header?.origin
  return typeof origin === 'string' && origin.length > 0 ? origin : undefined
}

/**
 * True when this session is a subagent's own work log, not a user conversation.
 *
 * Two markers are checked, because DSH builds disagree on what the live
 * session view exposes:
 *   - `header.origin === 'subagent'` — present in the on-disk session record,
 *     but *not* in the live view on DSH 0.2.2-rc.5 (the view carries
 *     `delegationDepth` instead), so relying on it alone let every subagent
 *     masquerade as a main session and flood the chat with "completed".
 *   - `header.delegationDepth > 0` — the delegation depth, present in the
 *     live view. A depth of 0 is a top-level session.
 */
export function isSubagentSession(session: unknown): boolean {
  const header = (session as { header?: Record<string, unknown> } | undefined)?.header
  if (header === undefined || header === null) return false
  if (typeof header.origin === 'string' && header.origin === 'subagent') return true
  const depth = header.delegationDepth
  return typeof depth === 'number' && depth > 0
}

export function workspaceName(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined
  const parts = cwd.split(/[/\\]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : undefined
}

export function readSessionTitle(ctx: Context | undefined, session: unknown): string | undefined {
  if (!session) return undefined

  try {
    const svc = (ctx as { sessionTitle?: { get?: (s: unknown) => { title?: string } | undefined } } | undefined)
      ?.sessionTitle
    const snap = svc?.get?.(session)
    if (snap?.title && String(snap.title).trim()) return String(snap.title).trim()
  } catch {
    // optional service
  }

  try {
    const projections = (ctx as {
      sessionProjections?: { get?: (s: unknown, key: string) => unknown }
    } | undefined)?.sessionProjections
    const projected = projections?.get?.(session, 'title')
    if (typeof projected === 'string' && projected.trim()) return projected.trim()
  } catch {
    // optional service
  }

  const events = (session as SessionView).events
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev?.type === 'session/title' && typeof ev.data?.title === 'string') {
        const t = ev.data.title.trim()
        if (t) return t
      }
    }
  }
  return undefined
}

export function describeAgent(agent: Agent, index: number, ctx?: Context): AgentLabelParts {
  const sessionId = String(agent.id)
  const idTail = sessionId.length > 12 ? sessionId.slice(-12) : sessionId
  const cwd = readSessionCwd(agent.session)
  const title = readSessionTitle(ctx, agent.session)
  return {
    index,
    title,
    cwd,
    workspace: workspaceName(cwd),
    idTail,
    sessionId,
  }
}

/** Compact label for inline keyboard buttons (Telegram ≤64 chars). */
export function buttonLabel(parts: AgentLabelParts): string {
  const n = parts.index + 1
  const primary = parts.title || parts.workspace || `会话 ${n}`
  let text = `${n}. ${primary}`
  if (parts.title && parts.workspace) {
    const withWs = `${n}. ${parts.title} · ${parts.workspace}`
    if ([...withWs].length <= BUTTON_MAX) text = withWs
  }
  if ([...text].length <= BUTTON_MAX) return text
  const chars = [...text]
  return `${chars.slice(0, BUTTON_MAX - 1).join('')}…`
}

/** Multi-line detail block for the picker message body. */
export function detailLines(parts: AgentLabelParts): string {
  const lines = [`${parts.index + 1}. ${parts.title ?? '(无标题)'}`]
  if (parts.cwd) {
    lines.push(`   工作区：${parts.cwd}`)
  } else if (parts.workspace) {
    lines.push(`   工作区：${parts.workspace}`)
  } else {
    lines.push('   工作区：(未知)')
  }
  lines.push(`   ID: …${parts.idTail}`)
  return lines.join('\n')
}

/** Human label stored on bind / status (not length-capped as hard as buttons). */
export function displayLabel(parts: AgentLabelParts): string {
  const bits: string[] = []
  if (parts.title) bits.push(parts.title)
  if (parts.workspace) bits.push(parts.workspace)
  if (bits.length === 0) bits.push(`会话 ${parts.index + 1}`)
  bits.push(`…${parts.idTail}`)
  const text = bits.join(' · ')
  return text.length > 120 ? `${text.slice(0, 117)}...` : text
}
