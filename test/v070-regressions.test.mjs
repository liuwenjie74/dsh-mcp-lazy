// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createDshAdapter } from '../lib/dsh-adapter.js'
import { redactError, redactText } from '../lib/redact.js'
import { selectRoute } from '../lib/router-scoring.js'
import { createServerRuntime } from '../lib/server-runtime.js'
import { ROUTER_TOOL_NAME, registerRouterVisibility } from '../lib/tool-router.js'

const execute = promisify(execFile)
const registerLoader = fileURLToPath(new URL('./fixtures/dsh-peer-register.mjs', import.meta.url))
const indexUrl = pathToFileURL(fileURLToPath(new URL('../lib/index.js', import.meta.url))).href
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

async function runWithPeerStubs(scriptBody) {
  const { stdout } = await execute(process.execPath, [
    '--import', pathToFileURL(registerLoader).href,
    '--input-type=module',
    '-e', scriptBody
  ], { timeout: 30000 })
  return stdout
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('v0.7.0-license: pure MITNC-1.0 LICENSE and SPDX headers are consistent', async () => {
  const license = await readFile(new URL('../LICENSE', import.meta.url), 'utf8')
  const libFiles = (await readdir(new URL('../lib/', import.meta.url))).filter((name) => name.endsWith('.js'))

  const licenseLines = license.replace(/\r?\n$/, '').split(/\r?\n/)
  assert.equal(licenseLines[0], 'MIT + NO CLAUDE License (MITNC-1.0)')
  assert.equal(licenseLines[1], 'SPDX-License-Identifier: LicenseRef-MITNC-1.0')
  assert.match(license, /^Copyright \(c\) 2026 liuwenjie74$/m)
  assert.match(license, /Permission is hereby granted, free of charge/)
  assert.match(license, /NO CLAUDE/i)
  assert.doesNotMatch(license, /The Shop/)

  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE')
  assert.deepEqual(pkg.files, ['lib', 'locale', 'LICENSE', 'cordis.patch.yml'])

  assert.ok(libFiles.length >= 9)
  for (const name of libFiles) {
    const src = await readFile(new URL(`../lib/${name}`, import.meta.url), 'utf8')
    assert.ok(src.startsWith('// SPDX-License-Identifier: LicenseRef-MITNC-1.0'), `missing SPDX header in lib/${name}`)
  }
})

test('v0.7.0-adapter: on() forwards only plain object EventOptions', () => {
  const received = []
  const ctx = {
    tools: { register: () => () => {} },
    on(...args) {
      received.push(args)
      return () => {}
    },
    effect: (fn) => fn(),
    logger: { info() {}, warn() {}, error() {} }
  }
  const adapter = createDshAdapter(ctx)
  const fn = () => {}
  const opts = { prepend: true }

  adapter.on('ev/obj', fn, opts)
  adapter.on('ev/true', fn, true)
  adapter.on('ev/false', fn, false)
  adapter.on('ev/null', fn, null)
  adapter.on('ev/undef', fn, undefined)
  adapter.on('ev/arr', fn, ['prepend'])

  assert.deepEqual(received, [
    ['ev/obj', fn, opts],
    ['ev/true', fn],
    ['ev/false', fn],
    ['ev/null', fn],
    ['ev/undef', fn],
    ['ev/arr', fn]
  ])
})

test('v0.7.0-H2/M2/L1: extractConfigSecrets, cleanup redaction, outputSchema normalization, optional exec, and serverName validation', async () => {
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { apply, extractConfigSecrets, extractHeaderSecrets } from ${JSON.stringify(indexUrl)};

    const stdioSecrets = extractConfigSecrets({
      transport: 'stdio',
      env: {
        API_TOKEN: 'env_tok_98765',
        DB_PASSWORD: 'env_pass_43210',
        LOG_LEVEL: 'debug',
        SHORT_KEY: '12',
        NULL_SECRET: 'none'
      }
    });
    assert.deepEqual(stdioSecrets, ['env_tok_98765', 'env_pass_43210']);

    const httpSecrets = extractConfigSecrets({
      transport: 'streamable-http',
      headers: { Authorization: 'Bearer hdr_tok_11111', Accept: 'application/json' },
      env: { API_TOKEN: 'should_ignore_http_env' }
    });
    assert.deepEqual(httpSecrets, ['Bearer hdr_tok_11111']);
    assert.deepEqual(extractHeaderSecrets({
      headers: { Authorization: 'Bearer hdr_tok_11111' },
      env: { API_TOKEN: 'ignored' }
    }), ['Bearer hdr_tok_11111']);

    const logs = [];
    const registered = [];
    let effectCleanup;
    const hostCtx = {
      tools: {
        register(def) {
          registered.push(def);
          return () => {
            if (def.name === 'mcp__sec__activate') {
              throw new Error('dispose leaked env_tok_98765');
            }
          };
        }
      },
      logger: {
        info(msg) { logs.push(['info', msg]); },
        warn(msg) { logs.push(['warn', msg]); },
        error(msg) { logs.push(['error', msg]); }
      },
      on() {
        return () => {};
      },
      effect(fn) {
        effectCleanup = fn();
        return effectCleanup;
      }
    };

    // [L-1] 非法 serverName 应被 validateServerConfig 拒绝
    for (const badName of ['', 'bad name!', 'a'.repeat(33), 123]) {
      await assert.rejects(() => apply(hostCtx, {
        transport: 'stdio',
        serverName: badName,
        command: process.execPath,
        args: []
      }), /invalid serverName/);
    }

    // [H-2] cleanup() 日志必须对 stdio env 密钥脱敏
    await apply(hostCtx, {
      transport: 'stdio',
      serverName: 'sec',
      command: process.execPath,
      args: [],
      env: { API_TOKEN: 'env_tok_98765' }
    });
    await effectCleanup();
    const combinedLogs = logs.map(([, msg]) => String(msg)).join('\\n');
    assert.match(combinedLogs, /setup disposal failed/);
    assert.doesNotMatch(combinedLogs, /env_tok_98765/);
    assert.match(combinedLogs, /\\[REDACTED\\]/);

    // [M-2] 运行时验证：supportedOutputSchema 先清洗 $schema 再通过 assertSupportedJsonSchema，且 createExecutor 允许省略 exec
    const { Client } = await import('@modelcontextprotocol/client');
    const origConnect = Client.prototype.connect;
    const origRequest = Client.prototype.request;
    const origClose = Client.prototype.close;
    let capturedSignal = 'UNSET';
    Client.prototype.connect = async () => {};
    Client.prototype.close = async () => {};
    Client.prototype.request = async (req, _schema, opts) => {
      if (req.method === 'tools/list') {
        return {
          tools: [{
            name: 'ping',
            description: 'ping tool',
            inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: {} },
            outputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { ok: { type: 'boolean' } } }
          }]
        };
      }
      capturedSignal = opts?.signal;
      return { content: [{ type: 'text', text: 'pong' }] };
    };
    const runtimeTools = new Map();
    let runtimeCleanup;
    const runtimeCtx = {
      tools: {
        register(def) { runtimeTools.set(def.name, def); return () => runtimeTools.delete(def.name); },
        getAll: () => [...runtimeTools.values()],
        get: (name) => runtimeTools.get(name)
      },
      agents: { list: () => [] },
      logger: { info() {}, warn() {}, error() {} },
      on() { return () => {}; },
      effect(fn) { runtimeCleanup = fn(); }
    };
    try {
      await apply(runtimeCtx, { transport: 'stdio', serverName: 'm2rt', command: process.execPath, args: [], releaseOnTurnEnd: false });
      const actRes = await runtimeTools.get('mcp__m2rt__activate').execute({}, { agent: { id: 'a' } });
      assert.match(actRes.content[0].text, /已激活/);
      const pingTool = runtimeTools.get('mcp__m2rt__ping');
      assert.ok(pingTool.output?.schema?.properties?.structuredContent, 'cleaned outputSchema should pass assertSupportedJsonSchema');
      // 省略 exec 参数调用，验证 createExecutor 对缺失 exec 安全容错
      const callRes = await pingTool.execute({});
      assert.equal(callRes.content[0].text, 'pong');
      assert.equal(capturedSignal, undefined);
      await runtimeCleanup?.();
    } finally {
      Client.prototype.connect = origConnect;
      Client.prototype.request = origRequest;
      Client.prototype.close = origClose;
    }

    console.log('h2-m2-l1 ok');
  `)
  assert.match(stdout, /h2-m2-l1 ok/)
})

test('v0.7.0-H3: redactText and redactError handle PEM, DB URLs, query params, JSON/KV fields, boundaries, and cause chains', () => {
  const rsaPem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAsecretbodyline1',
    'secretbodyline2==',
    '-----END RSA PRIVATE KEY-----'
  ].join('\n')
  const redactedPem = redactText(`key=${rsaPem} tail=ok`)
  assert.equal(redactedPem, 'key=[REDACTED] tail=ok')

  const unclosedPem = 'prefix -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEsecret'
  assert.equal(redactText(unclosedPem), 'prefix [REDACTED]')

  const certPem = '-----BEGIN CERTIFICATE-----\nMIIBIjAN\n-----END CERTIFICATE-----'
  assert.equal(redactText(certPem), certPem)

  const hugeNonPrivate = '-----BEGIN LABEL-----'.repeat(20000)
  const start = Date.now()
  assert.equal(redactText(hugeNonPrivate), hugeNonPrivate)
  assert.ok(Date.now() - start < 2000, 'PEM scanner must stay linear')

  const dbUrls = [
    'postgres://u1:p1@db.internal:5432/app',
    'postgresql://u2:p2@db.internal:5432/app',
    'mysql://u3:p3@db.internal:3306/app',
    'redis://:p4@cache.internal:6379/0',
    'rediss://u5:p5@cache.internal:6380/0',
    'mongodb://u6:p6@mongo.internal:27017/app',
    'mongodb+srv://u7:p7@cluster.example.net/app',
    'amqp://u8:p8@mq.internal:5672/vhost',
    'amqps://u9:p9@mq.internal:5671/vhost'
  ].join('\n')
  const redactedUrls = redactText(dbUrls)
  assert.doesNotMatch(redactedUrls, /p[1-9]|u[1-35-9]/)
  assert.equal((redactedUrls.match(/\[REDACTED\]@/g) ?? []).length, 9)

  const query = 'https://s3.example.com/obj?page=2&client_secret=cs1&x-amz-signature=sig1&x-amz-security-token=st1&x-amz-credential=cr1&id_token=id1&session_token=ss1'
  const redactedQuery = redactText(query)
  assert.match(redactedQuery, /page=2/)
  assert.doesNotMatch(redactedQuery, /cs1|sig1|st1|cr1|id1|ss1/)
  for (const param of ['client_secret', 'x-amz-signature', 'x-amz-security-token', 'x-amz-credential', 'id_token', 'session_token']) {
    assert.match(redactedQuery, new RegExp(`${param}=\\[REDACTED\\]`))
  }

  const kvAndJson = [
    '{"access_token":"at_1","refresh_token":"rt_1","api_key":"ak_1","apikey":"ak_2","client_secret":"cs_2","password":"pw_1","private_key":"pk_1","x-auth-token":"xa_1"}',
    'access_token=at_2&refresh_token=rt_2&api_key=ak_3&apikey=ak_4&client_secret=cs_3&password=pw_2&private_key=pk_2&x-auth-token=xa_2&ok=1',
    String.raw`{\"access_token\": \"at_3\", \"x-auth-token\": \"xa_3\"}`
  ].join('\n')
  const redactedKv = redactText(kvAndJson)
  assert.doesNotMatch(redactedKv, /at_[123]|rt_[12]|ak_[1-4]|cs_[23]|pw_[12]|pk_[12]|xa_[123]/)
  assert.match(redactedKv, /&ok=1/)

  // 无引号 Authorization / X-API-Key 保留右括号边界
  assert.equal(redactText('{Authorization: Bearer tok_b}'), '{Authorization: [REDACTED]}')
  assert.equal(redactText('[X-API-Key: key_b]'), '[X-API-Key: [REDACTED]]')
  assert.equal(redactText('(Authorization: Basic dXNlcjpwYXNz)'), '(Authorization: [REDACTED])')

  // redactError 递归 cause（最大深度 3 + WeakSet 环保护）
  const d4 = new Error('depth4_secret_visible_only_if_bug')
  const d3 = new Error('depth3 api_key=k3', { cause: d4 })
  const d2 = new Error('depth2 password=p2', { cause: d3 })
  const d1 = new Error('depth1 Bearer t1', { cause: d2 })
  const d0 = new Error('root', { cause: d1 })
  const causeText = redactError(d0)
  assert.match(causeText, /depth1 Bearer \[REDACTED\]/)
  assert.match(causeText, /depth2 password: \[REDACTED\]/)
  assert.match(causeText, /depth3 api_key: \[REDACTED\]/)
  assert.doesNotMatch(causeText, /k3|p2|t1|depth4_secret_visible_only_if_bug/)

  const cycA = new Error('cycA token=ta')
  const cycB = new Error('cycB token=tb', { cause: cycA })
  cycA.cause = cycB
  const cycText = redactError(cycA, ['ta', 'tb'])
  assert.match(cycText, /\[cause: \[Circular\]\]/)
  assert.doesNotMatch(cycText, /\bta\b|\btb\b/)
})

test('v0.7.0-M1: shared router tool sets timeoutMs to 180000', () => {
  const registered = new Map()
  const adapter = {
    supported: true,
    identity: {},
    registerTool(def) {
      registered.set(def.name, def)
      return () => registered.delete(def.name)
    }
  }
  const dispose = registerRouterVisibility(adapter, {
    getEntries: () => [],
    reveal: async () => '0'
  })
  assert.equal(registered.get(ROUTER_TOOL_NAME).timeoutMs, 180000)
  dispose()
})

test('v0.7.0-M3: per-generation refreshAbortController aborts on deactivate, onUnexpectedClose, and dispose', async () => {
  for (const mode of ['deactivate', 'unexpected-close', 'dispose']) {
    let discoverySeq = 0
    const refreshStarted = createDeferred()
    let refreshAborted = false
    let capturedClient
    let capturedCallbacks

    const runtime = createServerRuntime({
      adapter: { log: () => {}, registerTool: () => () => {} },
      config: { serverName: `m3-${mode}`, releaseOnTurnEnd: true, warmIdleMs: 5000, autoActivate: false },
      label: `mcp-lazy(m3-${mode})`,
      reconnectAttempts: 0,
      createConnectedClient: async (_signal, callbacks) => {
        capturedClient = { id: mode, close: async () => {} }
        capturedCallbacks = callbacks
        return capturedClient
      },
      discoverDefinitions: (_client, signal) => {
        discoverySeq += 1
        if (discoverySeq === 1) return Promise.resolve(new Map())
        return new Promise((_resolve, reject) => {
          assert.ok(signal instanceof AbortSignal, 'refresh discovery must receive AbortSignal')
          signal.addEventListener('abort', () => {
            refreshAborted = true
            reject(signal.reason)
          }, { once: true })
          refreshStarted.resolve()
        })
      }
    })

    const res = await runtime.activateResult({ id: 'agent' })
    assert.equal(res.ok, true)

    const refreshPromise = capturedCallbacks.onToolsChanged(capturedClient)
    await refreshStarted.promise
    assert.equal(refreshAborted, false)

    if (mode === 'deactivate') await runtime.deactivate()
    else if (mode === 'unexpected-close') capturedCallbacks.onClose(capturedClient)
    else await runtime.dispose()

    await refreshPromise
    assert.equal(refreshAborted, true, `expected refresh abort on ${mode}`)
  }
})

test('v0.7.0-M4: selectRoute extracts all mcp__<server>__ prefixes globally and refuses multi-server auto-activation', () => {
  const entry = (serverName) => ({ serverName, routingHints: [], getCatalog: () => [] })
  const alpha = entry('alpha')
  const beta = entry('beta')
  const upper = entry('Foo')
  const lower = entry('foo')

  const multi = selectRoute([alpha, beta], { query: '先用 mcp__beta__write 再用 mcp__alpha__read' })
  assert.equal(multi.entry, undefined)
  assert.deepEqual(multi.candidates.map((item) => item.serverName), ['alpha', 'beta'])

  const sameServerTwice = selectRoute([alpha, beta], { query: 'mcp__alpha__a 和 mcp__alpha__b' })
  assert.equal(sameServerTwice.entry?.serverName, 'alpha')
  assert.deepEqual(sameServerTwice.candidates, [])

  const mixedCaseBoth = selectRoute([upper, lower], { query: 'mcp__Foo__a 和 mcp__foo__b' })
  assert.equal(mixedCaseBoth.entry, undefined)
  assert.deepEqual(mixedCaseBoth.candidates.map((item) => item.serverName).sort(), ['Foo', 'foo'])

  const oneRegistered = selectRoute([alpha, beta], { query: 'mcp__unknown__a 和 mcp__alpha__b' })
  assert.equal(oneRegistered.entry?.serverName, 'alpha')
  assert.deepEqual(oneRegistered.candidates, [])

  const foldedAmbiguous = selectRoute([upper, lower], { query: 'mcp__FOO__a' })
  assert.equal(foldedAmbiguous.entry, undefined)
  assert.deepEqual(foldedAmbiguous.candidates.map((item) => item.serverName).sort(), ['Foo', 'foo'])
})
