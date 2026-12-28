import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Embeddings } from '../lib/embeddings.js'
import { authorizedDevice, devicePrompt, DeviceEmbeddings, DEVICE_MODEL, DEVICE_URL, hasDevicePolicy } from '../lib/local-embeddings.js'

const linux = { skip: process.platform !== 'linux' || !process.getuid?.() }
const body = JSON.stringify({ model: DEVICE_MODEL, input: ['a private note'] })
const request = client => client.request(body, AbortSignal.timeout(3000))

function fixture(t, behavior) {
  const parent = realpathSync(tmpdir())
  const home = mkdtempSync(join(parent, 'local-embedding-'))
  const data = join(home, '.dsh')
  const dir = join(home, '.local/share/dsh-local-ai/embed')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const script = `#!${process.execPath}
    const backend = process.argv[2]; let calls = 0;
    if (process.argv.length !== 3 || process.env.DSH_HOME) process.exit(1);
    import('node:readline').then(({createInterface}) => {
      createInterface({input: process.stdin}).on('line', line => {
        const {input} = JSON.parse(line); calls++;
        const reply = () => process.stdout.write(JSON.stringify({backend, data: input.map((_,index) => ({index, embedding: Array(768).fill(calls)}))}) + '\\n');
        ${behavior}
      })
    })`
  const command = join(dir, 'launch'), config = join(dir, 'acceleration.json')
  const sha256 = createHash('sha256').update(script).digest('hex')
  const save = fields => writeFileSync(config, JSON.stringify({ enabled: true, sha256, dshHome: data, idleMs: 1000, ...fields }), { mode: 0o600 })
  writeFileSync(command, script, { mode: 0o700 })
  save()
  const auth = use => authorizedDevice(use, home, data)
  const client = new DeviceEmbeddings(auth, () => 2 ** 31)
  t.after(async () => {
    await client.close()
    assert.equal(realpathSync(home), home)
    assert.equal(dirname(home), parent)
    assert.match(basename(home), /^local-embedding-[a-zA-Z0-9]{6}$/u)
    rmSync(home, { recursive: true })
  })
  return { command, config, dir, home, data, client, auth, save }
}

test('only exact device URI and model pair can invoke a local worker', async () => {
  for (const [embeddingUrl, embeddingModel] of [[DEVICE_URL, 'other'], [DEVICE_URL + '/', DEVICE_MODEL], ['local://sh', DEVICE_MODEL]]) {
    const client = new Embeddings({ embeddingUrl, embeddingModel })
    assert.equal(client.backend, undefined)
    await assert.rejects(client.rank('project', 'query', [{ id: 'id', text: 'a note' }]), /local embeddings unavailable/)
  }
  assert.equal(devicePrompt('离线同步', 'search'), 'task: search result | query: 离线同步')
  assert.equal(devicePrompt('find code for duplicate removal', 'code'), 'task: code retrieval | query: find code for duplicate removal')
  assert.equal(devicePrompt('函数'), 'title: none | text: 函数')
})

test('no automatic reranking when a device install is revoked or its launcher changes', linux, async t => {
  const f = fixture(t, 'reply()')
  assert.equal(hasDevicePolicy(f.home, f.data), true)
  assert.equal(hasDevicePolicy(f.home, f.data + '-other'), false)
  assert.equal(authorizedDevice(() => true, f.home, f.data + '-other'), undefined)
  assert.equal(f.auth(() => true), true)
  f.save({ enabled: false })
  assert.equal(hasDevicePolicy(f.home, f.data), true)
  await assert.rejects(request(f.client))
  f.save()
  chmodSync(f.config, 0o644)
  assert.equal(hasDevicePolicy(f.home, f.data), true)
  await assert.rejects(request(f.client))
  chmodSync(f.config, 0o600)
  writeFileSync(f.command, 'changed')
  assert.equal(hasDevicePolicy(f.home, f.data), true)
  assert.equal(f.auth(() => true), undefined)
})

test('pipe stays local, reuses one worker, stops on revocation and idle timeout', linux, async t => {
  const f = fixture(t, 'reply()')
  assert.equal(f.client.backend, 'idle')
  assert.equal((await request(f.client))[0].embedding[0], 1)
  assert.equal(f.client.backend, 'vulkan')
  assert.equal((await request(f.client))[0].embedding[0], 2)
  await delay(1100)
  assert.equal(f.client.backend, 'idle')
  assert.equal((await request(f.client))[0].embedding[0], 1)
  f.save({ enabled: false })
  await assert.rejects(request(f.client))
  assert.equal(f.client.backend, 'idle')
  assert.deepEqual(readdirSync(f.dir).sort(), ['acceleration.json', 'launch'])
})

test('failed Vulkan worker falls back to CPU; denied and cancelled requests do not', linux, async t => {
  const f = fixture(t, `if (backend === 'vulkan') process.exit(1); reply()`)
  assert.equal((await request(f.client))[0].embedding[0], 1)
  assert.equal(f.client.backend, 'cpu')
  const low = new DeviceEmbeddings(f.auth, () => 32 * 1024 ** 2)
  await assert.rejects(request(low))
  assert.equal(low.backend, 'idle')
  const wait = fixture(t, `if (backend === 'cpu') reply()`)
  await assert.rejects(wait.client.request(body, AbortSignal.timeout(150)), { name: 'TimeoutError' })
  assert.equal(wait.client.backend, 'idle')
  await assert.rejects(wait.client.request(body, AbortSignal.abort()), { name: 'AbortError' })
})

test('cache never converts a later note-only batch into queries and rejects nonfinite replies', async t => {
  const batches = []
  t.mock.method(DeviceEmbeddings.prototype, 'request', async body => {
    const { input } = JSON.parse(body)
    batches.push(input)
    return input.map((x, index) => ({ index, embedding: [1, x.endsWith('bad') ? Infinity : 0] }))
  })
  const client = new Embeddings({ embeddingUrl: DEVICE_URL, embeddingModel: DEVICE_MODEL, embeddingBatch: 2 })
  const notes = ['first', 'second', 'third'].map((text, i) => ({ id: String(i), text }))
  await client.rank('a', 'why', notes)
  await client.rank('a', 'how', notes)
  assert.deepEqual(batches, [['task: search result | query: why', 'title: none | text: first'],
    ['title: none | text: second', 'title: none | text: third'], ['task: search result | query: how']])
  await assert.rejects(client.rank('a', 'bad', notes), { message: 'dsh-memory: local embeddings unavailable' })
  await client.clear()
})

test('use distinct query prompts for text and code; cache only documents', async t => {
  const seen = []
  t.mock.method(DeviceEmbeddings.prototype, 'request', async body => {
    const { input } = JSON.parse(body)
    seen.push(input)
    return input.map((s, index) => ({ index, embedding: /code retrieval|def unique/u.test(s) ? [1, 0] : [0, 1] }))
  })
  const client = new Embeddings({ embeddingUrl: DEVICE_URL, embeddingModel: DEVICE_MODEL, embeddingSimilarity: 90, embeddingBatch: 8 })
  const notes = [{ id: 'source', text: 'def unique(xs): return list(dict.fromkeys(xs))' }, { id: 'text', text: 'Use stable deduplication' }]
  for (const q of ['保留顺序去重', 'remove duplicates']) assert.deepEqual(await client.rank('a', q, notes), ['source', 'text'])
  assert.deepEqual(seen.map(rows => rows.length), [4, 2])
  assert.deepEqual(seen[1], ['task: search result | query: remove duplicates', 'task: code retrieval | query: remove duplicates'])
  await client.clear()
})
