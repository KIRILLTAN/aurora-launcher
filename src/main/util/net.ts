import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { app, net, session } from 'electron'
import { CancelledError, isCancel, throwIfAborted } from './cancel'
import { getSettings } from '../settings'
import { renameRetry } from './store'
import { startProxyBridge, stopProxyBridge } from './proxyBridge'
import type { DownloadSource, MirrorHealth } from '@shared/types'

export const USER_AGENT = `KIRILLTAN/aurora-launcher/${app.getVersion()} (github.com/KIRILLTAN/aurora-launcher)`

export interface DownloadItem {
  url: string
  path: string
  sha1?: string
  sha256?: string
  size?: number
  /** запасные зеркала */
  mirrors?: string[]
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

/** Ответа нет вообще (нет интернета, блокировка, тайм-аут) — в отличие от HttpError, где сервер ответил отказом. */
export class NetworkError extends Error {}

// ---------------- Зеркала (для России и других регионов с плохим доступом) ----------------

/*
 * MCIM (mod.mcimirror.top) — зеркало API Modrinth и CurseForge (CurseForge через него
 * работает даже без ключа), BMCLAPI (bmclapi2.bangbang93.com) — зеркало файлов Mojang,
 * Forge, NeoForge и Fabric. Режим «авто»: сначала прямой адрес, при ошибке или
 * таймауте — зеркало; хосты, которые не отвечали, дальше сразу идут через зеркало.
 * Зеркала используются только для GET (по правилам MCIM запросы с телом идут в официальный API),
 * перед использованием их доступность проверяется, неработающее зеркало пропускается.
 */
interface MirrorRule {
  re: RegExp
  to: string
  mirror: MirrorName
}
export type MirrorName = 'MCIM' | 'BMCLAPI'

const MIRRORS: MirrorRule[] = [
  { re: /^https:\/\/api\.modrinth\.com\/v2\//, to: 'https://mod.mcimirror.top/modrinth/v2/', mirror: 'MCIM' },
  { re: /^https:\/\/cdn\.modrinth\.com\//, to: 'https://mod.mcimirror.top/', mirror: 'MCIM' },
  { re: /^https:\/\/api\.curseforge\.com\/v1\//, to: 'https://mod.mcimirror.top/curseforge/v1/', mirror: 'MCIM' },
  // mediafilez.forgecdn.net MCIM не зеркалирует — только edge
  { re: /^https:\/\/edge\.forgecdn\.net\//, to: 'https://mod.mcimirror.top/', mirror: 'MCIM' },
  { re: /^https:\/\/(?:piston-meta|piston-data|launchermeta|launcher)\.mojang\.com\//, to: 'https://bmclapi2.bangbang93.com/', mirror: 'BMCLAPI' },
  { re: /^https:\/\/libraries\.minecraft\.net\//, to: 'https://bmclapi2.bangbang93.com/maven/', mirror: 'BMCLAPI' },
  { re: /^https?:\/\/resources\.download\.minecraft\.net\//, to: 'https://bmclapi2.bangbang93.com/assets/', mirror: 'BMCLAPI' },
  { re: /^https:\/\/maven\.minecraftforge\.net\//, to: 'https://bmclapi2.bangbang93.com/maven/', mirror: 'BMCLAPI' },
  { re: /^https:\/\/maven\.neoforged\.net\/releases\//, to: 'https://bmclapi2.bangbang93.com/maven/', mirror: 'BMCLAPI' },
  { re: /^https:\/\/meta\.fabricmc\.net\//, to: 'https://bmclapi2.bangbang93.com/fabric-meta/', mirror: 'BMCLAPI' },
  { re: /^https:\/\/maven\.fabricmc\.net\//, to: 'https://bmclapi2.bangbang93.com/maven/', mirror: 'BMCLAPI' },
  { re: /^https:\/\/authlib-injector\.yushi\.moe\//, to: 'https://bmclapi2.bangbang93.com/mirrors/authlib-injector/', mirror: 'BMCLAPI' }
]

/** Адреса для проверки доступности зеркал (лёгкие ответы). */
export const MIRROR_PROBES: Record<MirrorName, string> = {
  MCIM: 'https://mod.mcimirror.top/modrinth/v2/tag/loader',
  BMCLAPI: 'https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json'
}

/** Хосты, которые недавно не ответили: 10 минут ходим сразу через зеркало, потом пробуем напрямую снова. */
const badHosts = new Map<string, number>()
const BAD_HOST_TTL = 10 * 60_000

/** Состояние зеркал: проверяется не чаще раза в 5 минут, ошибки загрузок помечают зеркало «упавшим». */
const mirrorState: Record<MirrorName, { ok: boolean | null; checkedAt: number; error?: string }> = {
  MCIM: { ok: null, checkedAt: 0 },
  BMCLAPI: { ok: null, checkedAt: 0 }
}
const MIRROR_TTL = 5 * 60_000

export function mirrorOf(url: string): string | null {
  for (const r of MIRRORS) if (r.re.test(url)) return url.replace(r.re, r.to)
  return null
}

function mirrorNameOf(url: string): MirrorName | null {
  for (const r of MIRRORS) if (url.startsWith(r.to)) return r.mirror
  return null
}

function mirrorUsable(name: MirrorName): boolean {
  const st = mirrorState[name]
  return st.ok !== false || Date.now() - st.checkedAt > MIRROR_TTL
}

function markMirror(name: MirrorName, ok: boolean, error?: string): void {
  mirrorState[name] = { ok, checkedAt: Date.now(), error }
}

/** Проверка доступности одного зеркала (кэшируется на 5 минут). */
export async function probeMirror(name: MirrorName, force = false): Promise<boolean> {
  const st = mirrorState[name]
  if (!force && st.ok !== null && Date.now() - st.checkedAt < MIRROR_TTL) return st.ok
  try {
    const res = await httpFetch(MIRROR_PROBES[name], { signal: AbortSignal.timeout(8000) })
    markMirror(name, res.ok, res.ok ? undefined : `HTTP ${res.status}`)
  } catch (e) {
    markMirror(name, false, (e as Error).message)
  }
  return mirrorState[name].ok === true
}

/** Источники загрузки: какое зеркало/сервер отдавал файлы последним — для показа в интерфейсе. */
type SourceInfo = DownloadSource
const sources = new Map<string, SourceInfo>()

function noteSource(original: string, used: string, ok: boolean, error?: string): void {
  let host = ''
  try {
    host = new URL(original).host
  } catch {
    return
  }
  const mirror = used !== original ? mirrorNameOf(used) || undefined : undefined
  const key = host + (mirror ? '@' + mirror : '')
  const cur = sources.get(key) || { host, via: mirror ? 'mirror' : 'direct', mirror, ok: 0, fail: 0, at: 0 }
  if (ok) cur.ok++
  else {
    cur.fail++
    cur.lastError = error
  }
  cur.at = Date.now()
  sources.set(key, cur)
  if (mirror) {
    if (ok) markMirror(mirror, true)
    else if (cur.fail >= 3 && cur.fail > cur.ok) markMirror(mirror, false, error)
  }
}

export function downloadSources(): { sources: SourceInfo[]; mirrors: Record<MirrorName, MirrorHealth> } {
  return { sources: [...sources.values()].sort((a, b) => b.at - a.at).slice(0, 20), mirrors: { ...mirrorState } }
}

/** Порядок адресов с учётом настройки зеркал, состояния зеркал и «плохих» хостов. */
export function candidates(url: string, method = 'GET'): string[] {
  const mode = getSettings().mirrors || 'auto'
  if (mode === 'never' || (method !== 'GET' && method !== 'HEAD')) return [url]
  const mirror = mirrorOf(url)
  if (!mirror) return [url]
  const name = mirrorNameOf(mirror) as MirrorName
  // зеркало недавно не отвечало — сразу официальный источник (а не бесполезное ожидание)
  if (!mirrorUsable(name)) return [url]
  if (mode === 'always') return [mirror, url]
  let host = ''
  try {
    host = new URL(url).host
  } catch {
    /* ignore */
  }
  return Date.now() - (badHosts.get(host) || 0) < BAD_HOST_TTL ? [mirror, url] : [url, mirror]
}

function markBad(url: string): void {
  try {
    badHosts.set(new URL(url).host, Date.now())
  } catch {
    /* ignore */
  }
}

/** HTTP через сетевой стек Chromium: работают системный прокси, свой VPN/прокси и SOCKS5. */
export function httpFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return net.fetch(url, { ...init, headers: { 'User-Agent': USER_AGENT, ...(init.headers || {}) } } as RequestInit)
}

/** Сколько ждём тело ответа (json, текст) после заголовков: на медленном интернете ответ на пару МБ идёт долго. */
const BODY_TIMEOUT = 90_000

/**
 * Запрос с отдельными сроками: headersMs — на ответ сервера, bodyMs — на приём тела (0 — без срока).
 * Общий таймер на всё нельзя: он обрывал бы долгие, но нормально идущие загрузки.
 */
export async function timedFetch(url: string, init: RequestInit, headersMs: number, bodyMs = BODY_TIMEOUT): Promise<Response> {
  const ctl = new AbortController()
  const expire = (): void => ctl.abort(new DOMException('Сервер не ответил вовремя', 'TimeoutError'))
  let timer = setTimeout(expire, headersMs)
  try {
    const res = await httpFetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, ctl.signal]) : ctl.signal })
    clearTimeout(timer)
    if (bodyMs) {
      timer = setTimeout(expire, bodyMs)
      timer.unref()
    }
    return res
  } catch (e) {
    clearTimeout(timer)
    if (ctl.signal.aborted && !init.signal?.aborted) throw ctl.signal.reason
    throw e
  }
}

const retryable = (status: number): boolean => status === 403 || status === 429 || status === 451 || status >= 500

/** Ошибки шлюза: сам сайт жив, но не успел ответить (коды 52x — у Cloudflare). */
const GATEWAY = new Set([502, 503, 504, 520, 521, 522, 523, 524])

async function request(url: string, init: RequestInit, timeout: number): Promise<Response> {
  const isGet = (init.method || 'GET').toUpperCase() === 'GET'
  const list = candidates(url, (init.method || 'GET').toUpperCase())
  let lastErr: unknown
  for (let i = 0; i < list.length; i++) {
    const u = list[i]
    const isMirror = u !== url
    const last = i === list.length - 1
    const headers = { ...(init.headers as Record<string, string> | undefined) }
    // ключ CurseForge не отправляем на сторонние зеркала
    if (isMirror) delete headers['x-api-key']
    try {
      let res = await timedFetch(u, { ...init, headers }, timeout)
      // «шлюз не дождался сервера» у зеркал проходит со второго-третьего раза, а другого источника уже нет
      for (let n = 1; last && n <= 2 && isGet && GATEWAY.has(res.status) && !init.signal?.aborted; n++) {
        await new Promise((r) => setTimeout(r, 700 * n))
        res = await timedFetch(u, { ...init, headers }, timeout)
      }
      // ответ зеркала с ошибкой (404 — «ещё не проиндексировано») — идём к следующему источнику
      if (res.ok || last || (!isMirror && !retryable(res.status))) {
        noteSource(url, u, res.ok, res.ok ? undefined : `HTTP ${res.status}`)
        return res
      }
      noteSource(url, u, false, `HTTP ${res.status}`)
      lastErr = new HttpError(res.status, `HTTP ${res.status} ${u}`)
      if (!isMirror) markBad(url)
    } catch (e) {
      if (init.signal?.aborted) throw new CancelledError()
      lastErr = e
      noteSource(url, u, false, describeNetError(e))
      if (!isMirror) markBad(url)
    }
  }
  const text = `${describeNetError(lastErr)} (${list.map(sourceLabel).join(' → ')})`
  throw lastErr instanceof HttpError ? new HttpError(lastErr.status, text) : new NetworkError(text)
}

/** Человеческое описание сетевой ошибки. */
export function describeNetError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (e instanceof HttpError) {
    if (e.status === 403 || e.status === 451) return `Доступ запрещён (HTTP ${e.status}) — сайт может быть заблокирован, включите зеркала или VPN`
    if (e.status === 404) return `Файл не найден (HTTP 404)`
    if (e.status === 429) return 'Слишком много запросов (HTTP 429) — подождите минуту'
    if (e.status >= 500) return `Сервер недоступен (HTTP ${e.status})`
    return msg
  }
  if (/timeout|timed out|TimeoutError|не ответил вовремя/i.test(msg) || (e as Error)?.name === 'TimeoutError') return 'Сервер не ответил вовремя'
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND/.test(msg)) return 'Адрес сервера не найден (DNS)'
  if (/ERR_CONNECTION_(RESET|CLOSED|REFUSED)|ECONNRESET|ECONNREFUSED/.test(msg)) return 'Соединение сброшено — возможно, сайт заблокирован'
  if (/ERR_PROXY|ERR_TUNNEL/.test(msg)) return 'Ошибка прокси/VPN — проверьте адрес и порт в настройках'
  if (/ERR_INTERNET_DISCONNECTED/.test(msg)) return 'Нет подключения к интернету'
  if (/ERR_CERT|certificate/i.test(msg)) return 'Ошибка сертификата — проверьте дату и время на компьютере'
  return msg
}

function sourceLabel(u: string): string {
  const m = mirrorNameOf(u)
  if (m) return `зеркало ${m}`
  try {
    return new URL(u).host
  } catch {
    return u
  }
}

/** Ошибка ответа понятным текстом; тело ответа оставляем там, где сервер объясняет причину (400, 401…). */
function httpError(status: number, url: string, body = ''): HttpError {
  const raw = `HTTP ${status} ${url}${body ? ': ' + body : ''}`
  const text = describeNetError(new HttpError(status, raw))
  return new HttpError(status, text === raw ? raw : `${text} (${sourceLabel(url)})`)
}

export async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await request(url, { ...init, headers: { Accept: 'application/json', ...(init.headers || {}) } }, 15000)
  if (!res.ok) {
    let body = ''
    try {
      body = (await res.text()).slice(0, 300)
    } catch {
      /* ignore */
    }
    throw httpError(res.status, url, body)
  }
  return (await res.json()) as T
}

export async function fetchText(url: string): Promise<string> {
  const res = await request(url, {}, 15000)
  if (!res.ok) throw httpError(res.status, url)
  return res.text()
}

export function sha1File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1')
    fs.createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })
}

async function verifyItem(item: DownloadItem): Promise<boolean> {
  if (!item.sha1) return isPresentAsync(item)
  if (!(await isPresentAsync(item))) return false
  return (await sha1File(item.path).catch(() => '')) === item.sha1.toLowerCase()
}

async function isPresentAsync(item: DownloadItem): Promise<boolean> {
  try {
    const st = await fs.promises.stat(item.path)
    if (!st.isFile()) return false
    if (item.size && st.size !== item.size) return false
    return st.size > 0 || item.size === 0
  } catch {
    return false
  }
}

/** Какие временные файлы сейчас пишутся: две загрузки одного файла не должны писать в один .part. */
const partBusy = new Set<string>()
let partSeq = 0

/** Файл уже скачан и выглядит целым (по размеру; sha1 проверяется при загрузке). */
export function isPresent(item: DownloadItem): boolean {
  try {
    const st = fs.statSync(item.path)
    if (!st.isFile()) return false
    if (item.size && st.size !== item.size) return false
    return st.size > 0 || item.size === 0
  } catch {
    return false
  }
}

export async function downloadFile(item: DownloadItem, onBytes?: (n: number) => void, attempts = 3, signal?: AbortSignal): Promise<string> {
  const base = [item.url, ...(item.mirrors || [])].filter(Boolean)
  const urls = [...new Set(base.flatMap((u) => candidates(u)))]
  const total = Math.max(attempts, urls.length + 1)
  let lastErr: unknown
  for (let i = 0; i < total; i++) {
    const url = urls[i % urls.length]
    throwIfAborted(signal)
    const tmp = partBusy.has(item.path + '.part') ? `${item.path}.${++partSeq}.part` : item.path + '.part'
    partBusy.add(tmp)
    let got = 0
    try {
      await fs.promises.mkdir(path.dirname(item.path), { recursive: true })
      // ждём заголовки не дольше 20 с, а при «зависшей» передаче (нет данных 30 с) — обрываем
      const stall = new AbortController()
      const res = await timedFetch(url, { signal: AbortSignal.any([...(signal ? [signal] : []), stall.signal]) }, 20000, 0)
      if (!res.ok || !res.body) throw new HttpError(res.status, `HTTP ${res.status} ${url}`)
      let watchdog = setTimeout(() => stall.abort(), 30000)
      const hash = crypto.createHash('sha1')
      const hash256 = item.sha256 ? crypto.createHash('sha256') : null
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          clearTimeout(watchdog)
          watchdog = setTimeout(() => stall.abort(), 30000)
          hash.update(chunk)
          hash256?.update(chunk)
          got += chunk.length
          try {
            onBytes?.(chunk.length)
          } catch (e) {
            return cb(e as Error)
          }
          cb(null, chunk)
        }
      })
      try {
        await pipeline(Readable.fromWeb(res.body as never), counter, fs.createWriteStream(tmp), { signal: AbortSignal.any([...(signal ? [signal] : []), stall.signal]) })
      } catch (e) {
        if (stall.signal.aborted && !signal?.aborted) throw new Error('Загрузка зависла (нет данных 30 с)')
        throw e
      } finally {
        clearTimeout(watchdog)
      }
      const digest = hash.digest('hex')
      if ((item.sha1 && digest !== item.sha1.toLowerCase()) || (hash256 && hash256.digest('hex') !== item.sha256!.toLowerCase())) {
        throw new Error(`Контрольная сумма не совпала: ${path.basename(item.path)}`)
      }
      renameRetry(tmp, item.path)
      noteSource(item.url, url, true)
      return url
    } catch (e) {
      lastErr = e
      if (!(signal?.aborted || isCancel(e))) noteSource(item.url, url, false, describeNetError(e))
      fs.rmSync(tmp, { force: true })
      // откатываем счётчик байт, чтобы прогресс не «убегал» при повторе
      if (got) {
        try {
          onBytes?.(-got)
        } catch {
          /* отмена */
        }
      }
      if (signal?.aborted || isCancel(e)) throw new CancelledError()
      if (e instanceof HttpError && e.status === 404 && urls.length === 1) break
      if (url === item.url && !(e instanceof HttpError && e.status === 404)) markBad(item.url)
      await new Promise((r) => setTimeout(r, 300 * (i + 1)))
    } finally {
      partBusy.delete(tmp)
    }
  }
  throw new Error(`${describeNetError(lastErr)} (источники: ${urls.map(sourceLabel).join(', ')})`)
}

/** Параллельная загрузка с общим прогрессом. Уже скачанные файлы пропускаются. */
export async function downloadAll(
  items: DownloadItem[],
  opts: { concurrency?: number; onProgress?: (done: number, total: number, bytes: number, source: string) => void; signal?: AbortSignal; verify?: boolean } = {}
): Promise<void> {
  const seen = new Set<string>()
  const unique = items.filter((i) => {
    const key = path.resolve(i.path)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  // проверка тысяч ассетов асинхронно и пачками — без подвисания окна
  const queue: DownloadItem[] = []
  for (let i = 0; i < unique.length; i += 256) {
    const part = unique.slice(i, i + 256)
    // verify — чистая установка: сверяем контрольные суммы, повреждённое и неизвестное качаем заново
    const present = await Promise.all(part.map((it) => (opts.verify ? verifyItem(it) : isPresentAsync(it))))
    throwIfAborted(opts.signal)
    part.forEach((it, k) => !present[k] && queue.push(it))
  }
  // перед большой загрузкой проверяем зеркала, через которые она может пойти (ответ кэшируется)
  if ((getSettings().mirrors || 'auto') !== 'never') {
    const used = new Set<MirrorName>()
    for (const it of queue) {
      const m = mirrorOf(it.url)
      const name = m && mirrorNameOf(m)
      if (name) used.add(name)
    }
    await Promise.all([...used].map((n) => probeMirror(n)))
  }
  const total = queue.length
  let done = 0
  let bytes = 0
  let source = ''
  opts.onProgress?.(0, total, 0, source)
  const errors: string[] = []
  const worker = async (): Promise<void> => {
    for (;;) {
      const item = queue.shift()
      if (!item || opts.signal?.aborted) return
      try {
        const used = await downloadFile(item, (n) => (bytes += n), 3, opts.signal)
        source = mirrorNameOf(used) ? ` · через зеркало ${mirrorNameOf(used)}` : ''
      } catch (e) {
        if (isCancel(e)) return
        errors.push(`${path.basename(item.path)}: ${e instanceof Error ? e.message : e}`)
      }
      done++
      opts.onProgress?.(done, total, bytes, source)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency || 8) }, worker))
  throwIfAborted(opts.signal)
  if (errors.length) {
    throw new Error(
      `Не удалось скачать ${errors.length} файл(ов):\n` +
        errors.slice(0, 6).join('\n') +
        '\n\nЕсли сайты не открываются — включите зеркала или свой VPN/прокси в Настройках → «Сеть».'
    )
  }
}

// ---------------- Свой VPN / прокси ----------------

let proxyKey: string | null = null

/** Применяет прокси из настроек ко всем запросам лаунчера (или системный прокси, если выключен). */
export async function applyProxy(): Promise<void> {
  const p = getSettings().proxy
  const on = !!(p?.enabled && p.host && p.port)
  // настройки не менялись — не рвём идущие загрузки
  const key = on ? JSON.stringify([p!.type, p!.host, p!.port, p!.user, p!.pass]) : 'system'
  if (key === proxyKey) return
  let config: Electron.ProxyConfig = { mode: 'system' }
  try {
    if (on && p!.user) {
      // логин и пароль Chromium к запросам лаунчера не добавляет (а для SOCKS5 не умеет вовсе) — это делает локальный мост
      const port = await startProxyBridge({ type: p!.type === 'socks5' ? 'socks5' : 'http', host: p!.host, port: p!.port, user: p!.user, pass: p!.pass || '' })
      config = { proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<local>' }
    } else {
      stopProxyBridge()
      if (on) config = { proxyRules: `${p!.type === 'socks5' ? 'socks5' : 'http'}://${p!.host}:${p!.port}`, proxyBypassRules: '<local>' }
    }
    // обновления лаунчера electron-updater качает в своей сессии — прокси нужен и ей
    for (const s of [session.defaultSession, session.fromPartition('persist:aurora-ms'), session.fromPartition('electron-updater', { cache: false })]) {
      await s.setProxy(config)
      await s.closeAllConnections()
    }
    proxyKey = key
  } catch (e) {
    proxyKey = null
    console.error('[proxy]', e)
  }
  badHosts.clear()
}

/** Проверка доступности сервисов (для кнопки «Проверить соединение»). */
export async function testConnection(): Promise<{ name: string; ok: boolean; ms: number; error?: string }[]> {
  const targets: [string, string, MirrorName?][] = [
    ['Modrinth', 'https://api.modrinth.com/v2/tag/loader'],
    ['CurseForge (файлы)', 'https://edge.forgecdn.net/'],
    ['Mojang', 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'],
    ['Fabric', 'https://meta.fabricmc.net/v2/versions/loader'],
    ['NeoForge', 'https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge'],
    ['Зеркало MCIM (Modrinth/CurseForge)', MIRROR_PROBES.MCIM, 'MCIM'],
    ['Зеркало BMCLAPI (Mojang/Forge/Fabric)', MIRROR_PROBES.BMCLAPI, 'BMCLAPI'],
    ['GitHub (обновления)', 'https://api.github.com/repos/KIRILLTAN/aurora-launcher']
  ]
  return Promise.all(
    targets.map(async ([name, url, mirror]) => {
      const t = Date.now()
      try {
        const res = await httpFetch(url, { signal: AbortSignal.timeout(10000) })
        // у CDN нет индексной страницы, а GitHub отвечает 403, когда исчерпан часовой лимит на IP, — важно, что сервер ответил
        const ok = res.ok || (/forgecdn\.net\/$|api\.github\.com/.test(url) && res.status < 500)
        if (mirror) markMirror(mirror, ok, ok ? undefined : `HTTP ${res.status}`)
        return { name, ok, ms: Date.now() - t, error: ok ? undefined : describeNetError(new HttpError(res.status, `HTTP ${res.status}`)) }
      } catch (e) {
        if (mirror) markMirror(mirror, false, (e as Error).message)
        return { name, ok: false, ms: Date.now() - t, error: describeNetError(e) }
      }
    })
  )
}
