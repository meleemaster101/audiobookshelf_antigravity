/**
 * Download the pinned audiobookshelf-client-react runtime archive and extract it.
 *
 * The tag comes from package.json "clientReactRelease" unless CLIENT_REACT_RELEASE is set.
 * CLIENT_REACT_REPOSITORY overrides the GitHub repo (default audiobookshelf/audiobookshelf-client-react).
 *
 * Usage: node scripts/fetch-client-react-runtime.js --out <dest-dir>
 */
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')
const { spawnSync } = require('child_process')

const ARCHIVE_NAME = 'audiobookshelf-client-runtime.tar.gz'
const DEFAULT_REPOSITORY = 'audiobookshelf/audiobookshelf-client-react'
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/i

function fail(message) {
  const error = new Error(message)
  error.userFacing = true
  throw error
}

function parseArgs(argv) {
  let out = null
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out') {
      const value = argv[++i]
      if (!value) fail('Missing value for --out')
      out = value
      continue
    }
    fail(`Unknown argument: ${arg}\nUsage: node scripts/fetch-client-react-runtime.js --out <dest-dir>`)
  }
  if (!out) fail('Usage: node scripts/fetch-client-react-runtime.js --out <dest-dir>')
  return path.resolve(out)
}

function readPackageJson() {
  const packagePath = path.join(__dirname, '..', 'package.json')
  try {
    return JSON.parse(fs.readFileSync(packagePath, 'utf8'))
  } catch (error) {
    fail(`Cannot read ${packagePath}: ${error.message}`)
  }
}

function readPinnedTag() {
  const fromEnv = process.env.CLIENT_REACT_RELEASE
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()

  const pkg = readPackageJson()
  const tag = typeof pkg.clientReactRelease === 'string' ? pkg.clientReactRelease.trim() : ''
  if (!tag || /[\s]/.test(tag)) {
    fail(`package.json "clientReactRelease" must be one release tag, for example v0.1.0.`)
  }
  return tag
}

function readRepository() {
  const repository = (process.env.CLIENT_REACT_REPOSITORY || DEFAULT_REPOSITORY).trim()
  if (!REPOSITORY_PATTERN.test(repository)) {
    fail(`CLIENT_REACT_REPOSITORY must be owner/name. Got: ${repository}`)
  }
  return repository
}

function readExpectedSha256(usingCustomRelease) {
  const fromEnv = process.env.CLIENT_REACT_SHA256?.trim()
  if (fromEnv) {
    if (!SHA256_PATTERN.test(fromEnv)) {
      fail(`CLIENT_REACT_SHA256 must be a 64-character hexadecimal SHA-256 digest. Got: ${fromEnv}`)
    }
    return fromEnv.toLowerCase()
  }

  if (!usingCustomRelease) {
    const pkg = readPackageJson()
    const pinned = typeof pkg.clientReactReleaseSha256 === 'string' ? pkg.clientReactReleaseSha256.trim() : ''
    if (!SHA256_PATTERN.test(pinned)) {
      fail(`package.json "clientReactReleaseSha256" must be a 64-character hexadecimal SHA-256 digest.`)
    }
    return pinned.toLowerCase()
  }

  if (process.env.CLIENT_REACT_ALLOW_UNVERIFIED === '1') {
    console.warn('Warning: skipping React client SHA-256 verification because CLIENT_REACT_ALLOW_UNVERIFIED=1')
    return null
  }

  fail('CLIENT_REACT_SHA256 is required when CLIENT_REACT_RELEASE or CLIENT_REACT_REPOSITORY is overridden (or set CLIENT_REACT_ALLOW_UNVERIFIED=1 for local development).')
}

function archiveUrl(repository, tag) {
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${ARCHIVE_NAME}`
}

async function downloadArchive(url, destination) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'audiobookshelf-fetch-client-runtime' }
  })
  if (!response.ok) {
    fail(`Failed to download ${url} (${response.status} ${response.statusText}). The client release must include ${ARCHIVE_NAME}.`)
  }
  if (!response.body) fail(`Failed to download ${url}: empty response body.`)
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destination))
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(filePath), hash)
  return hash.digest('hex').toLowerCase()
}

function assertSafeTarEntries(archivePath) {
  const result = spawnSync('tar', ['-tzf', archivePath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error) {
    fail(`Failed to inspect archive with tar: ${result.error.message}. tar is required to extract the client runtime.`)
  }
  if (result.status !== 0) {
    fail(`tar exited with status ${result.status} while listing ${archivePath}`)
  }

  const lines = (result.stdout || '').split(/\r?\n/).filter(Boolean)
  for (const entry of lines) {
    if (entry.includes('\0') || entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) {
      fail(`Refusing unsafe archive entry path: ${entry}`)
    }
    const segments = entry.split(/[\\/]/)
    if (segments.includes('..')) {
      fail(`Refusing archive entry path with traversal: ${entry}`)
    }
  }
}

function isInsideRoot(resolvedRoot, targetPath) {
  const relative = path.relative(resolvedRoot, targetPath)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function sanitizeExtractedRuntime(outDir) {
  const resolvedRoot = fs.realpathSync(outDir)

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name)
      const stat = fs.lstatSync(fullPath)

      if (stat.isSymbolicLink()) {
        const target = path.resolve(path.dirname(fullPath), fs.readlinkSync(fullPath))
        if (!isInsideRoot(resolvedRoot, target)) {
          fail(`Refusing extracted symlink escaping ${resolvedRoot}: ${fullPath} -> ${target}`)
        }
        if (fs.existsSync(target)) {
          const realTarget = fs.realpathSync(target)
          if (!isInsideRoot(resolvedRoot, realTarget)) {
            fail(`Refusing extracted symlink escaping ${resolvedRoot}: ${fullPath} -> ${realTarget}`)
          }
        }
        continue
      }

      if (stat.isDirectory()) {
        if (process.platform !== 'win32') fs.chmodSync(fullPath, 0o755)
        walk(fullPath)
        continue
      }

      if (stat.isFile()) {
        if (process.platform !== 'win32') {
          fs.chmodSync(fullPath, stat.mode & 0o100 ? 0o755 : 0o644)
        }
        continue
      }

      fail(`Refusing unsupported file type in extracted runtime: ${fullPath}`)
    }
  }

  try {
    walk(resolvedRoot)
  } catch (error) {
    fs.rmSync(resolvedRoot, { recursive: true, force: true })
    throw error
  }
}

function extractArchive(archivePath, outDir) {
  assertSafeTarEntries(archivePath)
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })
  const result = spawnSync('tar', ['-xzof', archivePath, '-C', outDir, '--strip-components=1'], { stdio: 'inherit' })
  if (result.error) {
    fs.rmSync(outDir, { recursive: true, force: true })
    fail(`Failed to run tar: ${result.error.message}. tar is required to extract the client runtime.`)
  }
  if (result.status !== 0) {
    fs.rmSync(outDir, { recursive: true, force: true })
    fail(`tar exited with status ${result.status} while extracting ${archivePath}`)
  }
  sanitizeExtractedRuntime(outDir)
}

function assertRuntime(outDir) {
  const required = ['node_modules/next/package.json', '.next/BUILD_ID', 'next.config.mjs']
  const missing = required.filter((relative) => !fs.existsSync(path.join(outDir, relative)))
  if (missing.length) {
    fail(`Extracted client runtime at ${outDir} is missing:\n${missing.join('\n')}`)
  }
}

async function main() {
  const outDir = parseArgs(process.argv)
  const usingCustomRelease = Boolean(process.env.CLIENT_REACT_RELEASE?.trim() || process.env.CLIENT_REACT_REPOSITORY?.trim())
  const tag = readPinnedTag()
  const repository = readRepository()
  const expectedSha256 = readExpectedSha256(usingCustomRelease)
  const url = archiveUrl(repository, tag)
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobookshelf-client-runtime-'))
  const archivePath = path.join(tempDir, ARCHIVE_NAME)

  console.log(`Fetching React client ${tag} from ${repository}`)
  console.log(url)
  try {
    await downloadArchive(url, archivePath)
    if (expectedSha256) {
      const actualSha256 = await computeFileSha256(archivePath)
      if (actualSha256 !== expectedSha256) {
        fail(`SHA-256 mismatch for ${url}.\nExpected: ${expectedSha256}\nActual:   ${actualSha256}`)
      }
      console.log(`Verified SHA-256: ${actualSha256}`)
    }
    extractArchive(archivePath, outDir)
    assertRuntime(outDir)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
  console.log(`React client runtime extracted to ${outDir}`)
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.userFacing ? error.message : error && error.stack ? error.stack : String(error))
    process.exit(1)
  })
}

module.exports = {
  readExpectedSha256,
  computeFileSha256,
  assertSafeTarEntries,
  sanitizeExtractedRuntime,
  extractArchive,
  archiveUrl
}
