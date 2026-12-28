import { createHash } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { integer } from './config.js'
import { DeviceEmbeddings, codeNote, devicePrompt, DEVICE_MODEL, DEVICE_URL } from './local-embeddings.js'
import { rank } from './recall.js'

const MAX_REQUEST_BYTES = 128 * 1024
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_DIMENSIONS = 4096

function invalid() {
  // Never include the URL, response body, query or a note in diagnostics.
  return new Error('dsh-memory: local embeddings unavailable')
}

function endpoint(value) {
  // Check the authority before URL canonicalization (e.g. 127.1 → 127.0.0.1).
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\?#\p{Cc}]/u.test(value)
    || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?\//i.test(value)) throw invalid()
  const url = new URL(value)
  if (url.pathname === '/' || url.pathname.startsWith('//')) throw invalid()
  return url
}

async function read(response) {
  if (response.statusCode !== 200 || Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) {
    response.destroy()
    throw invalid()
  }
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > MAX_RESPONSE_BYTES) throw invalid()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')).data
}

async function embed(url, model, input, signal) {
  const body = JSON.stringify({ model, input })
  const size = Buffer.byteLength(body)
  if (size > MAX_REQUEST_BYTES) {
    // Respect the byte ceiling even for a large batch of JSON-escaped text.
    // Reject an unsplittable input before transmitting the rest of the batch.
    if (input.some(text => Buffer.byteLength(JSON.stringify({ model, input: [text] })) > MAX_REQUEST_BYTES)) throw invalid()
    const mid = Math.floor(input.length / 2)
    const first = await embed(url, model, input.slice(0, mid), signal)
    return first.concat(await embed(url, model, input.slice(mid), signal))
  }
  const client = url.protocol === 'https:' ? https : http
  const data = url instanceof DeviceEmbeddings ? await url.request(body, signal) : await new Promise((resolve, reject) => {
    // No redirects, global proxy agent or DNS resolution, including for localhost.
    const req = client.request({
      agent: false, method: 'POST', signal, path: url.pathname, port: url.port,
      hostname: url.hostname === '[::1]' ? '::1' : '127.0.0.1',
      servername: url.hostname === 'localhost' ? 'localhost' : undefined,
      headers: { host: url.host, 'content-type': 'application/json', 'content-length': size },
    }, response => read(response).then(resolve, reject))
    req.on('error', reject)
    req.end(body)
  })
  signal.throwIfAborted()
  if (!Array.isArray(data) || data.length !== input.length) throw invalid()
  const vectors = []
  for (const { index, embedding } of data) {
    if (!Number.isInteger(index) || index < 0 || index >= input.length || vectors[index]
      || !Array.isArray(embedding) || embedding.length < 2 || embedding.length > MAX_DIMENSIONS
      || !embedding.every(Number.isFinite)) throw invalid()
    const norm = Math.sqrt(embedding.reduce((sum, x) => sum + x * x, 0))
    if (!norm || !Number.isFinite(norm)) throw invalid()
    vectors[index] = Float32Array.from(embedding, x => x / norm)
  }
  return vectors
}

export class Embeddings {
  #url
  #model
  #limits
  #cache = new Map()
  #pending
  #device

  constructor(config = {}) {
    const { embeddingUrl, embeddingModel = 'bge-m3' } = config
    this.#url = embeddingUrl
    this.#model = embeddingModel
    if (embeddingUrl === DEVICE_URL && embeddingModel === DEVICE_MODEL) this.#device = new DeviceEmbeddings()
    this.#limits = {
      timeoutMs: integer(config, 'embeddingTimeoutMs'),
      candidates: integer(config, 'embeddingCandidates'),
      batch: integer(config, 'embeddingBatch'),
      cache: integer(config, 'embeddingCache'),
      similarity: integer(config, 'embeddingSimilarity') / 100,
      hits: integer(config, 'embeddingHits'),
    }
  }

  clear() {
    this.#pending?.abort()
    this.#cache.clear()
    return this.#device?.close()
  }

  get backend() { return this.#device?.backend }

  #remember({ key, vector }) {
    if (!this.#limits.cache) return
    this.#cache.delete(key)
    this.#cache.set(key, vector)
    if (this.#cache.size > this.#limits.cache) this.#cache.delete(this.#cache.keys().next().value)
  }

  async rank(workspace, query, entries, signal) {
    signal?.throwIfAborted()
    if (!this.#url || !entries.length || !query.trim() || this.#pending) return []
    const limits = this.#limits
    const controller = this.#pending = new AbortController()
    const signals = [controller.signal, AbortSignal.timeout(limits.timeoutMs)]
    if (signal) signals.push(signal)
    const active = AbortSignal.any(signals)
    try {
      const url = this.#device ?? endpoint(this.#url)
      const model = this.#model
      if (typeof model !== 'string' || !model.trim() || model.length > 128 || /\p{Cc}/u.test(model)) throw invalid()
      const candidates = entries.length <= limits.candidates ? entries
        : rank(entries, query, true).slice(0, limits.candidates).map(row => row.entry)

      // Hold only scoped content hashes and unit vectors between calls. The query
      // and the mapping to live note IDs are private to this invocation.
      const notes = new Map()
      for (const { text, id } of candidates) {
        const key = createHash('sha256').update(JSON.stringify([workspace, text])).digest('hex')
        if (!notes.has(key)) notes.set(key, { key, text, ids: [], vector: this.#cache.get(key) })
        notes.get(key).ids.push(id)
      }
      const question = { text: query.slice(0, 4096).toWellFormed(), task: 'search' }
      const code = { text: question.text, task: 'code' }
      const missing = [question]
      if (this.#device && candidates.some(entry => codeNote(entry.text))) missing.push(code)
      for (const note of notes.values()) {
        if (note.vector) this.#remember(note)
        else missing.push(note)
      }
      for (let start = 0; start < missing.length; start += limits.batch) {
        active.throwIfAborted()
        const batch = missing.slice(start, start + limits.batch)
        const input = batch.map(note => this.#device ? devicePrompt(note.text, note.task) : note.text)
        const vectors = await embed(url, model, input, active)
        active.throwIfAborted()
        const dimensions = question.vector?.length ?? vectors[0].length
        if (vectors.some(vector => vector.length !== dimensions)) throw invalid()
        // Keep validated batches if a later one times out. A cold notebook can
        // then warm up over several turns instead of retrying the same prefix.
        for (const [i, note] of batch.entries()) {
          note.vector = vectors[i]
          if (note.key) this.#remember(note)
        }
      }

      const scored = []
      for (const { ids, vector, text } of notes.values()) {
        const target = code.vector && codeNote(text) ? code.vector : question.vector
        if (vector.length !== target.length) {
          this.#cache.clear() // The local server may have replaced its model.
          throw invalid()
        }
        // At 100%, compare normalized vectors directly: a Float32 dot product
        // can round below 1 even for two identical vectors.
        const score = limits.similarity === 1 ? Number(vector.every((x, i) => x === target[i]))
          : vector.reduce((sum, x, i) => sum + x * target[i], 0)
        if (score >= limits.similarity) for (const id of ids) scored.push({ id, score })
      }
      scored.sort((a, b) => b.score - a.score)
      const margin = this.#device ? 0.045 : 0.12
      return scored.slice(0, limits.hits).filter(row => row.score >= scored[0].score - margin).map(row => row.id)
    } catch {
      active.throwIfAborted()
      throw invalid()
    } finally {
      this.#pending = undefined
    }
  }
}
