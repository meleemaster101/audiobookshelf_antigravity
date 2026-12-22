const { LRUCache } = require('lru-cache')
const Logger = require('../Logger')
const Database = require('../Database')

const PERSONALIZED_URL_PATTERN = /^\/libraries\/[^/]+\/personalized/
const RECENT_EPISODES_URL_PATTERN = /^\/libraries\/[^/]+\/recent-episodes/
const ME_URL_PATTERN = /^\/me(\/|\?|$)/

class ApiCacheManager {
  defaultCacheOptions = { max: 1000, maxSize: 10 * 1000 * 1000, sizeCalculation: (item) => item.body.length + JSON.stringify(item.headers).length }
  defaultTtlOptions = { ttl: 30 * 60 * 1000 }
  highChurnModels = new Set(['session', 'mediaProgress', 'playbackSession', 'device'])
  modelsInvalidatingPersonalized = new Set(['mediaProgress'])
  modelsInvalidatingMe = new Set(['session', 'mediaProgress', 'playbackSession', 'device'])

  constructor(cache = null, ttlOptions = this.defaultTtlOptions) {
    this.cache =
      cache ||
      new LRUCache({
        ...this.defaultCacheOptions,
        dispose: (_value, key, reason) => {
          if (reason !== 'set') this.untrackKey(key)
        }
      })
    this.ttlOptions = ttlOptions
    this.globalVersion = 0
    this.personalizedVersion = 0
    this.meVersion = 0
    this.trackedKeys = new Map()
    this.personalizedKeysByUser = new Map()
    this.meKeysByUser = new Map()
    this.userPersonalizedVersions = new Map()
    this.userMeVersions = new Map()
    this.hasUnscopedEntries = false
  }

  init(database = Database) {
    let hooks = ['afterCreate', 'afterUpdate', 'afterDestroy', 'afterBulkCreate', 'afterBulkUpdate', 'afterBulkDestroy', 'afterUpsert']
    hooks.forEach((hook) => database.sequelize.addHook(hook, (model) => this.clear(model, hook)))
  }

  getModelName(model) {
    const target = Array.isArray(model) ? model[0] : model
    if (typeof target?.constructor?.name === 'string' && target.constructor.name !== 'Object' && target.constructor.name !== 'Function') {
      return target.constructor.name
    }
    if (typeof target?.model?.name === 'string') return target.model.name
    if (typeof target?.name === 'string') return target.name
    return 'unknown'
  }

  getUserScope(user) {
    return user?.id || user?.username || ''
  }

  extractAffectedUserIds(model, hook = null) {
    if (!model) return null
    if (hook === 'afterUpsert' && Array.isArray(model)) {
      return this.extractAffectedUserIds(model[0])
    }
    if (Array.isArray(model)) {
      const ids = new Set()
      for (const item of model) {
        if (typeof item?.userId !== 'string' || !item.userId) return null
        ids.add(item.userId)
      }
      return ids.size ? ids : null
    }
    if (typeof model.userId === 'string' && model.userId) {
      return new Set([model.userId])
    }
    const whereUserId = model.where?.userId
    if (typeof whereUserId === 'string' && whereUserId) {
      return new Set([whereUserId])
    }
    if (Array.isArray(whereUserId) && whereUserId.length && whereUserId.every((id) => typeof id === 'string' && id)) {
      return new Set(whereUserId)
    }
    return null
  }

  classifySlice(url) {
    if (PERSONALIZED_URL_PATTERN.test(url) || RECENT_EPISODES_URL_PATTERN.test(url)) return 'personalized'
    if (ME_URL_PATTERN.test(url)) return 'me'
    return null
  }

  trackKey(cacheKey, userScope, url, hasUserId) {
    this.untrackKey(cacheKey)
    const slice = this.classifySlice(url)
    this.trackedKeys.set(cacheKey, { userScope, slice })
    if (!hasUserId) {
      this.hasUnscopedEntries = true
    }
    const indexMap = slice === 'personalized' ? this.personalizedKeysByUser : slice === 'me' ? this.meKeysByUser : null
    if (!indexMap) return
    let set = indexMap.get(userScope)
    if (!set) {
      set = new Set()
      indexMap.set(userScope, set)
    }
    set.add(cacheKey)
  }

  untrackKey(cacheKey) {
    const entry = this.trackedKeys.get(cacheKey)
    if (!entry) return
    this.trackedKeys.delete(cacheKey)
    const indexMap = entry.slice === 'personalized' ? this.personalizedKeysByUser : entry.slice === 'me' ? this.meKeysByUser : null
    if (!indexMap) return
    const set = indexMap.get(entry.userScope)
    if (set) {
      set.delete(cacheKey)
      if (!set.size) indexMap.delete(entry.userScope)
    }
  }

  clearIndexes() {
    this.trackedKeys.clear()
    this.personalizedKeysByUser.clear()
    this.meKeysByUser.clear()
    this.userPersonalizedVersions.clear()
    this.userMeVersions.clear()
    this.hasUnscopedEntries = false
  }

  clearUserSlice(indexMap, userId) {
    const keys = indexMap.get(userId)
    if (!keys) return 0
    let removed = 0
    for (const key of [...keys]) {
      this.trackedKeys.delete(key)
      if (this.cache.delete(key)) removed++
    }
    indexMap.delete(userId)
    return removed
  }

  clearSliceIndex(indexMap) {
    let removed = 0
    for (const keys of indexMap.values()) {
      for (const key of [...keys]) {
        this.trackedKeys.delete(key)
        if (this.cache.delete(key)) removed++
      }
    }
    indexMap.clear()
    return removed
  }

  getCacheVersion(url, userScope = null) {
    const slice = this.classifySlice(url)
    if (slice === 'personalized') {
      return this.globalVersion + this.personalizedVersion + (userScope ? this.userPersonalizedVersions.get(userScope) || 0 : 0)
    }
    if (slice === 'me') {
      return this.globalVersion + this.meVersion + (userScope ? this.userMeVersions.get(userScope) || 0 : 0)
    }
    return this.globalVersion
  }

  clearUserProgressSlices(modelName, hook, userIds = null) {
    const invalidatePersonalized = this.modelsInvalidatingPersonalized.has(modelName)
    const invalidateMe = this.modelsInvalidatingMe.has(modelName)
    let removedPersonalized = 0
    let removedMe = 0

    if (userIds && userIds.size && !this.hasUnscopedEntries) {
      for (const userId of userIds) {
        if (invalidatePersonalized) {
          this.userPersonalizedVersions.set(userId, (this.userPersonalizedVersions.get(userId) || 0) + 1)
          removedPersonalized += this.clearUserSlice(this.personalizedKeysByUser, userId)
        }
        if (invalidateMe) {
          this.userMeVersions.set(userId, (this.userMeVersions.get(userId) || 0) + 1)
          removedMe += this.clearUserSlice(this.meKeysByUser, userId)
        }
      }
    } else {
      if (invalidatePersonalized) {
        this.personalizedVersion++
        removedPersonalized = this.clearSliceIndex(this.personalizedKeysByUser)
      }
      if (invalidateMe) {
        this.meVersion++
        removedMe = this.clearSliceIndex(this.meKeysByUser)
      }
    }

    // Fallback single pass for entries inserted directly into an injected cache outside middleware (e.g. unit tests)
    if (typeof this.cache.keys === 'function' && (this.cache.size || 0) > this.trackedKeys.size) {
      for (const key of [...this.cache.keys()]) {
        if (this.trackedKeys.has(key)) continue
        try {
          const parsed = JSON.parse(key)
          const url = parsed?.url
          if (typeof url !== 'string') {
            if (this.cache.delete(key)) removedMe++
            continue
          }
          if (invalidatePersonalized && (PERSONALIZED_URL_PATTERN.test(url) || RECENT_EPISODES_URL_PATTERN.test(url))) {
            if (this.cache.delete(key)) removedPersonalized++
          } else if (invalidateMe && ME_URL_PATTERN.test(url)) {
            if (this.cache.delete(key)) removedMe++
          }
        } catch {
          this.cache.delete(key)
        }
      }
    }

    Logger.debug(`[ApiCacheManager] ${modelName}.${hook}: cleared user-progress cache slices (personalized=${removedPersonalized}, me=${removedMe})`)
  }

  clear(model, hook) {
    if (Array.isArray(model) && model.length === 0) return

    const modelName = this.getModelName(model)
    if (this.highChurnModels.has(modelName)) {
      this.clearUserProgressSlices(modelName, hook, this.extractAffectedUserIds(model, hook))
      return
    }

    Logger.debug(`[ApiCacheManager] ${modelName}.${hook}: Clearing cache`)
    this.globalVersion++
    this.clearIndexes()
    this.cache.clear()
  }

  /**
   * Reset hooks and clear cache. Used when applying backups
   */
  reset() {
    Logger.info(`[ApiCacheManager] Resetting cache`)

    this.init()
    this.globalVersion++
    this.clearIndexes()
    this.cache.clear()
  }

  get middleware() {
    /**
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     * @param {import('express').NextFunction} next
     */
    return (req, res, next) => {
      if (req.query.sort === 'random') {
        Logger.debug(`[ApiCacheManager] Skipping cache for random sort`)
        return next()
      }

      const key = { user: req.user.username, url: req.url }
      const stringifiedKey = JSON.stringify(key)
      Logger.debug(`[ApiCacheManager] count: ${this.cache.size} size: ${this.cache.calculatedSize}`)
      const cached = this.cache.get(stringifiedKey)
      if (cached) {
        Logger.debug(`[ApiCacheManager] Cache hit: ${stringifiedKey}`)
        res.set(cached.headers)
        res.status(cached.statusCode)
        res.send(cached.body)
        return
      }
      const userScope = this.getUserScope(req.user)
      const hasUserId = Boolean(req.user?.id)
      if (!hasUserId) {
        this.hasUnscopedEntries = true
      }
      const requestCacheVersion = this.getCacheVersion(key.url, userScope)
      res.originalSend = res.send
      res.send = (body) => {
        if (this.getCacheVersion(key.url, userScope) !== requestCacheVersion) {
          Logger.debug(`[ApiCacheManager] Skipping cache set for invalidated in-flight request: ${stringifiedKey}`)
        } else {
          Logger.debug(`[ApiCacheManager] Cache miss: ${stringifiedKey}`)
          const cached = { body, headers: res.getHeaders(), statusCode: res.statusCode }
          if (PERSONALIZED_URL_PATTERN.test(key.url)) {
            Logger.debug(`[ApiCacheManager] Caching with ${this.ttlOptions.ttl} ms TTL`)
            this.cache.set(stringifiedKey, cached, this.ttlOptions)
          } else {
            this.cache.set(stringifiedKey, cached)
          }
          if (typeof this.cache.has !== 'function' || this.cache.has(stringifiedKey)) {
            this.trackKey(stringifiedKey, userScope, key.url, hasUserId)
          }
        }
        res.originalSend(body)
      }
      next()
    }
  }
}
module.exports = ApiCacheManager
