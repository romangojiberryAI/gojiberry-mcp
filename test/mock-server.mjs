import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

export const TOOLS = [
  {
    name: 'list_contacts',
    description: 'List contacts with pagination, search and filters.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' }, search: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'search_leads',
    description: 'Search the lead pool. Free of charge.',
    inputSchema: { type: 'object', properties: { jobTitle: { type: 'array', items: { type: 'string' } } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'reveal_leads',
    description: 'Reveal full leads. 0.5 credit per lead.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array' }, listId: { type: 'number' } }, required: ['ids'] },
    annotations: { readOnlyHint: false },
  },
  { name: 'create_list', description: 'Create a new list.', inputSchema: { type: 'object' } },
  {
    name: 'create_source',
    description: 'Create a new source agent — a lead finder that continuously sources leads matching an ICP.',
    inputSchema: { type: 'object' },
  },
  { name: 'get_current_user', description: 'Get the authenticated user.', inputSchema: { type: 'object' } },
  {
    name: 'send_unibox_message',
    description: 'Send a LinkedIn message in a Unibox thread.',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
]

/**
 * A stand-in for mcp.gojiberry.ai: streamable HTTP MCP with sessions, OAuth
 * with dynamic client registration and PKCE, and the answers the real server
 * gives: 403 without a User-Agent or for a redirect URI with an IPv4 address
 * (its firewall blocks any URL with one), 401 for unknown OAuth tokens, any API
 * key accepted until a tool call reaches the API, and 429 with Retry-After.
 */
export async function startMockServer({ sse = false, apiKeys = ['test-key'], rateLimitFirstCall = false, accessTokenTtl = 3600 } = {}) {
  const state = {
    requests: [],
    calls: [],
    deleted: [],
    sessions: new Set(),
    apiKeys: new Set(apiKeys),
    tokens: new Set(),
    clients: new Map(),
    codes: new Map(),
    refreshTokens: new Set(),
    issued: 0,
    rateLimited: false,
  }
  const sockets = new Set()
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      try {
        handle(req, res, body)
      } catch (error) {
        json(res, 500, { error: String(error) })
      }
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  function issue() {
    state.issued += 1
    const accessToken = `access-${state.issued}`
    const refreshToken = `refresh-${state.issued}`
    state.tokens.add(accessToken)
    state.refreshTokens.add(refreshToken)
    return { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: accessTokenTtl }
  }

  function reply(res, message, headers = {}) {
    if (!sse) return json(res, 200, message, headers)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers })
    res.write(': connected\n\n')
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`)
    res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`)
    // The stream stays open: the client has to stop reading once it has its answer.
  }

  function handle(req, res, body) {
    const url = new URL(req.url, base)
    state.requests.push({ method: req.method, path: url.pathname, headers: req.headers, body })

    const redirects = [url.searchParams.get('redirect_uri')]
    if (url.pathname === '/register') redirects.push(...(JSON.parse(body).redirect_uris ?? []))
    if (url.pathname === '/token') redirects.push(new URLSearchParams(body).get('redirect_uri'))
    if (redirects.some((uri) => /^https?:\/\/\d{1,3}(\.\d{1,3}){3}/.test(uri || ''))) {
      res.writeHead(403, { 'content-type': 'text/html' })
      return res.end('<H1>403 ERROR</H1>Request blocked.')
    }

    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] })
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
      })
    }
    if (url.pathname === '/register') {
      const metadata = JSON.parse(body)
      const clientId = `client-${state.clients.size + 1}`
      const secret = `secret-${state.clients.size + 1}`
      state.clients.set(clientId, { ...metadata, secret })
      return json(res, 201, { client_id: clientId, client_secret: secret, client_secret_expires_at: 0, ...metadata })
    }
    if (url.pathname === '/authorize') {
      const params = url.searchParams
      const client = state.clients.get(params.get('client_id'))
      const valid =
        client?.redirect_uris.includes(params.get('redirect_uri')) &&
        params.get('code_challenge_method') === 'S256' &&
        params.get('resource') === `${base}/mcp`
      if (!valid) return json(res, 400, { error: 'invalid_request' })
      const code = randomBytes(8).toString('hex')
      state.codes.set(code, {
        clientId: params.get('client_id'),
        redirectUri: params.get('redirect_uri'),
        challenge: params.get('code_challenge'),
      })
      const target = new URL(params.get('redirect_uri'))
      target.searchParams.set('code', code)
      target.searchParams.set('state', params.get('state'))
      res.writeHead(302, { location: target.href })
      return res.end()
    }
    if (url.pathname === '/token') {
      const params = new URLSearchParams(body)
      if (state.clients.get(params.get('client_id'))?.secret !== params.get('client_secret')) {
        return json(res, 401, { error: 'invalid_client' })
      }
      if (params.get('grant_type') === 'authorization_code') {
        const entry = state.codes.get(params.get('code'))
        state.codes.delete(params.get('code'))
        const challenge = createHash('sha256').update(params.get('code_verifier') || '').digest('base64url')
        const valid =
          entry?.challenge === challenge &&
          entry.redirectUri === params.get('redirect_uri') &&
          entry.clientId === params.get('client_id')
        return valid ? json(res, 200, issue()) : json(res, 400, { error: 'invalid_grant' })
      }
      if (params.get('grant_type') === 'refresh_token' && state.refreshTokens.delete(params.get('refresh_token'))) {
        return json(res, 200, issue())
      }
      return json(res, 400, { error: 'invalid_grant' })
    }
    if (url.pathname !== '/mcp') return json(res, 404, { error: 'not found' })

    if (!req.headers['user-agent']) return json(res, 403, { error: 'User-Agent header required' })
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '')
    if (!token || (token.startsWith('access-') && !state.tokens.has(token))) {
      return json(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Authentication required' }, id: null })
    }
    if (req.method === 'DELETE') {
      state.deleted.push(req.headers['mcp-session-id'])
      res.writeHead(200)
      return res.end()
    }
    const message = JSON.parse(body)
    if (message.method === 'initialize') {
      const sessionId = `session-${state.sessions.size + 1}`
      state.sessions.add(sessionId)
      return reply(
        res,
        {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-gojiberry', version: '9.9.9' },
          },
        },
        { 'mcp-session-id': sessionId },
      )
    }
    if (!state.sessions.has(req.headers['mcp-session-id'])) {
      return json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: message.id ?? null })
    }
    if (req.headers['mcp-protocol-version'] !== '2025-06-18') {
      return json(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Bad protocol version' }, id: message.id ?? null })
    }
    if (message.id === undefined) {
      res.writeHead(202)
      return res.end()
    }
    if (message.method === 'tools/list') return reply(res, { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } })
    if (message.method === 'tools/call') {
      if (rateLimitFirstCall && !state.rateLimited) {
        state.rateLimited = true
        res.writeHead(429, { 'retry-after': '1' })
        return res.end()
      }
      const { name, arguments: args } = message.params
      if (!TOOLS.some((tool) => tool.name === name)) {
        const text = `MCP error -32602: Tool ${name} not found`
        return reply(res, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }], isError: true } })
      }
      if (!token.startsWith('access-') && !state.apiKeys.has(token)) {
        const text = 'Error: Gojiberry API error 401 Unauthorized: {"message":"Unauthorized","statusCode":401}'
        return reply(res, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }], isError: true } })
      }
      state.calls.push({ name, arguments: args })
      const payload =
        name === 'get_current_user'
          ? { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com' }
          : { tool: name, arguments: args }
      return reply(res, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } })
    }
    return reply(res, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
  }

  return {
    url: `${base}/mcp`,
    state,
    revoke(token) {
      state.tokens.delete(token)
    },
    close() {
      for (const socket of sockets) socket.destroy()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}
