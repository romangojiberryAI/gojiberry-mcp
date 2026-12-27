#!/usr/bin/env node
/**
 * Gojiberry CLI.
 *
 * Drives a Gojiberry account (B2B leads with buying signals, LinkedIn and email
 * outreach) through the hosted MCP server, so any agent that can run a terminal
 * command can use it: list the live tools, read their schemas, and call them.
 * Single file, no dependencies, Node 18+.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const VERSION = '1.0.0'
export const DEFAULT_MCP_URL = 'https://mcp.gojiberry.ai/mcp'
const PROTOCOL_VERSION = '2025-06-18'
const USER_AGENT = `gojiberry-cli/${VERSION}`
const DEFAULT_TIMEOUT_MS = 300_000
const API_KEY_HELP = 'Create an API key in app.gojiberry.ai → Settings → API → Create API Key.'

export class CliError extends Error {
  constructor(message, { code = 1, hint } = {}) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

class RpcError extends CliError {
  constructor(error) {
    super(`Gojiberry error: ${error?.message || 'unknown error'}`)
    this.rpc = error
  }
}

const usage = (message) => new CliError(message, { code: 2, hint: 'Run `gojiberry --help`.' })

const noCredentials = () =>
  new CliError('No Gojiberry credentials found.', {
    code: 3,
    hint: `Set GOJIBERRY_API_KEY to an API key, or run \`gojiberry auth:login\` on a computer with a browser. ${API_KEY_HELP}`,
  })

const refusedCredentials = (detail) =>
  new CliError(`Gojiberry refused the credentials (${detail}).`, {
    code: 3,
    hint: `Check GOJIBERRY_API_KEY, or run \`gojiberry auth:login\` again. ${API_KEY_HELP}`,
  })

// ---------------------------------------------------------------- credentials

export function configDir(env = process.env) {
  if (env.GOJIBERRY_CONFIG_DIR) return env.GOJIBERRY_CONFIG_DIR
  if (process.platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'gojiberry')
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gojiberry')
}

const credentialsFile = (env) => join(configDir(env), 'credentials.json')

export async function loadCredentials(env = process.env) {
  const apiKey = String(env.GOJIBERRY_API_KEY || '').trim()
  if (apiKey) return { type: 'apiKey', apiKey, source: 'GOJIBERRY_API_KEY' }
  let saved
  try {
    saved = JSON.parse(await readFile(credentialsFile(env), 'utf8'))
  } catch {
    return null
  }
  if (saved?.type === 'apiKey' && saved.apiKey) return { ...saved, source: credentialsFile(env) }
  if (saved?.type === 'oauth' && saved.accessToken) return { ...saved, source: credentialsFile(env) }
  return null
}

export async function saveCredentials(env, credentials) {
  const file = credentialsFile(env)
  const { source, ...data } = credentials
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  // writeFile only applies `mode` when it creates the file.
  await chmod(file, 0o600)
  return file
}

function describeCredentials(credentials) {
  if (credentials.type === 'apiKey') return `API key …${credentials.apiKey.slice(-4)} from ${credentials.source}`
  const until = credentials.expiresAt ? `, token valid until ${new Date(credentials.expiresAt).toISOString()}` : ''
  return `browser sign-in saved in ${credentials.source}${until}`
}

const isExpired = (credentials) =>
  credentials.type === 'oauth' && Boolean(credentials.expiresAt) && Date.now() > credentials.expiresAt - 60_000

// ----------------------------------------------------------------- MCP client

export class McpClient {
  constructor({ url = DEFAULT_MCP_URL, credentials, timeoutMs = DEFAULT_TIMEOUT_MS, onCredentials }) {
    this.url = url
    this.credentials = credentials
    this.timeoutMs = timeoutMs
    this.onCredentials = onCredentials
    this.sessionId = null
    this.protocolVersion = null
    this.serverInfo = null
    this.nextId = 1
    this.refreshed = false
  }

  headers(extra = {}) {
    const token = this.credentials.type === 'oauth' ? this.credentials.accessToken : this.credentials.apiKey
    const headers = {
      // Requests without a User-Agent are rejected with 403 before they reach Gojiberry.
      'user-agent': USER_AGENT,
      authorization: `Bearer ${token}`,
      ...extra,
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion
    return headers
  }

  async post(message) {
    if (isExpired(this.credentials) && !this.refreshed) await this.refresh()
    for (let attempt = 0; ; attempt++) {
      const res = await fetchWithTimeout(
        this.url,
        {
          method: 'POST',
          headers: this.headers({ 'content-type': 'application/json', accept: 'application/json, text/event-stream' }),
          body: JSON.stringify(message),
        },
        this.timeoutMs,
      )
      if (res.status === 429 && attempt < 3) {
        await discard(res)
        await sleep(retryAfterMs(res))
        continue
      }
      if (res.status === 401 && this.canRefresh()) {
        await discard(res)
        await this.refresh()
        continue
      }
      if (!res.ok) throw await httpError(res)
      const sessionId = res.headers.get('mcp-session-id')
      if (sessionId) this.sessionId = sessionId
      return res
    }
  }

  async request(method, params = {}) {
    const id = this.nextId++
    const res = await this.post({ jsonrpc: '2.0', id, method, params })
    const reply = await readReply(res, id)
    if (reply.error) throw new RpcError(reply.error)
    return reply.result
  }

  async notify(method) {
    await discard(await this.post({ jsonrpc: '2.0', method }))
  }

  async connect() {
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'gojiberry-cli', version: VERSION },
    })
    this.protocolVersion = result?.protocolVersion || PROTOCOL_VERSION
    this.serverInfo = result?.serverInfo ?? null
    await this.notify('notifications/initialized')
    return result
  }

  async listTools() {
    const tools = []
    let cursor
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {})
      tools.push(...(page?.tools ?? []))
      cursor = page?.nextCursor
    } while (cursor)
    return tools
  }

  callTool(name, args) {
    return this.request('tools/call', { name, arguments: args })
  }

  async close() {
    if (!this.sessionId) return
    try {
      await discard(await fetchWithTimeout(this.url, { method: 'DELETE', headers: this.headers() }, 5_000))
    } catch {}
  }

  canRefresh() {
    return !this.refreshed && this.credentials.type === 'oauth' && Boolean(this.credentials.refreshToken)
  }

  async refresh() {
    this.refreshed = true
    const current = this.credentials
    if (current.type !== 'oauth' || !current.refreshToken) {
      throw new CliError('The Gojiberry sign-in has expired.', {
        code: 3,
        hint: 'Run `gojiberry auth:login` again, or set GOJIBERRY_API_KEY.',
      })
    }
    const tokens = await tokenRequest(current.tokenEndpoint, {
      grant_type: 'refresh_token',
      refresh_token: current.refreshToken,
      client_id: current.clientId,
      client_secret: current.clientSecret,
      resource: current.resource,
    })
    this.credentials = { ...current, ...tokenFields(tokens, current.refreshToken) }
    await this.onCredentials?.(this.credentials)
  }
}

async function readReply(res, id) {
  const type = res.headers.get('content-type') || ''
  if (type.includes('text/event-stream')) {
    for await (const data of sseData(res.body)) {
      const reply = pickReply(parseJson(data), id)
      if (reply) return reply
    }
    throw new CliError('The Gojiberry server closed the stream without answering.')
  }
  const text = await res.text()
  const reply = pickReply(parseJson(text), id)
  if (!reply) throw new CliError(`Unexpected answer from the Gojiberry server: ${text.slice(0, 200)}`)
  return reply
}

function pickReply(message, id) {
  for (const item of Array.isArray(message) ? message : [message]) {
    if (item && item.id === id && ('result' in item || 'error' in item)) return item
  }
  return null
}

/** Yields the `data` payload of each server-sent event. */
export async function* sseData(stream) {
  const decoder = new TextDecoder()
  let buffer = ''
  let data = []
  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, '')
      buffer = buffer.slice(newline + 1)
      if (line === '') {
        if (data.length) yield data.join('\n')
        data = []
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''))
      }
    }
  }
  const last = (buffer + decoder.decode()).replace(/\r$/, '')
  if (last.startsWith('data:')) data.push(last.slice(5).replace(/^ /, ''))
  if (data.length) yield data.join('\n')
}

async function httpError(res) {
  const text = await res.text().catch(() => '')
  const data = parseJson(text)
  const detail =
    data?.error?.message ||
    data?.error_description ||
    data?.message ||
    (typeof data?.error === 'string' ? data.error : '') ||
    text.slice(0, 200).trim()
  const suffix = detail ? `: ${detail}` : ''
  if (res.status === 401) return refusedCredentials(`HTTP 401${suffix}`)
  if (res.status === 403) {
    return new CliError(`Gojiberry refused the request (HTTP 403${suffix}).`, {
      code: 3,
      hint: 'The Gojiberry account needs an active plan, and the key must belong to it.',
    })
  }
  if (res.status === 429) {
    return new CliError(`Gojiberry rate limit reached (HTTP 429${suffix}).`, {
      hint: 'The limit is 100 requests per minute per account. Wait a minute, then retry.',
    })
  }
  return new CliError(`Gojiberry server error (HTTP ${res.status}${suffix}).`)
}

async function fetchWithTimeout(url, init, ms) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw timeoutError(ms)
    throw new CliError(`Could not reach Gojiberry at ${url}: ${error?.cause?.code || error?.message}.`)
  }
}

const timeoutError = (ms) =>
  new CliError(`Gojiberry did not answer within ${Math.round(ms / 1000)} s.`, {
    hint: 'Retry, or raise the limit with --timeout <seconds>.',
  })

async function discard(res) {
  try {
    await res.body?.cancel()
  } catch {}
}

function retryAfterMs(res) {
  const seconds = Number(res.headers.get('retry-after'))
  return Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds : 5, 60) * 1000
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// ---------------------------------------------------------- browser sign-in

/**
 * OAuth 2.1 authorization code flow with PKCE and dynamic client registration,
 * the same sign-in remote MCP clients use. The browser is sent back to a
 * one-shot server on 127.0.0.1; on a headless machine the user can paste the
 * address the browser lands on instead.
 */
export async function login({
  url = DEFAULT_MCP_URL,
  openUrl = openInBrowser,
  log = (line) => process.stderr.write(`${line}\n`),
  pasteInput = process.stdin.isTTY ? process.stdin : null,
  timeoutMs = 300_000,
} = {}) {
  const meta = await discoverAuth(url)
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(16).toString('base64url')
  const callback = await startCallbackServer(state)
  try {
    // The firewall in front of mcp.gojiberry.ai rejects requests carrying a URL with an IP address.
    const redirectUri = `http://localhost:${callback.port}/callback`
    const client = await registerClient(meta.registration_endpoint, redirectUri)
    const authorizeUrl = new URL(meta.authorization_endpoint)
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      scope: 'mcp:tools',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource: url,
    }).toString()
    log('Sign in to Gojiberry and approve the connection:')
    log(authorizeUrl.href)
    if (pasteInput) log('If the browser runs on another machine, paste here the address it lands on.')
    openUrl(authorizeUrl.href)
    const code = await waitForCode(callback, state, pasteInput, log, timeoutMs)
    const tokens = await tokenRequest(meta.token_endpoint, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      client_secret: client.client_secret,
      code_verifier: verifier,
      resource: url,
    })
    return {
      type: 'oauth',
      ...tokenFields(tokens),
      clientId: client.client_id,
      ...(client.client_secret ? { clientSecret: client.client_secret } : {}),
      tokenEndpoint: meta.token_endpoint,
      resource: url,
    }
  } finally {
    callback.close()
  }
}

const signInUnavailable = (detail) =>
  new CliError(`Gojiberry browser sign-in is not available (${detail}).`, {
    code: 3,
    hint: `Use an API key instead: set GOJIBERRY_API_KEY. ${API_KEY_HELP}`,
  })

async function discoverAuth(url) {
  const resource = new URL(url)
  const resourcePath = resource.pathname === '/' ? '' : resource.pathname.replace(/\/$/, '')
  const protectedResource = await getJson(new URL(`/.well-known/oauth-protected-resource${resourcePath}`, resource.origin))
  const issuer = new URL(protectedResource?.authorization_servers?.[0] || resource.origin)
  const issuerPath = issuer.pathname === '/' ? '' : issuer.pathname.replace(/\/$/, '')
  const meta = await getJson(new URL(`/.well-known/oauth-authorization-server${issuerPath}`, issuer.origin))
  if (!meta?.authorization_endpoint || !meta?.token_endpoint || !meta?.registration_endpoint) {
    throw signInUnavailable('no OAuth metadata')
  }
  return meta
}

async function getJson(url) {
  try {
    const res = await fetchWithTimeout(url, { headers: { accept: 'application/json', 'user-agent': USER_AGENT } }, 30_000)
    return res.ok ? parseJson(await res.text()) : null
  } catch {
    return null
  }
}

async function registerClient(endpoint, redirectUri) {
  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT },
      body: JSON.stringify({
        client_name: 'Gojiberry CLI',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'mcp:tools',
      }),
    },
    30_000,
  )
  const data = parseJson(await res.text())
  if (!res.ok || !data?.client_id) throw signInUnavailable(`client registration answered HTTP ${res.status}`)
  return data
}

async function tokenRequest(endpoint, fields) {
  const body = new URLSearchParams(Object.entries(fields).filter(([, value]) => value != null && value !== ''))
  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      body,
    },
    30_000,
  )
  const data = parseJson(await res.text()) ?? {}
  if (!res.ok || !data.access_token) {
    throw new CliError(`Gojiberry sign-in failed: ${data.error_description || data.error || `HTTP ${res.status}`}.`, {
      code: 3,
      hint: 'Run `gojiberry auth:login` again, or set GOJIBERRY_API_KEY.',
    })
  }
  return data
}

function tokenFields(tokens, previousRefreshToken = null) {
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || previousRefreshToken,
    expiresAt: tokens.expires_in ? Date.now() + Number(tokens.expires_in) * 1000 : null,
  }
}

function codeFromRedirect(params, state) {
  if (params.get('error')) {
    throw new CliError(`Gojiberry sign-in was not completed: ${params.get('error_description') || params.get('error')}.`, {
      code: 3,
    })
  }
  if (params.get('state') !== state) {
    throw new CliError('The sign-in answer does not match this login attempt.', {
      code: 3,
      hint: 'Run `gojiberry auth:login` again.',
    })
  }
  return params.get('code')
}

const page = (title, text) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;line-height:1.5">` +
  `<h1>${title}</h1><p>${text}</p></body>`

async function startCallbackServer(state) {
  let settle
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  const handler = (req, res) => {
    const address = new URL(req.url, 'http://127.0.0.1')
    if (address.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    try {
      const code = codeFromRedirect(address.searchParams, state)
      if (!code) throw new CliError('The sign-in answer has no authorization code.', { code: 3 })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page('Gojiberry is connected', 'You can close this tab and go back to your terminal or agent.'))
      settle.resolve(code)
    } catch (error) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page('Gojiberry sign-in failed', 'Go back to your terminal for details.'))
      settle.reject(error)
    }
  }
  const servers = []
  const listen = (host, port) =>
    new Promise((resolve, reject) => {
      const server = createServer(handler)
      server.once('error', reject)
      server.listen(port, host, () => {
        servers.push(server)
        resolve(server.address().port)
      })
    })
  // Browsers may resolve `localhost` to either loopback address.
  const port = await listen('127.0.0.1', 0)
  await listen('::1', port).catch(() => {})
  return {
    port,
    result,
    close: () => {
      for (const server of servers) {
        server.closeAllConnections?.()
        server.close()
      }
    },
  }
}

async function waitForCode(callback, state, input, log, timeoutMs) {
  const waiters = [callback.result]
  let lines
  if (input) {
    lines = createInterface({ input })
    waiters.push(
      new Promise((resolve, reject) => {
        lines.on('line', (line) => {
          let params
          try {
            params = new URL(line.trim()).searchParams
          } catch {
            if (line.trim()) log('That is not an address. Paste the full address from the browser bar.')
            return
          }
          if (!params.get('code') && !params.get('error')) {
            log('That address has no sign-in code. Paste the address the browser lands on after you approve.')
            return
          }
          try {
            resolve(codeFromRedirect(params, state))
          } catch (error) {
            reject(error)
          }
        })
      }),
    )
  }
  let timer
  waiters.push(
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new CliError('Sign-in timed out.', { code: 3, hint: 'Run `gojiberry auth:login` again.' })),
        timeoutMs,
      )
    }),
  )
  try {
    return await Promise.race(waiters)
  } finally {
    clearTimeout(timer)
    lines?.close()
  }
}

function openInBrowser(url) {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? // cmd treats `&` as a command separator.
          ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]]
        : ['xdg-open', [url]]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  } catch {}
}

// -------------------------------------------------------------------- tools

/** Annotations win; tools without a readOnlyHint are read-only only if their name says so. */
export function isReadOnly(tool) {
  const hint = tool?.annotations?.readOnlyHint
  if (typeof hint === 'boolean') return hint
  return /^(list|get|search|download)_/.test(tool?.name || '')
}

/** Closest tool names, from tool objects or plain names: shared name words count most, then words of the description. */
export function suggest(name, tools) {
  const target = name.toLowerCase()
  const words = [...new Set(target.split(/[^a-z0-9]+/).filter(Boolean))]
  return tools
    .map((tool) => (typeof tool === 'string' ? { name: tool } : tool))
    .map((tool) => {
      const lower = tool.name.toLowerCase()
      const nameWords = lower.split(/[^a-z0-9]+/)
      const shared = words.filter((word) => nameWords.includes(word)).length
      const about = `${tool.title || ''} ${summary(tool.description)}`.toLowerCase()
      const mentioned = words.filter((word) => !nameWords.includes(word) && new RegExp(`\\b${word}`).test(about)).length
      return { name: tool.name, score: editDistance(target, lower) - shared * 3 - mentioned * 2 }
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
    .map((entry) => entry.name)
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1))
      diagonal = above
    }
  }
  return row[b.length]
}

function unknownTool(name, tools) {
  const closest = suggest(name, tools)
  return new CliError(`The Gojiberry server has no tool named "${name}".`, {
    code: 2,
    hint: `${closest.length ? `Closest: ${closest.join(', ')}. ` : ''}Run \`gojiberry tools\` for the full list.`,
  })
}

function summary(text = '') {
  const paragraph = String(text).trim().split(/\n\s*\n/)[0].replace(/\s+/g, ' ')
  if (paragraph.length <= 110) return paragraph
  return `${paragraph.slice(0, 107).replace(/\s+\S*$/, '').replace(/[\s.,;:]+$/, '')}...`
}

function pretty(text) {
  const value = parseJson(text)
  return value !== null && typeof value === 'object' ? JSON.stringify(value, null, 2) : text
}

function formatResult(result, flags) {
  if (flags.json) return JSON.stringify(result, null, 2)
  if (result?.structuredContent !== undefined) return JSON.stringify(result.structuredContent, null, 2)
  const parts = (result?.content ?? []).map((item) => {
    if (item.type === 'text') return pretty(item.text)
    if (item.type === 'resource' && typeof item.resource?.text === 'string') return pretty(item.resource.text)
    return JSON.stringify(item, null, 2)
  })
  return parts.length ? parts.join('\n') : JSON.stringify(result, null, 2)
}

const resultText = (result) =>
  (result?.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n')

/** API keys are only checked when a tool reaches the Gojiberry API, which then answers 401. */
const isAuthFailure = (result) => Boolean(result?.isError) && /\b401\b|unauthorized/i.test(resultText(result))

function accountLine(result) {
  const data = result?.structuredContent ?? parseJson(resultText(result))
  const user = data?.user ?? data
  if (!user || typeof user !== 'object') return null
  const name = user.name || [user.firstName, user.lastName].filter(Boolean).join(' ')
  return [name, user.email && `<${user.email}>`].filter(Boolean).join(' ') || null
}

/** Returns "Name <email>", or null when the server has no get_current_user tool. */
async function currentAccount(client, tools) {
  if (!tools.some((tool) => tool.name === 'get_current_user')) return null
  const result = await client.callTool('get_current_user', {})
  if (isAuthFailure(result)) throw refusedCredentials('HTTP 401 from the Gojiberry API')
  if (result?.isError) throw new CliError(`Gojiberry could not read the account: ${resultText(result) || 'unknown error'}`)
  return accountLine(result) || 'unknown'
}

// ------------------------------------------------------------------ commands

export function parseArgs(argv) {
  const flags = { json: false, yes: false, noBrowser: false, help: false, version: false }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = (name) => {
      const eq = arg.indexOf('=')
      if (eq !== -1) return arg.slice(eq + 1)
      const next = argv[++i]
      if (next === undefined) throw usage(`${name} needs a value.`)
      return next
    }
    const is = (name) => arg === name || arg.startsWith(`${name}=`)
    if (arg === '--') {
      positional.push(...argv.slice(i + 1))
      break
    } else if (arg === '--json') flags.json = true
    else if (arg === '--yes' || arg === '-y') flags.yes = true
    else if (arg === '--no-browser') flags.noBrowser = true
    else if (arg === '--help' || arg === '-h') flags.help = true
    else if (arg === '--version' || arg === '-v') flags.version = true
    else if (is('--search')) flags.search = value('--search')
    else if (is('--key')) flags.key = value('--key')
    else if (is('--args-file')) flags.argsFile = value('--args-file')
    else if (is('--timeout')) {
      flags.timeout = Number(value('--timeout'))
      if (!(flags.timeout > 0)) throw usage('--timeout needs a number of seconds.')
    } else if (arg.startsWith('--')) throw usage(`Unknown option ${arg}.`)
    else positional.push(arg)
  }
  return { flags, positional }
}

function parseObject(text, where) {
  const value = parseJson(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError(`${where} must be a JSON object, like '{"limit":20}'.`, { code: 2 })
  }
  return value
}

async function readStdin() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

export async function toolArguments(parts, flags = {}) {
  if (flags.argsFile) return parseObject(await readFile(flags.argsFile, 'utf8'), flags.argsFile)
  if (parts.length === 1 && parts[0] === '-') return parseObject(await readStdin(), 'Standard input')
  if (parts.length === 1 && /^\s*[[{]/.test(parts[0])) return parseObject(parts[0], 'The arguments')
  const args = {}
  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq <= 0) {
      throw new CliError(`Cannot read "${part}". Pass one JSON object, or key=value pairs.`, { code: 2 })
    }
    const raw = part.slice(eq + 1)
    const key = part.slice(0, eq)
    try {
      args[key] = JSON.parse(raw)
    } catch {
      args[key] = raw
    }
  }
  return args
}

const mcpUrl = (env) => env.GOJIBERRY_MCP_URL || DEFAULT_MCP_URL
const timeoutMs = (flags) => (flags.timeout ? flags.timeout * 1000 : DEFAULT_TIMEOUT_MS)

async function withClient(env, flags, credentials, fn) {
  const client = new McpClient({
    url: mcpUrl(env),
    credentials,
    timeoutMs: timeoutMs(flags),
    onCredentials: credentials.type === 'oauth' ? (updated) => saveCredentials(env, updated) : undefined,
  })
  try {
    await client.connect()
    return (await fn(client)) ?? 0
  } finally {
    await client.close()
  }
}

async function requireCredentials(env) {
  const credentials = await loadCredentials(env)
  if (!credentials) throw noCredentials()
  return credentials
}

async function toolsCommand(client, flags, out) {
  let tools = await client.listTools()
  if (flags.search) {
    const query = flags.search.toLowerCase()
    tools = tools.filter(
      (tool) => tool.name.toLowerCase().includes(query) || String(tool.description || '').toLowerCase().includes(query),
    )
  }
  if (flags.json) {
    out(JSON.stringify(tools, null, 2))
    return
  }
  const matching = flags.search ? ` matching "${flags.search}"` : ''
  out(`${tools.length} tool${tools.length === 1 ? '' : 's'}${matching}. read: free, call it directly. write: needs --yes, only after the user said yes.`)
  const width = Math.max(4, ...tools.map((tool) => tool.name.length))
  for (const tool of tools) {
    out(`${isReadOnly(tool) ? 'read ' : 'write'}  ${tool.name.padEnd(width)}  ${summary(tool.description)}`)
  }
}

async function schemaCommand(client, name, flags, out) {
  const tools = await client.listTools()
  const tool = tools.find((candidate) => candidate.name === name)
  if (!tool) throw unknownTool(name, tools)
  const access = isReadOnly(tool) ? 'read' : 'write'
  if (flags.json) {
    out(
      JSON.stringify(
        {
          name: tool.name,
          access,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        },
        null,
        2,
      ),
    )
    return
  }
  const { $schema, ...inputSchema } = tool.inputSchema ?? {}
  out(`${tool.name} (${access})\n`)
  out(`${String(tool.description || '').trim()}\n`)
  out('Input:')
  out(JSON.stringify(inputSchema, null, 2))
}

async function callCommand(client, name, args, flags, out, err) {
  let tools
  if (!flags.yes) {
    tools = await client.listTools()
    const tool = tools.find((candidate) => candidate.name === name)
    if (!tool) throw unknownTool(name, tools)
    if (!isReadOnly(tool)) {
      throw new CliError(`"${name}" is a write tool: it can change data, spend credits, or send messages.`, {
        code: 2,
        hint: 'Show the user exactly what this call will do (who, what, how many credits), wait for an explicit yes, then run the same command with --yes.',
      })
    }
  }
  const missing = async () => {
    tools ??= await client.listTools()
    return !tools.some((tool) => tool.name === name)
  }
  let result
  try {
    result = await client.callTool(name, args)
  } catch (error) {
    if (error instanceof RpcError && (await missing())) throw unknownTool(name, tools)
    throw error
  }
  // Unknown tools come back as an error result, not as a JSON-RPC error.
  if (result?.isError && (await missing())) throw unknownTool(name, tools)
  out(formatResult(result, flags))
  if (isAuthFailure(result)) throw refusedCredentials(`HTTP 401 from the Gojiberry API on ${name}`)
  if (result?.isError) {
    err(`gojiberry: ${name} returned an error (see above).`)
    return 1
  }
  return 0
}

async function statusCommand(env, flags, out) {
  const credentials = await requireCredentials(env)
  out(`Credentials: ${describeCredentials(credentials)}`)
  return withClient(env, flags, credentials, async (client) => {
    const tools = await client.listTools()
    const server = client.serverInfo?.name
      ? ` (${client.serverInfo.name}${client.serverInfo.version ? ` ${client.serverInfo.version}` : ''})`
      : ''
    out(`Server: ${client.url}${server}`)
    out(`Connected: ${tools.length} tools available.`)
    const account = await currentAccount(client, tools)
    if (account) out(`Account: ${account}`)
  })
}

async function loginCommand(env, flags, out, err) {
  let credentials
  if (flags.key !== undefined) {
    const apiKey = String(flags.key).trim()
    if (!apiKey) throw usage('--key needs an API key.')
    credentials = { type: 'apiKey', apiKey }
  } else {
    credentials = await login({ url: mcpUrl(env), openUrl: flags.noBrowser ? () => {} : openInBrowser, log: err })
  }
  let count = 0
  let account = null
  await withClient(env, flags, credentials, async (client) => {
    const tools = await client.listTools()
    count = tools.length
    account = await currentAccount(client, tools)
    credentials = client.credentials
  })
  const file = await saveCredentials(env, credentials)
  out(`Signed in${account ? ` as ${account}` : ''}: ${count} Gojiberry tools available. Credentials saved in ${file}.`)
  if (String(env.GOJIBERRY_API_KEY || '').trim()) err('Note: GOJIBERRY_API_KEY is set, and it takes priority over the saved credentials.')
}

async function logoutCommand(env, out) {
  const saved = await loadCredentials({ ...env, GOJIBERRY_API_KEY: '' })
  await rm(credentialsFile(env), { force: true })
  out('Signed out: the saved Gojiberry credentials are deleted.')
  if (saved?.type === 'oauth') out('To revoke the access itself, delete its MCP key in app.gojiberry.ai → Settings → API.')
}

function help(env) {
  return `Gojiberry CLI ${VERSION}
Find B2B leads that show buying signals, and run LinkedIn and email outreach,
from a terminal or an AI agent.

Usage: gojiberry <command> [options]

Commands
  tools [--search <text>]     List the tools on the Gojiberry server, marked read or write
  schema <tool>               Show what a tool does, costs, and takes as input
  call <tool> [<json>|-|key=value ...] [--yes] [--args-file <path>]
                              Run a tool. Write tools need --yes, after the user said yes
  auth:status                 Show the credentials in use and test the connection
  auth:login [--key <key>] [--no-browser]
                              Sign in with the browser, or save an API key
  auth:logout                 Delete the saved credentials

Options
  --json             Print raw JSON
  --timeout <sec>    Request timeout in seconds (default ${DEFAULT_TIMEOUT_MS / 1000})
  -h, --help         Show this help
  -v, --version      Show the version

Credentials
  GOJIBERRY_API_KEY wins when it is set. ${API_KEY_HELP}
  Otherwise the CLI uses what \`gojiberry auth:login\` saved in ${credentialsFile(env)}.

Examples
  gojiberry tools --search lead
  gojiberry call search_leads '{"jobTitle":["Head of Sales"],"location":["France"],"limit":25}'
  gojiberry call reveal_leads '{"ids":[1234567890],"listId":321}' --yes

Docs: https://dev.gojiberry.ai/mcp-server`
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const out = (line) => {
    process.stdout.write(`${line}\n`)
  }
  const err = (line) => {
    process.stderr.write(`${line}\n`)
  }
  try {
    const { flags, positional } = parseArgs(argv)
    const [command, ...rest] = positional
    if (flags.version || command === 'version') {
      out(VERSION)
      return 0
    }
    if (flags.help || !command || command === 'help') {
      out(help(env))
      return 0
    }
    switch (command) {
      case 'tools':
        return await withClient(env, flags, await requireCredentials(env), (client) => toolsCommand(client, flags, out))
      case 'schema': {
        if (!rest[0]) throw usage('schema needs a tool name, for example `gojiberry schema search_leads`.')
        return await withClient(env, flags, await requireCredentials(env), (client) => schemaCommand(client, rest[0], flags, out))
      }
      case 'call': {
        const [name, ...parts] = rest
        if (!name) throw usage('call needs a tool name, for example `gojiberry call list_contacts \'{"limit":20}\'`.')
        const args = await toolArguments(parts, flags)
        return await withClient(env, flags, await requireCredentials(env), (client) =>
          callCommand(client, name, args, flags, out, err),
        )
      }
      case 'auth:status':
      case 'status':
        return await statusCommand(env, flags, out)
      case 'auth:login':
      case 'login':
        await loginCommand(env, flags, out, err)
        return 0
      case 'auth:logout':
      case 'logout':
        await logoutCommand(env, out)
        return 0
      default:
        throw usage(`Unknown command "${command}".`)
    }
  } catch (error) {
    const failure =
      error instanceof CliError
        ? error
        : error?.name === 'TimeoutError'
          ? timeoutError(timeoutMs({}))
          : new CliError(error?.message || String(error))
    err(`gojiberry: ${failure.message}`)
    if (failure.hint) err(failure.hint)
    return failure.code
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) process.exitCode = await main()
