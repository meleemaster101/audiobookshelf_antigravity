const { expect } = require('chai')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const sinon = require('sinon')

const { readExpectedSha256, computeFileSha256, assertSafeTarEntries, sanitizeExtractedRuntime } = require(path.resolve(process.cwd(), 'scripts/fetch-client-react-runtime.js'))

describe('fetch-client-react-runtime', () => {
  const prevSha = process.env.CLIENT_REACT_SHA256
  const prevAllow = process.env.CLIENT_REACT_ALLOW_UNVERIFIED

  afterEach(() => {
    if (prevSha === undefined) delete process.env.CLIENT_REACT_SHA256
    else process.env.CLIENT_REACT_SHA256 = prevSha
    if (prevAllow === undefined) delete process.env.CLIENT_REACT_ALLOW_UNVERIFIED
    else process.env.CLIENT_REACT_ALLOW_UNVERIFIED = prevAllow
    sinon.restore()
  })

  describe('readExpectedSha256', () => {
    it('reads the pinned clientReactReleaseSha256 from package.json for default releases', () => {
      delete process.env.CLIENT_REACT_SHA256
      const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'))
      expect(readExpectedSha256(false)).to.equal(pkg.clientReactReleaseSha256.toLowerCase())
    })

    it('accepts an explicit CLIENT_REACT_SHA256 override and rejects invalid digests', () => {
      const digest = 'A'.repeat(64)
      process.env.CLIENT_REACT_SHA256 = digest
      expect(readExpectedSha256(true)).to.equal('a'.repeat(64))

      process.env.CLIENT_REACT_SHA256 = 'not-a-sha'
      expect(() => readExpectedSha256(false)).to.throw(/64-character hexadecimal/)
    })

    it('requires CLIENT_REACT_SHA256 for custom releases unless CLIENT_REACT_ALLOW_UNVERIFIED=1', () => {
      delete process.env.CLIENT_REACT_SHA256
      delete process.env.CLIENT_REACT_ALLOW_UNVERIFIED
      expect(() => readExpectedSha256(true)).to.throw(/CLIENT_REACT_SHA256 is required/)

      sinon.stub(console, 'warn')
      process.env.CLIENT_REACT_ALLOW_UNVERIFIED = '1'
      expect(readExpectedSha256(true)).to.equal(null)
    })
  })

  describe('computeFileSha256', () => {
    it('computes the exact lowercase SHA-256 hex digest of a file', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-sha-test-'))
      try {
        const filePath = path.join(dir, 'sample.bin')
        const content = Buffer.from('audiobookshelf-runtime-test')
        fs.writeFileSync(filePath, content)
        const expected = crypto.createHash('sha256').update(content).digest('hex')
        expect(await computeFileSha256(filePath)).to.equal(expected)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('assertSafeTarEntries', () => {
    it('accepts safe relative entries and rejects traversal or absolute paths', () => {
      const { execFileSync } = require('child_process')
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-tar-test-'))
      try {
        const makeTar = (archivePath, entryName) => {
          execFileSync('python3', [
            '-c',
            'import io, sys, tarfile\n' +
              'with tarfile.open(sys.argv[1], "w:gz") as tf:\n' +
              '  info = tarfile.TarInfo(sys.argv[2])\n' +
              '  data = b"ok"\n' +
              '  info.size = len(data)\n' +
              '  tf.addfile(info, io.BytesIO(data))\n',
            archivePath,
            entryName
          ])
        }

        const safeArchive = path.join(dir, 'safe.tar.gz')
        makeTar(safeArchive, 'client-react/package.json')
        expect(() => assertSafeTarEntries(safeArchive)).to.not.throw()

        const traversalArchive = path.join(dir, 'traversal.tar.gz')
        makeTar(traversalArchive, 'client-react/../../etc/passwd')
        expect(() => assertSafeTarEntries(traversalArchive)).to.throw(/traversal/)

        const absArchive = path.join(dir, 'abs.tar.gz')
        makeTar(absArchive, '/etc/passwd')
        expect(() => assertSafeTarEntries(absArchive)).to.throw(/unsafe archive entry path/)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('sanitizeExtractedRuntime', () => {
    it('normalizes overly permissive file modes and allows internal symlinks', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-sanitize-test-'))
      try {
        const execFile = path.join(dir, 'run.sh')
        const regularFile = path.join(dir, 'index.js')
        const linkPath = path.join(dir, 'link.js')
        fs.writeFileSync(execFile, '#!/bin/sh\n')
        fs.writeFileSync(regularFile, 'module.exports = {}\n')
        fs.chmodSync(execFile, 0o777)
        fs.chmodSync(regularFile, 0o666)
        fs.symlinkSync('index.js', linkPath)

        sanitizeExtractedRuntime(dir)

        if (process.platform !== 'win32') {
          expect(fs.statSync(execFile).mode & 0o777).to.equal(0o755)
          expect(fs.statSync(regularFile).mode & 0o777).to.equal(0o644)
        }
        expect(fs.lstatSync(linkPath).isSymbolicLink()).to.equal(true)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('rejects symlinks escaping the extraction directory and removes outDir', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-escape-test-'))
      try {
        fs.symlinkSync('../../etc/passwd', path.join(dir, 'escape'))
        expect(() => sanitizeExtractedRuntime(dir)).to.throw(/Refusing extracted symlink escaping/)
        expect(fs.existsSync(dir)).to.equal(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })

    it('rejects chained symlinks whose realpath escapes the extraction directory', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-chain-test-'))
      const outsideFile = path.join(os.tmpdir(), `abs-outside-${process.pid}.txt`)
      try {
        fs.writeFileSync(outsideFile, 'outside')
        fs.symlinkSync(outsideFile, path.join(dir, 'hop1'))
        fs.symlinkSync('hop1', path.join(dir, 'hop2'))
        expect(() => sanitizeExtractedRuntime(dir)).to.throw(/Refusing extracted symlink escaping/)
        expect(fs.existsSync(dir)).to.equal(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
        fs.rmSync(outsideFile, { force: true })
      }
    })
  })
})
