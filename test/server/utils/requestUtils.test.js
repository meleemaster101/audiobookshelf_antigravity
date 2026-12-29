const { expect } = require('chai')
const express = require('express')
const http = require('http')
const sinon = require('sinon')

const jwt = require('../../../server/libs/jsonwebtoken')
const TokenManager = require('../../../server/auth/TokenManager')
const { isRequestSecure, getRequestProtocol, getRequestOrigin, parseQueryString, isPermissiveTrustProxyInput, parseTrustProxy, isValidForwardedHost, sanitizeProxyHeadersMiddleware, normalizeRequestPathname, createRefreshRscGuardMiddleware } = require('../../../server/utils/requestUtils')

function mockReq({ secure = false, host = 'books.example.com', xForwardedProto = null } = {}) {
  return {
    secure,
    get(header) {
      if (header === 'host') return host
      if (header === 'x-forwarded-proto') return xForwardedProto
      return null
    }
  }
}

describe('requestUtils', () => {
  it('isRequestSecure uses req.secure', () => {
    expect(isRequestSecure(mockReq({ secure: true }))).to.equal(true)
    expect(isRequestSecure(mockReq({ secure: false }))).to.equal(false)
  })

  it('isRequestSecure uses x-forwarded-proto', () => {
    expect(isRequestSecure(mockReq({ xForwardedProto: 'https' }))).to.equal(true)
    expect(isRequestSecure(mockReq({ xForwardedProto: 'http' }))).to.equal(false)
    expect(isRequestSecure(mockReq({ xForwardedProto: 'http, https' }))).to.equal(true)
  })

  it('getRequestProtocol returns https or http', () => {
    expect(getRequestProtocol(mockReq({ secure: true }))).to.equal('https')
    expect(getRequestProtocol(mockReq())).to.equal('http')
  })

  it('getRequestOrigin builds origin from protocol and host', () => {
    expect(getRequestOrigin(mockReq({ secure: true }))).to.deep.equal({
      protocol: 'https',
      host: 'books.example.com',
      origin: 'https://books.example.com'
    })
  })

  it('parseTrustProxy handles booleans (clamping true to 1), hop counts, empty values, and subnets', () => {
    expect(parseTrustProxy(undefined)).to.equal(false)
    expect(parseTrustProxy('')).to.equal(false)
    expect(parseTrustProxy('false')).to.equal(false)
    expect(parseTrustProxy('FALSE')).to.equal(false)
    expect(parseTrustProxy('0')).to.equal(false)
    expect(parseTrustProxy('true')).to.equal(1)
    expect(parseTrustProxy('TRUE')).to.equal(1)
    expect(isPermissiveTrustProxyInput('true')).to.equal(true)
    expect(isPermissiveTrustProxyInput(' TRUE ')).to.equal(true)
    expect(isPermissiveTrustProxyInput('1')).to.equal(false)
    expect(parseTrustProxy('1')).to.equal(1)
    expect(parseTrustProxy('2')).to.equal(2)
    expect(parseTrustProxy('loopback')).to.equal('loopback')
    expect(parseTrustProxy('10.0.0.0/8')).to.equal('10.0.0.0/8')
  })

  it('isValidForwardedHost accepts valid hosts and rejects injection payloads', () => {
    expect(isValidForwardedHost('books.example.com')).to.equal(true)
    expect(isValidForwardedHost('books.example.com:8443')).to.equal(true)
    expect(isValidForwardedHost('[::1]:3333')).to.equal(true)
    expect(isValidForwardedHost('evil.com/path')).to.equal(false)
    expect(isValidForwardedHost('user@evil.com')).to.equal(false)
    expect(isValidForwardedHost('evil.com:99999')).to.equal(false)
    expect(isValidForwardedHost('..evil.com')).to.equal(false)
  })

  it('normalizeRequestPathname decodes and normalizes dot segments, slashes, and casing', () => {
    expect(normalizeRequestPathname('/internal-api/./refresh')).to.equal('/internal-api/refresh')
    expect(normalizeRequestPathname('/x/../internal-api/refresh/')).to.equal('/internal-api/refresh')
    expect(normalizeRequestPathname('/internal-api%2frefresh')).to.equal('/internal-api/refresh')
    expect(normalizeRequestPathname('/INTERNAL-API/REFRESH')).to.equal('/internal-api/refresh')
    expect(normalizeRequestPathname('/internal-api/%ZZrefresh')).to.equal(null)
  })

  describe('sanitizeProxyHeadersMiddleware', () => {
    it('strips both x-forwarded-host and x-forwarded-proto when trust proxy is disabled', () => {
      const app = express()
      const middleware = sanitizeProxyHeadersMiddleware(app)
      const req = {
        socket: { remoteAddress: '203.0.113.5' },
        headers: {
          'x-forwarded-host': 'evil.example.com',
          'x-forwarded-proto': 'https'
        }
      }
      const next = sinon.spy()

      middleware(req, {}, next)

      expect(next.calledOnce).to.be.true
      expect(req.headers['x-forwarded-host']).to.be.undefined
      expect(req.headers['x-forwarded-proto']).to.be.undefined
    })

    it('keeps rightmost proxy-appended host/proto and drops malformed rightmost values when trusted', () => {
      const app = express()
      app.set('trust proxy', 1)
      const middleware = sanitizeProxyHeadersMiddleware(app)

      const validReq = {
        socket: { remoteAddress: '10.0.0.1' },
        headers: {
          'x-forwarded-host': 'evil.example.com, books.example.com:443',
          'x-forwarded-proto': 'http, https'
        }
      }
      middleware(validReq, {}, () => {})
      expect(validReq.headers['x-forwarded-host']).to.equal('books.example.com:443')
      expect(validReq.headers['x-forwarded-proto']).to.equal('https')

      const spoofedProtoReq = {
        socket: { remoteAddress: '10.0.0.1' },
        headers: {
          'x-forwarded-proto': 'https, http'
        }
      }
      middleware(spoofedProtoReq, {}, () => {})
      expect(spoofedProtoReq.headers['x-forwarded-proto']).to.equal('http')

      for (const badHost of ['evil.com/path', 'user@evil.com', 'evil.com?x=1']) {
        const badReq = {
          socket: { remoteAddress: '10.0.0.1' },
          headers: {
            'x-forwarded-host': badHost,
            'x-forwarded-proto': 'https://evil.com'
          }
        }
        middleware(badReq, {}, () => {})
        expect(badReq.headers['x-forwarded-host']).to.be.undefined
        expect(badReq.headers['x-forwarded-proto']).to.be.undefined
      }
    })
  })

  describe('createRefreshRscGuardMiddleware', () => {
    const previousSecret = TokenManager.TokenSecret
    const previousBasePath = global.RouterBasePath

    beforeEach(() => {
      TokenManager.TokenSecret = 'test-refresh-secret'
      global.RouterBasePath = '/audiobookshelf'
    })

    afterEach(() => {
      TokenManager.TokenSecret = previousSecret
      global.RouterBasePath = previousBasePath
    })

    function createFakeRes() {
      return {
        status: sinon.stub().returnsThis(),
        json: sinon.spy(),
        redirect: sinon.spy(),
        clearCookie: sinon.spy()
      }
    }

    it('passes through when _rsc query param is absent', () => {
      const guard = createRefreshRscGuardMiddleware(TokenManager.verifyRefreshToken)
      const next = sinon.spy()
      guard({ path: '/internal-api/refresh', query: {}, cookies: {}, headers: {} }, createFakeRes(), next)
      expect(next.calledOnce).to.be.true
    })

    it('rejects oversized _rsc query params with 400', () => {
      const guard = createRefreshRscGuardMiddleware(TokenManager.verifyRefreshToken)
      const res = createFakeRes()
      const next = sinon.spy()
      guard({ path: '/internal-api/refresh', query: { _rsc: 'a'.repeat(129) }, cookies: {}, headers: {} }, res, next)
      expect(next.called).to.be.false
      expect(res.status.calledOnceWith(400)).to.be.true
      expect(res.json.calledOnceWith({ error: 'Invalid request' })).to.be.true
    })

    it('rejects unauthenticated _rsc refresh requests before reaching Next.js', () => {
      const guard = createRefreshRscGuardMiddleware(TokenManager.verifyRefreshToken)

      const jsonRes = createFakeRes()
      const next1 = sinon.spy()
      guard({ path: '/internal-api/refresh', query: { _rsc: 'abc' }, cookies: { refresh_token: 'not-a-jwt' }, headers: { accept: 'application/json' } }, jsonRes, next1)
      expect(next1.called).to.be.false
      expect(jsonRes.clearCookie.calledWith('access_token', { path: '/' })).to.be.true
      expect(jsonRes.clearCookie.calledWith('refresh_token', { path: '/' })).to.be.true
      expect(jsonRes.status.calledOnceWith(401)).to.be.true
      expect(jsonRes.json.calledOnceWith({ error: 'Token refresh failed' })).to.be.true

      const htmlRes = createFakeRes()
      const next2 = sinon.spy()
      guard({ path: '/internal-api/refresh', query: { _rsc: 'xyz' }, cookies: {}, headers: {} }, htmlRes, next2)
      expect(next2.called).to.be.false
      expect(htmlRes.redirect.calledOnceWith(302, '/audiobookshelf/login?error=Token%20refresh%20failed')).to.be.true
    })

    it('allows requests with a valid signed refresh JWT and bounded _rsc param', () => {
      const guard = createRefreshRscGuardMiddleware(TokenManager.verifyRefreshToken)
      const refreshToken = jwt.sign({ userId: 'u1', type: 'refresh' }, TokenManager.TokenSecret, { expiresIn: 60 })
      const accessToken = jwt.sign({ userId: 'u1', type: 'access' }, TokenManager.TokenSecret, { expiresIn: 60 })

      const nextValid = sinon.spy()
      guard({ path: '/internal-api/refresh', query: { _rsc: 'valid-id' }, cookies: { refresh_token: refreshToken }, headers: {} }, createFakeRes(), nextValid)
      expect(nextValid.calledOnce).to.be.true

      const nextWrongType = sinon.spy()
      const resWrongType = createFakeRes()
      guard({ path: '/internal-api/refresh', query: { _rsc: 'valid-id' }, cookies: { refresh_token: accessToken }, headers: { accept: 'application/json' } }, resWrongType, nextWrongType)
      expect(nextWrongType.called).to.be.false
      expect(resWrongType.status.calledOnceWith(401)).to.be.true
    })

    it('blocks dot-segment, duplicate-slash, encoded, uppercase, and malformed refresh paths when mounted with router.use', async () => {
      const app = express()
      const router = express.Router()
      app.use((req, _res, next) => {
        if (!req.url.startsWith(global.RouterBasePath)) {
          req.url = `${global.RouterBasePath}${req.url}`
        }
        next()
      })
      app.use(global.RouterBasePath, router)
      router.use(createRefreshRscGuardMiddleware(TokenManager.verifyRefreshToken))
      router.all('*', (_req, res) => res.status(200).json({ ok: true }))

      const server = http.createServer(app)
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = server.address().port

      const requestPath = (targetPath) =>
        new Promise((resolve, reject) => {
          const req = http.request({ hostname: '127.0.0.1', port, path: targetPath, headers: { Accept: 'application/json' } }, (res) => {
            res.resume()
            res.on('end', () => resolve(res.statusCode))
          })
          req.on('error', reject)
          req.end()
        })

      try {
        for (const bypassPath of [
          '/audiobookshelf/internal-api/refresh?_rsc=abc',
          '/audiobookshelf/internal-api/refresh/?_rsc=abc',
          '/audiobookshelf//internal-api/refresh?_rsc=abc',
          '/audiobookshelf/x/../internal-api/refresh?_rsc=abc',
          '/audiobookshelf/internal-api/./refresh?_rsc=abc',
          '/audiobookshelf/internal-api%2frefresh?_rsc=abc',
          '/audiobookshelf/INTERNAL-API/REFRESH?_rsc=abc'
        ]) {
          expect(await requestPath(bypassPath), bypassPath).to.equal(401)
        }
        expect(await requestPath('/audiobookshelf/internal-api/%ZZrefresh?_rsc=abc')).to.equal(400)
        expect(await requestPath('/audiobookshelf/library?_rsc=abc')).to.equal(200)
      } finally {
        await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
      }
    })
  })

  it('parseQueryString keeps values as strings', () => {
    expect(parseQueryString('include=rssfeed,share&limit=10')).to.deep.equal({
      include: 'rssfeed,share',
      limit: '10'
    })
  })

  it('parseQueryString does not parse nested keys as objects', () => {
    expect(parseQueryString('include[toString]=1')).to.deep.equal({
      'include[toString]': '1'
    })
  })

  it('parseQueryString uses the first value when a key is repeated', () => {
    expect(parseQueryString('include=a&include=b')).to.deep.equal({
      include: 'a'
    })
  })
})
