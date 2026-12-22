const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')

const BASE_PATH_STATE_FILE = '.abs-base-path-state.json'

/**
 * Check whether a built Next.js `.next` directory already matches `routerBasePath`.
 *
 * @param {string} nextDir
 * @param {string} routerBasePath
 * @returns {Promise<{ buildId: string | null, upToDate: boolean }>}
 */
async function isBasePathUpToDate(nextDir, routerBasePath) {
  const buildIdPath = Path.join(nextDir, 'BUILD_ID')
  if (!(await fs.pathExists(buildIdPath))) {
    return { buildId: null, upToDate: false }
  }

  let buildId = null
  try {
    buildId = (await fs.readFile(buildIdPath, 'utf8')).trim()
  } catch {
    return { buildId: null, upToDate: false }
  }

  const statePath = Path.join(nextDir, BASE_PATH_STATE_FILE)
  if (!(await fs.pathExists(statePath))) {
    return { buildId, upToDate: false }
  }

  try {
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
    return {
      buildId,
      upToDate: Boolean(buildId && state?.buildId === buildId && state?.basePath === routerBasePath)
    }
  } catch {
    return { buildId, upToDate: false }
  }
}

async function isWritable(targetPath) {
  try {
    await fs.access(targetPath, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

async function makeTreeOwnerWritable(targetPath) {
  if (process.platform === 'win32') return
  const stat = await fs.lstat(targetPath)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    await fs.chmod(targetPath, 0o755)
    for (const entry of await fs.readdir(targetPath)) {
      await makeTreeOwnerWritable(Path.join(targetPath, entry))
    }
  } else if (stat.isFile()) {
    await fs.chmod(targetPath, stat.mode & 0o100 ? 0o755 : 0o644)
  }
}

/**
 * Prepare the React client directory for Next.js startup.
 *
 * When a prebuilt client's `.next` directory is read-only and does not match the configured
 * `ROUTER_BASE_PATH`, stage a writable `.next` copy under `${metadataPath}/cache/client-react`
 * and symlink static dependencies (`node_modules`, `public`, `scripts`) from the source dir.
 *
 * @param {string} reactClientDir
 * @param {string} routerBasePath
 * @param {string} metadataPath
 * @returns {Promise<{ clientDir: string, isClientCheckout: boolean }>}
 */
async function prepareReactClientDir(reactClientDir, routerBasePath, metadataPath) {
  const sourceDir = Path.resolve(reactClientDir)
  const isClientCheckout = await fs.pathExists(Path.join(sourceDir, 'src'))
  if (isClientCheckout) {
    return { clientDir: sourceDir, isClientCheckout: true }
  }

  const normalizedBasePath = routerBasePath || ''
  const nextDir = Path.join(sourceDir, '.next')
  const { buildId, upToDate } = await isBasePathUpToDate(nextDir, normalizedBasePath)
  if (upToDate) {
    return { clientDir: sourceDir, isClientCheckout: false }
  }

  const statePath = Path.join(nextDir, BASE_PATH_STATE_FILE)
  const nextWritable = (await isWritable(nextDir)) && (!(await fs.pathExists(statePath)) || (await isWritable(statePath)))
  if (nextWritable) {
    return { clientDir: sourceDir, isClientCheckout: false }
  }

  const stagedDir = Path.join(Path.resolve(metadataPath), 'cache', 'client-react')
  const stagedNextDir = Path.join(stagedDir, '.next')
  const stagedBuildIdPath = Path.join(stagedNextDir, 'BUILD_ID')
  const stagedNodeModules = Path.join(stagedDir, 'node_modules')

  let canReuseStaged = false
  if (buildId && (await fs.pathExists(stagedBuildIdPath)) && (await fs.pathExists(stagedNodeModules))) {
    try {
      const stagedBuildId = (await fs.readFile(stagedBuildIdPath, 'utf8')).trim()
      canReuseStaged = stagedBuildId === buildId
    } catch {
      canReuseStaged = false
    }
  }

  if (!canReuseStaged) {
    await fs.rm(stagedDir, { recursive: true, force: true })
    await fs.mkdir(stagedDir, { recursive: true })

    const entries = await fs.readdir(sourceDir, { withFileTypes: true })
    for (const entry of entries) {
      const srcPath = Path.join(sourceDir, entry.name)
      const destPath = Path.join(stagedDir, entry.name)

      if (entry.name === '.next') {
        const sourceCacheDir = Path.join(srcPath, 'cache')
        await fs.copy(srcPath, destPath, {
          filter: (candidate) => candidate !== sourceCacheDir && !candidate.startsWith(`${sourceCacheDir}${Path.sep}`)
        })
        await makeTreeOwnerWritable(destPath)
        await fs.mkdir(Path.join(destPath, 'cache'), { recursive: true })
        continue
      }

      if (entry.isFile()) {
        await fs.copy(srcPath, destPath)
        if (process.platform !== 'win32') {
          await fs.chmod(destPath, 0o644)
        }
        continue
      }

      const symlinkType = process.platform === 'win32' && entry.isDirectory() ? 'junction' : undefined
      await fs.symlink(srcPath, destPath, symlinkType)
    }
  }

  Logger.info(`[Server] React client at ${sourceDir} is read-only for ROUTER_BASE_PATH="${normalizedBasePath}"; using writable runtime copy at ${stagedDir}`)
  return { clientDir: stagedDir, isClientCheckout: false }
}

module.exports = {
  isBasePathUpToDate,
  prepareReactClientDir
}
