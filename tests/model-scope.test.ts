import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// model-scope.test.ts —— 静态零副作用门禁（方案 v3 §4.10-4 + 审查护栏 N6）。
//
// 扫描**源码与构建产物文本**（含注释，v3 要求严格到注释），断言：
// - models.ts / pickers.ts（及 lib 产物）不出现全局默认/配置编辑/旧选择 RPC 符号，
//   也不出现 /model_global 的 g* 前缀（/model 自己的 mdl:/eff:/mb 允许）；
// - N6：models.ts / pickers.ts 不 import global-default / global-model（防经第三模块间接引用全局写入）；
// - global-model.ts / global-default.ts（及 lib 产物）不出现会话写原语/旧 RPC/会话控制器符号；
// - update-router 含 model_global case 与 g* 分发，且旧 mdl:/eff:/mb 分支仍在；
// - 全 src+lib 无 legacy-model、无 .sessions.selectModel、无作为方法调用的 .selectModel(。

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8')

function assertNoMatch(text: string, file: string, pattern: RegExp | string, label: string): void {
  const found = typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text)
  assert.ok(!found, `${file} 不应出现 ${label}（${typeof pattern === 'string' ? pattern : pattern.source}）`)
}

const SESSION_FILE_PAIRS = [
  ['src/models.ts', 'lib/models.js'],
  ['src/pickers.ts', 'lib/pickers.js'],
] as const
const GLOBAL_FILE_PAIRS = [
  ['src/global-model.ts', 'lib/global-model.js'],
  ['src/global-default.ts', 'lib/global-default.js'],
] as const

// ── A. models/pickers 零全局符号 + 零 g* 前缀 ────────────────────────────────

test('models/pickers (src+lib) contain no global-default symbols', () => {
  for (const [src, lib] of SESSION_FILE_PAIRS) {
    for (const file of [src, lib]) {
      const text = read(file)
      assertNoMatch(text, file, /\bagentDefaultModel\b/, 'agentDefaultModel')
      assertNoMatch(text, file, /\bsaveSelection\b/, 'saveSelection')
      assertNoMatch(text, file, /\bconfigEditor\b/, 'configEditor')
      assertNoMatch(text, file, /\blegacyHostSelection\b/, 'legacyHostSelection')
      assertNoMatch(text, file, /\bLEGACY_HOST\b/, 'LEGACY_HOST')
      assertNoMatch(text, file, /\.selectModel\b/, '.selectModel')
      // /model_global 前缀不得出现在 /model 路径（匹配单/双/模板引号；前缀首字符差异避免 eff:/mdl: 子串误报）。
      assertNoMatch(text, file, /['"`]gmd:/, 'gmd: literal')
      assertNoMatch(text, file, /['"`]geff:/, 'geff: literal')
      assertNoMatch(text, file, /['"`]gok:/, 'gok: literal')
      assertNoMatch(text, file, /['"`]gx:/, 'gx: literal')
      assertNoMatch(text, file, /\bgmb\b/, 'gmb token')
    }
  }
})

test('N6: models/pickers do not import global-default or global-model', () => {
  const importRe = /from\s+['"]\.[^'"]*global-(?:default|model)/
  for (const [src, lib] of SESSION_FILE_PAIRS) {
    for (const file of [src, lib]) {
      const text = read(file)
      assert.ok(!importRe.test(text), `${file} 不得 import global-default/global-model（N6）`)
      assertNoMatch(text, file, './global-default.js', 'global-default.js path')
      assertNoMatch(text, file, './global-model.js', 'global-model.js path')
    }
  }
})

// ── B. global-* 无会话写原语 / 旧 RPC / 会话控制器 ───────────────────────────

test('global-model/global-default (src+lib) contain no session-write or legacy symbols', () => {
  for (const [src, lib] of GLOBAL_FILE_PAIRS) {
    for (const file of [src, lib]) {
      const text = read(file)
      assertNoMatch(text, file, /\bresolveAgent\b/, 'resolveAgent')
      assertNoMatch(text, file, /\bselectSessionModel\b/, 'selectSessionModel')
      assertNoMatch(text, file, /\bapiProxy\b/, 'apiProxy')
      assertNoMatch(text, file, /\bsessionController\b/, 'sessionController')
      assertNoMatch(text, file, /agent\.model\./, 'agent.model.*')
      assertNoMatch(text, file, /\b\.select\(/, '.select(')
      assertNoMatch(text, file, /\bsession\.append\b/, 'session.append')
      // /model 自己的前缀不得出现在 /model_global 路径（匹配单/双/模板引号；前缀首字符差异避免 geff:/gmd: 误报）。
      assertNoMatch(text, file, /['"`]mdl:/, 'mdl: literal')
      assertNoMatch(text, file, /['"`]eff:/, 'eff: literal')
    }
  }
})

// ── C. update-router：model_global + g* 分发存在，旧 mdl/eff/mb 仍在 ──────────

test('update-router wires model_global and g* callbacks, keeps legacy mdl/eff/mb', () => {
  for (const file of ['src/update-router.ts', 'lib/update-router.js']) {
    const text = read(file)
    assert.ok(text.includes('model_global'), `${file} 应含 model_global case`)
    assert.ok(
      text.includes('handleCallback') && (text.includes('GLOBAL_MODEL_CB') || text.includes('gmd')),
      `${file} 应含 g* 回调分发`,
    )
    // 旧 /model 前缀仍在（mdl:/eff:/mb）。
    assert.ok(text.includes('MODEL_CB') || text.includes('mdl:'), `${file} 旧 MODEL_CB 仍在`)
    assert.ok(text.includes('EFFORT_CB') || text.includes('eff:'), `${file} 旧 EFFORT_CB 仍在`)
  }
})

// ── D. 全 src+lib：无 legacy-model / .sessions.selectModel / .selectModel( ───

test('no legacy-model module and no .selectModel( method call anywhere in src+lib', () => {
  const dirs = [['src', join(root, 'src'), '.ts'], ['lib', join(root, 'lib'), '.js']] as const
  for (const [label, dir, ext] of dirs) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(ext)) continue
      const text = read(join(label, name))
      assertNoMatch(text, `${label}/${name}`, /legacy-model/, 'legacy-model reference')
      assertNoMatch(text, `${label}/${name}`, /\.sessions\.selectModel\b/, '.sessions.selectModel')
      assertNoMatch(text, `${label}/${name}`, /\.selectModel\(/, '.selectModel( method call')
      // selectModel 作为独立绑定/属性名不得出现（selectSessionModel 是不同词，不匹配 \bselectModel\b）。
      assertNoMatch(text, `${label}/${name}`, /\bselectModel\b/, 'standalone selectModel binding')
    }
  }
})
