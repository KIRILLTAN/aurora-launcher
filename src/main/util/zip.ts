import fs from 'fs'
import path from 'path'
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import yauzl from 'yauzl'
import yazl from 'yazl'
import { CancelledError } from './cancel'
import { renameRetry } from './store'

/*
 * Асинхронная работа с zip/jar без загрузки архива в память целиком.
 * adm-zip читает весь файл синхронно — на больших модах и модпаках это
 * подвешивало главный процесс (а вместе с ним и окно) на секунды.
 */

export function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) =>
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => (err || !zip ? reject(err || new Error('Не удалось открыть архив')) : resolve(zip)))
  )
}

/** Обходит оглавление; visit может вернуть Promise — следующий файл читается после него. */
export async function walkZip(file: string, visit: (e: yauzl.Entry, zip: yauzl.ZipFile) => void | boolean | Promise<void | boolean>): Promise<void> {
  const zip = await openZip(file)
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('entry', (e: yauzl.Entry) => {
        Promise.resolve(visit(e, zip)).then(
          (stop) => (stop === true ? resolve() : zip.readEntry()),
          reject
        )
      })
      zip.on('end', resolve)
      zip.on('error', reject)
      zip.readEntry()
    })
  } finally {
    zip.close()
  }
}

export function entryStream(zip: yauzl.ZipFile, e: yauzl.Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => zip.openReadStream(e, (err, s) => (err || !s ? reject(err || new Error('read')) : resolve(s))))
}

export async function entryBuffer(zip: yauzl.ZipFile, e: yauzl.Entry): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of (await entryStream(zip, e)) as AsyncIterable<Buffer>) chunks.push(c)
  return Buffer.concat(chunks)
}

export async function zipEntryNames(file: string): Promise<string[]> {
  const names: string[] = []
  await walkZip(file, (e) => void names.push(e.fileName))
  return names
}

/** Читает несколько файлов из архива за один проход. */
export async function readZipFiles(file: string, names: string[]): Promise<Map<string, Buffer>> {
  const want = new Set(names)
  const out = new Map<string, Buffer>()
  await walkZip(file, async (e, zip) => {
    if (!want.has(e.fileName)) return
    out.set(e.fileName, await entryBuffer(zip, e))
    return out.size === want.size
  })
  return out
}

export async function readZipText(file: string, name: string): Promise<string | null> {
  return (await readZipFiles(file, [name])).get(name)?.toString('utf8') ?? null
}

/**
 * Распаковка: target(name) возвращает путь назначения или null, чтобы пропустить файл.
 * Между файлами отдаёт управление циклу событий — окно не замирает.
 */
export async function extractZip(file: string, target: (name: string) => string | null, signal?: AbortSignal, onFile?: (name: string) => void): Promise<number> {
  let n = 0
  const made = new Set<string>()
  await walkZip(file, async (e, zip) => {
    if (signal?.aborted) throw new CancelledError()
    if (e.fileName.endsWith('/')) return
    const dst = target(e.fileName.replace(/\\/g, '/'))
    if (!dst) return
    const dir = path.dirname(dst)
    if (!made.has(dir)) {
      await fs.promises.mkdir(dir, { recursive: true })
      made.add(dir)
    }
    await pipeline(await entryStream(zip, e), fs.createWriteStream(dst))
    // права на запуск (bin/java в архивах JDK)
    const mode = (e.externalFileAttributes >>> 16) & 0o777
    if (mode & 0o111 && process.platform !== 'win32') await fs.promises.chmod(dst, mode).catch(() => undefined)
    n++
    onFile?.(e.fileName)
  })
  return n
}

export interface ZipInput {
  /** файл на диске */
  file?: string
  /** или готовое содержимое */
  data?: Buffer
  /** путь внутри архива через «/» */
  name: string
  size: number
}

/** Все файлы папки для writeZip; skip — пропустить файл по имени внутри архива. */
export async function zipFolder(dir: string, prefix: string, skip?: (name: string) => boolean): Promise<ZipInput[]> {
  const out: ZipInput[] = []
  const walk = async (cur: string, rel: string): Promise<void> => {
    for (const e of await fs.promises.readdir(cur, { withFileTypes: true })) {
      const p = path.join(cur, e.name)
      const name = `${rel}/${e.name}`
      if (e.isDirectory()) await walk(p, name)
      else if (e.isFile() && !skip?.(name)) out.push({ file: p, name, size: (await fs.promises.stat(p)).size })
    }
  }
  await walk(dir, prefix)
  return out
}

/** уже сжатое второй раз не сжимаем — только трата времени */
const PACKED = /\.(jar|zip|png|jpe?g|ogg|mp[34]|gz|mca|mcr|disabled)$/i

/**
 * Пишет zip потоком: память не растёт с размером мира, окно не замирает, архив может быть больше 2 ГБ.
 * До полного завершения архив лежит рядом под именем .part — при ошибке или отмене не остаётся битого файла.
 */
export async function writeZip(target: string, items: ZipInput[], onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  const total = items.reduce((s, i) => s + i.size, 0) || 1
  let done = 0
  const zip = new yazl.ZipFile()
  const tmp = target + '.part'
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      done += chunk.length
      try {
        onProgress?.(Math.min(done, total), total)
        cb(null, chunk)
      } catch (e) {
        cb(e as Error)
      }
    }
  })
  try {
    const written = pipeline(zip.outputStream as unknown as NodeJS.ReadableStream, counter, fs.createWriteStream(tmp), { signal })
    // ошибка чтения одного из файлов приходит событием архива, а не потока — без этого запись зависла бы навсегда
    const failed = new Promise<never>((_resolve, reject) => zip.on('error', reject))
    failed.catch(() => undefined)
    for (const i of items) {
      const opts = { compress: !PACKED.test(i.name) }
      if (i.data) zip.addBuffer(i.data, i.name, opts)
      else zip.addFile(i.file!, i.name, opts)
    }
    zip.end()
    written.catch(() => undefined)
    await Promise.race([written, failed])
    await fs.promises.rm(target, { force: true })
    renameRetry(tmp, target)
  } catch (e) {
    await fs.promises.rm(tmp, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined)
    if (signal?.aborted) throw new CancelledError()
    throw e
  }
}
