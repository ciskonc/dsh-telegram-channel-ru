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
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import type { InlineKeyboardMarkup } from './client.js';
import type { PushMode } from './config.js';
import type { ActivityCardBoard } from './activity-card.js';
import { type ChatRef } from './topic-key.js';
/** 会话事件源的结构镜像（只读 id；bridge 经 cordis 'session/event' 传入）。 */
export interface MirroredSession {
    id: unknown;
}
export interface EventMirrorDeps {
    /** How progress and the final answer reach the chat (fixed at construction). */
    pushMode: PushMode;
    /** The live-card board (activity-card.ts); card reads/updates go through it. */
    activity: ActivityCardBoard;
    /** bridge-owned turn counters (scheduleCompletionNotice reads them in 阶段 3). */
    turnCounters: Map<string, {
        ends: number;
        starts: number;
    }>;
    /** bridge-owned busy set (deliverPrompt/requestCompact/sendMission share it). */
    busySessions: Set<string>;
    /** bridge-owned latest todo snapshot per session (/mission reads it). */
    lastTodos: Map<string, Array<{
        content?: string;
        status?: string;
    }>>;
    /** M1: bridge stop flag — events after stop() are dropped. */
    isStopped: () => boolean;
    /** Is this the log of a subagent's own run (bridge subagentSessions/catalog). */
    isSubagentSession: (sessionId: string, session?: unknown) => boolean;
    /** Conversations bound to a session (content mirror audience; 阶段 2 话题化，带 threadId）. */
    targetsFor: (sessionId: string) => ChatRef[];
    /** Conversations that must hear lifecycle events (bound + /notify every; 带 threadId）. */
    lifecycleTargetsFor: (sessionId: string) => ChatRef[];
    startTypingHeartbeat: (ref: ChatRef) => void;
    stopTypingHeartbeat: (ref: ChatRef) => void;
    /** Whether this chat mirrors the model's reasoning (bridge reasoningPrefs). */
    showReasoning: (chatId: number) => boolean;
    /** Per-chat notification mode (bridge notifyPrefs). */
    notificationMode: (chatId: number) => 'all' | 'errors' | 'off';
    /** Announce "session completed" after the idle window (bridge, 阶段 3). */
    scheduleCompletionNotice: (sessionId: string, ref: ChatRef, label: string, startsAtSchedule: number) => void;
    /** Notification keyboard with opaque nonce buttons (bridge, 阶段 3). */
    turnNoticeKeyboard: (sessionId: string, kind: 'error' | 'completed' | 'max-tokens', ref: ChatRef) => InlineKeyboardMarkup | undefined;
    /** Human name of a session for lifecycle notices (bridge catalog/bindings). */
    sessionLabelFor: (sessionId: string) => Promise<string>;
    /** Whether the catalog already knows this session (bridge lastCatalog). */
    catalogHasSession: (sessionId: string) => boolean;
    /** Warm the catalog when a finished session is unknown to it (bridge). */
    prefetchCatalog: () => void;
    /** Serialized per-chat notice chain (bridge DeliveryLayer); thread-aware. */
    enqueueNotice: (ref: ChatRef, text: string, keyboard?: InlineKeyboardMarkup) => Promise<void>;
    /** Deliver rendered markdown as a notifying message (bridge deliver); thread-aware. */
    deliver: (ref: ChatRef, markdown: string) => Promise<void>;
    /** Send pre-rendered HTML (bridge DeliveryLayer.sendHtml); thread-aware. */
    sendHtml: (ref: ChatRef, html: string) => Promise<void>;
}
/**
 * The event mirror: normalizes host session events and mirrors lifecycle,
 * tool calls and reasoning into the bound chats according to pushMode.
 */
export declare class EventMirror {
    private readonly deps;
    /** sessionId → накопленные рассуждения текущего шага (уходят спойлером). */
    private readonly reasoningBuffers;
    /** sessionId → thinking indicator state (one notice per reasoning phase). */
    private readonly thinkingSessions;
    /** callId → tool name (tool/result failure notices). */
    private readonly callNames;
    /** Sampled `assistant/chunk` shapes, for diagnosing the host's stream format. */
    private readonly chunkShapes;
    constructor(deps: EventMirrorDeps);
    /** stop() cleanup: drop turn-level mirror state (bridge ran these clears). */
    clearEventMirrors(): void;
    /** The former bridge.onSessionEvent — semantics unchanged. */
    handle(session: MirroredSession, event: SessionEvent): Promise<void>;
    /** Flush streamed reasoning of one session as a spoiler block (fallback path). */
    private flushReasoning;
}
