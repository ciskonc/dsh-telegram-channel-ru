import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))

test('package.json 与 package-lock.json 版本号一致', () => {
  assert.equal(pkg.version, lock.version)
  assert.equal(pkg.version, lock.packages[''].version)
})

test('peer 依赖范围兼容 DSH 0.2 与 0.3 宿主（0.15.0 发版决策）', () => {
  // DSH 0.3 兼容：dsh-agent / dsh-llm / dsh-session 的 peer 范围放宽为
  // 「0.2 线 || 0.3.0-rc.1 起」。semver 语义：^0.2.1-alpha.2 匹配 0.2.x
  // （含预发布）；^0.3.0-rc.1 匹配 0.3.0-rc.1 及 0.3.x 预发布；并集覆盖
  // 两版宿主，0.4.0 不在范围内。仓库未安装 semver 包（require.resolve
  // 不可解析），故做范围字符串的静态断言；0.3 运行时的实际加载冒烟待
  // 部署到 0.3 宿主时执行（见 CHANGELOG「0.15.0 发布说明」）。
  const expected = '^0.2.1-alpha.2 || ^0.3.0-rc.1'
  for (const dep of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session']) {
    assert.equal(pkg.peerDependencies[dep], expected)
  }
  // cordis / schemastery 的范围对 0.2 与 0.3 均满足，保持不动
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '^4.0.5-alpha.1')
  assert.equal(pkg.peerDependencies['@deepseek-ai/schemastery'], '^3.18.5-alpha.1')
  // devDependencies 保持 0.2 精确版本（测试 / 类型检查环境基于 0.2）
  for (const dep of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session']) {
    assert.equal(pkg.devDependencies[dep], '0.2.1-alpha.2')
  }
  // lock 的 peerDependencies 镜像必须与 package.json 一致
  assert.deepEqual(lock.packages[''].peerDependencies, pkg.peerDependencies)
})
