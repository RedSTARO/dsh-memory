import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { freemem, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { canCheckDevice, verifyMac, verifyWindows } from './device-permissions.js'

// A fixed endpoint, not an executable path supplied by the Settings form.
export const DEVICE_URL = 'local://embeddinggemma-2'
export const DEVICE_MODEL = 'embeddinggemma-2'
const unavailable = () => new Error('dsh-memory: device embeddings unavailable')
const windows = process.platform === 'win32'
const portable = 'launch.mjs'

function openPrivate(path, limit, executable = false) {
  if (windows && (!lstatSync(path).isFile() || realpathSync.native(path) !== path)) throw unavailable()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o7077))) || stat.nlink !== 1
      || stat.size < 1 || stat.size > limit || (executable && !(stat.mode & 0o100))) throw unavailable()
    return fd
  } catch (error) { closeSync(fd); throw error }
}

// The only executable is authorized on the host, outside the syncable plugin.
// Read just the small opt-in and launcher; weight checks belong to that process.
export function authorizedDevice(use, home = homedir(), dataHome = process.env.DSH_HOME || join(home, '.dsh')) {
  if (!canCheckDevice(process.platform)) return
  let cwd = home
  try {
    const paths = []
    for (const part of ['', '.local', 'share', 'dsh-local-ai', 'embed']) {
      cwd = join(cwd, part)
      paths.push(cwd)
      const stat = lstatSync(cwd)
      if (!stat.isDirectory() || (!windows && (stat.uid !== process.getuid() || (stat.mode & (part === 'embed' ? 0o077 : 0o022))))) return
    }
    if (realpathSync.native(cwd) !== cwd) return
    const policy = join(cwd, 'acceleration.json')
    paths.push(policy, join(cwd, portable))
    const unchanged = windows && verifyWindows(paths)
    if (process.platform === 'darwin') verifyMac(paths)
    const marker = openPrivate(policy, 4096)
    let options
    try { options = JSON.parse(readFileSync(marker, 'utf8')) } finally { closeSync(marker) }
    const { enabled, sha256, idleMs = 300000, dshHome, launcher = 'launch' } = options
    if (enabled !== true || dshHome !== resolve(dataHome) || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)
      || !Number.isInteger(idleMs) || idleMs < 1000 || idleMs > 900000) return
    const native = process.platform === 'linux' && launcher === 'launch'
    if (!native && launcher !== portable) return
    const fd = openPrivate(join(cwd, launcher), 65536, native)
    try {
      const bytes = readFileSync(fd)
      if (createHash('sha256').update(bytes).digest('hex') !== sha256 || (windows && !unchanged())) return
      return use({ fd, cwd, home, sha256, idleMs, launcher, source: native ? undefined : bytes })
    } finally { closeSync(fd) }
  } catch { return undefined }
}

// A broken worker is not permission to re-enable model-based reranking.
// This check can only *disable* sending data. It never authorizes execution.
export function hasDevicePolicy(home = homedir(), dataHome = process.env.DSH_HOME || join(home, '.dsh')) {
  if (!windows && (!process.getuid || !constants.O_NOFOLLOW || !constants.O_NONBLOCK)) return false
  const path = join(home, '.local', 'share', 'dsh-local-ai', 'embed', 'acceleration.json')
  try {
    const fd = openPrivate(path, 4096)
    try { return JSON.parse(readFileSync(fd, 'utf8')).dshHome === resolve(dataHome) }
    finally { closeSync(fd) }
  } catch (error) {
    return error.code !== 'ENOENT' && resolve(dataHome) === join(home, '.dsh')
  }
}

export const deviceInstalled = !!authorizedDevice(() => true)

// A question can ask for an implementation without naming any language. When
// notes contain source code, encode both query tasks in the same GPU batch.
export function codeNote(text) {
  return /(?:```|=>|\b(?:function|def|class|fun|fn|const|let|import|return)\s+\w|\bselect\s+.+\bfrom\s+|\b\w+(?:\.\w+)+\s*\(|\w+\([^)]*\)\s*\{)/iu.test(text)
}

export function devicePrompt(text, task) {
  if (task === 'code') return `task: code retrieval | query: ${text}`
  if (task === 'search') return `task: search result | query: ${text}`
  return `title: none | text: ${text}`
}

// Never use a loopback listener, a shell, the caller's environment or a file
// for the request. Only a single bounded JSON line can be in flight.
function start({ fd, cwd, home, sha256, launcher, source }, backend) {
  // Run exactly the verified bytes, not a path reopened after verification.
  // Use a separate one-shot channel; neither source nor requests go in argv.
  const bootstrap = `process.once('message', code => {
    process.disconnect()
    import('data:text/javascript;base64,' + code).catch(() => process.exit(1))
  })`
  const env = windows
    ? { USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, 'System32') }
    : { HOME: home, PATH: process.platform === 'android' ? '/system/bin' : '/usr/bin:/bin', LANG: 'C.UTF-8' }
  if (source && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  const child = spawn(source ? process.execPath : '/proc/self/fd/3', source ? ['-e', bootstrap, '--', portable, backend] : [backend], {
    stdio: ['pipe', 'pipe', 'ignore', source ? 'ipc' : fd], cwd, env, windowsHide: true,
  })
  let pending, stopped = false, idle
  const done = new Promise(resolve => child.once('close', () => { stop(); resolve() }))
  function stop() {
    if (!stopped) {
      stopped = true
      clearTimeout(idle)
      pending?.finish()
      child.stdin.destroy()
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    return done
  }
  child.on('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.on('end', stop)
  if (source) child.send(source.toString('base64'), error => { if (error) stop() })
  child.stdout.on('data', chunk => {
    if (!pending || stopped || pending.bytes + chunk.length > 2 * 1024 * 1024) return void stop()
    pending.chunks.push(chunk)
    pending.bytes += chunk.length
    const end = chunk.indexOf(10)
    if (end < 0) return
    if (end === chunk.length - 1) {
      try {
        const reply = JSON.parse(Buffer.concat(pending.chunks).toString('utf8'))
        if (reply.backend === backend && Array.isArray(reply.data) && reply.data.every(row => row.embedding?.length === 768)) {
          pending.finish(reply.data)
          return
        }
      } catch { /* Drop malformed output without logging it. */ }
    }
    stop()
  })
  return {
    backend, sha256, launcher, stop, get stopped() { return stopped },
    async request(body, signal, idleMs) {
      signal.throwIfAborted()
      if (pending || stopped) throw unavailable()
      clearTimeout(idle)
      return new Promise((resolve, reject) => {
        pending = {
          chunks: [], bytes: 0,
          finish(data) {
            signal.removeEventListener('abort', stop)
            pending = undefined
            if (!data) { reject(unavailable()); return }
            idle = setTimeout(stop, idleMs)
            idle.unref()
            resolve(data)
          },
        }
        signal.addEventListener('abort', stop, { once: true })
        try { child.stdin.write(body + '\n') } catch { stop() }
      })
    },
  }
}

export class DeviceEmbeddings {
  #worker
  #backoff = 0
  #closing
  #authorize
  #available
  constructor(authorize = authorizedDevice, available = freemem) {
    this.#authorize = authorize
    this.#available = available
  }

  get backend() { return this.#worker && !this.#worker.stopped ? this.#worker.backend : 'idle' }

  close() {
    if (this.#worker) this.#closing = this.#worker.stop()
    this.#worker = undefined
    return this.#closing
  }

  async request(body, signal) {
    if (Buffer.byteLength(body) > 128 * 1024) throw unavailable()
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.#worker?.stopped) await this.close()
      if (this.#closing) await this.#closing
      signal.throwIfAborted()
      const backend = this.#worker?.backend ?? (Date.now() < this.#backoff ? 'cpu' : 'vulkan')
      const request = this.#authorize(settings => {
        if (this.#available() < (this.#worker ? 512 : 1024) * 1024 ** 2) return
        if (this.#worker && (this.#worker.sha256 !== settings.sha256 || this.#worker.launcher !== settings.launcher)) return
        this.#worker ??= start(settings, backend)
        return this.#worker.request(body, signal, settings.idleMs)
      })
      if (!request) { this.close(); throw unavailable() }
      try { return await request } catch {
        this.close()
        signal.throwIfAborted()
        if (backend === 'cpu') throw unavailable()
        this.#backoff = Date.now() + 300000
      }
    }
    throw unavailable()
  }
}
