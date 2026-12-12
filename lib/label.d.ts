import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
/** Loose session shape so tests and live Session both work. */
export interface SessionView {
    header?: {
        cwd?: string;
        origin?: string;
    };
    meta?: {
        cwd?: string;
    };
    events?: ReadonlyArray<{
        type?: string;
        data?: {
            title?: string;
        };
    }>;
}
export interface AgentLabelParts {
    index: number;
    title?: string;
    cwd?: string;
    workspace?: string;
    idTail: string;
    sessionId: string;
}
export declare function readSessionCwd(session: unknown): string | undefined;
/**
 * Durable session origin from the session header. The host writes
 * `origin: 'subagent'` for the child sessions it runs on behalf of a subagent
 * (and `delegationDepth` beside it), which is the one reliable way to tell a
 * child agent apart from a conversation — both are ordinary sessions otherwise.
 */
export declare function readSessionOrigin(session: unknown): string | undefined;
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
export declare function isSubagentSession(session: unknown): boolean;
export declare function workspaceName(cwd: string | undefined): string | undefined;
export declare function readSessionTitle(ctx: Context | undefined, session: unknown): string | undefined;
export declare function describeAgent(agent: Agent, index: number, ctx?: Context): AgentLabelParts;
/** Compact label for inline keyboard buttons (Telegram ≤64 chars). */
export declare function buttonLabel(parts: AgentLabelParts): string;
/** Multi-line detail block for the picker message body. */
export declare function detailLines(parts: AgentLabelParts): string;
/** Human label stored on bind / status (not length-capped as hard as buttons). */
export declare function displayLabel(parts: AgentLabelParts): string;
