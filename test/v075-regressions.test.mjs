// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { redactError, redactText } from '../lib/redact.js'
import { closeWithTimeout, createServerRuntime } from '../lib/server-runtime.js'
import { assertSupportedJsonSchema } from './fixtures/dsh-peer-stubs.mjs'

const execute = promisify(execFile)
const registerLoader = fileURLToPath(new URL('./fixtures/dsh-peer-register.mjs', import.meta.url))
const indexUrl = pathToFileURL(fileURLToPath(new URL('../lib/index.js', import.meta.url))).href

async function runWithPeerStubs(scriptBody) {
  const { stdout } = await execute(process.execPath, [
    '--import', pathToFileURL(registerLoader).href,
    '--input-type=module',
    '-e', scriptBody
  ], { timeout: 30000 })
  return stdout
}

test('v0.7.5-M08: closeWithTimeout force-kills hung stdio process and dispose awaits pending background closes', async () => {
  let killed = false
  let timedOut = false
  await closeWithTimeout(
    {
      transport: {
        _process: {
          killed: false,
          exitCode: null,
          kill() { killed = true }
        }
      },
      close: () => new Promise(() => {})
    },
    {
      timeoutMs: 30,
      onTimeout: () => { timedOut = true }
    }
  )
  assert.equal(timedOut, true)
  assert.equal(killed, true)

  // R-01: close() 先同步清空 _transport 后仍应通过前置快照强杀僵死子进程
  let clearedTransportKilled = false
  let clearedTransportTimedOut = false
  const clientClearingTransport = {
    _transport: {
      _process: {
        killed: false,
        exitCode: null,
        kill() { clearedTransportKilled = true }
      }
    },
    close() {
      this._transport = undefined
      return new Promise(() => {})
    }
  }
  await closeWithTimeout(clientClearingTransport, {
    timeoutMs: 30,
    onTimeout: () => { clearedTransportTimedOut = true }
  })
  assert.equal(clearedTransportTimedOut, true)
  assert.equal(clearedTransportKilled, true)

  // 已退出或已 killed 的进程不应再次触发 kill
  let exitedKilled = false
  await closeWithTimeout(
    {
      transport: {
        _process: {
          killed: false,
          exitCode: 0,
          kill() { exitedKilled = true }
        }
      },
      close: () => new Promise(() => {})
    },
    { timeoutMs: 25 }
  )
  assert.equal(exitedKilled, false)

  let alreadyKilled = false
  await closeWithTimeout(
    {
      _transport: {
        _process: {
          killed: true,
          exitCode: null,
          kill() { alreadyKilled = true }
        }
      },
      close() {
        this._transport = undefined
        return new Promise(() => {})
      }
    },
    { timeoutMs: 25 }
  )
  assert.equal(alreadyKilled, false)

  // 激活失败后后台触发的 closeClient(gen) 应被 pendingCloses 追踪并由 dispose() 等待收尾
  let closeSettled = false
  let releaseClose
  const closeGate = new Promise((resolve) => { releaseClose = resolve })
  const runtime = createServerRuntime({
    adapter: { log: () => {}, registerTool: () => () => {} },
    config: { serverName: 'bgclose', autoActivate: false, releaseOnTurnEnd: true, warmIdleMs: 0 },
    label: 'mcp-lazy(bgclose)',
    reconnectAttempts: 0,
    closeTimeoutMs: 500,
    createConnectedClient: async () => ({
      close: async () => {
        await closeGate
        closeSettled = true
      }
    }),
    discoverDefinitions: async () => {
      throw new Error('discovery failed')
    }
  })

  const act = await runtime.activateResult({ id: 'u1' })
  assert.equal(act.ok, false)
  assert.equal(closeSettled, false)

  const disposePromise = runtime.dispose()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(closeSettled, false)
  releaseClose()
  await disposePromise
  assert.equal(closeSettled, true)
})

test('v0.7.5-M10: mergeEnv deduplicates Windows env keys case-insensitively and SENSITIVE_SECRET_NAME covers pwd/jwt/bearer/cert', async () => {
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { extractConfigSecrets, mergeEnv } from ${JSON.stringify(indexUrl)};

    const winEnv = mergeEnv({ PATH: 'C:\\\\sys', Keep: '1' }, { Path: 'C:\\\\custom', extra: '2' }, 'win32');
    assert.equal('PATH' in winEnv, false);
    assert.equal(winEnv.Path, 'C:\\\\custom');
    assert.equal(winEnv.Keep, '1');
    assert.equal(winEnv.extra, '2');

    const posixEnv = mergeEnv({ PATH: '/usr/bin' }, { Path: '/custom' }, 'linux');
    assert.equal(posixEnv.PATH, '/usr/bin');
    assert.equal(posixEnv.Path, '/custom');

    const secrets = extractConfigSecrets({
      transport: 'stdio',
      headers: { 'X-Custom-Bearer': 'bearer_val_1234', 'X-Client-Cert': 'cert_val_5678' },
      env: { DB_PWD: 'pwd_val_9999', SERVICE_JWT: 'jwt_val_abcd', NORMAL_VAR: 'visible_value' }
    });
    assert.ok(secrets.includes('bearer_val_1234'));
    assert.ok(secrets.includes('cert_val_5678'));
    assert.ok(secrets.includes('pwd_val_9999'));
    assert.ok(secrets.includes('jwt_val_abcd'));
    assert.ok(!secrets.includes('visible_value'));
    console.log('m10 ok');
  `)
  assert.match(stdout, /m10 ok/)
})

test('v0.7.5-M13: redactText covers extended query params and redactError bounds nested AggregateError depth', () => {
  const params = [
    'api-key', 'secret-key', 'access-key', 'auth-token', 'csrf-token',
    'id-token', 'session-token', 'signature', 'x-goog-signature',
    'x-goog-credential', 'passwd', 'pwd', 'private_key'
  ]
  const query = params.map((k, idx) => `${k}=val${idx}secret`).join('&') + '&safe=ok'
  const url = `https://example.com/api?${query}`
  const redacted = redactText(url)
  for (let i = 0; i < params.length; i += 1) {
    assert.ok(redacted.includes(`${params[i]}=[REDACTED]`), `expected ${params[i]} to be redacted in ${redacted}`)
    assert.ok(!redacted.includes(`val${i}secret`))
  }
  assert.ok(redacted.includes('safe=ok'))

  // R-02: JSON、单层转义 JSON 与无引号 KV 均覆盖连字符变体与 passwd/pwd
  const jsonPayload = JSON.stringify({
    'api-key': 'v1secret',
    'secret-key': 'v2secret',
    'access-key': 'v3secret',
    'auth-token': 'v4secret',
    'csrf-token': 'v5secret',
    'id-token': 'v6secret',
    'session-token': 'v7secret',
    passwd: 'v8secret',
    pwd: 'v9secret',
    safe: 'ok'
  })
  const redactedJson = redactText(jsonPayload)
  for (let i = 1; i <= 9; i += 1) {
    assert.ok(!redactedJson.includes(`v${i}secret`), `expected v${i}secret to be redacted in ${redactedJson}`)
  }
  assert.deepEqual(JSON.parse(redactedJson), {
    'api-key': '[REDACTED]',
    'secret-key': '[REDACTED]',
    'access-key': '[REDACTED]',
    'auth-token': '[REDACTED]',
    'csrf-token': '[REDACTED]',
    'id-token': '[REDACTED]',
    'session-token': '[REDACTED]',
    passwd: '[REDACTED]',
    pwd: '[REDACTED]',
    safe: 'ok'
  })

  const escapedJson = String.raw`{\"api-key\": \"v1secret\", \"passwd\": \"v8secret\", \"safe\": \"ok\"}`
  const redactedEscaped = redactText(escapedJson)
  assert.ok(!redactedEscaped.includes('v1secret'))
  assert.ok(!redactedEscaped.includes('v8secret'))
  assert.ok(redactedEscaped.includes(String.raw`\"api-key\": \"[REDACTED]\"`))
  assert.ok(redactedEscaped.includes(String.raw`\"passwd\": \"[REDACTED]\"`))
  assert.ok(redactedEscaped.includes(String.raw`\"safe\": \"ok\"`))

  // 空格分隔的无引号 KV：确保命中 step 5 的 UNQUOTED_KV_SECRET_RE 而非 query 规则
  const kvPayload = 'api-key=v1secret secret-key=v2secret access-key=v3secret auth-token=v4secret csrf-token=v5secret id-token=v6secret session-token=v7secret passwd=v8secret pwd=v9secret safe=ok'
  const redactedKv = redactText(kvPayload)
  for (let i = 1; i <= 9; i += 1) {
    assert.ok(!redactedKv.includes(`v${i}secret`), `expected v${i}secret to be redacted in ${redactedKv}`)
  }
  for (const key of ['api-key', 'secret-key', 'access-key', 'auth-token', 'csrf-token', 'id-token', 'session-token', 'passwd', 'pwd']) {
    assert.ok(redactedKv.includes(`${key}: [REDACTED]`), `expected ${key}: [REDACTED] in ${redactedKv}`)
  }
  assert.ok(redactedKv.includes('safe=ok'))
  // & 分隔无引号 KV 同样全部脱敏且保留 safe=ok
  const ampKv = redactText('api-key=v1secret&secret-key=v2secret&passwd=v8secret&pwd=v9secret&safe=ok')
  assert.ok(!ampKv.includes('v1secret') && !ampKv.includes('v2secret') && !ampKv.includes('v8secret') && !ampKv.includes('v9secret'))
  assert.ok(ampKv.includes('safe=ok'))
  // 幂等性：再次脱敏不破坏已脱敏占位符
  assert.equal(redactText(redactedKv), redactedKv)
  assert.equal(redactText(ampKv), ampKv)

  // 深度嵌套 AggregateError 应在 MAX_ERROR_CAUSE_DEPTH 处安全止步
  let nested = new Error('leaf secret_deep_val')
  for (let i = 0; i < 6; i += 1) {
    nested = new AggregateError([nested], `level-${i}`)
  }
  const out = redactError(nested, ['secret_deep_val'])
  assert.match(out, /\[MaxDepth\]/)
  assert.doesNotMatch(out, /secret_deep_val/)
})

test('v0.7.5-M17: dsh-peer-stubs assertSupportedJsonSchema validates schema structure and forbidden keywords', () => {
  assert.doesNotThrow(() => assertSupportedJsonSchema({
    type: 'object',
    properties: {
      count: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } }
    }
  }))
  assert.throws(() => assertSupportedJsonSchema(null), /plain object/)
  assert.throws(() => assertSupportedJsonSchema({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' }), /\$schema/)
  assert.throws(() => assertSupportedJsonSchema({ type: 'bogus' }), /unsupported JSON schema type/)
  assert.throws(() => assertSupportedJsonSchema({ type: 'object', properties: { bad: { $id: 'x' } } }), /\$id/)
})
