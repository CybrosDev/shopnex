// Which storage wins and what stays on the disk, against a small fake S3 server that only answers signed requests
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import sharp from 'sharp'

// Set before the modules load: @shopnex/db picks its database when it is first imported
process.env.DATABASE_URL = 'pglite:memory'
process.env.APP_URL = 'http://shop.test'
process.env.SHOPNEX_SECRET = 'test-secret-test-secret-test-secret-0123'

const { db, prepareDatabase, requireEmbeddedDatabase } = await import('@shopnex/db')
// These tests delete rows: never against a real database
requireEmbeddedDatabase()
const { files: filesTable, storageBackends } = await import('../src/files.schema')
const { DefaultStorageError } = await import('../src/getstore/default-storage')
const { fileService, storageService, readDefaultStorage, readLocalFile, readResizedFile } = await import('../src')
const { eq } = await import('drizzle-orm')

const SHOP = 'default'
const NAMES = ['ENDPOINT', 'REGION', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'].map((n) => `PLATFORM_S3_${n}`)
const objects = new Map<string, Buffer>()
let gets = 0
let down = false
let silent = false
let proxyOnly = false // The service is stopped and the proxy in front of it answers
let stalled: Record<string, string> | undefined // The headers of an answer that stops after three bytes
let server: Server
let root: string
let origin: string
let photo: Uint8Array<ArrayBuffer>

const upload = () => fileService.upload(SHOP, new File([photo], 'photo.png'), {}, db)
const onDisk = async () =>
  (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name)
const bytesOf = async (file: { body: ReadableStream<Uint8Array> } | null) =>
  file && Buffer.from(await new Response(file.body).arrayBuffer())
// The reason is only in the cause, for the log
const refusedBecause = (reason: RegExp) => (e: unknown) =>
  e instanceof DefaultStorageError && reason.test(String(e.cause)) && !reason.test(e.message)

function setBucket() {
  const values = [origin, 'garage', 'platform', 'GKTEST', 'test-secret']
  NAMES.forEach((name, i) => (process.env[name] = values[i]))
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'getstore-files-'))
  process.env.FILES_DIR = root
  photo = new Uint8Array(
    await sharp({ create: { width: 1000, height: 500, channels: 3, background: '#c33' } })
      .png()
      .toBuffer(),
  )
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const key = req.url ?? ''
      const signed = req.headers.authorization?.startsWith('AWS4-HMAC-SHA256')
      if (req.method === 'GET') gets++
      if (silent) server.emit('asked')
      else if (down) req.socket.destroy()
      else if (proxyOnly) res.writeHead(404).end('404 page not found')
      else if (stalled) res.writeHead(200, stalled).write('abc')
      // The shop's own bucket is public, the platform's is not
      else if (!signed && !key.startsWith('/own/')) res.writeHead(403).end()
      else if (key.startsWith('/no-such-bucket/')) res.writeHead(404).end('<Error><Code>NoSuchBucket</Code></Error>')
      else if (req.method === 'PUT') {
        objects.set(key, Buffer.concat(chunks))
        res.writeHead(200).end()
      } else if (req.method === 'DELETE' && objects.has(key)) {
        objects.delete(key)
        res.writeHead(204).end()
      } else if (objects.has(key)) res.writeHead(200).end(objects.get(key))
      else res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  await prepareDatabase()
})

beforeEach(async () => {
  down = silent = proxyOnly = false
  stalled = undefined
  gets = 0
  objects.clear()
  await rm(root, { recursive: true, force: true })
  await mkdir(root)
  await db.delete(filesTable).where(eq(filesTable.shopId, SHOP))
  await db.delete(storageBackends).where(eq(storageBackends.shopId, SHOP))
  setBucket()
})

after(async () => {
  for (const name of NAMES) Reflect.deleteProperty(process.env, name)
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(root, { recursive: true, force: true })
})

describe('where an upload goes', () => {
  test('to the platform bucket when it is set, with the links of the disk and nothing on the disk', async () => {
    const up = await upload()
    assert.deepEqual([...objects.keys()], [`/platform/${up.key}`])
    assert.equal(up.storage, 'local')
    assert.equal(up.url, `http://shop.test/api/files/${up.key}`)
    assert.deepEqual(await onDisk(), [])
  })

  test("to the shop's own bucket when it has one, also with the platform's set", async () => {
    await storageService.useS3(
      SHOP,
      {
        preset: 'minio',
        endpoint: origin,
        region: 'auto',
        bucket: 'own',
        accessKeyId: 'OWN',
        secretAccessKey: 'own-secret',
        publicUrl: `${origin}/own`,
        forcePathStyle: true,
      },
      db,
    )
    const up = await upload()
    assert.deepEqual([...objects.keys()], [`/own/${up.key}`])
    assert.equal(up.url, `${origin}/own/${up.key}`)
    await storageService.useLocal(SHOP, db)
    const next = await upload()
    assert.ok(objects.has(`/platform/${next.key}`), 'back to the default is the platform bucket')
  })

  test('to the disk when nothing is set, also when the variables are there but empty', async () => {
    for (const name of NAMES) process.env[name] = ''
    const up = await upload()
    assert.equal(objects.size, 0)
    assert.ok(await readLocalFile(up.key))
    assert.equal(await readDefaultStorage('default/missing.png', '400'), null)
    await fileService.remove(SHOP, up.id, db)
    assert.deepEqual(await onDisk(), [])
  })

  test('nowhere when a variable is missing: refused, and the reason names it', async () => {
    process.env.PLATFORM_S3_BUCKET = ''
    await assert.rejects(upload(), refusedBecause(/missing: PLATFORM_S3_BUCKET$/))
    assert.deepEqual(await onDisk(), [])
    assert.equal(await fileService.count(SHOP, db), 0)
  })

  test('nowhere when the service is down: refused, never to the disk instead', async () => {
    down = true
    await assert.rejects(upload(), refusedBecause(/fetch failed/))
    assert.deepEqual(await onDisk(), [])
    assert.equal(await fileService.count(SHOP, db), 0)
  })
})

describe('showing a file', () => {
  test('without a width: the original, and nothing stays on the disk', async () => {
    const { key } = await upload()
    const file = await readDefaultStorage(key, undefined)
    assert.equal(file?.size, photo.byteLength)
    assert.deepEqual(await bytesOf(file), Buffer.from(photo))
    assert.deepEqual(await onDisk(), [])
  })

  test('with a width: a WebP copy, the only thing kept, that still opens when the service is down', async () => {
    const { key } = await upload()
    const first = await bytesOf(await readDefaultStorage(key, '390'))
    const meta = await sharp(first!).metadata()
    assert.deepEqual([meta.format, meta.width], ['webp', 400])
    assert.deepEqual(await onDisk(), [path.basename(key).replace('.png', '-400.webp')])
    down = true
    assert.deepEqual(await bytesOf(await readDefaultStorage(key, '400')), first)
    assert.ok(await readResizedFile(key, 400), "the route's own resizing finds the copy")
    assert.equal(gets, 1)
  })

  test('many visitors at once fetch the original once', async () => {
    const { key } = await upload()
    const all = await Promise.all(Array.from({ length: 20 }, () => readDefaultStorage(key, '600')))
    assert.ok(all.every(Boolean))
    await Promise.all(all.map((file) => file?.body.cancel()))
    assert.equal(gets, 1)
  })

  test('an image that can not be resized is served as it is', async () => {
    objects.set('/platform/default/broken.png', Buffer.from('not an image'))
    assert.equal(String(await bytesOf(await readDefaultStorage('default/broken.png', '400'))), 'not an image')
    assert.deepEqual(await onDisk(), [])
  })

  test('a missing file is null; a service that is down or a missing bucket is an error, not a missing file', async () => {
    assert.equal(await readDefaultStorage('default/missing.png', '400'), null)
    assert.equal(await readDefaultStorage('../escape.png', undefined), null)
    process.env.PLATFORM_S3_BUCKET = 'no-such-bucket'
    await assert.rejects(readDefaultStorage('default/a.png', undefined), /NoSuchBucket/)
    proxyOnly = true
    await assert.rejects(readDefaultStorage('default/a.png', undefined), /404 page not found/)
    down = true
    await assert.rejects(readDefaultStorage('default/a.png', '400'))
  })
})

test('a service that takes the request and never answers: given up in time, for saving and for showing', async () => {
  silent = true
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    for (const [run, limit] of [
      [upload, 30_000],
      [() => readDefaultStorage('default/a.png', undefined), 10_000],
    ] as const) {
      const asked = once(server, 'asked')
      const result = assert.rejects(run(), (e: Error) => /in time/.test(`${e.message} ${String(e.cause)}`))
      await asked
      mock.timers.tick(limit)
      await result
    }
  } finally {
    mock.timers.reset()
  }
})

for (const [name, headers, width, downloads] of [
  ['a resized copy', { 'content-length': '1000' }, '400', 1],
  ['a file of unknown size', {}, undefined, 2],
] as const) {
  test(`a download that stops halfway, for ${name}: given up in time, and the next visitor gets the file`, async () => {
    const { key } = await upload()
    stalled = headers
    const fetched = mock.method(globalThis, 'fetch')
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const result = Promise.all([1, 2].map(() => assert.rejects(readDefaultStorage(key, width), /in time/)))
      while (fetched.mock.callCount() < downloads) await setImmediate()
      await Promise.all(fetched.mock.calls.map((call) => call.result))
      await setImmediate()
      mock.timers.tick(30_000)
      await result
    } finally {
      mock.timers.reset()
      fetched.mock.restore()
    }
    stalled = undefined
    assert.ok(await bytesOf(await readDefaultStorage(key, width)))
  })
}

describe('deleting a file', () => {
  test('removes it from the bucket, and its copies', async () => {
    const up = await upload()
    await bytesOf(await readDefaultStorage(up.key, '400'))
    await fileService.remove(SHOP, up.id, db)
    assert.equal(objects.size, 0)
    assert.deepEqual(await onDisk(), [])
  })

  test('is refused when the file may still be there: the service is stopped or the bucket is wrong', async () => {
    const [first, second] = [await upload(), await upload()]
    proxyOnly = true
    await assert.rejects(fileService.remove(SHOP, first.id, db), refusedBecause(/404 page not found/))
    proxyOnly = false
    process.env.PLATFORM_S3_BUCKET = 'no-such-bucket'
    await assert.rejects(fileService.remove(SHOP, second.id, db), refusedBecause(/NoSuchBucket/))
    assert.equal(objects.size, 2)
  })

  test('is fine when the service says the file is already gone', async () => {
    const up = await upload()
    objects.clear()
    await fileService.remove(SHOP, up.id, db)
    assert.equal(await fileService.count(SHOP, db), 0)
  })

  test('also one from before the bucket, which is still on the disk', async () => {
    for (const name of NAMES) process.env[name] = ''
    const old = await upload()
    setBucket()
    assert.ok(await readLocalFile(old.key), 'it keeps opening from the disk')
    await fileService.remove(SHOP, old.id, db)
    assert.deepEqual(await onDisk(), [])
  })
})
