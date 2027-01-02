import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Embeddings } from '../lib/embeddings.js'
import { canCheckDevice } from '../lib/device-permissions.js'
import { authorizedDevice, devicePrompt, DeviceEmbeddings, DEVICE_MODEL, DEVICE_URL, hasDevicePolicy } from '../lib/local-embeddings.js'

const linux = { skip: process.platform !== 'linux' || !process.getuid?.() }
const windows = process.platform === 'win32'
const devices = { skip: !canCheckDevice(process.platform) }
const body = JSON.stringify({ model: DEVICE_MODEL, input: ['a private note'] })
const request = client => client.request(body, AbortSignal.timeout(3000))

function fixture(t, behavior, portable = true) {
  const parent = realpathSync.native(tmpdir())
  const home = mkdtempSync(join(parent, 'local-embedding-'))
  const data = join(home, '.dsh')
  const dir = join(home, '.local/share/dsh-local-ai/embed')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const script = `${portable ? '' : `#!${process.execPath}`}
    const backend = process.argv[2]; let calls = 0;
    if (process.argv.length !== 3 || process.env.DSH_HOME || process.env.DSH_INSTALL_DIR || process.env.NODE_OPTIONS) process.exit(1);
    import('node:readline').then(({createInterface}) => {
      createInterface({input: process.stdin}).on('line', line => {
        const {input} = JSON.parse(line); calls++;
        const reply = () => process.stdout.write(JSON.stringify({backend, data: input.map((_,index) => ({index, embedding: Array(768).fill(calls)}))}) + '\\n');
        ${behavior}
      })
    })`
  const launcher = portable ? 'launch.mjs' : undefined
  const command = join(dir, launcher ?? 'launch'), config = join(dir, 'acceleration.json')
  const sha256 = createHash('sha256').update(script).digest('hex')
  const save = fields => writeFileSync(config, JSON.stringify({ enabled: true, sha256, dshHome: data, launcher, idleMs: 1000, ...fields }), { mode: 0o600 })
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

test('POSIX admission requires safe open flags and matching non-root IDs, not a particular OS name', () => {
  const flags = { O_NOFOLLOW: 1, O_NONBLOCK: 2 }
  const user = { getuid: () => 10001, geteuid: () => 10001 }
  for (const platform of ['android', 'darwin', 'linux', 'freebsd', 'openbsd', 'netbsd']) {
    assert.equal(canCheckDevice(platform, flags, user), true)
    for (const invalid of [{}, { getuid: () => 0, geteuid: () => 0 }, { ...user, geteuid: () => 0 }]) {
      assert.equal(canCheckDevice(platform, flags, invalid), false)
    }
    for (const invalid of [{ O_NOFOLLOW: 1 }, { O_NONBLOCK: 2 }]) assert.equal(canCheckDevice(platform, invalid, user), false)
  }
  assert.equal(canCheckDevice('unknown', {}, {}), false)
})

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

test('the existing Linux executable contract still runs over the pinned descriptor', linux, async t => {
  const f = fixture(t, 'reply()', false)
  assert.equal((await request(f.client))[0].embedding[0], 1)
  chmodSync(f.command, 0o600)
  await assert.rejects(request(f.client))
})

test('no automatic reranking when a device install is revoked or its launcher changes', devices, async t => {
  const f = fixture(t, 'reply()')
  assert.equal(hasDevicePolicy(f.home, f.data), true)
  assert.equal(hasDevicePolicy(f.home, f.data + '-other'), false)
  assert.equal(authorizedDevice(() => true, f.home, f.data + '-other'), undefined)
  assert.equal(f.auth(() => true), true)
  f.save({ enabled: false })
  assert.equal(hasDevicePolicy(f.home, f.data), true)
  await assert.rejects(request(f.client))
  f.save()
  if (!windows) {
    chmodSync(f.config, 0o644)
    assert.equal(hasDevicePolicy(f.home, f.data), true)
    await assert.rejects(request(f.client))
    chmodSync(f.config, 0o600)
  }
  writeFileSync(f.command, 'changed')
  assert.equal(hasDevicePolicy(f.home, f.data), true)
  assert.equal(f.auth(() => true), undefined)
})

test('launch.mjs is explicit and fixed, with no launcher supplied by a setting or alias', devices, t => {
  const f = fixture(t, 'reply()')
  for (const launcher of [undefined, 'other', './launch.mjs', '../embed/launch.mjs', f.command]) {
    f.save({ launcher })
    assert.equal(f.auth(() => true), undefined)
  }
  f.save()
  linkSync(f.command, join(f.dir, 'alias'))
  assert.equal(f.auth(() => true), undefined)
})

test('Windows denies a newly shared launcher even when bytes and policy are unchanged', { skip: !windows }, t => {
  const f = fixture(t, 'reply()')
  assert.equal(f.auth(() => true), true)
  const { SystemRoot } = process.env
  const file = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Only the temporary, inert fixture is shared, never a real device policy.
  execFileSync(file, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $acl = [IO.File]::GetAccessControl($env:TEST_FILE)
    $everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Read', 'Allow'))
    [IO.File]::SetAccessControl($env:TEST_FILE, $acl)`], {
    windowsHide: true, env: { SystemRoot, TEST_FILE: f.command }, timeout: 4000,
  })
  assert.equal(f.auth(() => true), undefined)
  assert.equal(hasDevicePolicy(f.home, f.data), true)
})

test('pipe stays local, reuses one worker, stops on revocation and idle timeout', devices, async t => {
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
  assert.deepEqual(readdirSync(f.dir).sort(), ['acceleration.json', 'launch.mjs'])
})

test('failed Vulkan worker falls back to CPU; denied and cancelled requests do not', devices, async t => {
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
