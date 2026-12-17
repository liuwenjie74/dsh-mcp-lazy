import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const requireFromPlugin = createRequire(new URL('../lib/index.js', import.meta.url))
const packageRoot = fileURLToPath(new URL('..', import.meta.url))

function resolveCheckRoot() {
  const parent = dirname(packageRoot)
  if (basename(parent) === 'node_modules') {
    // 无作用域包：profile/node_modules/dsh-mcp-lazy
    return dirname(parent)
  }
  if (basename(parent).startsWith('@') && basename(dirname(parent)) === 'node_modules') {
    // 作用域包：profile/node_modules/@scope/dsh-mcp-lazy
    return dirname(dirname(parent))
  }
  // 开发态：仅检查当前包自身目录内没有私有 DSH 运行时副本
  return packageRoot
}

const checkRoot = resolveCheckRoot()

test('the profile does not shadow host-owned DSH runtime packages', () => {
  const shadowed = []

  for (const packageName of [
    '@deepseek-ai/dsh-subprocess',
    '@deepseek-ai/dsh-tools'
  ]) {
    try {
      const resolved = requireFromPlugin.resolve(`${packageName}/package.json`)
      const fromRoot = relative(checkRoot, resolved)
      if (fromRoot !== '' && !fromRoot.startsWith('..') && !isAbsolute(fromRoot)) {
        shadowed.push(resolved)
      }
    } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND') throw error
    }
  }

  assert.deepEqual(
    shadowed,
    [],
    `profile-local DSH runtimes can conflict with the host scheduler:\n${shadowed.join('\n')}`
  )
})
