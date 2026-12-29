const Path = require('path')
const querystring = require('querystring')

/**
 * Parse a query string into string values. If a key is repeated, use the first value.
 * https://nodejs.org/api/querystring.html#querystringparsestr-sep-eq-options
 *
 * @param {string} str
 * @returns {Record<string, string>}
 */
function parseQueryString(str) {
  const query = querystring.parse(str)
  for (const key of Object.keys(query)) {
    if (Array.isArray(query[key])) {
      query[key] = query[key][0]
    }
  }
  return query
}

/**
 * Whether the request was made over HTTPS.
 * Uses Express `req.secure` and `x-forwarded-proto`
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isRequestSecure(req) {
  if (req.secure) return true
  const xfp = (req.get('x-forwarded-proto') || '').toLowerCase()
  // Nginx Proxy Manager sends "http, https"; see https://github.com/advplyr/audiobookshelf/pull/4635
  return (
    xfp === 'https' ||
    xfp
      .split(',')
      .map((s) => s.trim())
      .includes('https')
  )
}

/**
 * @param {import('express').Request} req
 * @returns {'https' | 'http'}
 */
function getRequestProtocol(req) {
  return isRequestSecure(req) ? 'https' : 'http'
}

/**
 * @param {import('express').Request} req
 * @returns {{ protocol: 'https' | 'http', host: string, origin: string }}
 */
function getRequestOrigin(req) {
  const protocol = getRequestProtocol(req)
  const host = req.get('host')
  return { protocol, host, origin: `${protocol}://${host}` }
}

const MAX_RSC_PARAM_LENGTH = 128
const MAX_HOST_LENGTH = 255

/**
 * Returns true when TRUST_PROXY is explicitly set to "true", which is overly permissive.
 *
 * @param {string | undefined | null} rawValue
 * @returns {boolean}
 */
function isPermissiveTrustProxyInput(rawValue) {
  return typeof rawValue === 'string' && rawValue.trim().toLowerCase() === 'true'
}

/**
 * Parse TRUST_PROXY env var for Express `app.set('trust proxy', ...)`.
 * Clamps `"true"` to `1` hop so Express never trusts arbitrary spoofed `X-Forwarded-For` entries.
 *
 * @param {string | undefined | null} rawValue
 * @returns {boolean | number | string}
 */
function parseTrustProxy(rawValue) {
  if (rawValue === undefined || rawValue === null) return false
  const trimmed = String(rawValue).trim()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  if (lower === 'false' || lower === '0') return false
  if (lower === 'true') return 1
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  return trimmed
}

/**
 * Validate a forwarded host header value (`host`, `host:port`, `[ipv6]`, or `[ipv6]:port`).
 *
 * @param {unknown} host
 * @returns {boolean}
 */
function isValidForwardedHost(host) {
  if (typeof host !== 'string' || !host || host.length > MAX_HOST_LENGTH) return false
  if (/[\s@/\\?#\x00-\x1f\x7f]/.test(host)) return false

  let portStr = null
  if (host.startsWith('[')) {
    const ipv6Match = host.match(/^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/)
    if (!ipv6Match) return false
    portStr = ipv6Match[2] || null
  } else {
    const hostMatch = host.match(/^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/)
    if (!hostMatch) return false
    const hostname = hostMatch[1]
    if (hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..')) return false
    portStr = hostMatch[2] || null
  }

  if (portStr !== null) {
    const port = Number(portStr)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  }
  return true
}

/**
 * Sanitize x-forwarded-host and x-forwarded-proto before requests reach the embedded Next.js client.
 * Strips both headers from untrusted peers and keeps only the rightmost proxy-appended entry when trusted.
 *
 * @param {import('express').Application} app
 * @returns {import('express').RequestHandler}
 */
function sanitizeProxyHeadersMiddleware(app) {
  return (req, res, next) => {
    const trustProxyFn = typeof app.get === 'function' ? app.get('trust proxy fn') : null
    const remoteAddr = req.socket?.remoteAddress || ''
    const isTrustedPeer = typeof trustProxyFn === 'function' ? Boolean(trustProxyFn(remoteAddr, 0)) : false

    if (!isTrustedPeer) {
      delete req.headers['x-forwarded-host']
      delete req.headers['x-forwarded-proto']
      return next()
    }

    if (req.headers['x-forwarded-host'] !== undefined) {
      const rawHost = Array.isArray(req.headers['x-forwarded-host']) ? req.headers['x-forwarded-host'].join(',') : String(req.headers['x-forwarded-host'])
      const hosts = rawHost
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const trustedHost = hosts.length ? hosts[hosts.length - 1] : ''
      if (isValidForwardedHost(trustedHost)) {
        req.headers['x-forwarded-host'] = trustedHost
      } else {
        delete req.headers['x-forwarded-host']
      }
    }

    if (req.headers['x-forwarded-proto'] !== undefined) {
      const rawProto = Array.isArray(req.headers['x-forwarded-proto']) ? req.headers['x-forwarded-proto'].join(',') : String(req.headers['x-forwarded-proto'])
      const tokens = rawProto
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
      const trustedProto = tokens.length ? tokens[tokens.length - 1] : ''
      if (trustedProto === 'http' || trustedProto === 'https') {
        req.headers['x-forwarded-proto'] = trustedProto
      } else {
        delete req.headers['x-forwarded-proto']
      }
    }

    next()
  }
}

/**
 * Decode percent-encoding (up to 2 passes) and normalize dot/duplicate/trailing slashes.
 * Returns null if percent-encoding is malformed.
 *
 * @param {string} rawPath
 * @returns {string | null}
 */
function normalizeRequestPathname(rawPath) {
  let decoded = typeof rawPath === 'string' ? rawPath.split('?')[0] : ''
  for (let i = 0; i < 2; i++) {
    let nextDecoded
    try {
      nextDecoded = decodeURIComponent(decoded)
    } catch {
      return null
    }
    if (nextDecoded === decoded) break
    decoded = nextDecoded
  }

  decoded = decoded.replace(/\\/g, '/')
  let normalized = Path.posix.normalize(decoded).replace(/\/+/g, '/').toLowerCase()
  if (!normalized.startsWith('/')) {
    normalized = `/${normalized}`
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

/**
 * Guard the embedded React client's /internal-api/refresh route against unbounded `_rsc` map growth
 * triggered by unauthenticated or malformed requests, including dot-segment and encoded path variants.
 *
 * @param {(token: unknown) => Object | null} verifyRefreshToken
 * @returns {import('express').RequestHandler}
 */
function createRefreshRscGuardMiddleware(verifyRefreshToken) {
  return (req, res, next) => {
    const rscParam = req.query?._rsc
    if (rscParam === undefined) {
      return next()
    }

    const rawPath = req.path || (typeof req.url === 'string' ? req.url.split('?')[0] : '')
    const normalizedPath = normalizeRequestPathname(rawPath)
    if (normalizedPath === null) {
      return res.status(400).json({ error: 'Invalid request' })
    }

    if (normalizedPath !== '/internal-api/refresh' && !normalizedPath.endsWith('/internal-api/refresh')) {
      return next()
    }

    if (typeof rscParam !== 'string' || rscParam.length > MAX_RSC_PARAM_LENGTH) {
      return res.status(400).json({ error: 'Invalid request' })
    }

    const refreshToken = req.cookies?.refresh_token
    if (typeof refreshToken !== 'string' || !verifyRefreshToken(refreshToken)) {
      res.clearCookie('access_token', { path: '/' })
      res.clearCookie('refresh_token', { path: '/' })
      if (req.headers?.accept === 'application/json') {
        return res.status(401).json({ error: 'Token refresh failed' })
      }
      return res.redirect(302, `${global.RouterBasePath || ''}/login?error=${encodeURIComponent('Token refresh failed')}`)
    }

    next()
  }
}

module.exports = {
  isRequestSecure,
  getRequestProtocol,
  getRequestOrigin,
  isPermissiveTrustProxyInput,
  parseTrustProxy,
  isValidForwardedHost,
  sanitizeProxyHeadersMiddleware,
  normalizeRequestPathname,
  createRefreshRscGuardMiddleware,
  parseQueryString
}
