import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { isReadOnly, login, saveCredentials, sseData, suggest, toolArguments, VERSION } from '../skills/gojiberry/scripts/gojiberry.mjs'
import { startMockServer } from './mock-server.mjs'

const CLI = fileURLToPath(new URL('../skills/gojiberry/scripts/gojiberry.mjs', import.meta.url))

function run(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr })
    })
  })
}

const configDir = () => mkdtemp(join(tmpdir(), 'gojiberry-cli-'))

async function withServer(options, fn) {
  const server = await startMockServer(options)
  try {
    await fn(server)
  } finally {
    await server.close()
  }
}

/** Browser sign-in where "the browser" follows the authorize redirect back to the CLI. */
const signIn = (server) =>
  login({
    url: server.url,
    openUrl: (address) => {
      fetch(address).catch(() => {})
    },
    log: () => {},
    pasteInput: null,
    timeoutMs: 10_000,
  })

const mcpCalls = (server) => server.state.requests.filter((request) => request.path === '/mcp' && request.method === 'POST')
const methods = (server) => mcpCalls(server).map((request) => JSON.parse(request.body).method)

test('prints its version', async () => {
  const result = await run(['--version'])
  assert.equal(result.code, 0)
  assert.equal(result.stdout.trim(), VERSION)
})

test('explains how to get credentials when none are set', async () => {
  const result = await run(['tools'], { GOJIBERRY_CONFIG_DIR: await configDir(), GOJIBERRY_MCP_URL: 'http://127.0.0.1:9/mcp' })
  assert.equal(result.code, 3)
  assert.match(result.stderr, /No Gojiberry credentials found/)
  assert.match(result.stderr, /GOJIBERRY_API_KEY/)
  assert.match(result.stderr, /Settings → API/)
})

test('lists the live tools with their access, over a session', async () => {
  await withServer({}, async (server) => {
    const result = await run(['tools'], { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /^7 tools\./)
    assert.match(result.stdout, /read +list_contacts/)
    assert.match(result.stdout, /write +reveal_leads/)
    assert.match(result.stdout, /write +create_source/)
    assert.match(result.stdout, /read +get_current_user/)
    assert.deepEqual(methods(server), ['initialize', 'notifications/initialized', 'tools/list'])
    const [initialize, , list] = mcpCalls(server)
    assert.match(initialize.headers['user-agent'], /^gojiberry-cli\//)
    assert.equal(initialize.headers.authorization, 'Bearer test-key')
    assert.equal(initialize.headers['mcp-session-id'], undefined)
    assert.equal(list.headers['mcp-session-id'], 'session-1')
    assert.equal(list.headers['mcp-protocol-version'], '2025-06-18')
    assert.deepEqual(server.state.deleted, ['session-1'])
  })
})

test('shows a tool schema as text, or as JSON with --json', async () => {
  await withServer({}, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    const text = await run(['schema', 'reveal_leads'], env)
    assert.equal(text.code, 0, text.stderr)
    assert.match(text.stdout, /^reveal_leads \(write\)\n\nReveal full leads\. 0\.5 credit per lead\.\n\nInput:\n\{/)
    const json = await run(['schema', 'reveal_leads', '--json'], env)
    assert.equal(JSON.parse(json.stdout).access, 'write')
    assert.deepEqual(JSON.parse(json.stdout).inputSchema.required, ['ids'])
  })
})

test('reads streamed (SSE) answers and stops once the answer arrives', async () => {
  await withServer({ sse: true }, async (server) => {
    const started = Date.now()
    const result = await run(['call', 'list_contacts', '{"limit":2}'], {
      GOJIBERRY_API_KEY: 'test-key',
      GOJIBERRY_MCP_URL: server.url,
      GOJIBERRY_CONFIG_DIR: await configDir(),
    })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { tool: 'list_contacts', arguments: { limit: 2 } })
    assert.ok(Date.now() - started < 10_000)
  })
})

test('runs read tools directly and passes key=value arguments', async () => {
  await withServer({}, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    const result = await run(['call', 'list_contacts', 'limit=5', 'search=acme'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(server.state.calls, [{ name: 'list_contacts', arguments: { limit: 5, search: 'acme' } }])
  })
})

test('preserves JSON null in key=value arguments without changing literal strings', async () => {
  await withServer({}, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    const result = await run(['call', 'list_contacts', 'limit=5', 'search=null', 'literal="null"', 'name=Heads of Sales'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(server.state.calls, [{
      name: 'list_contacts',
      arguments: { limit: 5, search: null, literal: 'null', name: 'Heads of Sales' },
    }])
  })
})

test('refuses a write tool without --yes, and runs it with --yes', async () => {
  await withServer({}, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    const refused = await run(['call', 'reveal_leads', '{"ids":[1,2],"listId":3}'], env)
    assert.equal(refused.code, 2)
    assert.match(refused.stderr, /write tool/)
    assert.match(refused.stderr, /--yes/)
    assert.deepEqual(server.state.calls, [])

    const confirmed = await run(['call', 'reveal_leads', '{"ids":[1,2],"listId":3}', '--yes'], env)
    assert.equal(confirmed.code, 0, confirmed.stderr)
    assert.deepEqual(server.state.calls, [{ name: 'reveal_leads', arguments: { ids: [1, 2], listId: 3 } }])
  })
})

test('suggests the closest names for an unknown tool', async () => {
  await withServer({}, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    for (const extra of [[], ['--yes']]) {
      const result = await run(['call', 'create_agent', '{}', ...extra], env)
      assert.equal(result.code, 2)
      assert.match(result.stderr, /no tool named "create_agent"/)
      assert.match(result.stderr, /Closest: .*create_source/)
    }
    assert.deepEqual(server.state.calls, [])
  })
})

test('rejects malformed arguments before contacting the server', async () => {
  await withServer({}, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    const result = await run(['call', 'list_contacts', '{"limit":'], env)
    assert.equal(result.code, 2)
    assert.match(result.stderr, /must be a JSON object/)
    assert.equal(server.state.requests.length, 0)
  })
})

test('reports a refused API key with the way to fix it', async () => {
  await withServer({}, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'wrong', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    const listed = await run(['tools'], env)
    assert.equal(listed.code, 0, listed.stderr)

    const called = await run(['call', 'list_contacts', '{}'], env)
    assert.equal(called.code, 3)
    assert.match(called.stderr, /refused the credentials \(HTTP 401 from the Gojiberry API on list_contacts\)/)
    assert.match(called.stderr, /Settings → API/)

    const status = await run(['auth:status'], env)
    assert.equal(status.code, 3)
    assert.match(status.stderr, /refused the credentials/)
  })
})

test('waits for Retry-After and retries after a 429', async () => {
  await withServer({ rateLimitFirstCall: true }, async (server) => {
    const env = { GOJIBERRY_API_KEY: 'test-key', GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: await configDir() }
    const result = await run(['call', 'list_contacts', '{}'], env)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(server.state.calls.length, 1)
  })
})

test('auth:login --key saves the key privately, and auth:status uses it', async () => {
  await withServer({}, async (server) => {
    const dir = await configDir()
    const env = { GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: dir }
    const saved = await run(['auth:login', '--key', 'test-key'], env)
    assert.equal(saved.code, 0, saved.stderr)
    assert.match(saved.stdout, /Signed in as Jane Doe <jane@example\.com>: 7 Gojiberry tools available/)
    const file = join(dir, 'credentials.json')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { type: 'apiKey', apiKey: 'test-key' })

    const status = await run(['auth:status'], env)
    assert.equal(status.code, 0, status.stderr)
    assert.match(status.stdout, /API key …-key from .*credentials\.json/)
    assert.match(status.stdout, /mock-gojiberry 9\.9\.9/)
    assert.match(status.stdout, /Account: Jane Doe <jane@example\.com>/)

    const bad = await run(['auth:login', '--key', 'wrong'], env)
    assert.equal(bad.code, 3)
    assert.match(bad.stderr, /refused the credentials/)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { type: 'apiKey', apiKey: 'test-key' })

    const out = await run(['auth:logout'], env)
    assert.equal(out.code, 0)
    await assert.rejects(stat(file))
  })
})

test('browser sign-in uses PKCE, and the CLI refreshes the token when it is refused', async () => {
  await withServer({}, async (server) => {
    const dir = await configDir()
    const credentials = await signIn(server)
    assert.equal(credentials.type, 'oauth')
    assert.equal(credentials.accessToken, 'access-1')
    assert.equal(credentials.clientId, 'client-1')
    assert.equal(credentials.clientSecret, 'secret-1')
    const registration = server.state.clients.get('client-1')
    assert.equal(registration.token_endpoint_auth_method, 'none')
    assert.match(registration.redirect_uris[0], /^http:\/\/localhost:\d+\/callback$/)

    await saveCredentials({ GOJIBERRY_CONFIG_DIR: dir }, credentials)
    server.revoke('access-1')
    const result = await run(['tools'], { GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: dir })
    assert.equal(result.code, 0, result.stderr)
    const stored = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'))
    assert.equal(stored.accessToken, 'access-2')
    assert.equal(stored.refreshToken, 'refresh-2')
  })
})

test('refreshes an expired token before the first request', async () => {
  await withServer({ accessTokenTtl: 1 }, async (server) => {
    const dir = await configDir()
    const credentials = await signIn(server)
    await saveCredentials({ GOJIBERRY_CONFIG_DIR: dir }, credentials)
    const result = await run(['tools'], { GOJIBERRY_MCP_URL: server.url, GOJIBERRY_CONFIG_DIR: dir })
    assert.equal(result.code, 0, result.stderr)
    const firstMcp = mcpCalls(server)[0]
    assert.equal(firstMcp.headers.authorization, 'Bearer access-2')
  })
})

test('classifies tools as read or write', () => {
  assert.equal(isReadOnly({ name: 'create_list', annotations: { readOnlyHint: true } }), true)
  assert.equal(isReadOnly({ name: 'get_campaign', annotations: { readOnlyHint: false } }), false)
  assert.equal(isReadOnly({ name: 'get_campaign' }), true)
  assert.equal(isReadOnly({ name: 'search_companies' }), true)
  assert.equal(isReadOnly({ name: 'reveal_companies' }), false)
  assert.equal(isReadOnly({ name: 'impersonate_user' }), false)
})

test('suggests names that share words or match the description', () => {
  const tools = [
    { name: 'create_list', description: 'Create a new list.' },
    { name: 'create_source', description: 'Create a new source agent — a lead finder.' },
    { name: 'create_contact', description: 'Create a new contact in Gojiberry.' },
    { name: 'get_agent', description: "Get one source agent's full configuration." },
    { name: 'list_sources', description: 'List all source agents.' },
    { name: 'send_unibox_message', description: 'Send a social message to a real person.' },
  ]
  assert.ok(suggest('create_agent', tools).includes('create_source'))
  assert.ok(suggest('list_agents', tools).includes('list_sources'))
  assert.equal(suggest('send_unibox_linkedin_message', tools.map((tool) => tool.name))[0], 'send_unibox_message')
})

test('parses tool arguments from JSON, key=value pairs, and files', async () => {
  assert.deepEqual(await toolArguments(['{"ids":[1],"listId":2}']), { ids: [1], listId: 2 })
  assert.deepEqual(await toolArguments(['limit=10', 'active=false', 'name=Heads of Sales']), {
    limit: 10,
    active: false,
    name: 'Heads of Sales',
  })
  const file = join(await configDir(), 'args.json')
  await writeFile(file, '{"name":"From file"}')
  assert.deepEqual(await toolArguments([], { argsFile: file }), { name: 'From file' })
  await assert.rejects(toolArguments(['[1,2]']), /must be a JSON object/)
  await assert.rejects(toolArguments(['oops']), /key=value/)
})

test('reads SSE data split across chunks', async () => {
  const chunks = [': hi\n\nevent: message\nda', 'ta: {"a":\n', 'data: 1}\r\n\r\n', 'data: last']
  const seen = []
  for await (const data of sseData(chunks)) seen.push(data)
  assert.deepEqual(seen, ['{"a":\n1}', 'last'])
})
