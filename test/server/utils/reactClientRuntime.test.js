const { expect } = require('chai')
const fs = require('fs')
const os = require('os')
const path = require('path')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const { isBasePathUpToDate, prepareReactClientDir } = require('../../../server/utils/reactClientRuntime')

function restoreWritableTree(rootDir) {
  if (!fs.existsSync(rootDir) || process.platform === 'win32') return
  const stat = fs.lstatSync(rootDir)
  if (stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    fs.chmodSync(rootDir, 0o755)
    for (const entry of fs.readdirSync(rootDir)) {
      restoreWritableTree(path.join(rootDir, entry))
    }
  } else if (stat.isFile()) {
    fs.chmodSync(rootDir, 0o644)
  }
}

describe('reactClientRuntime', () => {
  let tempRoot

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-react-runtime-'))
    sinon.stub(Logger, 'info')
  })

  afterEach(() => {
    restoreWritableTree(tempRoot)
    fs.rmSync(tempRoot, { recursive: true, force: true })
    sinon.restore()
  })

  function makePrebuiltClient(dir, { buildId = 'build-1', basePath = '/audiobookshelf' } = {}) {
    fs.mkdirSync(path.join(dir, '.next', 'cache'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'node_modules', 'next'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.1' }))
    fs.writeFileSync(path.join(dir, 'next.config.mjs'), 'export default {}\n')
    fs.writeFileSync(path.join(dir, '.next', 'BUILD_ID'), buildId)
    fs.writeFileSync(path.join(dir, '.next', '.abs-base-path-state.json'), JSON.stringify({ version: 1, buildId, basePath }))
    fs.writeFileSync(path.join(dir, '.next', 'cache', 'stale.bin'), 'stale')
  }

  it('returns checkout directories untouched when src exists', async () => {
    const clientDir = path.join(tempRoot, 'checkout')
    const metadataDir = path.join(tempRoot, 'metadata')
    fs.mkdirSync(path.join(clientDir, 'src'), { recursive: true })

    const result = await prepareReactClientDir(clientDir, '/custom', metadataDir)
    expect(result).to.deep.equal({ clientDir, isClientCheckout: true })
  })

  it('returns the source directory without staging when baked basePath matches', async () => {
    const clientDir = path.join(tempRoot, 'client')
    const metadataDir = path.join(tempRoot, 'metadata')
    makePrebuiltClient(clientDir, { buildId: 'build-1', basePath: '/audiobookshelf' })
    expect((await isBasePathUpToDate(path.join(clientDir, '.next'), '/audiobookshelf')).upToDate).to.equal(true)

    const result = await prepareReactClientDir(clientDir, '/audiobookshelf', metadataDir)
    expect(result).to.deep.equal({ clientDir, isClientCheckout: false })
    expect(fs.existsSync(path.join(metadataDir, 'cache', 'client-react'))).to.equal(false)
  })

  it('stages a writable .next copy and symlinks node_modules when source .next is read-only and basePath differs', async () => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      return
    }
    const clientDir = path.join(tempRoot, 'client')
    const metadataDir = path.join(tempRoot, 'metadata')
    makePrebuiltClient(clientDir, { buildId: 'build-1', basePath: '/audiobookshelf' })
    fs.chmodSync(path.join(clientDir, '.next', '.abs-base-path-state.json'), 0o444)
    fs.chmodSync(path.join(clientDir, '.next'), 0o555)

    const first = await prepareReactClientDir(clientDir, '', metadataDir)
    const expectedStaged = path.join(metadataDir, 'cache', 'client-react')
    expect(first).to.deep.equal({ clientDir: expectedStaged, isClientCheckout: false })
    expect(fs.lstatSync(path.join(expectedStaged, 'node_modules')).isSymbolicLink()).to.equal(true)
    expect(fs.existsSync(path.join(expectedStaged, '.next', 'cache'))).to.equal(true)
    expect(fs.existsSync(path.join(expectedStaged, '.next', 'cache', 'stale.bin'))).to.equal(false)

    // Reuse when BUILD_ID matches
    const markerPath = path.join(expectedStaged, '.next', 'reused-marker')
    fs.writeFileSync(markerPath, 'keep')
    const second = await prepareReactClientDir(clientDir, '', metadataDir)
    expect(second.clientDir).to.equal(expectedStaged)
    expect(fs.existsSync(markerPath)).to.equal(true)

    // Refresh when BUILD_ID changes
    restoreWritableTree(clientDir)
    fs.writeFileSync(path.join(clientDir, '.next', 'BUILD_ID'), 'build-2')
    fs.chmodSync(path.join(clientDir, '.next', '.abs-base-path-state.json'), 0o444)
    fs.chmodSync(path.join(clientDir, '.next'), 0o555)

    const third = await prepareReactClientDir(clientDir, '', metadataDir)
    expect(third.clientDir).to.equal(expectedStaged)
    expect(fs.existsSync(markerPath)).to.equal(false)
    expect(fs.readFileSync(path.join(expectedStaged, '.next', 'BUILD_ID'), 'utf8')).to.equal('build-2')
  })
})
