const net = require('net')
const { rateLimit, RateLimitRequestHandler } = require('express-rate-limit')
const Logger = require('../Logger')

/**
 * Factory for creating authentication rate limiters
 */
class RateLimiterFactory {
  static DEFAULT_WINDOW_MS = 10 * 60 * 1000 // 10 minutes
  static DEFAULT_MAX = 40 // 40 attempts
  static UNKNOWN_IP_KEY = 'unknown-ip'
  static UNKNOWN_USER_KEY = 'unknown-user'

  constructor() {
    this.authRateLimiter = null
    this.passwordChangeRateLimiter = null
    this.disabledLimiter = null
  }

  /**
   * Collapse an IPv6 address to its `/64` prefix so rotating host bits cannot bypass rate limits.
   *
   * @param {string} ip
   * @returns {string}
   */
  normalizeIpv6To64(ip) {
    let working = ip.toLowerCase()
    const lastColon = working.lastIndexOf(':')
    if (working.includes('.') && lastColon !== -1) {
      const ipv4Part = working.slice(lastColon + 1)
      const octets = ipv4Part.split('.').map(Number)
      if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const high = ((octets[0] << 8) | octets[1]).toString(16)
        const low = ((octets[2] << 8) | octets[3]).toString(16)
        working = `${working.slice(0, lastColon + 1)}${high}:${low}`
      }
    }

    const [headRaw, tailRaw = ''] = working.split('::')
    const head = headRaw ? headRaw.split(':').filter(Boolean) : []
    const tail = tailRaw ? tailRaw.split(':').filter(Boolean) : []
    const missing = Math.max(0, 8 - head.length - tail.length)
    const full = working.includes('::') ? [...head, ...Array(missing).fill('0'), ...tail] : head
    const prefix = full.slice(0, 4).map((group) => group.replace(/^0+/, '') || '0')
    return `${prefix.join(':')}::/64`
  }

  /**
   * Resolve client IP from Express `req.ip` (socket address unless TRUST_PROXY is enabled).
   * Maps IPv4-mapped IPv6 to IPv4 and groups IPv6 clients by `/64` prefix.
   *
   * @param {import('express').Request} req
   * @returns {string}
   */
  getClientIpKey(req) {
    const rawIp = req.ip || req.socket?.remoteAddress || ''
    if (!rawIp || typeof rawIp !== 'string') {
      return RateLimiterFactory.UNKNOWN_IP_KEY
    }
    let ip = rawIp.trim()
    const zoneIndex = ip.indexOf('%')
    if (zoneIndex !== -1) {
      ip = ip.slice(0, zoneIndex)
    }
    if (ip.toLowerCase().startsWith('::ffff:')) {
      return ip.slice(7)
    }
    if (net.isIPv6(ip)) {
      return this.normalizeIpv6To64(ip)
    }
    return ip
  }

  /**
   * Shared window, max, and message. Null when rate limiting is disabled.
   * @returns {{ windowMs: number, max: number, message: string } | null}
   */
  getLimiterConfig() {
    // Disable by setting max to 0
    if (process.env.RATE_LIMIT_AUTH_MAX === '0') {
      return null
    }

    let windowMs = RateLimiterFactory.DEFAULT_WINDOW_MS
    if (parseInt(process.env.RATE_LIMIT_AUTH_WINDOW) > 0) {
      windowMs = parseInt(process.env.RATE_LIMIT_AUTH_WINDOW)
    }

    let max = RateLimiterFactory.DEFAULT_MAX
    if (parseInt(process.env.RATE_LIMIT_AUTH_MAX) > 0) {
      max = parseInt(process.env.RATE_LIMIT_AUTH_MAX)
    }

    let message = 'Too many authentication requests'
    if (process.env.RATE_LIMIT_AUTH_MESSAGE) {
      message = process.env.RATE_LIMIT_AUTH_MESSAGE
    }

    return { windowMs, max, message }
  }

  /**
   * Log non-default limiter settings once per process.
   * @param {{ windowMs: number, max: number }} config
   */
  logCustomLimiterConfig(config) {
    if (this.loggedCustomConfig) return
    this.loggedCustomConfig = true

    if (config.windowMs !== RateLimiterFactory.DEFAULT_WINDOW_MS) {
      Logger.info(`[RateLimiterFactory] Authentication rate limiting window set to ${config.windowMs}ms by ENV variable`)
    }
    if (config.max !== RateLimiterFactory.DEFAULT_MAX) {
      Logger.info(`[RateLimiterFactory] Authentication rate limiting max set to ${config.max} by ENV variable`)
    }
  }

  /**
   * @returns {RateLimitRequestHandler}
   */
  getDisabledLimiter() {
    if (!this.disabledLimiter) {
      this.disabledLimiter = (req, res, next) => next()
    }
    return this.disabledLimiter
  }

  /**
   * @param {{ windowMs: number, max: number, message: string }} config
   * @param {(req: import('express').Request) => string} keyGenerator
   * @returns {RateLimitRequestHandler}
   */
  createLimiter(config, keyGenerator) {
    return rateLimit({
      windowMs: config.windowMs,
      max: config.max,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator,
      skipSuccessfulRequests: true,
      validate: {
        xForwardedForHeader: false
      },
      handler: (req, res) => {
        const userAgent = req.get('User-Agent') || 'Unknown'
        const endpoint = req.path
        const method = req.method
        const userId = req.user?.id
        const subjectLabel = userId ? `, User: ${userId}` : `, IP: ${this.getClientIpKey(req)}`

        Logger.warn(`[RateLimiter] Rate limit exceeded - Endpoint: ${method} ${endpoint}${subjectLabel}, User-Agent: ${userAgent}`)

        res.status(429).json({
          error: config.message
        })
      }
    })
  }

  /**
   * Get the authentication rate limiter
   * @returns {RateLimitRequestHandler}
   */
  getAuthRateLimiter() {
    if (this.authRateLimiter) {
      return this.authRateLimiter
    }

    const config = this.getLimiterConfig()
    if (!config) {
      Logger.info(`[RateLimiterFactory] Authentication rate limiting disabled by ENV variable`)
      this.authRateLimiter = this.getDisabledLimiter()
      return this.authRateLimiter
    }

    this.logCustomLimiterConfig(config)

    // Key failed local logins by Express req.ip (socket address unless TRUST_PROXY is explicitly enabled)
    // so spoofed headers are ignored by default and distinct IPs do not lock each other out.
    this.authRateLimiter = this.createLimiter(config, (req) => this.getClientIpKey(req))

    Logger.debug(`[RateLimiterFactory] Created auth rate limiter: ${config.max} failed attempts per ${config.windowMs / 1000 / 60} minutes`)

    return this.authRateLimiter
  }

  /**
   * Failed current-password checks on PATCH /me/password, keyed by the authenticated user.
   * @returns {RateLimitRequestHandler}
   */
  getPasswordChangeRateLimiter() {
    if (this.passwordChangeRateLimiter) {
      return this.passwordChangeRateLimiter
    }

    const config = this.getLimiterConfig()
    if (!config) {
      this.passwordChangeRateLimiter = this.getDisabledLimiter()
      return this.passwordChangeRateLimiter
    }

    this.logCustomLimiterConfig(config)

    this.passwordChangeRateLimiter = this.createLimiter(config, (req) => {
      const userId = req.user?.id
      return userId ? String(userId) : RateLimiterFactory.UNKNOWN_USER_KEY
    })

    Logger.debug(`[RateLimiterFactory] Created password change rate limiter: ${config.max} failed attempts per ${config.windowMs / 1000 / 60} minutes`)

    return this.passwordChangeRateLimiter
  }
}

module.exports = new RateLimiterFactory()
