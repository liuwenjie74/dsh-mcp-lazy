import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as passiveToolProvider from './fixtures/passive-tool-provider.mjs'

const execute = promisify(execFile)
const registerLoader = fileURLToPath(new URL('./fixtures/dsh-peer-register.mjs', import.meta.url))
const harness = fileURLToPath(new URL('./fixtures/plugin-host-harness.mjs', import.meta.url))

test('passive browser fixture declares its DSH tools dependency', () => {
  assert.deepEqual(passiveToolProvider.inject, ['tools'])
})

test('plugin apply lifecycle keeps real MCP fixture connections warm', async () => {
  const { stdout } = await execute(process.execPath, [
    '--import', pathToFileURL(registerLoader).href,
    harness
  ], { timeout: 45000 })

  assert.match(stdout, /plugin lifecycle ok/)
})
