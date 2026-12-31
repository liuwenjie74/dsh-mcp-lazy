import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const registerLoader = fileURLToPath(new URL('./fixtures/dsh-peer-register.mjs', import.meta.url))
const indexUrl = pathToFileURL(fileURLToPath(new URL('../lib/index.js', import.meta.url))).href
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

test('the MCP client advertises the package version at runtime', async () => {
  const { stdout } = await execute(process.execPath, [
    '--import', pathToFileURL(registerLoader).href,
    '--input-type=module',
    '-e', `
      import assert from 'node:assert/strict';
      import { Client } from '@modelcontextprotocol/client';
      import { apply } from ${JSON.stringify(indexUrl)};

      let capturedClientInfo;
      const origConnect = Client.prototype.connect;
      const origClose = Client.prototype.close;
      Client.prototype.connect = async function () {
        capturedClientInfo = this._clientInfo;
        throw new Error('stop after handshake capture');
      };
      Client.prototype.close = async () => {};

      const tools = new Map();
      let cleanup;
      const hostCtx = {
        tools: {
          register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
          getAll: () => [...tools.values()],
          get: (name) => tools.get(name)
        },
        agents: { list: () => [] },
        logger: { info() {}, warn() {}, error() {} },
        on() { return () => {}; },
        effect(fn) { cleanup = fn(); }
      };

      try {
        await apply(hostCtx, {
          transport: 'stdio',
          serverName: 'vercheck',
          command: process.execPath,
          args: []
        });
        await tools.get('mcp__vercheck__activate').execute({}, {});
        assert.equal(capturedClientInfo?.name, 'dsh-mcp-lazy');
        assert.equal(capturedClientInfo?.version, ${JSON.stringify(pkg.version)});
        await cleanup?.();
        console.log('runtime-version ok');
      } finally {
        Client.prototype.connect = origConnect;
        Client.prototype.close = origClose;
      }
    `
  ], { timeout: 30000 })
  assert.match(stdout, /runtime-version ok/)
})
