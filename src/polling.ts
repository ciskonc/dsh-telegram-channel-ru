/**
 * polling.ts —— Telegram 长轮询循环模块（Track R 阶段 1，迁自 bridge.ts）。
 *
 * 职责：pollLoop 主循环、interruptibleDelay/interruptibleSleep（可被 abort 打断的等待）。
 * offset 所有权显式化：本模块不持有 offset，通过 getOffset()/setOffset() 回调读写
 * bridge 的 offset 字段——index.ts 的 currentOffset 交接语义、H2 毒丸（单个 update
 * 失败不阻塞后续、offset 仍推进）与 B2 的 stopped/超时行为全部原样保留。
 *
 * 约束：本模块不依赖 bridge（避免循环依赖）；只依赖 client 类型。
 */
import type { TelegramClientLike, TelegramUpdate } from './client.js'

/** 轮询循环所需的宿主能力缝隙：bridge 注入自己的 client/offset/polling/processUpdate/日志/sleep。 */
export interface PollingDeps {
  /** 仅用到 getUpdates；其余 client 能力仍归 bridge。 */
  client: Pick<TelegramClientLike, 'getUpdates'>
  /** 读取当前 offset（bridge.offset）。 */
  getOffset(): number | undefined
  /** 推进 offset（每条 update 处理后 `update_id + 1`）。 */
  setOffset(offset: number): void
  /** 轮询是否应继续（bridge.polling；stop() 翻 false）。 */
  shouldRun(): boolean
  /** 处理单个 update（bridge.processUpdate）。 */
  processUpdate(update: TelegramUpdate): Promise<void>
  /** H2 毒丸：单个 update 处理失败时回调（bridge 记日志，已脱敏）。 */
  onPoison(err: unknown, update: TelegramUpdate): void
  /** 外层 getUpdates/循环错误回调（bridge 记日志，已脱敏）。 */
  onError(err: unknown): void
  /** 可注入 sleep（bridge.sleep，测试可替身）。 */
  sleep: (ms: number) => Promise<void>
}

/**
 * 长轮询循环运行器。一个 bridge 实例对应一个 runner；signal 由 bridge 的
 * pollAbort 提供，run() 期间所有等待都可被该 signal 打断。
 */
export class PollLoopRunner {
  private readonly deps: PollingDeps

  constructor(deps: PollingDeps) {
    this.deps = deps
  }

  /**
   * 主循环：取 updates → 逐条 processUpdate → 推进 offset。
   * H2：单条 update 失败经 onPoison 记日志后继续，offset 仍推进（Telegram 不会
   * 重复投递同一条）；外层错误经 onError 记日志并按 1s/2s/…/10s 退避 sleep。
   */
  async run(signal?: AbortSignal): Promise<void> {
    let errorCount = 0
    while (this.deps.shouldRun()) {
      try {
        const updates = await this.deps.client.getUpdates(this.deps.getOffset(), signal)
        if (!this.deps.shouldRun()) break
        errorCount = 0
        if (updates.length === 0) {
          await this.interruptibleDelay(50, signal)
          continue
        }
        for (const update of updates) {
          if (!this.deps.shouldRun()) break
          try {
            await this.deps.processUpdate(update)
          } catch (err) {
            // One poisoned update must not block every later message: log it and
            // keep going. The offset still advances, so Telegram does not redeliver
            // the same update forever (which used to freeze the whole bot).
            this.deps.onPoison(err, update)
          }
          this.deps.setOffset(update.update_id + 1)
        }
      } catch (err) {
        if (!this.deps.shouldRun()) break
        errorCount += 1
        this.deps.onError(err)
        await this.interruptibleSleep(Math.min(1000 * errorCount, 10_000), signal)
      }
    }
  }

  /** 可被 abort 打断的短等待（空 update 之间的节流）。 */
  interruptibleDelay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.deps.shouldRun()) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
    })
  }

  /** 可被 abort 打断的退避等待（用注入的 sleep，测试可替身）。 */
  async interruptibleSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.deps.shouldRun()) return
    await Promise.race([
      this.deps.sleep(ms),
      new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve()
          return
        }
        signal?.addEventListener('abort', () => resolve(), { once: true })
      }),
    ])
  }
}