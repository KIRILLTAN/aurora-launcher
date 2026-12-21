import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawn, type ChildProcess } from 'child_process'
import * as tar from 'tar'
import type { HorizonInfo, HorizonMod, HorizonProject, HorizonKind, HorizonSource, HorizonModUpdate } from '@shared/types'
import { dirs, getSettings } from '../settings'
import { emit, TaskHandle } from '../events'
import { ensureDir, exists, readJson, writeJson } from '../util/store'
import { downloadFile, fetchJson, fetchText } from '../util/net'
import { extractZip } from '../util/zip'

/*
 * Третий движок: Horizon (github.com/horizon-rust/horizon, LGPL-3.0) — Minecraft: Java Edition 26.4.1,
 * переписанный на Rust, со своей системой модов (.hmod: контент, WASM и нативные Rust-моды) и переносом
 * части Java-модов (только данные и ассеты, с оценкой «работает / частично / не работает»).
 *
 * Aurora не повторяет логику Horizon, а управляет его официальным лаунчером через командную строку
 * (horizon-launcher … --json): вход Microsoft, установка игры, подготовка ресурсов, моды и запуск.
 * Сам лаунчер Horizon Aurora скачивает из релизов launcher@X.Y.Z и проверяет так же, как он сам
 * проверяет свои обновления: SHA256SUMS должен быть подписан ключом Ed25519 проекта.
 *
 * Данные (аккаунт, установленные версии, сборки, моды) — общие с обычным лаунчером Horizon:
 * лаунчер запускается без переопределения папок, поэтому всё видно и там, и тут.
 */

const RELEASES_URL = 'https://api.github.com/repos/horizon-rust/horizon/releases?per_page=100'
const TAG_PREFIX = 'launcher@'
const CHECK_EVERY = 6 * 3600 * 1000
/** Версия Minecraft, которую повторяет Horizon (research-lock.json проекта). */
const LOCK_URL = 'https://raw.githubusercontent.com/horizon-rust/horizon/main/research-lock.json'
export const HORIZON_MC_DEFAULT = '26.4.1'

/** Открытые ключи подписи релизов Horizon (crates/horizon-release-sign/release-keys.txt). */
const RELEASE_KEYS = ['MU4oiIQcCxkZvbwSjjXs7SySCuM6ywRQ3nGaJYZG0gw=', 'm++JJAsVOqwwVfOArWR4yvwctB7mxJbeapvFs2ZcUfw=']
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex')

interface GhRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  assets: { name: string; browser_download_url: string; size: number }[]
}

interface State {
  /** установленный лаунчер Horizon, например launcher@0.2.111 */
  tag?: string
  checkedAt?: number
  /** версия Minecraft, которую повторяет Horizon */
  mcVersion?: string
}

const root = (): string => ensureDir(path.join(dirs.root(), 'engines', 'horizon'))
const stateFile = (): string => path.join(root(), 'state.json')
const state = (): State => readJson<State>(stateFile(), {})
const save = (s: State): void => writeJson(stateFile(), s)
const safeTag = (tag: string): string => tag.replace(/[^\w.+-]/g, '_')

/** Архив лаунчера Horizon для этой системы. macOS пока нет: там лаунчер — пакет .app, его Aurora не разбирает. */
export function platformAsset(): string | null {
  if (process.platform === 'win32' && process.arch === 'x64') return 'horizon-launcher-windows-x64.zip'
  if (process.platform === 'win32' && process.arch === 'arm64') return 'horizon-launcher-windows-arm64.zip'
  if (process.platform === 'linux' && process.arch === 'x64') return 'horizon-launcher-linux-x86_64.tar.gz'
  return null
}

function binaryPath(tag: string): string {
  return path.join(root(), safeTag(tag), process.platform === 'win32' ? 'horizon-launcher.exe' : 'horizon-launcher')
}

/** Для проверок: свой собранный лаунчер Horizon вместо скачанного. */
const devBinary = (): string | undefined => process.env['AURORA_HORIZON_BIN'] || undefined

function installedBinary(): string | undefined {
  const dev = devBinary()
  if (dev) return exists(dev) ? dev : undefined
  const s = state()
  return s.tag && exists(binaryPath(s.tag)) ? binaryPath(s.tag) : undefined
}

/** launcher@0.2.111 → [0, 2, 111]; предварительные версии (…-rc.1) не берём. */
function parseTag(tag: string): number[] | null {
  const m = /^launcher@(\d+)\.(\d+)\.(\d+)$/.exec(tag)
  return m ? [+m[1], +m[2], +m[3]] : null
}

const newer = (a: number[], b: number[]): boolean => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]

async function latestRelease(): Promise<GhRelease | null> {
  // лаунчер выходит реже ночных сборок игры — смотрим две страницы релизов
  let best: { r: GhRelease; b: number[] } | null = null
  for (const page of [1, 2]) {
    const list = await fetchJson<GhRelease[]>(`${RELEASES_URL}&page=${page}`, { headers: { Accept: 'application/vnd.github+json' } })
    for (const r of list) {
      if (r.draft || r.prerelease) continue
      const b = parseTag(r.tag_name)
      if (b && (!best || newer(b, best.b))) best = { r, b }
    }
    if (best || list.length < 100) break
  }
  return best?.r || null
}

/** Проверка подписи списка сумм: «horizon release <тег>\n» + SHA256SUMS, подпись Ed25519 одним из ключей проекта. */
export function verifySums(tag: string, sums: Buffer, sigText: string, keys = RELEASE_KEYS): boolean {
  const message = Buffer.concat([Buffer.from(`horizon release ${tag}\n`), sums])
  const pubs = keys.map((k) => crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI, Buffer.from(k, 'base64')]), format: 'der', type: 'spki' }))
  for (const line of sigText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const sig = Buffer.from(line, 'base64')
    if (sig.length !== 64) continue
    if (pubs.some((p) => crypto.verify(null, message, p, sig))) return true
  }
  return false
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')))
  })
}

async function installRelease(release: GhRelease, assetName: string, task: TaskHandle): Promise<void> {
  const tag = release.tag_name
  const asset = release.assets.find((a) => a.name === assetName)
  const sums = release.assets.find((a) => a.name === 'SHA256SUMS')
  const sig = release.assets.find((a) => a.name === 'SHA256SUMS.sig')
  if (!asset) throw new Error(`В релизе ${tag} нет архива ${assetName}`)
  if (!sums || !sig) throw new Error(`Релиз ${tag} не подписан — установка отменена`)
  const sumsText = await fetchText(sums.browser_download_url)
  if (!verifySums(tag, Buffer.from(sumsText), await fetchText(sig.browser_download_url))) throw new Error(`Подпись релиза Horizon ${tag} не сошлась — установка отменена`)
  const expected = sumsText
    .split(/\r?\n/)
    .map((l) => /^([0-9a-fA-F]{64}) [ *]?(.+)$/.exec(l.trim()))
    .find((m) => m?.[2] === assetName)?.[1]
    ?.toLowerCase()
  if (!expected) throw new Error(`В подписанном списке нет суммы для ${assetName}`)

  const ver = tag.replace(TAG_PREFIX, '')
  const tmp = path.join(root(), `${safeTag(tag)}.download.part`)
  task.update(0, `Скачивание лаунчера Horizon ${ver}`)
  let got = 0
  await downloadFile({ url: asset.browser_download_url, path: tmp, size: asset.size }, (n) => {
    got += n
    task.update(Math.min(0.9, (got / Math.max(1, asset.size)) * 0.9), `Скачивание Horizon: ${Math.round(got / 1048576)} из ${Math.round(asset.size / 1048576)} МБ`)
  }, 3, task.signal)
  if ((await sha256(tmp)) !== expected) {
    fs.rmSync(tmp, { force: true })
    throw new Error('Архив Horizon повреждён (SHA-256 не совпал) — попробуйте ещё раз')
  }
  task.update(0.92, 'Распаковка Horizon')
  const dir = path.join(root(), safeTag(tag))
  const tmpDir = dir + '.part'
  fs.rmSync(tmpDir, { recursive: true, force: true })
  ensureDir(tmpDir)
  const binName = path.basename(binaryPath(tag))
  if (assetName.endsWith('.tar.gz')) {
    await tar.x({ file: tmp, cwd: tmpDir, filter: (p) => path.basename(p) === binName && !p.includes('..') })
  } else {
    await extractZip(tmp, (name) => (path.basename(name) === binName && !name.includes('..') ? path.join(tmpDir, binName) : null), task.signal)
  }
  const bin = path.join(tmpDir, binName)
  if (!exists(bin)) throw new Error('В архиве Horizon нет лаунчера')
  if (process.platform !== 'win32') fs.chmodSync(bin, 0o755)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.renameSync(tmpDir, dir)
  fs.rmSync(tmp, { force: true })
  const prev = state().tag
  save({ ...state(), tag, checkedAt: Date.now() })
  if (prev && prev !== tag) fs.rmSync(path.join(root(), safeTag(prev)), { recursive: true, force: true })
  task.update(1, `Лаунчер Horizon ${ver} установлен`)
}

/**
 * Лаунчер Horizon, готовый к командам: скачивает новый релиз (обновление проверяется не чаще раза в 6 часов),
 * без интернета — работает уже скачанный.
 */
export async function ensureHorizon(task: TaskHandle, force = false): Promise<string> {
  const dev = devBinary()
  if (dev) {
    if (!exists(dev)) throw new Error(`AURORA_HORIZON_BIN: нет файла ${dev}`)
    return dev
  }
  const assetName = platformAsset()
  if (!assetName) throw new Error(`Для ${process.platform}/${process.arch} Aurora пока не умеет ставить Horizon (есть Windows и Linux x64)`)
  const s = state()
  const have = s.tag && exists(binaryPath(s.tag)) ? s.tag : undefined
  if (have && !force && s.checkedAt && Date.now() - s.checkedAt < CHECK_EVERY) return binaryPath(have)
  task.detail('Проверка обновлений Horizon')
  void refreshMcVersion()
  let release: GhRelease | null
  try {
    release = await latestRelease()
  } catch (e) {
    if (have) return binaryPath(have)
    throw new Error(`Не удалось получить список релизов Horizon с GitHub: ${(e as Error).message}`)
  }
  if (!release) {
    if (have) return binaryPath(have)
    throw new Error('На GitHub не найден ни один релиз лаунчера Horizon')
  }
  if (have === release.tag_name) {
    save({ ...s, checkedAt: Date.now() })
    return binaryPath(have)
  }
  try {
    await installRelease(release, assetName, task)
  } catch (e) {
    if (have) return binaryPath(have)
    throw e
  }
  return binaryPath(release.tag_name)
}

async function refreshMcVersion(): Promise<void> {
  try {
    const lock = await fetchJson<{ minecraft?: { version?: string } }>(LOCK_URL)
    const v = lock.minecraft?.version
    if (v && /^\d+(\.\d+)+$/.test(v)) save({ ...state(), mcVersion: v })
  } catch {
    /* без сети — прежнее значение */
  }
}

export function horizonMcVersion(): string {
  return state().mcVersion || HORIZON_MC_DEFAULT
}

// ---------------- Командная строка лаунчера Horizon ----------------

/** Прокси лаунчера Aurora передаём и Horizon: без него в некоторых сетях не открываются GitHub и Microsoft. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' }
  const p = getSettings().proxy
  if (p?.enabled && p.host && p.port) {
    const auth = p.user ? `${encodeURIComponent(p.user)}:${encodeURIComponent(p.pass || '')}@` : ''
    const url = `${p.type === 'socks5' ? 'socks5h' : 'http'}://${auth}${p.host}:${p.port}`
    if (p.type === 'socks5') env.ALL_PROXY = url
    else env.HTTPS_PROXY = env.HTTP_PROXY = url
  }
  return env
}

export interface HzRun {
  /** строки stderr по мере появления (подсказки, ход загрузки) */
  onLine?: (line: string) => void
  signal?: AbortSignal
  timeoutMs?: number
}

/** Ошибка из «error: …» в конце stderr, иначе последняя непустая строка. */
function errorOf(err: string, code: number | null): string {
  const lines = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const e = [...lines].reverse().find((l) => l.startsWith('error:'))
  return 'Horizon: ' + (e ? e.slice(6).trim() : lines.pop() || `код выхода ${code}`)
}

export async function hz(args: string[], opts: HzRun = {}): Promise<string> {
  const bin = installedBinary()
  if (!bin) throw new Error('Лаунчер Horizon ещё не скачан')
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { windowsHide: true, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let buf = ''
    const kill = (): void => killTree(p)
    const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : null
    opts.signal?.addEventListener('abort', kill, { once: true })
    p.stdout.setEncoding('utf8')
    p.stderr.setEncoding('utf8')
    p.stdout.on('data', (d: string) => (out += d))
    p.stderr.on('data', (d: string) => {
      err += d
      buf += d
      const parts = buf.split(/\r?\n|\r/)
      buf = parts.pop() || ''
      for (const l of parts) if (l.trim()) opts.onLine?.(l.trim())
    })
    p.on('error', (e) => {
      if (timer) clearTimeout(timer)
      reject(new Error(`Лаунчер Horizon не запустился: ${e.message}`))
    })
    p.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (buf.trim()) opts.onLine?.(buf.trim())
      if (opts.signal?.aborted) return reject(new Error('Отменено'))
      if (code === 0) return resolve(out)
      reject(new Error(errorOf(err, code)))
    })
  })
}

export async function hzJson<T>(args: string[], opts: HzRun = {}): Promise<T> {
  const out = await hz(['--json', ...args], opts)
  const start = out.search(/[[{]/)
  try {
    return JSON.parse(start >= 0 ? out.slice(start) : out) as T
  } catch {
    throw new Error(`Horizon ответил не в JSON: ${out.trim().slice(0, 200)}`)
  }
}

/** Остановка вместе с игрой, которую лаунчер Horizon запустил дочерним процессом. */
export function killTree(p: ChildProcess): void {
  if (p.exitCode !== null || !p.pid) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }).on('error', () => p.kill())
  } else {
    try {
      process.kill(-p.pid, 'SIGTERM')
    } catch {
      p.kill()
    }
  }
}

// ---------------- Аккаунт, версии, подготовка ----------------

interface HzAccounts {
  accounts: { name: string; uuid: string; selected: boolean; authentication?: { state?: string; message?: string } }[]
  sign_in_configured: boolean
  owner: boolean
}

interface HzInstance {
  id: string
  name: string
  kind: string
  home: string
  version?: string | null
  version_label?: string | null
  java?: unknown
}

/** Установленные версии игры и готовы ли их ресурсы (вывод «* v2026.12.20  prepared»). */
async function installedVersions(): Promise<{ tag: string; prepared: boolean; selected: boolean }[]> {
  const out = await hz(['versions', '--installed'], { timeoutMs: 30000 })
  const list: { tag: string; prepared: boolean; selected: boolean }[] = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^([* ]) (\S+)\s{2,}(.+)$/.exec(line)
    if (m) list.push({ tag: m[2], selected: m[1] === '*', prepared: !/^not prepared/.test(m[3].trim()) })
  }
  return list
}

/** Всё для окна создания и настроек сборки: скачан ли лаунчер, кто вошёл, готова ли игра. */
export async function horizonInfo(): Promise<HorizonInfo> {
  const supported = !!platformAsset() || !!devBinary()
  const s = state()
  const bin = installedBinary()
  const info: HorizonInfo = {
    supported,
    installed: !!bin,
    version: devBinary() ? 'своя сборка' : s.tag?.replace(TAG_PREFIX, ''),
    mcVersion: horizonMcVersion(),
    accounts: [],
    owner: false,
    signInConfigured: true,
    gameVersions: []
  }
  if (!bin) return info
  try {
    const acc = await hzJson<HzAccounts>(['account', 'list'], { timeoutMs: 30000 })
    info.accounts = acc.accounts.map((a) => ({ name: a.name, uuid: a.uuid, selected: a.selected, status: a.authentication?.message }))
    info.owner = acc.owner
    info.signInConfigured = acc.sign_in_configured
    info.gameVersions = await installedVersions()
  } catch (e) {
    info.error = (e as Error).message
  }
  return info
}

/** Вход Microsoft по коду: ссылку и код показываем в Aurora, лаунчер Horizon ждёт подтверждения в браузере. */
export async function horizonSignIn(task: TaskHandle): Promise<string> {
  await ensureHorizon(task)
  task.detail('Получаю код входа Microsoft')
  let shown = false
  const out = await hz(['account', 'sign-in'], {
    signal: task.signal,
    onLine: (line) => {
      const url = /(https?:\/\/\S+)/.exec(line)?.[1]
      const code = /\b([A-Z0-9]{6,12})\s*$/.exec(line)?.[1]
      if (url && code && !shown) {
        shown = true
        emit('horizon:code', { taskId: task.task.id, url, code })
        task.detail(`Откройте ${url} и введите код ${code}`)
      }
    }
  })
  emit('horizon:code', { taskId: task.task.id, done: true })
  const name = /Signed in as (.+?)\.?\s*$/m.exec(out)?.[1] || ''
  return name
}

export async function horizonSignOut(uuid: string): Promise<void> {
  await hz(['account', 'sign-out', uuid], { timeoutMs: 30000 })
}

/**
 * Игра готова к запуску: установлена последняя версия Horizon и подготовлены её ресурсы
 * (Horizon один раз скачивает Minecraft с серверов Mojang для аккаунта, который им владеет).
 */
export async function horizonPrepare(task: TaskHandle, opts: { update?: boolean } = {}): Promise<string> {
  await ensureHorizon(task)
  const progress = (l: string): void => task.detail(l.length > 140 ? l.slice(0, 140) + '…' : l)
  let versions = await installedVersions()
  let tag = versions.find((v) => v.selected)?.tag || versions[0]?.tag
  if (!tag || opts.update) {
    task.update(0.1, 'Установка Horizon (последняя версия)')
    const r = await hzJson<{ installed: string; prepared: boolean }>(['install', 'latest'], { signal: task.signal, onLine: progress })
    tag = r.installed
    versions = await installedVersions()
  }
  if (!versions.find((v) => v.tag === tag)?.prepared) {
    const acc = await hzJson<HzAccounts>(['account', 'list'])
    if (!acc.owner) throw new Error('Для подготовки Horizon войдите в аккаунт Microsoft с купленной Minecraft: Java Edition (кнопка «Войти» в настройках сборки)')
    task.update(0.4, 'Подготовка ресурсов игры — один раз, несколько минут')
    await hz(['prepare', '--download', '--version', tag], { signal: task.signal, onLine: progress })
  }
  task.update(1, `Horizon ${tag} готов`)
  return tag
}

// ---------------- Сборки ----------------

export async function createHorizonInstance(name: string, copyOf?: string): Promise<{ id: string; home: string }> {
  const args = ['instance', 'create', name]
  if (copyOf) args.push('--copy', copyOf)
  const r = await hzJson<HzInstance>(args, { timeoutMs: 120000 })
  if (!r.id || !r.home) throw new Error('Horizon не вернул папку новой сборки')
  return { id: r.id, home: r.home }
}

export async function listHorizonInstances(): Promise<HzInstance[]> {
  return hzJson<HzInstance[]>(['instance', 'list'], { timeoutMs: 30000 })
}

/** Сборка Horizon уходит в корзину системы (так делает сам лаунчер Horizon) — её можно вернуть. */
export async function deleteHorizonInstance(id: string): Promise<void> {
  await hz(['instance', 'delete', id], { timeoutMs: 120000 })
}

/** Команда запуска: лаунчер Horizon сам проверит аккаунт, соберёт нативные моды и запустит игру, дожидаясь её выхода. */
export function playArgs(horizonId: string, server?: string): string[] {
  const args = ['play', '--instance', horizonId, '--allow-jar-downloads']
  if (server) args.push('--server', server)
  return args
}

export function spawnPlay(args: string[], cwd: string): ChildProcess {
  const bin = installedBinary()
  if (!bin) throw new Error('Лаунчер Horizon ещё не скачан')
  // своя группа процессов на Linux — чтобы «Остановить» закрывало и саму игру
  return spawn(bin, args, { cwd, env: childEnv(), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
}

export async function horizonOwner(): Promise<boolean> {
  return (await hzJson<HzAccounts>(['account', 'list'], { timeoutMs: 30000 })).owner
}

// ---------------- Моды ----------------

interface HzEntry {
  source: string
  project: string
  slug: string
  title: string
  kind: string
  version: string
  number: string
  file: string
  page?: string
  dependency?: boolean
  verdict?: string | null
  skipped?: string[]
  required_deps?: unknown[]
}

const KIND_OF: Record<string, HorizonKind> = { mod: 'mod', 'resource-pack': 'resource', shader: 'shader', 'data-pack': 'datapack', modpack: 'modpack' }
const SOURCE_OF: Record<string, HorizonSource> = { modrinth: 'modrinth', 'curse-forge': 'curseforge', horizon: 'horizon' }

/** Включённые моды сборки: строки «mod.<id>:true» в horizon-mods.txt (так их переключает сам Horizon). */
function enabledMods(home: string): Set<string> {
  const on = new Set<string>()
  try {
    for (const line of fs.readFileSync(path.join(home, 'horizon-mods.txt'), 'utf8').split(/\r?\n/)) {
      const m = /^mod\.(.+):true\s*$/.exec(line.trim())
      if (m) on.add(m[1])
    }
  } catch {
    /* файла нет — ничего не включено */
  }
  return on
}

/** id мода по файлу: horizon-mods/zoom.hmod → zoom (как horizon::mod_id). */
function modId(file: string): string | undefined {
  const m = /^(?:horizon-mods|horizon-native-mods)\/(.+)$/.exec(file.replace(/\\/g, '/'))
  return m ? m[1].replace(/\.hmod$/, '') : undefined
}

function toMod(e: HzEntry, on: Set<string>): HorizonMod {
  const kind = KIND_OF[e.kind] || 'mod'
  const id = kind === 'mod' ? modId(e.file) : undefined
  return {
    source: SOURCE_OF[e.source] || 'modrinth',
    project: e.project,
    slug: e.slug,
    title: e.title,
    kind,
    number: e.number,
    file: e.file,
    page: e.page,
    dependency: !!e.dependency,
    verdict: e.verdict || undefined,
    skipped: e.skipped || [],
    native: e.file.startsWith('horizon-native-mods/'),
    // переключаются только моды; ресурспаки и шейдеры выбираются в настройках самой игры
    enabled: id ? on.has(id) : undefined
  }
}

export async function horizonMods(horizonId: string, home: string): Promise<HorizonMod[]> {
  const list = await hzJson<HzEntry[]>(['mods', 'list', '--instance', horizonId], { timeoutMs: 60000 })
  const on = enabledMods(home)
  return list.map((e) => toMod(e, on))
}

interface HzProject {
  id: string
  slug: string
  title: string
  summary: string
  author: string
  downloads: number
  page?: string
  license?: string
  support?: string
  reason?: string | null
  built_for?: string | null
  about?: string[]
}

export async function horizonSearch(text: string, kind: HorizonKind, source: HorizonSource, horizonId?: string): Promise<HorizonProject[]> {
  const args = ['mods', 'search', ...(text.trim() ? text.trim().split(/\s+/) : []), '--kind', kind, '--source', source]
  if (horizonId) args.push('--instance', horizonId)
  const list = await hzJson<HzProject[]>(args, { timeoutMs: 90000 })
  return list.map((p) => ({
    id: p.id,
    slug: p.slug,
    title: p.title,
    summary: p.summary,
    author: p.author,
    downloads: p.downloads,
    page: p.page,
    license: p.license,
    support: p.support,
    reason: p.reason || undefined,
    builtFor: p.built_for || undefined,
    about: p.about || []
  }))
}

export async function horizonInstall(horizonId: string, home: string, project: string, source: HorizonSource, task: TaskHandle): Promise<HorizonMod[]> {
  const list = await hzJson<HzEntry[]>(['mods', 'install', project, '--instance', horizonId, '--source', source], { signal: task.signal, onLine: (l) => task.detail(l.slice(0, 140)) })
  const on = enabledMods(home)
  return list.map((e) => toMod(e, on))
}

/** «Название 1.0: up to date.» / «Название 1.0: 1.1 is available.» — вывод `mods update --check`. */
export async function horizonModUpdates(horizonId: string): Promise<HorizonModUpdate[]> {
  const out = await hz(['mods', 'update', '--check', '--instance', horizonId], { timeoutMs: 120000 })
  const list: HorizonModUpdate[] = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^(.+) (\S+): (\S+) is available\.$/.exec(line.trim())
    if (m) list.push({ title: m[1], from: m[2], to: m[3] })
  }
  return list
}

export async function horizonUpdate(horizonId: string, task: TaskHandle, project?: string): Promise<void> {
  const args = ['mods', 'update']
  if (project) args.push(project)
  args.push('--instance', horizonId)
  await hz(args, { signal: task.signal, onLine: (l) => task.detail(l.slice(0, 140)) })
}

export async function horizonRemove(horizonId: string, project: string): Promise<void> {
  await hz(['mods', 'remove', project, '--instance', horizonId], { timeoutMs: 60000 })
}

export async function horizonToggle(horizonId: string, project: string, on: boolean): Promise<void> {
  await hz(['mods', on ? 'enable' : 'disable', project, '--instance', horizonId], { timeoutMs: 60000 })
}
