import fs from 'fs'
import path from 'path'
import net from 'net'
import dns from 'dns'
import crypto from 'crypto'
import { nativeImage } from 'electron'
import type { ServerStatus, ModUpdate, WorldInfo, ScreenshotInfo } from '@shared/types'
import { gameDir, getInstance, instanceDir } from './instances'
import { fetchJson, downloadFile, sha1File } from './util/net'
import { exists, ensureDir, safeJoin } from './util/store'
import { withCancellableTask } from './events'
import { isCancel } from './util/cancel'
import { writeZip, zipFolder } from './util/zip'
import { dirs } from './settings'
import { modsDir } from './mods'
import { HELPER_FILE } from './helper'
import { installModrinthProject } from './catalog/modpacks'
import { acceptedLoaders, installProject } from './catalog/projects'

// ---------------- Пинг серверов (Server List Ping) ----------------

function varint(n: number): Buffer {
  const out: number[] = []
  let v = n >>> 0
  do {
    let b = v & 0x7f
    v >>>= 7
    if (v) b |= 0x80
    out.push(b)
  } while (v)
  return Buffer.from(out)
}

function readVarint(buf: Buffer, off: number): [number, number] | null {
  let n = 0
  let shift = 0
  for (let i = off; i < buf.length; i++) {
    n |= (buf[i] & 0x7f) << shift
    if (!(buf[i] & 0x80)) return [n, i + 1]
    shift += 7
    if (shift > 35) throw new Error('bad varint')
  }
  return null
}

function packet(id: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat([varint(id), ...parts])
  return Buffer.concat([varint(body.length), body])
}

function chatText(c: unknown): string {
  if (typeof c === 'string') return c
  if (!c || typeof c !== 'object') return ''
  const o = c as { text?: string; extra?: unknown[]; translate?: string }
  return (o.text || o.translate || '') + (o.extra || []).map(chatText).join('')
}

async function resolveAddress(address: string): Promise<{ host: string; port: number }> {
  const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(address.trim())
  const host = m?.[1] || address
  if (m?.[2]) return { host, port: parseInt(m[2]) }
  try {
    const srv = await dns.promises.resolveSrv(`_minecraft._tcp.${host}`)
    if (srv[0]) return { host: srv[0].name, port: srv[0].port }
  } catch {
    /* нет SRV-записи */
  }
  return { host, port: 25565 }
}

export async function pingServer(address: string): Promise<ServerStatus> {
  const { host, port } = await resolveAddress(address)
  if (port < 1 || port > 65535) return { online: false, error: 'Порт в адресе должен быть от 1 до 65535' }
  return new Promise((resolve) => {
    const started = Date.now()
    const sock = net.connect({ host, port, timeout: 6000 })
    let buf = Buffer.alloc(0)
    // общий срок: сервер, который отвечает по байту в секунду, не держит пинг вечно
    const timer = setTimeout(() => done({ online: false, error: 'Сервер не отвечает' }), 10_000)
    const done = (s: ServerStatus): void => {
      clearTimeout(timer)
      sock.destroy()
      resolve(s)
    }
    sock.on('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8')
      const portBuf = Buffer.alloc(2)
      portBuf.writeUInt16BE(port)
      sock.write(packet(0, varint(767), varint(hostBuf.length), hostBuf, portBuf, varint(1)))
      sock.write(packet(0))
    })
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      if (buf.length > 4 * 1048576) return done({ online: false, error: 'Непонятный ответ сервера' })
      try {
        const len = readVarint(buf, 0)
        if (!len || buf.length < len[1] + len[0]) return
        const id = readVarint(buf, len[1])!
        const strLen = readVarint(buf, id[1])!
        const json = JSON.parse(buf.subarray(strLen[1], strLen[1] + strLen[0]).toString('utf8'))
        done({
          online: true,
          latency: Date.now() - started,
          players: json.players?.online ?? 0,
          maxPlayers: json.players?.max ?? 0,
          version: json.version?.name,
          motd: chatText(json.description).replace(/§./g, '').trim(),
          favicon: typeof json.favicon === 'string' ? json.favicon : undefined
        })
      } catch {
        done({ online: false, error: 'Непонятный ответ сервера' })
      }
    })
    sock.on('timeout', () => done({ online: false, error: 'Сервер не отвечает' }))
    sock.on('error', (e) => done({ online: false, error: e.message }))
  })
}

// ---------------- Ускорение FPS в один клик ----------------

const FPS_MODS: Record<string, string[]> = {
  fabric: ['sodium', 'lithium', 'ferrite-core', 'entityculling', 'immediatelyfast', 'modernfix'],
  quilt: ['sodium', 'lithium', 'ferrite-core', 'entityculling', 'immediatelyfast', 'modernfix'],
  neoforge: ['sodium', 'ferrite-core', 'entityculling', 'modernfix', 'immediatelyfast'],
  forge: ['embeddium', 'ferrite-core', 'entityculling', 'modernfix', 'immediatelyfast']
}

export function boostFps(instanceId: string): Promise<{ installed: string[]; skipped: string[] }> {
  const inst = getInstance(instanceId)
  const list = FPS_MODS[inst.loader]
  if (!list) throw new Error('Для ванильной сборки сначала выберите загрузчик (Fabric/Forge/NeoForge)')
  return withCancellableTask('Ускорение FPS', async (t) => {
    if (fs.readdirSync(modsDir(instanceId)).some((f) => /optifine/i.test(f) && !f.endsWith('.disabled'))) throw new Error('В сборке есть OptiFine — он несовместим с Sodium/Embeddium. Удалите его и повторите.')
    const installed: string[] = []
    const skipped: string[] = []
    for (let i = 0; i < list.length; i++) {
      const slug = list[i]
      t.update(i / list.length, slug)
      try {
        // что мод уже стоит, лаунчер узнаёт по проекту и хешу файла, а не по похожему имени
        const r = await installProject('modrinth', instanceId, slug, 'mod', { onlyMissing: true })
        installed.push(...r.installed)
        if (!r.installed.length) skipped.push(`${slug} (уже есть)`)
      } catch (e) {
        if (isCancel(e)) throw e
        skipped.push(`${slug} (${(e as Error).message})`)
      }
    }
    return { installed, skipped }
  })
}

// ---------------- Шейдеры: Iris/Oculus подбираются под загрузчик ----------------

interface ShaderPlan {
  supported: boolean
  installed?: string
  mods: string[]
  loader?: string
  reason?: string
}

function shaderPlan(instanceId: string): ShaderPlan {
  const inst = getInstance(instanceId)
  const files = fs.readdirSync(modsDir(instanceId)).map((f) => f.toLowerCase()).filter((f) => f.endsWith('.jar'))
  if (files.some((f) => f.includes('optifine'))) return { supported: true, installed: 'OptiFine', mods: [] }
  for (const n of ['iris', 'oculus']) if (files.some((f) => f.startsWith(n + '-') || f.startsWith(n + '_') || f === n + '.jar')) return { supported: true, installed: n === 'iris' ? 'Iris' : 'Oculus', mods: [] }
  const modern = /^\d{2}\./.test(inst.mcVersion)
  switch (inst.loader) {
    case 'fabric':
    case 'quilt':
      return { supported: true, mods: ['iris', 'sodium'] }
    case 'neoforge':
      return inst.mcVersion === '1.20.1' ? { supported: true, mods: ['oculus', 'embeddium'], loader: 'forge' } : { supported: true, mods: ['iris', 'sodium'] }
    case 'forge':
      return modern || inst.mcVersion.startsWith('1.21')
        ? { supported: false, mods: [], reason: 'Для Forge этой версии нет Iris/Oculus — используйте NeoForge или Fabric' }
        : { supported: true, mods: ['oculus', 'embeddium'] }
    default:
      return { supported: false, mods: [], reason: 'Шейдерам нужен загрузчик модов — создайте сборку Fabric (ванилла шейдеры не поддерживает)' }
  }
}

export function shaderStatus(instanceId: string): { supported: boolean; installed?: string; reason?: string } {
  const p = shaderPlan(instanceId)
  return { supported: p.supported, installed: p.installed, reason: p.reason }
}

/** Ставит всё, что нужно для шейдеров (Iris+Sodium или Oculus+Embeddium). */
export async function ensureShaderSupport(instanceId: string): Promise<string[]> {
  const p = shaderPlan(instanceId)
  if (p.installed) return []
  if (!p.supported) throw new Error(p.reason)
  const out: string[] = []
  for (const slug of p.mods) out.push(...(await installModrinthProject(instanceId, slug, 'mod', undefined, p.loader)))
  return out
}

// ---------------- Обновления модов ----------------

interface MrVersionLite {
  id: string
  version_number: string
  files: { url: string; filename: string; primary: boolean; hashes: { sha1: string } }[]
}

export async function checkModUpdates(instanceId: string): Promise<ModUpdate[]> {
  const inst = getInstance(instanceId)
  const dir = modsDir(instanceId)
  const files = fs.readdirSync(dir).filter((f) => /\.jar$/i.test(f) && f !== HELPER_FILE)
  const hashes = new Map<string, string>()
  for (const f of files) hashes.set(await sha1File(path.join(dir, f)), f)
  if (!hashes.size) return []
  const loaders = acceptedLoaders(inst)
  if (!loaders.length) return []
  const res = await fetchJson<Record<string, MrVersionLite>>('https://api.modrinth.com/v2/version_files/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [...hashes.keys()], algorithm: 'sha1', loaders, game_versions: [inst.mcVersion] })
  })
  const out: ModUpdate[] = []
  for (const [hash, v] of Object.entries(res)) {
    const file = v.files.find((f) => f.primary) || v.files[0]
    if (!file || v.files.some((f) => f.hashes.sha1 === hash)) continue
    out.push({ file: hashes.get(hash)!, newFile: file.filename, version: v.version_number, url: file.url, sha1: file.hashes.sha1 })
  }
  return out
}

export function applyModUpdates(instanceId: string, updates: ModUpdate[]): Promise<number> {
  return withCancellableTask('Обновление модов', async (t) => {
    const dir = modsDir(instanceId)
    for (let i = 0; i < updates.length; i++) {
      const u = updates[i]
      t.update(i / updates.length, u.newFile)
      await downloadFile({ url: u.url, path: safeJoin(dir, u.newFile), sha1: u.sha1 }, undefined, 3, t.signal)
      if (u.file !== u.newFile) fs.rmSync(path.join(dir, path.basename(u.file)), { force: true })
    }
    return updates.length
  })
}

// ---------------- Миры и скриншоты ----------------

async function dirSize(p: string): Promise<number> {
  let total = 0
  const list = await fs.promises.readdir(p, { withFileTypes: true }).catch(() => [])
  for (const e of list) {
    const f = path.join(p, e.name)
    total += e.isDirectory() ? await dirSize(f) : (await fs.promises.stat(f).catch(() => null))?.size || 0
  }
  return total
}

export async function listWorlds(instanceId: string): Promise<WorldInfo[]> {
  const saves = path.join(gameDir(instanceId), 'saves')
  if (!exists(saves)) return []
  const dirsList = (await fs.promises.readdir(saves, { withFileTypes: true })).filter((e) => e.isDirectory() && exists(path.join(saves, e.name, 'level.dat')))
  const worlds = await Promise.all(
    dirsList.map(async (e): Promise<WorldInfo> => {
      const p = path.join(saves, e.name)
      const icon = path.join(p, 'icon.png')
      return {
        folder: e.name,
        lastPlayed: (await fs.promises.stat(path.join(p, 'level.dat'))).mtimeMs,
        size: await dirSize(p),
        icon: exists(icon) ? 'data:image/png;base64,' + (await fs.promises.readFile(icon)).toString('base64') : undefined
      }
    })
  )
  return worlds.sort((a, b) => b.lastPlayed - a.lastPlayed)
}

export function backupWorld(instanceId: string, folder: string): Promise<string> {
  return withCancellableTask(`Бэкап мира «${folder}»`, async (t) => {
    const src = safeJoin(path.join(gameDir(instanceId), 'saves'), folder)
    const outDir = ensureDir(path.join(instanceDir(instanceId), 'backups'))
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')
    const target = path.join(outDir, `${folder}-${stamp}.zip`)
    // session.lock держит открытым сама игра — в копии он не нужен
    const files = await zipFolder(src, folder, (n) => n.endsWith('/session.lock'))
    if (!files.length) throw new Error('Папка мира пуста')
    await writeZip(target, files, (done, total) => t.update(done / total, `${Math.round(done / 1048576)} из ${Math.round(total / 1048576)} МБ`), t.signal)
    return target
  })
}

/** Скриншот в полном размере для просмотра. */
export async function readScreenshot(instanceId: string, file: string): Promise<string> {
  const p = path.join(gameDir(instanceId), 'screenshots', path.basename(file))
  if (!/\.(png|jpe?g)$/i.test(p)) throw new Error('Это не скриншот')
  return `data:image/${/\.png$/i.test(p) ? 'png' : 'jpeg'};base64,` + (await fs.promises.readFile(p)).toString('base64')
}

/** Миниатюра скриншота: кешируется на диске, чтобы не декодировать PNG 1080p при каждом открытии. */
async function screenshotThumb(p: string, mtime: number): Promise<string> {
  const key = crypto.createHash('sha1').update(`${p}|${mtime}`).digest('hex')
  const cached = path.join(ensureDir(path.join(dirs.cache(), 'thumbs')), key + '.jpg')
  try {
    return 'data:image/jpeg;base64,' + (await fs.promises.readFile(cached)).toString('base64')
  } catch {
    /* ещё нет */
  }
  // отдаём управление циклу событий между тяжёлыми декодированиями
  await new Promise((r) => setImmediate(r))
  const img = nativeImage.createFromBuffer(await fs.promises.readFile(p))
  if (img.isEmpty()) return ''
  const jpg = img.resize({ width: 480, quality: 'good' }).toJPEG(82)
  await fs.promises.writeFile(cached, jpg).catch(() => undefined)
  return 'data:image/jpeg;base64,' + jpg.toString('base64')
}

export async function listScreenshots(instanceId: string, limit = 40): Promise<ScreenshotInfo[]> {
  const dir = path.join(gameDir(instanceId), 'screenshots')
  if (!exists(dir)) return []
  const files = (await fs.promises.readdir(dir)).filter((f) => /\.(png|jpe?g)$/i.test(f))
  const stats = await Promise.all(files.map(async (f) => ({ f, t: (await fs.promises.stat(path.join(dir, f))).mtimeMs })))
  const out: ScreenshotInfo[] = []
  for (const { f, t } of stats.sort((a, b) => b.t - a.t).slice(0, limit)) {
    const p = path.join(dir, f)
    out.push({ file: f, path: p, time: t, thumb: await screenshotThumb(p, t).catch(() => '') })
  }
  return out
}
