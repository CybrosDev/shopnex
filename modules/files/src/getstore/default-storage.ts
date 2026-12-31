// Files of shops without their own bucket: in the platform's when PLATFORM_S3_* is set, else on the disk. Rows stay 'local'.
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { AwsClient } from 'aws4fetch'
import { defineError } from '@shopnex/kit'
import type { S3Config } from '../files.schema'
import { readResizedFile, snapWidth, WIDTHS } from '../resize'
import { objectUrl, s3Provider } from '../s3'
import { KEY_PATTERN, localPath, localRoot, type StorageProvider } from '../storage'

// A 503 and not a FilesError: those are the caller's to fix, and the API does not log them
export const DefaultStorageError = defineError('DefaultStorageError', { STORAGE_UNAVAILABLE: 'SERVICE_UNAVAILABLE' })

interface ServedFile {
  size: number
  body: ReadableStream<Uint8Array>
}

const NAMES = ['ENDPOINT', 'REGION', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'] as const
const SAVE_TIMEOUT = 30_000
const DOWNLOAD_TIMEOUT = 30_000
const ANSWER_TIMEOUT = 10_000
const lateError = () => new Error('The default storage did not answer in time')

const setting = (name: (typeof NAMES)[number]) => process.env[`PLATFORM_S3_${name}`]?.trim() ?? ''
const isSet = () => NAMES.some((name) => setting(name))

/** Throws on half a setup: using the disk instead would hide the mistake and scatter the files over two places */
function platformBucket() {
  const missing = NAMES.filter((name) => !setting(name)).map((name) => `PLATFORM_S3_${name}`)
  if (missing.length) throw new Error(`The default storage is not fully set up, missing: ${missing.join(', ')}`)
  const config: S3Config = {
    preset: 'other',
    endpoint: setting('ENDPOINT'),
    region: setting('REGION'),
    bucket: setting('BUCKET'),
    accessKeyId: setting('ACCESS_KEY_ID'),
    publicUrl: '', // The bucket is private: the API serves its files
    forcePathStyle: true,
  }
  return { config, secretAccessKey: setting('SECRET_ACCESS_KEY') }
}

// The limit in `s3Provider` may never fire: Node can garbage-collect a signal that goes through aws4fetch's Request
async function inTime(run: Promise<void>) {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(lateError())
    }, SAVE_TIMEOUT)
  })
  await Promise.race([run, late]).finally(() => {
    clearTimeout(timer)
  })
}

function timeLimit(ms: number) {
  const abort = new AbortController()
  const timer = setTimeout(() => {
    abort.abort(lateError())
  }, ms)
  return {
    signal: abort.signal,
    clear: () => {
      clearTimeout(timer)
    },
  }
}

/** The merchant gets `message`; the reason is the cause, which the API logs */
async function orUnavailable(message: string, run: () => Promise<void>) {
  try {
    await run()
  } catch (reason) {
    const error = new DefaultStorageError('STORAGE_UNAVAILABLE', message)
    error.cause = reason
    throw error
  }
}

const copyPath = (key: string, width: number) =>
  path.join(localRoot(), '.resized', key.replace(/\.[a-z0-9]+$/, `-${String(width)}.webp`))

/** The disk, with the platform's bucket in its place when one is set */
export function withDefaultStorage(disk: StorageProvider): StorageProvider {
  return {
    ...disk,
    async put(key, body, contentType) {
      if (!isSet()) return disk.put(key, body, contentType)
      await orUnavailable('The file could not be saved. Try again in a few minutes.', async () => {
        const { config, secretAccessKey } = platformBucket()
        await inTime(s3Provider('local', config, secretAccessKey).put(key, body, contentType))
      })
    },
    async delete(key) {
      // Also a file from before the bucket, which is still on the disk
      await disk.delete(key)
      if (!isSet()) return
      await Promise.all(WIDTHS.map((width) => rm(copyPath(key, width), { force: true })))
      await orUnavailable('The file could not be deleted from the storage.', async () => {
        // Not the delete of `s3Provider`: it takes every 404 for a file that is gone
        const res = await ask(key, 'DELETE')
        if (!res.ok) await onlyIfMissing(res)
      })
    },
  }
}

/** Gives up in time and drops the connection: every visitor who asks for the same copy waits for this download */
async function readAll(body: ReadableStream<Uint8Array>) {
  const { signal, clear } = timeLimit(DOWNLOAD_TIMEOUT)
  const limited = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })
  return new Uint8Array(await new Response(limited).arrayBuffer().finally(clear))
}

/** The time limit is only until the headers: a visitor on a slow line may take longer to load a large photo */
async function ask(key: string, method: 'GET' | 'DELETE') {
  const { config, secretAccessKey } = platformBucket()
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey,
    service: 's3',
    region: config.region,
  })
  // The signal goes to `fetch` itself, see `inTime`
  const request = await client.sign(objectUrl(config, key), { method })
  const { signal, clear } = timeLimit(ANSWER_TIMEOUT)
  return fetch(request, { redirect: 'manual', signal }).finally(clear)
}

/** Throws unless the service itself says there is no such file: a proxy answers 404 too while the service is stopped */
async function onlyIfMissing(res: Response) {
  const reason = await res.text().catch(() => '')
  if (res.status === 404 && reason.includes('<Code>NoSuchKey</Code>')) return
  throw new Error(`The default storage answered HTTP ${String(res.status)}: ${reason.slice(0, 300)}`)
}

/** Null when there is no such object; throws when the service does not answer, so the API never says 404 for that */
async function readObject(key: string): Promise<ServedFile | null> {
  const res = await ask(key, 'GET')
  if (res.ok && res.body) {
    const size = res.headers.get('content-length')
    if (size) return { size: Number(size), body: res.body }
    return fileOf(await readAll(res.body))
  }
  await onlyIfMissing(res)
  return null
}

const fileOf = (bytes: Uint8Array<ArrayBuffer>): ServedFile => ({
  size: bytes.byteLength,
  body: new Blob([bytes]).stream(),
})

/** Makes the resized copy of an object where `readResizedFile` looks for it, and answers with the original's bytes */
async function makeCopy(key: string, width: number) {
  const original = await readObject(key)
  if (!original) return null
  const bytes = await readAll(original.body)
  // Resized under a name of its own, so the original is never on the disk where the API would serve it
  const staged = `_incoming/${randomUUID()}${path.extname(key)}`
  try {
    await mkdir(path.dirname(localPath(staged)), { recursive: true })
    await writeFile(localPath(staged), bytes)
    const made = await readResizedFile(staged, width)
    if (made) {
      await made.body.cancel()
      await mkdir(path.dirname(copyPath(key, width)), { recursive: true })
      await rename(copyPath(staged, width), copyPath(key, width))
    }
  } catch {
    // Such as a full disk: the visitor gets the original, as from `readResizedFile`
  } finally {
    await rm(localPath(staged), { force: true })
  }
  return bytes
}

// Copies being made, so a page many people open at once fetches each original once per width
const making = new Map<string, ReturnType<typeof makeCopy>>()

function makeCopyOnce(key: string, width: number) {
  const id = copyPath(key, width)
  const running = making.get(id)
  if (running) return running
  const started = makeCopy(key, width).finally(() => making.delete(id))
  making.set(id, started)
  return started
}

/** For the API's file route: with a width it leaves the copy where the route's own `readResizedFile` finds it */
export async function readDefaultStorage(key: string, rawWidth: unknown): Promise<ServedFile | null> {
  if (!isSet() || !KEY_PATTERN.test(key)) return null
  const width = snapWidth(rawWidth)
  if (!width || key.endsWith('.gif')) return readObject(key)
  const copy = await readResizedFile(key, width)
  if (copy) return copy
  const original = await makeCopyOnce(key, width)
  return original && ((await readResizedFile(key, width)) ?? fileOf(original))
}
