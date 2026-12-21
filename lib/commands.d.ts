export declare const MSG: {
    readonly DENIED: "无访问权限。";
    readonly WELCOME: string;
    readonly HELP: string;
    readonly NEED_BIND: "尚未绑定会话。请发送 /sessions 并选择一个。";
    readonly NO_SESSIONS: "没有可绑定的会话 (归档与空会话已隐藏)。请在 Web (dsh web) 中打开或继续对话，然后重新发送 /sessions。";
    readonly NO_SESSIONS_IN_WS: (title: string) => string;
    /** @deprecated use NO_SESSIONS */
    readonly NO_LIVE: "没有可绑定的会话。请在 Web (dsh web) 中打开或继续对话，然后重新发送 /sessions。";
    readonly PICKER_STALE: "列表已过期——请重新发送 /sessions。";
    readonly RESUME_FAILED: "绑定会话失败 (resume 出错)。请确认它在 Web 中存在，或在电脑上打开它后重试。";
    readonly BOUND: (label: string) => string;
    readonly UNBOUND: "绑定已解除。电脑上的会话继续运行。";
    readonly STATUS_NONE: "当前没有已绑定的会话。请发送 /sessions 并选择。";
    readonly STATUS_BOUND: (label: string) => string;
    readonly STATUS_BOUND_COLD: (label: string) => string;
    readonly COMPACT_USAGE: "用法：/compact (不带参数——压缩已绑定会话的历史，缩减上下文)";
    readonly COMPACT_UNAVAILABLE: "无法压缩：/compact 命令未注册 (需要 command-compact / compaction-basic 插件并重启 dsh web)。";
    readonly COMPACT_STARTED: "历史压缩已开始…\n它会占用一轮模型调用，新消息将排队等待；结果将发送到这里。";
    readonly COMPACT_BUSY: "会话正在工作中 (或正在压缩)——无法压缩。请等待本轮结束 (或发送 /stop) 后重试。";
    readonly COMPACT_INFLIGHT: "该会话已在压缩中——请稍候，结果将发送到这里。";
    readonly COMPACT_NOTHING: "压缩完成：没有可压缩的内容 (历史太短，或没有可安全折叠的部分)。";
    readonly COMPACT_DONE: (n: number, tokens: number) => string;
    readonly COMPACT_CANCELLED: "压缩已取消 (会话未改变)。";
    readonly COMPACT_CHANGED: "压缩失败：过程中历史发生了变化 (会话未受影响)。请重试。";
    readonly COMPACT_SUMMARY_FAILED: "压缩失败：未能生成有效的摘要 (会话未受影响)。请重试。";
    readonly COMPACT_COMMIT_FAILED: "压缩未完全完成：部分历史可能已变化。请检查会话状态后重试。";
    readonly COMPACT_PERSIST_FAILED: "压缩已完成，但保存失败。请检查存储与权限后重试。";
    readonly COMPACT_FAILED: (detail?: string) => string;
    readonly ARCHIVE_USAGE: "用法：/archive — 将当前会话移入归档 (它会从菜单和 Web 中消失，工作停止)";
    readonly ARCHIVE_NONE: "当前没有已绑定的会话——没有可归档的内容。";
    readonly ARCHIVE_DONE: (label: string) => string;
    readonly ARCHIVE_FAILED: (detail?: string) => string;
    readonly NOTIFY_USAGE: "用法：/notify on — 所有事件，/notify errors — 仅错误，/notify off — 关闭";
    readonly NOTIFY_STATE: (mode: "all" | "errors" | "off") => string;
    readonly NOTIFY_SET: (mode: "all" | "errors" | "off") => string;
    readonly NEWPROJECT_USAGE: "用法：/newproject <文件夹路径> [ | 名称]\n示例：/newproject /path/to/projects/my-game | My Game";
    readonly NEWPROJECT_PROMPT: "请发送项目文件夹路径。可附带名称：/path/to/projects/my-game | My Game";
    readonly NEWPROJECT_CREATED: (title: string, path: string) => string;
    readonly NEWPROJECT_FAILED: (detail?: string) => string;
    /** M3：路径预检失败（detail 为拒绝原因），并附用法。 */
    readonly NEWPROJECT_INVALID: (detail: string) => string;
    readonly NEWPROJECT_CANCELLED: "添加项目已取消。";
    readonly NO_PROJECTS: "注册表中还没有任何工作区。请创建第一个：/newproject <文件夹路径>";
    readonly NO_SESSIONS_IN_WS_EMPTY: (title: string) => string;
    readonly GONE: "已绑定的会话不再可用。请重新发送 /sessions。";
    readonly MEDIA_UNSUPPORTED: "暂不支持此消息类型 (支持文本与 png/jpeg/webp/gif 图片；语音、视频与文件请通过 Web)。";
    readonly IMAGE_MODEL_UNSUPPORTED: "当前模型不支持图片。请切换到多模态模型 (在 Web 中或通过 /model) 后重试。";
    readonly IMAGE_FAILED: (detail?: string) => string;
    readonly LAST_FAILED: "无法读取上次对话。请检查绑定状态以及 dsh web / apiProxy 是否可用。";
    readonly MODEL_UNAVAILABLE: (detail?: string) => string;
    readonly MODEL_UNROUTABLE: (current: string) => string;
    readonly MODEL_EMPTY: (current: string) => string;
    readonly MODEL_SET: (selected: string) => string;
    readonly RICH_USAGE: "用法：/rich on (Rich 渲染，需要较新的客户端) | /rich off (HTML 渲染，默认) | /rich (查看当前状态)";
    readonly RICH_STATE: (mode: "rich" | "html") => string;
    readonly RICH_SET: (mode: "rich" | "html") => string;
    /** Spoiler title above the model's reasoning. */
    readonly REASONING_TITLE: "🧠 推理过程";
    readonly REASONING_USAGE: "用法：/reasoning on — 以折叠块推送推理过程 | /reasoning off — 不推送 | /reasoning (查看当前状态)";
    readonly REASONING_STATE: (on: boolean) => string;
    readonly REASONING_SET: (on: boolean) => string;
    readonly MODEL_FAILED: (detail?: string) => string;
    readonly MODEL_SESSION_ONLY_UNSUPPORTED: "当前 DSH 版本不支持仅会话模型切换，请升级到 0.3。\n未做任何修改。";
    readonly MODEL_CURRENT_UNAVAILABLE_HINT: "注意：当前模型不在可用目录中（provider 可能已移除或凭据未配置）；仍可选择下列模型。";
    readonly MODEL_PARTIAL_FAILURES: (n: number) => string;
    readonly MODEL_UNCHANGED: (selected: string) => string;
    readonly MODEL_FAILED_NOT_FOUND: "会话不存在或已被删除，无法切换模型。请重新发送 /sessions 选择可用会话。";
    readonly MODEL_FAILED_IN_USE: "该会话正被其他 DSH 实例占用，暂时无法切换模型。请退出占用该实例后重试。";
    readonly MODEL_FAILED_SUBAGENT: "该会话当前不可切换模型（可能由子代理托管）。请稍后重试或在 Web 中更换模型。";
    readonly MODEL_FAILED_UNAVAILABLE: (detail?: string) => string;
    readonly MODEL_FAILED_APPEND: (detail?: string) => string;
    readonly MODEL_SELECT_UNAVAILABLE: (detail?: string) => string;
    readonly GLOBAL_USAGE: "用法：/model_global（不带参数——按提示选择并确认新的部署全局默认模型）";
    readonly GLOBAL_DISABLED_OPEN_MODE: "当前机器人处于开放模式（allowAllUsers=true），为避免任何用户修改部署全局默认模型，/model_global 已停用。请在配置中关闭 allowAllUsers 并仅保留白名单成员后重试。未做任何修改。";
    readonly GLOBAL_MODEL_NOT_SUPPORTED: (missing?: string) => string;
    readonly GLOBAL_NO_PERSIST: "当前部署无法持久化修改全局默认模型（未加载 configEditor）。未做任何修改。";
    readonly GLOBAL_PICKER_STALE: "选择列表已过期——请重新发送 /model_global。";
    readonly GLOBAL_ALREADY: (current: string) => string;
    /** 精确影响范围（D19）：确认页与成功页共用。 */
    readonly GLOBAL_SCOPE: "影响范围：\n· 已有 model/selection 或有 request/header（含 lastUsed）的会话不受影响。\n· 尚未记录模型选择或任何请求的全新空白会话下一次请求起跟随新默认（其后新建的会话同理）。\n· 本次操作未更改任何已有会话当前的模型选择。";
    readonly GLOBAL_CONFIRM: (currentText: string, targetText: string, effortLine: string | undefined, readAtText: string) => string;
    readonly GLOBAL_CANCELLED: "已取消，全局默认模型未更改。";
    readonly GLOBAL_TIMEOUT: "未在预期时间内确认（保存可能仍在进行），请稍后用 /model_global 查看当前全局默认。";
    readonly GLOBAL_DRIFT: (actual: string) => string;
    readonly GLOBAL_FAILED_VALIDATION: (detail?: string) => string;
    readonly GLOBAL_FAILED_SAVE: (detail?: string) => string;
    readonly GLOBAL_FAILED_NOT_CONFIRMED: "宿主未确认全局默认模型已保存；请稍后在 Web 设置中核对后再试。\n可再次点「设为全局默认」重试；或点「取消」后重新发送 /model_global 重选。";
    readonly GLOBAL_SET: (afterText: string, beforeText: string) => string;
    readonly ASK_HEADER: "❓ 会话提问，等待回答";
    readonly ASK_HINT: "请点下方按钮选择选项、按「✏️ 自定义回答」，或直接输入回答；/cancel 可在 TG 中关闭回答。";
    readonly ASK_OPEN: "(开放问题——直接输入回答即可)";
    readonly ASK_CUSTOM_BUTTON: "✏️ 自定义回答";
    readonly ASK_DONE_BUTTON: "✅ 完成";
    readonly ASK_CUSTOM_PROMPT: (n: number) => string;
    readonly ASK_ANSWERED: "回答已发送";
    readonly ASK_CLOSED: "问题已关闭";
    readonly ASK_ALREADY: "该问题已被回答";
    readonly ASK_NONE_SELECTED: "尚未选择——请勾选选项后再按「✅ 完成」";
    readonly ASK_MULTI_TIP: "可选择多项——请勾选选项并按「✅ 完成」。";
    readonly APPROVAL_HEADER: "请求权限";
    readonly APPROVAL_ALLOW_BUTTON: "✅ 允许";
    readonly APPROVAL_DENY_BUTTON: "⛔ 拒绝";
    readonly APPROVAL_TIP: "请用下方按钮；也可用文本回复：[A] — 允许一次，[B] — 拒绝。/cancel 可在 TG 中关闭。";
    readonly APPROVAL_ALLOWED: (tool: string) => string;
    readonly APPROVAL_REJECTED: "工具运行已被拒绝";
    readonly APPROVAL_CLOSED: "该权限请求已关闭";
    readonly ASK_REMINDER: (n: number) => string;
    readonly RETRY_NONE: "没有可重试的内容：本聊天还没有发送过请求。";
    readonly RETRY_SENT: "🔁 正在重试上一个请求…";
    readonly RETRY_BUTTON: "🔁 重试";
    readonly CONTINUE_BUTTON: "▶ 继续";
    readonly CONTINUE_TEXT: "请从上次中断的地方继续。";
    readonly NTF_LAST_BUTTON: "📜 上次回答";
    readonly NTF_HIST_BUTTON: "📖 历史";
    /** History-page toggle: label states what is shown *now*. */
    readonly HISTORY_TOOLS_ON: "🛠 工具调用：开";
    readonly HISTORY_TOOLS_OFF: "🛠 工具调用：关";
    readonly HISTORY_EARLIER: "⬅ 更早";
    readonly HISTORY_USAGE: "用法：/history [seq] — 历史页；/history tools on|off — 是否显示工具调用 (对此聊天生效)";
    readonly HISTORY_TOOLS_STATE: (on: boolean) => string;
    readonly HISTORY_TOOLS_SET: (on: boolean) => string;
    readonly FIND_USAGE: "用法：/find <文本> — 按标题或文件夹搜索会话";
    readonly FIND_NONE: (q: string) => string;
    readonly FIND_HEADER: (q: string, n: number) => string;
    readonly TOPICS_OVERVIEW_TITLE: "📌 DSH 会话板";
    readonly TOPICS_OVERVIEW_HINT: "这是总览话题：请点上方「打开话题」进入会话话题，或点「➕ 新话题」为某个会话新建话题。";
    readonly TOPICS_OVERVIEW_REFUSED: "总览话题里不能绑定会话——请进入某个会话话题再发送 /sessions，或点总览板的「➕ 新话题」。";
    readonly TOPICS_BOARD_HINT: "状态板在「📌 DSH 总览」话题里。";
    readonly TOPICS_SESSION_HAS_TOPIC: "该会话已有话题——请到那个话题继续（点下方按钮打开）。";
    readonly TOPICS_NO_NEW_SESSIONS: "没有可新建话题的会话（都已有话题，或宿主暂无会话）。";
    readonly TOPICS_TOPIC_CREATED: (title: string) => string;
    readonly TOPICS_NEW_TOPIC_BUTTON: "➕ 新话题";
    readonly TOPICS_OPEN_TOPIC_BUTTON: "打开话题";
    readonly TOPICS_PICK_PROMPT: "选择会话以新建话题：";
    readonly FILE_UNSUPPORTED: "该文件不是文本文件，无法读取。文本类内容 (txt/md/json/代码) 可作为文档发送；其余请通过 Web。";
    readonly FILE_TOO_LARGE: (limitKb: number) => string;
    readonly FILE_FAILED: (detail?: string) => string;
    readonly FILE_HEADER: (name: string) => string;
    readonly unknown: (command: string) => string;
};
export type ParsedCommand = {
    type: 'start';
    text: string;
} | {
    type: 'help';
    text: string;
} | {
    type: 'sessions';
    text: string;
} | {
    type: 'last';
    text: string;
} | {
    type: 'model';
    text: string;
} | {
    type: 'model_global';
    text: string;
} | {
    type: 'status';
    text: string;
} | {
    type: 'compact';
    text: string;
} | {
    type: 'rich';
    text: string;
    arg?: string;
} | {
    type: 'reasoning';
    text: string;
    arg?: string;
} | {
    type: 'unbind';
    text: string;
} | {
    type: 'stop';
    text: string;
} | {
    type: 'mission';
    text: string;
} | {
    type: 'new';
    text: string;
} | {
    type: 'cancel';
    text: string;
} | {
    type: 'archive';
    text: string;
} | {
    type: 'notify';
    text: string;
    arg?: string;
} | {
    type: 'newproject';
    text: string;
    arg?: string;
} | {
    type: 'projects';
    text: string;
} | {
    type: 'archived';
    text: string;
} | {
    type: 'history';
    text: string;
    arg?: string;
} | {
    type: 'retry';
    text: string;
} | {
    type: 'find';
    text: string;
    arg?: string;
} | {
    type: 'board';
    text: string;
} | {
    type: 'unknown';
    command: string;
    text: string;
} | {
    type: 'plain';
    text: string;
};
export declare function parseCommand(text: string): ParsedCommand;
/** @deprecated Prefer short index callbacks (ws:/sid:); kept for old messages. */
export declare const BIND_CB_PREFIX = "bind:";
/** Inline button: fetch last Q/A for the bound session. */
export declare const LAST_CB = "last";
/** Inline button: answer one ask_user_question (`q:<question>:<option|d|c>`). */
export declare const ASK_CB = "q:";
/** Inline button: resolve an approval request (`ap:1` allow once, `ap:0` reject). */
export declare const APPROVAL_CB = "ap:";
/** Inline button: retry the last prompt of a session (`nt:retry:<sessionId>`). */
export declare const RETRY_CB = "nt:retry:";
/** Inline button: continue a max-tokens-stopped turn (`nt:continue:<sessionId>`). */
export declare const CONTINUE_CB = "nt:continue:";
/** Inline button: history of a session from a notification (`nt:hist:<sessionId>`). */
export declare const NTF_HIST_CB = "nt:hist:";
/**
 * Inline button: opaque action token issued by the bridge (`nt:act:<nonce>`).
 * H4: notification action buttons carry a nonce resolved through the bridge's
 * in-memory table (owner chat + session + kind) instead of a raw sessionId, so
 * a button leaked to another chat cannot act on a session it does not own.
 */
export declare const NOTICE_ACT_CB = "nt:act:";
/**
 * 私聊话题工作台按钮前缀（阶段 3）：`tb:new:<token>`（总览板「➕ 新话题」）、
 * `tb:pick:<token>:<idx>`（会话选择器）。token 为 8 位 hex 快照（M6 风格），
 * 过期失效；H4：只接受总览话题内的点击。
 */
export declare const TOPICS_CB = "tb:";
export declare const TB_NEW_CB = "tb:new:";
export declare const TB_PICK_CB = "tb:pick:";
