const http = require('node:http')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')

const HOST = '127.0.0.1'
const PORT = 8888
const REDIRECT_URI = `http://${HOST}:${PORT}/callback`
const configPath = path.join(__dirname, 'config.json')
const STATE_COOKIE = 'spotify_auth_state'
const STATE_TTL_MS = 10 * 60 * 1000

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw new Error(`Could not read config.json: ${error.message}`)
  }
}

function saveConfig(config) {
  const tempPath = `${configPath}.${process.pid}.tmp`
  fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  fs.chmodSync(tempPath, 0o600)
  fs.renameSync(tempPath, configPath)
  fs.chmodSync(configPath, 0o600)
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise(resolve => rl.question(question, answer => {
    rl.close()
    resolve(answer.trim())
  }))
}

async function ensureCredentials() {
  const config = loadConfig()
  if (!config.id) config.id = await prompt('Spotify Client ID: ')
  if (!config.secret) config.secret = await prompt('Spotify Client Secret: ')
  if (!config.id || !config.secret) throw new Error('Spotify Client ID and Client Secret are required.')
  saveConfig(config)
  return config
}

async function getToken(code, clientId, clientSecret) {
  const body = new URLSearchParams({
    code,
    redirect_uri: REDIRECT_URI,
    grant_type: 'authorization_code',
  })
  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
    },
    body,
    signal: AbortSignal.timeout(15000),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error_description || data.error || `Spotify returned ${response.status}`)
  return data
}

function send(res, status, message, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    ...headers,
  })
  res.end(message)
}

function getCookie(req, name) {
  const cookieHeader = req.headers.cookie || ''
  for (const part of cookieHeader.split(';')) {
    const [key, ...valueParts] = part.trim().split('=')
    if (key === name) return valueParts.join('=')
  }
  return ''
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer)
}

async function start() {
  const config = await ensureCredentials()
  let pendingState = null
  let stateExpiresAt = 0

  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url, `http://${HOST}:${PORT}`)

    if (req.method === 'GET' && requestUrl.pathname === '/login') {
      pendingState = crypto.randomBytes(32).toString('hex')
      stateExpiresAt = Date.now() + STATE_TTL_MS
      const authorizeUrl = new URL('https://accounts.spotify.com/authorize')
      authorizeUrl.search = new URLSearchParams({
        response_type: 'code',
        client_id: config.id,
        scope: ['user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing'].join(' '),
        redirect_uri: REDIRECT_URI,
        state: pendingState,
      }).toString()
      res.writeHead(302, {
        Location: authorizeUrl.toString(),
        'Cache-Control': 'no-store',
        'Set-Cookie': `${STATE_COOKIE}=${pendingState}; HttpOnly; SameSite=Lax; Path=/callback; Max-Age=600`,
        'Referrer-Policy': 'no-referrer',
      })
      res.end()
      return
    }

    if (req.method === 'GET' && requestUrl.pathname === '/callback') {
      const state = requestUrl.searchParams.get('state') || ''
      const cookieState = getCookie(req, STATE_COOKIE)
      const valid = Boolean(pendingState && Date.now() <= stateExpiresAt && state && cookieState &&
        safeEqual(state, pendingState) && safeEqual(cookieState, pendingState))
      pendingState = null
      stateExpiresAt = 0
      const clearCookie = `${STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/callback; Max-Age=0`
      if (!valid) {
        send(res, 400, 'Authorization failed: invalid or expired state.', { 'Set-Cookie': clearCookie })
        return
      }
      const code = requestUrl.searchParams.get('code')
      if (!code) {
        send(res, 400, 'Authorization failed.', { 'Set-Cookie': clearCookie })
        return
      }
      try {
        const tokenData = await getToken(code, config.id, config.secret)
        if (!tokenData.refresh_token) throw new Error('Spotify did not return a refresh token.')
        const updatedConfig = { ...loadConfig(), refresh_token: tokenData.refresh_token }
        delete updatedConfig.code
        saveConfig(updatedConfig)
        send(res, 200, 'Authorization successful. Refresh token saved to config.json.', { 'Set-Cookie': clearCookie })
        console.log('Refresh token saved to config.json')
      } catch (error) {
        console.error('Spotify authorization failed:', error.message)
        send(res, 502, 'Authorization failed while exchanging the code with Spotify.', { 'Set-Cookie': clearCookie })
      }
      return
    }

    send(res, 404, 'Not found.')
  })

  server.listen(PORT, HOST, () => {
    console.log(`Listening on http://${HOST}:${PORT}`)
    console.log('Open http://127.0.0.1:8888/login to authorize with Spotify.')
  })
}

start().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
