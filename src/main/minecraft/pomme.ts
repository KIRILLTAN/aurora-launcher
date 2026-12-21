import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawn } from 'child_process'
import type { PommeInfo } from '@shared/types'
import { dirs } from '../settings'
import { TaskHandle } from '../events'
import { ensureDir, exists, readJson, writeJson } from '../util/store'
import { downloadFile, fetchJson, fetchText } from '../util/net'
import { extractZip } from '../util/zip'

/*
 * Rust-движок: клиент Pomme (github.com/PommeMC/Client, GPL-3.0) — Minecraft: Java Edition,
 * написанный с нуля на Rust и Vulkan. Это отдельная программа, а не Java с модами: лаунчер скачивает
 * официальный архив релиза, сверяет SHA-256 и запускает его с папкой сборки и аккаунтом.
 * Сам себя Pomme не обновляет (флаг --launch-token): за версиями следит лаунчер.
 */

const RELEASES_URL = 'https://api.github.com/repos/PommeMC/Client/releases?per_page=30'
const RELEASE_PREFIX = 'client-v'
const CHECK_EVERY = 6 * 3600 * 1000

/** Версии Minecraft, на которые Pomme умеет заходить (pomme-protocol/src/version.rs, релиз 0.2.16).
 *  Точный список каждой скачанной сборки Pomme лаунчер узнаёт у неё самой — см. probeVersions. */
export const POMME_VERSIONS = [
  '26.4', '26.3', '26.2', '26.1.2', '26.1.1', '26.1', '1.21.11', '1.21.10', '1.21.9', '1.21.8', '1.21.7', '1.21.6', '1.21.5', '1.21.4',
  '1.21.3', '1.21.2', '1.21.1', '1.21', '1.20.6', '1.20.5', '1.20.4', '1.20.3', '1.20.2', '1.20.1', '1.20'
]

interface GhRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  assets: { name: string; browser_download_url: string; size: number }[]
}

interface State {
  /** установленный релиз, например client-v0.2.16+26.3 */
  tag?: string
  checkedAt?: number
  /** версии, которые назвала сама сборка Pomme */
  versions?: string[]
}

const root = (): string => ensureDir(path.join(dirs.root(), 'engines', 'pomme'))
const stateFile = (): string => path.join(root(), 'state.json')
const state = (): State => readJson<State>(stateFile(), {})
const save = (s: State): void => writeJson(stateFile(), s)
const safeTag = (tag: string): string => tag.replace(/[^\w.+-]/g, '_')

/** Архив релиза для этой системы (так же выбирает сам Pomme при обновлении). */
export function platformZip(): string | null {
  if (process.platform === 'win32' && process.arch === 'x64') return 'pomme-client-windows-x64.zip'
  if (process.platform === 'linux' && process.arch === 'x64') return 'pomme-client-linux-x64-gnu.zip'
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'pomme-client-macos-arm64.zip'
  return null
}

function binaryPath(tag: string): string {
  return path.join(root(), safeTag(tag), process.platform === 'win32' ? 'pomme-client.exe' : 'pomme-client')
}

/** Номер версии из тега: client-v0.2.16+26.3 → [0, 2, 16]. */
function parseBuild(tag: string): number[] | null {
  const m = /^client-v(\d+)\.(\d+)\.(\d+)(?:\+|$)/.exec(tag)
  return m ? [+m[1], +m[2], +m[3]] : null
}

const newer = (a: number[], b: number[]): boolean => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]

/**
 * Проверка, что скачанная сборка вообще запускается на этой системе (на Linux ей нужна свежая glibc),
 * заодно уточняем список версий. Один раз на каждую сборку Pomme.
 */
export async function checkPomme(bin: string): Promise<void> {
  const s = state()
  if (s.versions?.length) return
  try {
    const versions = await probeVersions(bin)
    save({ ...state(), versions })
  } catch (e) {
    // не запустится точно — говорим почему; остальное (формат вывода сменился и т. п.) не мешает игре
    if (/glibc/.test((e as Error).message)) throw e
  }
}

export function isPommeVersion(mc: string): boolean {
  const known = state().versions
  return (known?.length ? known : POMME_VERSIONS).includes(mc)
}

/** Что установлено — для настроек сборки и окна создания. */
export function pommeInfo(): PommeInfo {
  const s = state()
  const installed = !!s.tag && exists(binaryPath(s.tag))
  return {
    supported: !!platformZip(),
    installed,
    version: installed ? s.tag!.replace(RELEASE_PREFIX, '') : undefined,
    versions: s.versions?.length ? s.versions : POMME_VERSIONS
  }
}

async function latestRelease(): Promise<GhRelease | null> {
  const list = await fetchJson<GhRelease[]>(RELEASES_URL, { headers: { Accept: 'application/vnd.github+json' } })
  let best: { r: GhRelease; b: number[] } | null = null
  for (const r of list) {
    if (r.draft || r.prerelease) continue
    const b = parseBuild(r.tag_name)
    if (!b) continue
    if (!best || newer(b, best.b)) best = { r, b }
  }
  return best?.r || null
}

/**
 * Сборка Pomme, готовая к запуску: скачивает новый релиз (не чаще раза в 6 часов проверяет обновление),
 * без интернета — запускает уже скачанную. Архив сверяется с sha256sums.txt релиза.
 */
export async function ensurePomme(task: TaskHandle, force = false): Promise<string> {
  const zipName = platformZip()
  if (!zipName) throw new Error(`Для ${process.platform}/${process.arch} нет сборки Pomme (есть Windows x64, Linux x64 и macOS на Apple Silicon)`)
  const s = state()
  const have = s.tag && exists(binaryPath(s.tag)) ? s.tag : undefined
  if (have && !force && s.checkedAt && Date.now() - s.checkedAt < CHECK_EVERY) return binaryPath(have)

  task.detail('Проверка обновлений Pomme')
  let release: GhRelease | null
  try {
    release = await latestRelease()
  } catch (e) {
    if (have) return binaryPath(have)
    throw new Error(`Не удалось получить список релизов Pomme с GitHub: ${(e as Error).message}`)
  }
  if (!release) {
    if (have) return binaryPath(have)
    throw new Error('На GitHub не найден ни один релиз Pomme')
  }
  if (have === release.tag_name) {
    save({ ...s, checkedAt: Date.now() })
    return binaryPath(have)
  }
  try {
    await installRelease(release, zipName, task)
  } catch (e) {
    // обновление не удалось — играем на прежней версии
    if (have) return binaryPath(have)
    throw e
  }
  return binaryPath(release.tag_name)
}

async function installRelease(release: GhRelease, zipName: string, task: TaskHandle): Promise<void> {
  const asset = release.assets.find((a) => a.name === zipName)
  const sums = release.assets.find((a) => a.name === 'sha256sums.txt')
  if (!asset) throw new Error(`В релизе ${release.tag_name} нет архива ${zipName}`)
  if (!sums) throw new Error(`В релизе ${release.tag_name} нет контрольных сумм — установка отменена`)
  const expected = (await fetchText(sums.browser_download_url))
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+\*?/))
    .find((p) => p[1] === zipName)?.[0]
    ?.toLowerCase()
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error(`Нет контрольной суммы для ${zipName}`)

  const tmpZip = path.join(root(), `${safeTag(release.tag_name)}.zip.part`)
  task.update(0, `Скачивание Pomme ${release.tag_name.replace(RELEASE_PREFIX, '')}`)
  let got = 0
  await downloadFile({ url: asset.browser_download_url, path: tmpZip, size: asset.size }, (n) => {
    got += n
    task.update(Math.min(0.9, (got / Math.max(1, asset.size)) * 0.9), `Скачивание Pomme: ${Math.round(got / 1048576)} из ${Math.round(asset.size / 1048576)} МБ`)
  }, 3, task.signal)
  const actual = await sha256(tmpZip)
  if (actual !== expected) {
    fs.rmSync(tmpZip, { force: true })
    throw new Error('Архив Pomme повреждён (SHA-256 не совпал) — попробуйте ещё раз')
  }
  task.update(0.92, 'Распаковка Pomme')
  const dir = path.join(root(), safeTag(release.tag_name))
  const tmpDir = dir + '.part'
  fs.rmSync(tmpDir, { recursive: true, force: true })
  await extractZip(tmpZip, (name) => (name.includes('..') ? null : path.join(tmpDir, path.basename(name))), task.signal)
  const bin = path.join(tmpDir, path.basename(binaryPath(release.tag_name)))
  if (!exists(bin)) throw new Error('В архиве Pomme нет исполняемого файла')
  if (process.platform !== 'win32') fs.chmodSync(bin, 0o755)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.renameSync(tmpDir, dir)
  fs.rmSync(tmpZip, { force: true })

  // старые сборки Pomme больше не нужны
  const prev = state().tag
  const versions = await probeVersions(path.join(dir, path.basename(bin))).catch(() => undefined)
  save({ tag: release.tag_name, checkedAt: Date.now(), versions })
  if (prev && prev !== release.tag_name) fs.rmSync(path.join(root(), safeTag(prev)), { recursive: true, force: true })
  task.update(1, `Pomme ${release.tag_name.replace(RELEASE_PREFIX, '')} установлен`)
}

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')))
  })
}

/**
 * Список версий спрашиваем у самой сборки: на неизвестную версию Pomme сразу выходит
 * с сообщением «… is not currently supported. Supported versions: 26.4, 26.3, …» — окно не открывается.
 */
export function probeVersions(bin: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['--version', 'aurora-probe', '--launch-token', 'aurora'], { windowsHide: true })
    let out = ''
    const timer = setTimeout(() => {
      p.kill()
      reject(new Error('Pomme не ответил'))
    }, 15000)
    p.stdout?.on('data', (d) => (out += d))
    p.stderr?.on('data', (d) => (out += d))
    p.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    p.on('close', () => {
      clearTimeout(timer)
      const m = /Supported versions:\s*([^\r\n]+)/.exec(out)
      const list = m ? m[1].split(',').map((v) => v.trim()).filter((v) => /^\d+(\.\d+)+$/.test(v)) : []
      if (list.length) return resolve(list)
      const glibc = /GLIBC_([\d.]+)' not found/.exec(out)
      if (glibc) return reject(new Error(`Pomme для Linux требует glibc ${glibc[1]} или новее (Ubuntu 26.04, Fedora 44 и т. п.), а в системе старее. Обновите систему или играйте на Java-движке`))
      reject(new Error('Pomme не запустился: ' + (out.trim().split(/\r?\n/).pop() || 'нет вывода').slice(0, 300)))
    })
  })
}
