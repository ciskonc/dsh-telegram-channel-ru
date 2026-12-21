/** /newproject 用法文案（示例用中性路径，不含任何私人路径）。 */
const NEWPROJECT_USAGE_TEXT =
  '用法：/newproject <文件夹路径> [ | 名称]\n示例：/newproject /path/to/projects/my-game | My Game'

export const MSG = {
  DENIED: '无访问权限。',
  WELCOME: [
    '您好！这是 DeepSeek Harness 的 Telegram 手机遥控器。',
    '真正的数据源头是这台电脑上的会话：请在 Web 中打开对话，然后通过 /sessions 选择工作区 → 会话并绑定。',
    '发送 /help 查看命令列表。',
  ].join('\n'),
  HELP: [
    '/sessions — 按工作区列出会话 (与 Web 一致，不含归档) 并可绑定',
    '/last — 已绑定会话的上一次问答 (用于继续对话)',
    '/model — 更换已绑定会话的模型 (仅此次会话，从下一轮起生效；不修改全局默认模型)',
    '/model_global — 设置部署全局默认模型 (仅修改全局默认；不更改已有会话当前的模型选择)',
    '/status — 状态：绑定、会话 ID、工作区、模型、推理深度、上下文、令牌数',
    '/compact — 压缩会话历史 (缩减上下文；仅会话空闲时可用)',
    '/rich — 渲染模式：on=Rich 渲染 (需要较新的客户端) / off=HTML 渲染 (默认)；对此聊天记住设置',
    '/reasoning on|off — 以折叠块显示模型推理过程 (默认 on)；对此聊天记住设置',
    '/newproject <路径> [ | 名称] — 将文件夹添加为项目 (工作区)',
    '/archive — 将已绑定的会话移入归档 (工作将停止)',
    '/archived — 归档列表，带「恢复」按钮',
    '/history [seq] — 会话的历史消息：问题、回答与推理过程 (用「⬅ 更早」翻页)',
    '/history tools on|off — 在历史中以折叠块显示工具调用 (默认 on)；对此聊天记住设置',
    '/retry — 重试上一次发送的请求 (出错后使用)',
    '/find <文本> — 按标题或文件夹查找会话',
    '/notify on|errors|off — 选择推送哪些事件；/notify every|bound — 跟踪所有会话或仅已绑定的会话',
    '会话的提问可通过点选选项按钮、「✏️ 自定义回答」按钮或直接发送文本来回答。',
    '/projects — 项目与会话列表 (同 /sessions)',
    '/unbind — 解绑手机 (电脑上的会话继续运行)',
    '/help — 帮助',
    '',
    '绑定后直接发送文字即可——消息会进入该会话；Web 与手机看到的是同一段对话。',
    '也可以发送图片 (包括带说明文字的)——说明文字将作为消息文本。',
    '仅白名单内的用户可使用。如果还没有会话，请先在 dsh web 中创建对话。',
  ].join('\n'),
  NEED_BIND: '尚未绑定会话。请发送 /sessions 并选择一个。',
  NO_SESSIONS: '没有可绑定的会话 (归档与空会话已隐藏)。请在 Web (dsh web) 中打开或继续对话，然后重新发送 /sessions。',
  NO_SESSIONS_IN_WS(title: string): string {
    return `工作区「${title}」中没有可绑定的会话。`
  },
  /** @deprecated use NO_SESSIONS */
  NO_LIVE: '没有可绑定的会话。请在 Web (dsh web) 中打开或继续对话，然后重新发送 /sessions。',
  PICKER_STALE: '列表已过期——请重新发送 /sessions。',
  RESUME_FAILED: '绑定会话失败 (resume 出错)。请确认它在 Web 中存在，或在电脑上打开它后重试。',
  BOUND(label: string): string {
    return `会话已绑定：${label}\n之后的消息将发往该会话 (与 Web 中相同的对话)。\n需要回顾上下文时，点「上次对话」或发送 /last。`
  },
  UNBOUND: '绑定已解除。电脑上的会话继续运行。',
  STATUS_NONE: '当前没有已绑定的会话。请发送 /sessions 并选择。',
  STATUS_BOUND(label: string): string {
    return `已绑定：${label}`
  },
  STATUS_BOUND_COLD(label: string): string {
    return `已绑定：${label}\n(会话当前不在内存中——发送消息时将自动拉起)`
  },
  COMPACT_USAGE: '用法：/compact (不带参数——压缩已绑定会话的历史，缩减上下文)',
  COMPACT_UNAVAILABLE: '无法压缩：/compact 命令未注册 (需要 command-compact / compaction-basic 插件并重启 dsh web)。',
  COMPACT_STARTED: '历史压缩已开始…\n它会占用一轮模型调用，新消息将排队等待；结果将发送到这里。',
  COMPACT_BUSY: '会话正在工作中 (或正在压缩)——无法压缩。请等待本轮结束 (或发送 /stop) 后重试。',
  COMPACT_INFLIGHT: '该会话已在压缩中——请稍候，结果将发送到这里。',
  COMPACT_NOTHING: '压缩完成：没有可压缩的内容 (历史太短，或没有可安全折叠的部分)。',
  COMPACT_DONE(n: number, tokens: number): string {
    return `压缩完成：合并了 ${n} 条记录 (约 ${tokens} 令牌数)。上下文已缩减，工作继续。`
  },
  COMPACT_CANCELLED: '压缩已取消 (会话未改变)。',
  COMPACT_CHANGED: '压缩失败：过程中历史发生了变化 (会话未受影响)。请重试。',
  COMPACT_SUMMARY_FAILED: '压缩失败：未能生成有效的摘要 (会话未受影响)。请重试。',
  COMPACT_COMMIT_FAILED: '压缩未完全完成：部分历史可能已变化。请检查会话状态后重试。',
  COMPACT_PERSIST_FAILED: '压缩已完成，但保存失败。请检查存储与权限后重试。',
  COMPACT_FAILED(detail?: string): string {
    const tip = '压缩失败。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  ARCHIVE_USAGE: '用法：/archive — 将当前会话移入归档 (它会从菜单和 Web 中消失，工作停止)',
  ARCHIVE_NONE: '当前没有已绑定的会话——没有可归档的内容。',
  ARCHIVE_DONE(label: string): string {
    return `会话已归档：${label}\n绑定已解除。可在 Web 中从归档恢复。`
  },
  ARCHIVE_FAILED(detail?: string): string {
    const tip = '归档会话失败。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  NOTIFY_USAGE: '用法：/notify on — 所有事件，/notify errors — 仅错误，/notify off — 关闭',
  NOTIFY_STATE(mode: 'all' | 'errors' | 'off'): string {
    const human = mode === 'all' ? '所有事件 (开始/成功/错误/提问)' : mode === 'errors' ? '仅错误与中断' : '已关闭'
    return `本聊天的通知：${human}。\n修改：/notify on | errors | off`
  },
  NOTIFY_SET(mode: 'all' | 'errors' | 'off'): string {
    const human = mode === 'all' ? '所有事件' : mode === 'errors' ? '仅错误' : '已关闭'
    return `完成，通知已设为：${human}。`
  },
  NEWPROJECT_USAGE: NEWPROJECT_USAGE_TEXT,
  NEWPROJECT_PROMPT: '请发送项目文件夹路径。可附带名称：/path/to/projects/my-game | My Game',
  NEWPROJECT_CREATED(title: string, path: string): string {
    return `项目已添加：${title}\n${path}\n查看其会话：/sessions`
  },
  NEWPROJECT_FAILED(detail?: string): string {
    const tip = '添加项目失败。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  /** M3：路径预检失败（detail 为拒绝原因），并附用法。 */
  NEWPROJECT_INVALID(detail: string): string {
    return `无法添加项目：路径无效（${detail}）。\n${NEWPROJECT_USAGE_TEXT}`
  },
  NEWPROJECT_CANCELLED: '添加项目已取消。',
  NO_PROJECTS: '注册表中还没有任何工作区。请创建第一个：/newproject <文件夹路径>',
  NO_SESSIONS_IN_WS_EMPTY(title: string): string {
    return `工作区「${title}」中还没有会话——可点击下方按钮创建新的会话。`
  },
  GONE: '已绑定的会话不再可用。请重新发送 /sessions。',
  MEDIA_UNSUPPORTED: '暂不支持此消息类型 (支持文本与 png/jpeg/webp/gif 图片；语音、视频与文件请通过 Web)。',
  IMAGE_MODEL_UNSUPPORTED: '当前模型不支持图片。请切换到多模态模型 (在 Web 中或通过 /model) 后重试。',
  IMAGE_FAILED(detail?: string): string {
    const tip = '发送图片失败。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  LAST_FAILED: '无法读取上次对话。请检查绑定状态以及 dsh web / apiProxy 是否可用。',
  MODEL_UNAVAILABLE(detail?: string): string {
    const tip = '无法获取模型列表。请确认已绑定会话，并确认 dsh web 的模型目录可用。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  MODEL_UNROUTABLE(current: string): string {
    return `当前模型不可用：${current}\n请在 Web 中配置 provider 后重新执行 /model。`
  },
  MODEL_EMPTY(current: string): string {
    return `当前：${current}\n没有可切换的模型。`
  },
  MODEL_SET(selected: string): string {
    return `模型已切换：${selected}\n从下一轮起生效。`
  },
  RICH_USAGE: '用法：/rich on (Rich 渲染，需要较新的客户端) | /rich off (HTML 渲染，默认) | /rich (查看当前状态)',
  RICH_STATE(mode: 'rich' | 'html'): string {
    return mode === 'rich'
      ? '渲染模式：Rich (on)。如果客户端显示「不支持」，请发送 /rich off。'
      : '渲染模式：HTML (off)。较新的客户端可发送 /rich on 开启。'
  },
  RICH_SET(mode: 'rich' | 'html'): string {
    return mode === 'rich'
      ? '已开启 Rich 渲染 (对此聊天生效)。需要较新的 Telegram 客户端，旧版会显示「不支持」。'
      : '已开启 HTML 渲染 (对此聊天生效)——所有版本的客户端均可显示。'
  },
  /** Spoiler title above the model's reasoning. */
  REASONING_TITLE: '🧠 推理过程',
  REASONING_USAGE: '用法：/reasoning on — 以折叠块推送推理过程 | /reasoning off — 不推送 | /reasoning (查看当前状态)',
  REASONING_STATE(on: boolean): string {
    return on
      ? '模型推理过程会以折叠块「🧠 推理过程」发送到本聊天 (默认折叠，点击展开)。\n关闭：/reasoning off'
      : '模型推理过程不会发送到本聊天。\n开启：/reasoning on'
  },
  REASONING_SET(on: boolean): string {
    return on
      ? '完成：模型推理过程将在回答前以折叠块推送 (对此聊天生效)。'
      : '完成：模型推理过程不再推送到本聊天 (对此聊天生效)。'
  },
  MODEL_FAILED(detail?: string): string {
    const tip = '切换模型失败。请稍后重试，或在 Web 中更换模型。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  // ── /model（仅会话，DSH 0.3）──────────────────────────────────────────────
  MODEL_SESSION_ONLY_UNSUPPORTED:
    '当前 DSH 版本不支持仅会话模型切换，请升级到 0.3。\n未做任何修改。',
  MODEL_CURRENT_UNAVAILABLE_HINT:
    '注意：当前模型不在可用目录中（provider 可能已移除或凭据未配置）；仍可选择下列模型。',
  MODEL_PARTIAL_FAILURES(n: number): string {
    return `另有 ${String(n)} 个模型提供商的目录加载失败；其余模型仍可选择。`
  },
  MODEL_UNCHANGED(selected: string): string {
    return `当前会话已使用该模型，未做更改：${selected}`
  },
  MODEL_FAILED_NOT_FOUND:
    '会话不存在或已被删除，无法切换模型。请重新发送 /sessions 选择可用会话。',
  MODEL_FAILED_IN_USE:
    '该会话正被其他 DSH 实例占用，暂时无法切换模型。请退出占用该实例后重试。',
  MODEL_FAILED_SUBAGENT:
    '该会话当前不可切换模型（可能由子代理托管）。请稍后重试或在 Web 中更换模型。',
  MODEL_FAILED_UNAVAILABLE(detail?: string): string {
    const tip = '无法解析该会话的宿主 Agent，模型未切换。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  MODEL_FAILED_APPEND(detail?: string): string {
    const tip = '写入会话模型选择失败，模型未切换。\n请稍后重试；若仍失败，请在 Web 中检查该会话。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  MODEL_SELECT_UNAVAILABLE(detail?: string): string {
    const head = '所选模型或推理深度当前不可用。\n请重新执行 /model 查看可用列表。'
    if (!detail) return head
    return `${head}\n详情：${detail}`
  },
  // ── /model_global（部署全局默认模型）──────────────────────────────────────
  GLOBAL_USAGE: '用法：/model_global（不带参数——按提示选择并确认新的部署全局默认模型）',
  GLOBAL_DISABLED_OPEN_MODE:
    '当前机器人处于开放模式（allowAllUsers=true），为避免任何用户修改部署全局默认模型，/model_global 已停用。请在配置中关闭 allowAllUsers 并仅保留白名单成员后重试。未做任何修改。',
  GLOBAL_MODEL_NOT_SUPPORTED(missing?: string): string {
    const tip = missing
      ? `当前 DSH 版本不支持修改全局默认模型（缺少 ${missing}），请升级到 DSH 0.3。未做任何修改。`
      : '当前 DSH 版本不支持修改全局默认模型，请升级到 DSH 0.3。未做任何修改。'
    return tip
  },
  GLOBAL_NO_PERSIST:
    '当前部署无法持久化修改全局默认模型（未加载 configEditor）。未做任何修改。',
  GLOBAL_PICKER_STALE: '选择列表已过期——请重新发送 /model_global。',
  GLOBAL_ALREADY(current: string): string {
    return `全局默认模型已是 ${current}，无需修改，未做任何更改。如需继续选择请重新发送 /model_global。`
  },
  /** 精确影响范围（D19）：确认页与成功页共用。 */
  GLOBAL_SCOPE:
    '影响范围：\n· 已有 model/selection 或有 request/header（含 lastUsed）的会话不受影响。\n· 尚未记录模型选择或任何请求的全新空白会话下一次请求起跟随新默认（其后新建的会话同理）。\n· 本次操作未更改任何已有会话当前的模型选择。',
  GLOBAL_CONFIRM(currentText: string, targetText: string, effortLine: string | undefined, readAtText: string): string {
    const lines = [
      '即将修改部署的全局默认模型：',
      '',
      `原默认：${currentText}`,
      `新默认：${targetText}`,
    ]
    if (effortLine !== undefined) lines.push(`推理深度：${effortLine}`)
    lines.push('', `以上「当前默认」为读取时刻（${readAtText}）的值，可能被其他操作改变；确认时会再次核对实时默认。`)
    lines.push('列表与确认页 10 分钟内有效；重新发送 /model_global 或点「← 返回模型列表」刷新会生成新列表并使旧按钮失效。')
    return lines.join('\n')
  },
  GLOBAL_CANCELLED: '已取消，全局默认模型未更改。',
  GLOBAL_TIMEOUT:
    '未在预期时间内确认（保存可能仍在进行），请稍后用 /model_global 查看当前全局默认。',
  GLOBAL_DRIFT(actual: string): string {
    return `全局默认已被改为 ${actual}，请重新选择。\n请重新发送 /model_global。`
  },
  GLOBAL_FAILED_VALIDATION(detail?: string): string {
    const head = '所选模型或推理深度当前不可用，未修改全局默认。'
    const tail = '可再次点「设为全局默认」重试；或点「取消」后重新发送 /model_global 重选。'
    if (!detail) return `${head}\n${tail}`
    return `${head}\n详情：${detail}\n${tail}`
  },
  GLOBAL_FAILED_SAVE(detail?: string): string {
    const head = '保存全局默认模型失败，全局默认未更改（若宿主已回滚）。'
    const tail = '可再次点「设为全局默认」重试；或点「取消」后重新发送 /model_global 重选。'
    if (!detail) return `${head}\n${tail}`
    return `${head}\n详情：${detail}\n${tail}`
  },
  GLOBAL_FAILED_NOT_CONFIRMED:
    '宿主未确认全局默认模型已保存；请稍后在 Web 设置中核对后再试。\n可再次点「设为全局默认」重试；或点「取消」后重新发送 /model_global 重选。',
  GLOBAL_SET(afterText: string, beforeText: string): string {
    return [
      `已将部署全局默认模型设为：${afterText}`,
      `原默认：${beforeText}（可用 /model_global 改回）`,
      '',
      '影响范围：',
      '· 已有 model/selection 或有 request/header（含 lastUsed）的会话不受影响。',
      '· 尚未记录模型选择或任何请求的全新空白会话下一次请求起跟随新默认（其后新建的会话同理）。',
      '· 本次操作未更改任何已有会话当前的模型选择。',
    ].join('\n')
  },
  ASK_HEADER: '❓ 会话提问，等待回答',
  ASK_HINT: '请点下方按钮选择选项、按「✏️ 自定义回答」，或直接输入回答；/cancel 可在 TG 中关闭回答。',
  ASK_OPEN: '(开放问题——直接输入回答即可)',
  ASK_CUSTOM_BUTTON: '✏️ 自定义回答',
  ASK_DONE_BUTTON: '✅ 完成',
  ASK_CUSTOM_PROMPT(n: number): string {
    return `✏️ 请在下一条消息中写下你对${n > 1 ? `第 ${n} 问` : '问题'}的回答。`
  },
  ASK_ANSWERED: '回答已发送',
  ASK_CLOSED: '问题已关闭',
  ASK_ALREADY: '该问题已被回答',
  ASK_NONE_SELECTED: '尚未选择——请勾选选项后再按「✅ 完成」',
  ASK_MULTI_TIP: '可选择多项——请勾选选项并按「✅ 完成」。',
  APPROVAL_HEADER: '请求权限',
  APPROVAL_ALLOW_BUTTON: '✅ 允许',
  APPROVAL_DENY_BUTTON: '⛔ 拒绝',
  APPROVAL_TIP: '请用下方按钮；也可用文本回复：[A] — 允许一次，[B] — 拒绝。/cancel 可在 TG 中关闭。',
  APPROVAL_ALLOWED(tool: string): string {
    return `已允许运行一次：${tool}`
  },
  APPROVAL_REJECTED: '工具运行已被拒绝',
  APPROVAL_CLOSED: '该权限请求已关闭',
  ASK_REMINDER(n: number): string {
    return `⏳ 问题${n > 1 ? ` (还有 ${n} 个)` : ''}仍在等待回答——请点选项、「✏️ 自定义回答」或直接输入文本；/cancel 可在 TG 中关闭。`
  },
  RETRY_NONE: '没有可重试的内容：本聊天还没有发送过请求。',
  RETRY_SENT: '🔁 正在重试上一个请求…',
  RETRY_BUTTON: '🔁 重试',
  CONTINUE_BUTTON: '▶ 继续',
  CONTINUE_TEXT: '请从上次中断的地方继续。',
  NTF_LAST_BUTTON: '📜 上次回答',
  NTF_HIST_BUTTON: '📖 历史',
  /** History-page toggle: label states what is shown *now*. */
  HISTORY_TOOLS_ON: '🛠 工具调用：开',
  HISTORY_TOOLS_OFF: '🛠 工具调用：关',
  HISTORY_EARLIER: '⬅ 更早',
  HISTORY_USAGE: '用法：/history [seq] — 历史页；/history tools on|off — 是否显示工具调用 (对此聊天生效)',
  HISTORY_TOOLS_STATE(on: boolean): string {
    return on
      ? '/history 中的工具调用以折叠块「🛠 名称」显示。\n隐藏：/history tools off'
      : '/history 中的工具调用已隐藏 (问题、回答与推理过程仍保留)。\n显示：/history tools on'
  },
  HISTORY_TOOLS_SET(on: boolean): string {
    return on
      ? '完成：工具调用重新在 /history 中显示。'
      : '完成：工具调用已从 /history 中隐藏。'
  },
  FIND_USAGE: '用法：/find <文本> — 按标题或文件夹搜索会话',
  FIND_NONE(q: string): string {
    return `没有找到与「${q}」匹配的会话。`
  },
  FIND_HEADER(q: string, n: number): string {
    return `🔎 找到 ${n} 个与「${q}」匹配的会话。点击即可绑定：`
  },
  // ── 私聊话题模式（阶段 3，Bot API 10.5）──
  TOPICS_OVERVIEW_TITLE: '📌 DSH 会话板',
  TOPICS_OVERVIEW_HINT:
    '这是总览话题：请点上方「打开话题」进入会话话题，或点「➕ 新话题」为某个会话新建话题。',
  TOPICS_OVERVIEW_REFUSED:
    '总览话题里不能绑定会话——请进入某个会话话题再发送 /sessions，或点总览板的「➕ 新话题」。',
  TOPICS_BOARD_HINT: '状态板在「📌 DSH 总览」话题里。',
  TOPICS_SESSION_HAS_TOPIC: '该会话已有话题——请到那个话题继续（点下方按钮打开）。',
  TOPICS_NO_NEW_SESSIONS: '没有可新建话题的会话（都已有话题，或宿主暂无会话）。',
  TOPICS_TOPIC_CREATED(title: string): string {
    return `已为「${title}」新建话题。`
  },
  TOPICS_NEW_TOPIC_BUTTON: '➕ 新话题',
  TOPICS_OPEN_TOPIC_BUTTON: '打开话题',
  TOPICS_PICK_PROMPT: '选择会话以新建话题：',
  FILE_UNSUPPORTED: '该文件不是文本文件，无法读取。文本类内容 (txt/md/json/代码) 可作为文档发送；其余请通过 Web。',
  FILE_TOO_LARGE(limitKb: number): string {
    return `文件过大，无法在聊天中读取 (上限 ${limitKb} KB)。请发送更小的文件，或在 Web 中附加。`
  },
  FILE_FAILED(detail?: string): string {
    const tip = '读取文件失败。'
    if (!detail) return tip
    return `${tip}\n详情：${detail}`
  },
  FILE_HEADER(name: string): string {
    return `📄 文件：${name}`
  },
  unknown(command: string): string {
    return `未知命令 ${command}。发送 /help 查看命令列表。`
  },
} as const

export type ParsedCommand =
  | { type: 'start'; text: string }
  | { type: 'help'; text: string }
  | { type: 'sessions'; text: string }
  | { type: 'last'; text: string }
  | { type: 'model'; text: string }
  | { type: 'model_global'; text: string }
  | { type: 'status'; text: string }
  | { type: 'compact'; text: string }
  | { type: 'rich'; text: string; arg?: string }
  | { type: 'reasoning'; text: string; arg?: string }
  | { type: 'unbind'; text: string }
  | { type: 'stop'; text: string }
  | { type: 'mission'; text: string }
  | { type: 'new'; text: string }
  | { type: 'cancel'; text: string }
  | { type: 'archive'; text: string }
  | { type: 'notify'; text: string; arg?: string }
  | { type: 'newproject'; text: string; arg?: string }
  | { type: 'projects'; text: string }
  | { type: 'archived'; text: string }
  | { type: 'history'; text: string; arg?: string }
  | { type: 'retry'; text: string }
  | { type: 'find'; text: string; arg?: string }
  | { type: 'board'; text: string }
  | { type: 'unknown'; command: string; text: string }
  | { type: 'plain'; text: string }

export function parseCommand(text: string): ParsedCommand {
  if (!text.startsWith('/')) return { type: 'plain', text }
  const raw = text.split(/\s+/)[0] ?? text
  const command = raw.includes('@') ? raw.slice(0, raw.indexOf('@')) : raw
  switch (command) {
    case '/start':
      return { type: 'start', text }
    case '/help':
      return { type: 'help', text }
    case '/sessions':
    case '/list':
      return { type: 'sessions', text }
    case '/last':
    case '/context':
      return { type: 'last', text }
    case '/model':
      return { type: 'model', text }
    case '/model_global':
      return { type: 'model_global', text }
    case '/status':
      return { type: 'status', text }
    case '/compact':
      return { type: 'compact', text }
    case '/rich':
    case '/render':
    case '/setting': {
      const arg = text.split(/\s+/)[1]?.toLowerCase()
      return { type: 'rich', text, arg }
    }
    case '/reasoning':
    case '/thoughts':
    case '/think': {
      const arg = text.split(/\s+/)[1]?.toLowerCase()
      return { type: 'reasoning', text, arg }
    }
    case '/unbind':
    case '/disconnect':
      return { type: 'unbind', text }
    case '/stop':
    case '/halt':
      return { type: 'stop', text }
    case '/mission':
    case '/todos':
      return { type: 'mission', text }
    case '/new':
    case '/create':
      return { type: 'new', text }
    case '/cancel':
      return { type: 'cancel', text }
    case '/archive':
    case '/arch':
      return { type: 'archive', text }
    case '/notify':
    case '/notifications':
      return { type: 'notify', text, arg: text.split(/\s+/)[1]?.toLowerCase() }
    case '/newproject':
    case '/project':
      return { type: 'newproject', text, arg: text.split(/\s+/).slice(1).join(' ') }
    case '/projects':
    case '/workspaces':
      return { type: 'projects', text }
    case '/archived':
    case '/archive-list':
      return { type: 'archived', text }
    case '/history':
    case '/log':
      // Keep the whole tail: `/history tools off` needs the second word, and
      // `/history <seq>` still parses as a plain number downstream.
      return { type: 'history', text, arg: text.split(/\s+/).slice(1).join(' ') }
    case '/retry':
    case '/again':
      return { type: 'retry', text }
    case '/find':
    case '/search':
      return { type: 'find', text, arg: text.split(/\s+/).slice(1).join(' ') }
    case '/board':
    case '/topics':
      return { type: 'board', text }
    default:
      return { type: 'unknown', command, text }
  }
}

/** @deprecated Prefer short index callbacks (ws:/sid:); kept for old messages. */
export const BIND_CB_PREFIX = 'bind:'

/** Inline button: fetch last Q/A for the bound session. */
export const LAST_CB = 'last'

/** Inline button: answer one ask_user_question (`q:<question>:<option|d|c>`). */
export const ASK_CB = 'q:'

/** Inline button: resolve an approval request (`ap:1` allow once, `ap:0` reject). */
export const APPROVAL_CB = 'ap:'

/** Inline button: retry the last prompt of a session (`nt:retry:<sessionId>`). */
export const RETRY_CB = 'nt:retry:'

/** Inline button: continue a max-tokens-stopped turn (`nt:continue:<sessionId>`). */
export const CONTINUE_CB = 'nt:continue:'

/** Inline button: history of a session from a notification (`nt:hist:<sessionId>`). */
export const NTF_HIST_CB = 'nt:hist:'

/**
 * Inline button: opaque action token issued by the bridge (`nt:act:<nonce>`).
 * H4: notification action buttons carry a nonce resolved through the bridge's
 * in-memory table (owner chat + session + kind) instead of a raw sessionId, so
 * a button leaked to another chat cannot act on a session it does not own.
 */
export const NOTICE_ACT_CB = 'nt:act:'

/**
 * 私聊话题工作台按钮前缀（阶段 3）：`tb:new:<token>`（总览板「➕ 新话题」）、
 * `tb:pick:<token>:<idx>`（会话选择器）。token 为 8 位 hex 快照（M6 风格），
 * 过期失效；H4：只接受总览话题内的点击。
 */
export const TOPICS_CB = 'tb:'
export const TB_NEW_CB = 'tb:new:'
export const TB_PICK_CB = 'tb:pick:'
