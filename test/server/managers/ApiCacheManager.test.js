// Import dependencies and modules for testing
const { expect } = require('chai')
const sinon = require('sinon')
const { LRUCache } = require('lru-cache')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')

describe('ApiCacheManager', () => {
  let cache
  let req
  let res
  let next
  let manager

  beforeEach(() => {
    cache = { get: sinon.stub(), set: sinon.spy() }
    req = { user: { username: 'testUser' }, url: '/test-url', query: {} }
    res = { send: sinon.spy(), getHeaders: sinon.stub(), statusCode: 200, status: sinon.spy(), set: sinon.spy() }
    next = sinon.spy()
  })

  describe('middleware', () => {
    it('should send cached data if available', () => {
      // Arrange
      const cachedData = { body: 'cached data', headers: { 'content-type': 'application/json' }, statusCode: 200 }
      cache.get.returns(cachedData)
      const key = JSON.stringify({ user: req.user.username, url: req.url })
      manager = new ApiCacheManager(cache)

      // Act
      manager.middleware(req, res, next)

      // Assert
      expect(cache.get.calledOnce).to.be.true
      expect(cache.get.calledWith(key)).to.be.true
      expect(res.set.calledOnce).to.be.true
      expect(res.set.calledWith(cachedData.headers)).to.be.true
      expect(res.status.calledOnce).to.be.true
      expect(res.status.calledWith(cachedData.statusCode)).to.be.true
      expect(res.send.calledOnce).to.be.true
      expect(res.send.calledWith(cachedData.body)).to.be.true
      expect(res.originalSend).to.be.undefined
      expect(next.called).to.be.false
      expect(cache.set.called).to.be.false
    })

    it('should cache and send response if data is not cached', () => {
      // Arrange
      cache.get.returns(null)
      const headers = { 'content-type': 'application/json' }
      res.getHeaders.returns(headers)
      const body = 'response data'
      const statusCode = 200
      const responseData = { body, headers, statusCode }
      const key = JSON.stringify({ user: req.user.username, url: req.url })
      manager = new ApiCacheManager(cache)

      // Act
      manager.middleware(req, res, next)
      res.send(body)

      // Assert
      expect(cache.get.calledOnce).to.be.true
      expect(cache.get.calledWith(key)).to.be.true
      expect(next.calledOnce).to.be.true
      expect(cache.set.calledOnce).to.be.true
      expect(cache.set.calledWith(key, responseData)).to.be.true
      expect(res.originalSend.calledOnce).to.be.true
      expect(res.originalSend.calledWith(body)).to.be.true
    })

    it('should cache personalized response with 30 minutes TTL', () => {
      // Arrange
      cache.get.returns(null)
      const headers = { 'content-type': 'application/json' }
      res.getHeaders.returns(headers)
      const body = 'personalized data'
      const statusCode = 200
      const responseData = { body, headers, statusCode }
      req.url = '/libraries/id/personalized'
      const key = JSON.stringify({ user: req.user.username, url: req.url })
      const ttlOptions = { ttl: 30 * 60 * 1000 }
      manager = new ApiCacheManager(cache, ttlOptions)

      // Act
      manager.middleware(req, res, next)
      res.send(body)

      // Assert
      expect(cache.get.calledOnce).to.be.true
      expect(cache.get.calledWith(key)).to.be.true
      expect(next.calledOnce).to.be.true
      expect(cache.set.calledOnce).to.be.true
      expect(cache.set.calledWith(key, responseData, ttlOptions)).to.be.true
      expect(res.originalSend.calledOnce).to.be.true
      expect(res.originalSend.calledWith(body)).to.be.true
    })
  })

  describe('clear on mediaProgress', () => {
    it('should remove recent-episodes cache entries', () => {
      const key = JSON.stringify({ user: 'u', url: '/libraries/abc-123/recent-episodes?limit=50&page=0' })
      const cache = new LRUCache({ max: 10 })
      cache.set(key, { body: '[]', headers: {}, statusCode: 200 })
      const manager = new ApiCacheManager(cache)

      manager.clear({ name: 'mediaProgress' }, 'afterUpdate')

      expect(cache.get(key)).to.be.undefined
    })
  })

  describe('in-flight invalidation', () => {
    it('should not cache response when full clear happens while request is in flight', () => {
      const lruCache = new LRUCache({ max: 10 })
      req.url = '/libraries/abc-123/personalized?include=rssfeed,share'
      res.getHeaders.returns({ 'content-type': 'application/json' })
      manager = new ApiCacheManager(lruCache)

      manager.middleware(req, res, next)
      manager.clear({ name: 'libraryItem' }, 'afterCreate')
      res.send('stale personalized data')

      const key = JSON.stringify({ user: req.user.username, url: req.url })
      expect(lruCache.get(key)).to.be.undefined
      expect(res.originalSend.calledOnceWith('stale personalized data')).to.be.true
    })

    it('should not cache personalized or recent-episodes response when mediaProgress updates while in flight', () => {
      const lruCache = new LRUCache({ max: 10 })
      req.url = '/libraries/abc-123/personalized'
      res.getHeaders.returns({ 'content-type': 'application/json' })
      manager = new ApiCacheManager(lruCache)

      manager.middleware(req, res, next)
      manager.clear({ name: 'mediaProgress' }, 'afterUpdate')
      res.send('stale personalized data')

      const key = JSON.stringify({ user: req.user.username, url: req.url })
      expect(lruCache.get(key)).to.be.undefined
      expect(res.originalSend.calledOnceWith('stale personalized data')).to.be.true
    })

    it('should still cache unrelated endpoints when a high-churn slice clears while in flight', () => {
      const lruCache = new LRUCache({ max: 10 })
      req.url = '/libraries/abc-123/stats'
      res.getHeaders.returns({ 'content-type': 'application/json' })
      manager = new ApiCacheManager(lruCache)

      manager.middleware(req, res, next)
      manager.clear({ name: 'session' }, 'afterCreate')
      res.send('fresh stats')

      const key = JSON.stringify({ user: req.user.username, url: req.url })
      expect(lruCache.get(key)).to.deep.equal({
        body: 'fresh stats',
        headers: { 'content-type': 'application/json' },
        statusCode: 200
      })
    })
  })

  describe('getModelName', () => {
    it('should prefer instance constructor name over name column value', () => {
      class author {
        constructor(name) {
          this.name = name
        }
      }
      const lruCache = new LRUCache({ max: 10 })
      const key = JSON.stringify({ user: 'u', url: '/libraries/abc-123/stats' })
      lruCache.set(key, { body: '{}', headers: {}, statusCode: 200 })
      manager = new ApiCacheManager(lruCache)

      // An author named "session" must still clear the full cache, not be treated as the high-churn session model
      const instance = new author('session')
      expect(manager.getModelName(instance)).to.equal('author')
      manager.clear(instance, 'afterCreate')
      expect(lruCache.get(key)).to.be.undefined
    })

    it('should resolve model name from arrays and bulk hook options', () => {
      class libraryItem {}
      manager = new ApiCacheManager(cache)

      expect(manager.getModelName([new libraryItem()])).to.equal('libraryItem')
      expect(manager.getModelName({ model: { name: 'mediaProgress' } })).to.equal('mediaProgress')
    })
  })

  describe('per-user slice tracking', () => {
    afterEach(() => {
      sinon.restore()
    })

    function makeReq(id, username, url) {
      return { user: { id, username }, url, query: {} }
    }

    function makeRes() {
      return {
        send: sinon.spy(),
        getHeaders: sinon.stub().returns({ 'content-type': 'application/json' }),
        statusCode: 200,
        status: sinon.spy(),
        set: sinon.spy()
      }
    }

    it('invalidates only the affected user and avoids JSON.parse on tracked entries', () => {
      manager = new ApiCacheManager()
      const user1Personalized = makeReq('user-1', 'alice', '/libraries/lib-1/personalized')
      const user1Recent = makeReq('user-1', 'alice', '/libraries/lib-1/recent-episodes')
      const user1Me = makeReq('user-1', 'alice', '/me/progress')
      const user2Personalized = makeReq('user-2', 'bob', '/libraries/lib-1/personalized')
      const user2Me = makeReq('user-2', 'bob', '/me/progress')

      for (const r of [user1Personalized, user1Recent, user1Me, user2Personalized, user2Me]) {
        const fakeRes = makeRes()
        manager.middleware(r, fakeRes, sinon.spy())
        fakeRes.send(`data:${r.user.id}:${r.url}`)
      }

      // Start in-flight requests for both users
      const user1InFlightRes = makeRes()
      const user2InFlightRes = makeRes()
      manager.middleware(makeReq('user-1', 'alice', '/libraries/lib-1/personalized?page=2'), user1InFlightRes, sinon.spy())
      manager.middleware(makeReq('user-2', 'bob', '/libraries/lib-1/personalized?page=2'), user2InFlightRes, sinon.spy())

      const parseSpy = sinon.spy(JSON, 'parse')
      manager.clear({ name: 'mediaProgress', userId: 'user-1' }, 'afterUpdate')
      expect(parseSpy.called).to.be.false

      expect(manager.cache.get(JSON.stringify({ user: 'alice', url: '/libraries/lib-1/personalized' }))).to.be.undefined
      expect(manager.cache.get(JSON.stringify({ user: 'alice', url: '/libraries/lib-1/recent-episodes' }))).to.be.undefined
      expect(manager.cache.get(JSON.stringify({ user: 'alice', url: '/me/progress' }))).to.be.undefined
      expect(manager.cache.get(JSON.stringify({ user: 'bob', url: '/libraries/lib-1/personalized' }))).to.not.be.undefined
      expect(manager.cache.get(JSON.stringify({ user: 'bob', url: '/me/progress' }))).to.not.be.undefined

      user1InFlightRes.send('stale-alice')
      user2InFlightRes.send('fresh-bob')
      expect(manager.cache.get(JSON.stringify({ user: 'alice', url: '/libraries/lib-1/personalized?page=2' }))).to.be.undefined
      expect(manager.cache.get(JSON.stringify({ user: 'bob', url: '/libraries/lib-1/personalized?page=2' }))?.body).to.equal('fresh-bob')
    })

    it('does not clear cache on empty bulk hook arrays', () => {
      manager = new ApiCacheManager()
      const fakeRes = makeRes()
      const statsReq = makeReq('user-1', 'alice', '/libraries/lib-1/stats')
      manager.middleware(statsReq, fakeRes, sinon.spy())
      fakeRes.send('stats-data')

      manager.clear([], 'afterBulkCreate')

      expect(manager.cache.get(JSON.stringify({ user: 'alice', url: '/libraries/lib-1/stats' }))?.body).to.equal('stats-data')
    })

    it('invalidates only the affected user on afterUpsert tuples', () => {
      manager = new ApiCacheManager()
      for (const r of [makeReq('user-1', 'alice', '/me/progress'), makeReq('user-2', 'bob', '/me/progress')]) {
        const fakeRes = makeRes()
        manager.middleware(r, fakeRes, sinon.spy())
        fakeRes.send(`data:${r.user.id}`)
      }

      manager.clear([{ name: 'playbackSession', userId: 'user-1' }, true], 'afterUpsert')

      expect(manager.cache.get(JSON.stringify({ user: 'alice', url: '/me/progress' }))).to.be.undefined
      expect(manager.cache.get(JSON.stringify({ user: 'bob', url: '/me/progress' }))?.body).to.equal('data:user-2')
    })

    it('does not track oversized responses rejected by LRUCache maxSize', () => {
      manager = new ApiCacheManager()
      const fakeRes = makeRes()
      manager.middleware(makeReq('user-1', 'alice', '/libraries/lib-1/personalized'), fakeRes, sinon.spy())
      fakeRes.send('x'.repeat(11 * 1000 * 1000))

      expect(manager.cache.size).to.equal(0)
      expect(manager.trackedKeys.size).to.equal(0)
      expect(manager.personalizedKeysByUser.size).to.equal(0)
    })

    it('marks unscoped in-flight requests before send so concurrent per-user clears invalidate them', () => {
      manager = new ApiCacheManager()
      const inFlightRes = makeRes()
      manager.middleware({ user: { username: 'legacy' }, url: '/libraries/lib-1/personalized', query: {} }, inFlightRes, sinon.spy())

      manager.clear({ name: 'mediaProgress', userId: 'user-1' }, 'afterUpdate')
      inFlightRes.send('stale-unscoped')

      expect(manager.cache.get(JSON.stringify({ user: 'legacy', url: '/libraries/lib-1/personalized' }))).to.be.undefined
    })
  })
})
