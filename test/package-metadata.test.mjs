import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
const bundlePatch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
const localeEn = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'))
const localeZh = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'))
const localeZhCn = JSON.parse(await readFile(new URL('../locale/zh-CN.json', import.meta.url), 'utf8'))

test('package metadata publishes the installable unscoped bundle with cross-file consistency', () => {
  assert.equal(pkg.name, 'dsh-mcp-lazy')
  assert.equal(lock.name, 'dsh-mcp-lazy')
  assert.equal(lock.packages[''].name, 'dsh-mcp-lazy')
  assert.equal(lock.version, pkg.version)
  assert.equal(lock.packages[''].version, pkg.version)
  assert.equal(pkg.repository.url, 'git+https://github.com/liuwenjie74/dsh-mcp-lazy.git')
  assert.equal(pkg.homepage, 'https://github.com/liuwenjie74/dsh-mcp-lazy#readme')
  assert.equal(pkg.bugs.url, 'https://github.com/liuwenjie74/dsh-mcp-lazy/issues')
  assert.equal(pkg.publishConfig, undefined)
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE')
  assert.equal(lock.packages[''].license, 'SEE LICENSE IN LICENSE')
  assert.deepEqual(pkg.engines, {
    node: '^24.22.3 || >=26.13.1',
    dsh: '>=0.3.0-rc.1 <0.5.0-0'
  })
  assert.deepEqual(pkg.peerDependencies, {
    '@deepseek-ai/dsh-subprocess': '>=0.3.0-rc.1 <0.5.0-0',
    '@deepseek-ai/dsh-tools': '>=0.3.0-rc.1 <0.5.0-0'
  })
  assert.deepEqual(lock.packages[''].engines, pkg.engines)
  assert.deepEqual(lock.packages[''].peerDependencies, pkg.peerDependencies)
  assert.ok(pkg.scripts['pack:tgz']?.includes('npm pack --pack-destination dist'))
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.ok(pkg.files.includes('locale'))
  for (const requiredFile of ['LICENSE', 'LICENSE-UPSTREAM-MIT', 'NOTICE', 'cordis.patch.yml']) {
    assert.ok(pkg.files.includes(requiredFile), `missing published file entry: ${requiredFile}`)
  }
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh?.bundle?.title, undefined)
  assert.equal(pkg.dsh?.bundle?.description, undefined)
  for (const locale of [localeEn, localeZh, localeZhCn]) {
    assert.ok(typeof locale?.meta?.title === 'string' && locale.meta.title.length > 0)
    assert.ok(typeof locale?.meta?.description === 'string' && locale.meta.description.length > 0)
  }
  assert.deepEqual(localeZh, localeZhCn)
  assert.deepEqual(require(require.resolve('dsh-mcp-lazy/locale/en.json')), localeEn)
  assert.deepEqual(require(require.resolve('dsh-mcp-lazy/locale/zh.json')), localeZh)
  assert.deepEqual(require(require.resolve('dsh-mcp-lazy/locale/zh-CN.json')), localeZhCn)
  assert.match(bundlePatch, /name: 'dsh-mcp-lazy'/)
  assert.match(readme, new RegExp(`当前版本：\`${pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\``))
})

test('package discovery metadata exposes the MCP token-saving use case', () => {
  assert.match(pkg.description, /MCP lazy-loading/i)
  assert.match(pkg.description, /context bloat/i)
  assert.match(pkg.description, /save tokens/i)
  assert.match(pkg.description, /progressive disclosure/i)
  for (const keyword of [
    'token-saving',
    'token-savings',
    'context-optimization',
    'tool-schema',
    'tool-router',
    'mcp-router',
    'on-demand-tools',
    'progressive-disclosure',
  ]) {
    assert.ok(pkg.keywords.includes(keyword), `missing npm discovery keyword: ${keyword}`)
  }
})
