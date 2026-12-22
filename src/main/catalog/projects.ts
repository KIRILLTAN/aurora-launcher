import fs from 'fs'
import path from 'path'
import type { Instance, InstallCompat, InstallResult, ProjectType } from '@shared/types'
import { fetchJson, downloadFile, sha1File } from '../util/net'
import { readJson, writeJson, safeJoin, ensureDir } from '../util/store'
import { withCancellableTask, type TaskHandle } from '../events'
import { gameDir, getInstance, instanceDir, listInstances } from '../instances'
import { getModrinthVersion, type MrVersion } from './modrinth'
import { cfGet, cfDownloadUrl, cfSha1, type CfFile } from './curseforge'

/*
 * Установка модов, ресурспаков и шейдеров из каталога в выбранную сборку:
 * проверка совместимости (версия игры, загрузчик, движок), защита от повторной установки,
 * обязательные зависимости и замена старой версии того же проекта.
 */

const MR = 'https://api.modrinth.com/v2'
const TYPE_DIR: Record<ProjectType, string> = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' }
const CF_LOADER: Record<string, number> = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 }
const INDEX = 'aurora-sources.json'

/** Что и откуда установлено через лаунчер: ключ — `источник:id проекта`. */
interface SourceEntry {
  file: string
  versionId: string
  title?: string
  at: number
}
type SourceIndex = Partial<Record<ProjectType, Record<string, SourceEntry>>>

const engineOf = (inst: Instance): 'java' | 'rust' => inst.engine || 'java'

export function projectDir(instanceId: string, type: ProjectType): string {
  return ensureDir(path.join(gameDir(instanceId), TYPE_DIR[type]))
}

function indexPath(instanceId: string): string {
  return path.join(instanceDir(instanceId), INDEX)
}

/** Индекс без записей, чьи файлы пользователь удалил вручную (учитывается .disabled). */
function readIndex(instanceId: string): SourceIndex {
  const idx = readJson<SourceIndex>(indexPath(instanceId), {})
  for (const type of Object.keys(TYPE_DIR) as ProjectType[]) {
    const map = idx[type]
    if (!map) continue
    const dir = path.join(gameDir(instanceId), TYPE_DIR[type])
    for (const [k, e] of Object.entries(map)) {
      if (!fs.existsSync(path.join(dir, e.file)) && !fs.existsSync(path.join(dir, e.file + '.disabled'))) delete map[k]
    }
  }
  return idx
}

/** Дописывает записи в индекс: читаем его заново — параллельная установка могла добавить свои. */
function addToIndex(instanceId: string, type: ProjectType, added: Record<string, SourceEntry>): void {
  if (!Object.keys(added).length) return
  const idx = readIndex(instanceId)
  idx[type] = { ...idx[type], ...added }
  writeJson(indexPath(instanceId), idx)
}

/** Загрузчики Modrinth, моды которых подходят сборке. */
export function acceptedLoaders(inst: Instance): string[] {
  switch (inst.loader) {
    case 'quilt':
      return ['quilt', 'fabric']
    case 'neoforge':
      // NeoForge для 1.20.1 совместим с модами Forge
      return inst.mcVersion === '1.20.1' ? ['neoforge', 'forge'] : ['neoforge']
    case 'vanilla':
      return []
    default:
      return [inst.loader]
  }
}

/** Форматы шейдеров: Iris/Oculus и Pomme понимают паки OptiFine/Iris. */
const SHADER_LOADERS = ['iris', 'optifine']

// ---------------- Что уже стоит в сборке ----------------

const hashCache = new Map<string, string>()
const mrByHash = new Map<string, { project_id: string; id: string } | null>()

async function fileSha1(file: string): Promise<string> {
  const st = await fs.promises.stat(file)
  const key = `${file}|${st.size}|${Math.round(st.mtimeMs)}`
  let h = hashCache.get(key)
  if (!h) {
    h = await sha1File(file)
    hashCache.set(key, h)
  }
  return h
}

/** Проекты Modrinth в папке сборки: по индексу лаунчера и по хешам файлов (для добавленных вручную). */
async function installedModrinth(instanceId: string, type: ProjectType): Promise<Map<string, { file: string; versionId: string }>> {
  const out = new Map<string, { file: string; versionId: string }>()
  for (const [k, e] of Object.entries(readIndex(instanceId)[type] || {})) {
    if (k.startsWith('modrinth:')) out.set(k.slice(9), { file: e.file, versionId: e.versionId })
  }
  const dir = path.join(gameDir(instanceId), TYPE_DIR[type])
  let files: string[] = []
  try {
    files = (await fs.promises.readdir(dir)).filter((f) => /\.(jar|zip)(\.disabled)?$/i.test(f))
  } catch {
    return out
  }
  const byHash = new Map<string, string>()
  for (const f of files) {
    try {
      byHash.set(await fileSha1(path.join(dir, f)), f.replace(/\.disabled$/, ''))
    } catch {
      /* файл заняли или удалили — пропускаем */
    }
  }
  const unknown = [...byHash.keys()].filter((h) => !mrByHash.has(h))
  if (unknown.length) {
    try {
      const res = await fetchJson<Record<string, { project_id: string; id: string }>>(`${MR}/version_files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes: unknown, algorithm: 'sha1' })
      })
      for (const h of unknown) mrByHash.set(h, res[h] ? { project_id: res[h].project_id, id: res[h].id } : null)
    } catch {
      /* без сети определим только по индексу */
    }
  }
  for (const [h, f] of byHash) {
    const v = mrByHash.get(h)
    if (v && !out.has(v.project_id)) out.set(v.project_id, { file: f, versionId: v.id })
  }
  return out
}

// ---------------- Совместимость ----------------

interface MrProjectInfo {
  id: string
  title: string
  versions: MrVersion[]
}
const mrProjects = new Map<string, { at: number; data: MrProjectInfo }>()

async function modrinthProject(projectId: string): Promise<MrProjectInfo> {
  const hit = mrProjects.get(projectId)
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.data
  const [p, versions] = await Promise.all([
    fetchJson<{ id: string; title: string }>(`${MR}/project/${projectId}`),
    fetchJson<MrVersion[]>(`${MR}/project/${projectId}/version`)
  ])
  const data = { id: p.id, title: p.title, versions }
  mrProjects.set(projectId, { at: Date.now(), data })
  mrProjects.set(p.id, { at: Date.now(), data })
  return data
}

/** Подходящая версия проекта Modrinth для сборки (самая новая), или причина, почему её нет. */
function pickModrinthVersion(inst: Instance, type: ProjectType, versions: MrVersion[]): { version?: MrVersion; reason?: string; level: InstallCompat['level'] } {
  const forMc = versions.filter((v) => v.game_versions.includes(inst.mcVersion))
  if (type === 'mod') {
    if (engineOf(inst) === 'rust') return { level: 'no', reason: 'Rust-движок (Pomme) не поддерживает моды Java — только ресурспаки и шейдеры' }
    if (inst.loader === 'vanilla') return { level: 'no', reason: 'В ванильной сборке моды не работают — нужен Fabric, Quilt, Forge или NeoForge' }
    const loaders = acceptedLoaders(inst)
    const v = forMc.find((x) => x.loaders.some((l) => loaders.includes(l)))
    if (v) return { version: v, level: 'ok' }
    if (!forMc.length) return { level: 'no', reason: `Нет версии под Minecraft ${inst.mcVersion}` }
    return { level: 'no', reason: `Нет версии под ${inst.loader} (есть: ${[...new Set(forMc.flatMap((x) => x.loaders))].join(', ')})` }
  }
  if (type === 'shader') {
    const shaderVers = versions.filter((v) => v.loaders.some((l) => SHADER_LOADERS.includes(l)))
    if (!shaderVers.length) return { level: 'no', reason: 'Шейдер не в формате OptiFine/Iris (например, только для Canvas)' }
    if (engineOf(inst) === 'java' && inst.loader === 'vanilla') return { level: 'no', reason: 'Для шейдеров нужна сборка Fabric/Quilt/NeoForge/Forge (лаунчер сам поставит Iris или Oculus)' }
    const v = shaderVers.find((x) => x.game_versions.includes(inst.mcVersion))
    // Pomme переводит шейдеры OptiFine/Iris на Vulkan сам — работают не все
    if (engineOf(inst) === 'rust') return { version: v || shaderVers[0], level: 'warn', reason: 'Pomme переводит шейдеры OptiFine/Iris на Vulkan — сложные паки могут работать не полностью' }
    // шейдерпаки обычно не привязаны к версии игры жёстко
    return v ? { version: v, level: 'ok' } : { version: shaderVers[0], level: 'warn', reason: `Автор не отметил Minecraft ${inst.mcVersion} — скорее всего заработает` }
  }
  const v = forMc[0]
  return v ? { version: v, level: 'ok' } : versions[0] ? { version: versions[0], level: 'warn', reason: `Нет версии под ${inst.mcVersion} — пак может выглядеть неправильно` } : { level: 'no', reason: 'У проекта нет файлов' }
}

interface CfModInfo {
  id: number
  name: string
  latestFilesIndexes: { gameVersion: string; fileId: number; filename: string; modLoader?: number }[]
}

function cfCompat(inst: Instance, type: ProjectType, mod: CfModInfo): { level: InstallCompat['level']; reason?: string } {
  const forMc = mod.latestFilesIndexes.filter((x) => x.gameVersion === inst.mcVersion)
  if (type === 'mod') {
    if (engineOf(inst) === 'rust') return { level: 'no', reason: 'Rust-движок (Pomme) не поддерживает моды Java — только ресурспаки и шейдеры' }
    if (inst.loader === 'vanilla') return { level: 'no', reason: 'В ванильной сборке моды не работают' }
    const ids = acceptedLoaders(inst).map((l) => CF_LOADER[l])
    // у старых модов (1.12.2 и раньше) загрузчик не отмечен — тогда был только Forge
    if (forMc.some((x) => ids.includes(x.modLoader || CF_LOADER.forge))) return { level: 'ok' }
    return { level: 'no', reason: forMc.length ? `Нет версии под ${inst.loader}` : `Нет версии под Minecraft ${inst.mcVersion}` }
  }
  if (type === 'shader' && engineOf(inst) === 'java' && inst.loader === 'vanilla') return { level: 'no', reason: 'Для шейдеров нужна сборка с загрузчиком' }
  return forMc.length ? { level: 'ok' } : { level: 'warn', reason: `Нет файла с пометкой ${inst.mcVersion} — может не заработать` }
}

/** Для окна «Куда установить»: все сборки с оценкой совместимости и отметкой «уже установлено». */
export async function compatibility(source: 'modrinth' | 'curseforge', projectId: string, type: ProjectType): Promise<InstallCompat[]> {
  const list = listInstances()
  if (source === 'modrinth') {
    const p = await modrinthProject(projectId)
    return Promise.all(
      list.map(async (inst) => {
        const r = pickModrinthVersion(inst, type, p.versions)
        const have = (await installedModrinth(inst.id, type).catch(() => new Map())).get(p.id)
        return {
          instanceId: inst.id,
          level: r.level,
          reason: r.reason,
          version: r.version?.version_number,
          installed: !!have,
          installedSame: !!have && !!r.version && have.versionId === r.version.id
        }
      })
    )
  }
  const mod = (await cfGet<{ data: CfModInfo }>(`/mods/${projectId}`)).data
  return list.map((inst) => {
    const r = cfCompat(inst, type, mod)
    const have = readIndex(inst.id)[type]?.[`curseforge:${mod.id}`]
    return { instanceId: inst.id, level: r.level, reason: r.reason, installed: !!have, installedSame: false }
  })
}

// ---------------- Установка ----------------

export interface InstallOptions {
  versionId?: string
  /** ставить обязательные зависимости (по умолчанию — да) */
  deps?: boolean
  /** пользователь подтвердил установку несовместимого */
  force?: boolean
  /** для пресетов: загрузчик, под который подбирать версии (например fabric в Quilt) */
  loaderOverride?: string
  /** если проект уже стоит (любой версии) — не обновлять */
  onlyMissing?: boolean
}

/** Убирает прежнюю версию мода (в том числе выключенную) после установки новой. */
async function removeOld(dir: string, file: string, keep: string): Promise<void> {
  for (const f of [file, file + '.disabled'].filter((x) => x !== keep)) await fs.promises.rm(path.join(dir, f), { force: true })
}

async function installModrinth(inst: Instance, projectId: string, type: ProjectType, opts: InstallOptions, t: TaskHandle): Promise<InstallResult> {
  const res: InstallResult = { installed: [], skipped: [], replaced: [], warnings: [] }
  const dir = projectDir(inst.id, type)
  const have = await installedModrinth(inst.id, type)
  const map: Record<string, SourceEntry> = {}
  const seen = new Set<string>()

  const one = async (pid: string, vid: string | undefined, isDep: boolean): Promise<void> => {
    if (seen.has(pid)) return
    seen.add(pid)
    t.throwIfCancelled()
    let v: MrVersion | undefined
    let title = pid
    if (vid) v = await getModrinthVersion(vid)
    else {
      const p = await modrinthProject(pid)
      title = p.title
      const loaderInst = opts.loaderOverride ? { ...inst, loader: opts.loaderOverride as Instance['loader'] } : inst
      const r = pickModrinthVersion(loaderInst, type, p.versions)
      if (r.level === 'no' && !(opts.force && !isDep)) {
        if (isDep) {
          res.warnings.push(`Зависимость «${title}»: ${r.reason}`)
          return
        }
        throw new Error(r.reason || 'Несовместимо со сборкой')
      }
      if (r.level === 'warn' && r.reason && !isDep) res.warnings.push(r.reason)
      v = r.version || p.versions[0]
    }
    if (!v) throw new Error(`Нет файлов для «${title}»`)
    if (!isDep && vid && type === 'mod' && !opts.force) {
      // явно выбранная версия: проверяем, что она для этой игры и загрузчика
      const okMc = v.game_versions.includes(inst.mcVersion)
      const okLoader = v.loaders.some((l) => acceptedLoaders(inst).includes(l))
      if (!okMc || !okLoader) throw new Error(`Версия ${v.version_number} не для Minecraft ${inst.mcVersion} / ${inst.loader}`)
    }
    const realPid = v.project_id
    seen.add(realPid)
    const prev = have.get(realPid)
    if (prev && prev.versionId === v.id) {
      res.skipped.push(prev.file)
      return
    }
    // зависимость уже стоит (любой версии) — не трогаем
    if (prev && (isDep || opts.onlyMissing)) {
      res.skipped.push(prev.file)
      return
    }
    const f = v.files.find((x) => x.primary) || v.files[0]
    const dst = safeJoin(dir, f.filename)
    t.detail(`${isDep ? 'Зависимость: ' : ''}${f.filename}`)
    await downloadFile({ url: f.url, path: dst, sha1: f.hashes.sha1, size: f.size }, undefined, 3, t.signal)
    if (prev) {
      await removeOld(dir, prev.file, f.filename)
      res.replaced.push(prev.file)
    }
    have.set(realPid, { file: f.filename, versionId: v.id })
    map[`modrinth:${realPid}`] = { file: f.filename, versionId: v.id, title, at: Date.now() }
    res.installed.push(f.filename)
    if (type === 'mod' && opts.deps !== false) {
      for (const d of v.dependencies.filter((d) => d.dependency_type === 'required' && (d.project_id || d.version_id))) {
        let depPid = d.project_id
        try {
          if (!depPid && d.version_id) depPid = (await getModrinthVersion(d.version_id)).project_id
          if (depPid) await one(depPid, have.has(depPid) ? undefined : d.version_id, true)
        } catch (e) {
          res.warnings.push(`Зависимость ${depPid || d.version_id}: ${(e as Error).message}`)
        }
      }
    }
  }
  try {
    await one(projectId, opts.versionId, false)
  } finally {
    addToIndex(inst.id, type, map)
  }
  return res
}

interface CfFileWithDeps extends CfFile {
  dependencies?: { modId: number; relationType: number }[]
}

async function installCurseforge(inst: Instance, projectId: string, type: ProjectType, opts: InstallOptions, t: TaskHandle): Promise<InstallResult> {
  const res: InstallResult = { installed: [], skipped: [], replaced: [], warnings: [] }
  const dir = projectDir(inst.id, type)
  const have = readIndex(inst.id)[type] || {}
  const map: Record<string, SourceEntry> = {}
  const seen = new Set<string>()

  const one = async (modId: string, fileId: string | undefined, isDep: boolean): Promise<void> => {
    if (seen.has(modId)) return
    seen.add(modId)
    t.throwIfCancelled()
    const key = `curseforge:${modId}`
    if (isDep && have[key]) {
      res.skipped.push(have[key].file)
      return
    }
    if (!fileId) {
      const mod = (await cfGet<{ data: CfModInfo }>(`/mods/${modId}`)).data
      const c = cfCompat(inst, type, mod)
      if (c.level === 'no' && !(opts.force && !isDep)) {
        if (isDep) {
          res.warnings.push(`Зависимость «${mod.name}»: ${c.reason}`)
          return
        }
        throw new Error(c.reason || 'Несовместимо со сборкой')
      }
      if (c.level === 'warn' && c.reason && !isDep) res.warnings.push(c.reason)
    }
    let f: CfFileWithDeps
    if (fileId) f = (await cfGet<{ data: CfFileWithDeps }>(`/mods/${modId}/files/${fileId}`)).data
    else {
      const find = async (loaderId?: number): Promise<CfFileWithDeps[]> => {
        const p = new URLSearchParams({ gameVersion: inst.mcVersion, pageSize: '1' })
        if (loaderId) p.set('modLoaderType', String(loaderId))
        return (await cfGet<{ data: CfFileWithDeps[] }>(`/mods/${modId}/files?${p}`)).data
      }
      let list: CfFileWithDeps[] = []
      if (type === 'mod') {
        // сначала «родной» загрузчик, потом совместимые (Fabric для Quilt, Forge для NeoForge 1.20.1)
        for (const l of acceptedLoaders(inst)) if (!list[0]) list = await find(CF_LOADER[l])
        // файлы без отметки загрузчика (старый Forge) сервер по фильтру не отдаёт
        if (!list[0] && acceptedLoaders(inst).includes('forge')) list = (await find()).filter((x) => !x.gameVersions.some((g) => /^(fabric|quilt|neoforge)$/i.test(g)))
      } else list = await find()
      // ресурспаки и шейдеры без пометки версии — берём последний файл
      if (!list[0] && type !== 'mod') list = (await cfGet<{ data: CfFileWithDeps[] }>(`/mods/${modId}/files?pageSize=1`)).data
      if (!list[0]) throw new Error(`Нет файла под Minecraft ${inst.mcVersion}`)
      f = list[0]
    }
    const prev = have[key]
    if (prev && prev.versionId === String(f.id)) {
      res.skipped.push(prev.file)
      return
    }
    t.detail(`${isDep ? 'Зависимость: ' : ''}${f.fileName}`)
    await downloadFile({ url: cfDownloadUrl(f), path: safeJoin(dir, f.fileName), sha1: cfSha1(f), size: f.fileLength }, undefined, 3, t.signal)
    if (prev) {
      await removeOld(dir, prev.file, f.fileName)
      res.replaced.push(prev.file)
    }
    map[key] = { file: f.fileName, versionId: String(f.id), at: Date.now() }
    res.installed.push(f.fileName)
    if (type === 'mod' && opts.deps !== false) {
      for (const d of (f.dependencies || []).filter((d) => d.relationType === 3)) {
        try {
          await one(String(d.modId), undefined, true)
        } catch (e) {
          res.warnings.push(`Зависимость ${d.modId}: ${(e as Error).message}`)
        }
      }
    }
  }
  try {
    await one(projectId, opts.versionId, false)
  } finally {
    addToIndex(inst.id, type, map)
  }
  return res
}

export function installProject(source: 'modrinth' | 'curseforge', instanceId: string, projectId: string, type: ProjectType, opts: InstallOptions = {}): Promise<InstallResult> {
  const inst = getInstance(instanceId)
  return withCancellableTask(`Установка в «${inst.name}»`, (t) =>
    source === 'modrinth' ? installModrinth(inst, projectId, type, opts, t) : installCurseforge(inst, projectId, type, opts, t)
  )
}
