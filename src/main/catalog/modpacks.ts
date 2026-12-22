import fs from 'fs'
import path from 'path'
import { writeZip, zipFolder, type ZipInput, extractZip, readZipText, zipEntryNames } from '../util/zip'
import type { Instance, LoaderType } from '@shared/types'
import { dirs, getSettings } from '../settings'
import { downloadAll, downloadFile, type DownloadItem } from '../util/net'
import { safeJoin } from '../util/store'
import { withCancellableTask, type TaskHandle } from "../events"
import { createInstance, gameDir, discardInstance, getInstance } from '../instances'
import { ensureInstalled } from '../minecraft/launch'
import { modrinthVersions, getModrinthVersion, getModrinthProject, type MrVersion } from './modrinth'
import { cfGet, cfPost, cfDownloadUrl, cfSha1, type CfFile, curseforgeFiles } from './curseforge'
import { installProject } from './projects'

interface MrIndex {
  name: string
  versionId: string
  files: { path: string; hashes: { sha1: string }; downloads: string[]; fileSize: number; env?: { client?: string } }[]
  dependencies: Record<string, string>
}

interface CfManifest {
  name: string
  version?: string
  minecraft: { version: string; modLoaders: { id: string; primary: boolean }[] }
  files: { projectID: number; fileID: number; required: boolean }[]
  overrides?: string
}

/** Распаковывает папки overrides из архива сборки (по порядку: последующие перекрывают). */
async function extractDirs(file: string, prefixes: string[], target: string, signal?: AbortSignal): Promise<void> {
  for (const prefix of prefixes) {
    await extractZip(file, (name) => {
      if (!name.startsWith(prefix + '/')) return null
      const rel = name.slice(prefix.length + 1)
      return rel ? safeJoin(target, rel) : null
    }, signal)
  }
}

function loaderFromMr(deps: Record<string, string>): { loader: LoaderType; version?: string } {
  if (deps['fabric-loader']) return { loader: 'fabric', version: deps['fabric-loader'] }
  if (deps['quilt-loader']) return { loader: 'quilt', version: deps['quilt-loader'] }
  if (deps['neoforge']) return { loader: 'neoforge', version: deps['neoforge'] }
  if (deps['forge']) return { loader: 'forge', version: deps['forge'] }
  return { loader: 'vanilla' }
}

async function installMrpack(file: string, task: TaskHandle, meta: Partial<Instance> = {}): Promise<Instance> {
  const idx = JSON.parse((await readZipText(file, 'modrinth.index.json')) || '{}') as MrIndex
  if (!idx.dependencies) throw new Error('Повреждённый .mrpack: нет modrinth.index.json')
  const { loader, version } = loaderFromMr(idx.dependencies)
  const inst = createInstance({
    name: meta.name || idx.name,
    mcVersion: idx.dependencies.minecraft,
    loader,
    loaderVersion: version,
    icon: meta.icon,
    source: meta.source || { type: 'file', name: idx.name }
  })
  try {
    const gdir = gameDir(inst.id)
    const items: DownloadItem[] = idx.files
      .filter((f) => f.env?.client !== 'unsupported')
      .map((f) => ({ url: f.downloads[0], mirrors: f.downloads.slice(1), path: safeJoin(gdir, f.path), sha1: f.hashes.sha1, size: f.fileSize }))
    await downloadAll(items, {
      concurrency: getSettings().concurrency,
      signal: task.signal,
      onProgress: (d, t, _b, src) => task.update(0.05 + 0.4 * (t ? d / t : 1), `Моды и ресурсы: ${d}/${t}${src}`)
    })
    task.detail('Распаковка конфигов и файлов сборки')
    await extractDirs(file, ['overrides', 'client-overrides'], gdir, task.signal)
    task.detail('Установка Minecraft и загрузчика')
    await ensureInstalled(getInstance(inst.id), task)
    return getInstance(inst.id)
  } catch (e) {
    discardInstance(inst.id)
    throw e
  }
}

async function installCfZip(file: string, task: TaskHandle, meta: Partial<Instance> = {}): Promise<Instance> {
  const man = JSON.parse((await readZipText(file, 'manifest.json')) || '{}') as CfManifest
  if (!man.minecraft) throw new Error('Повреждённый архив CurseForge: нет manifest.json')
  const primary = man.minecraft.modLoaders?.find((l) => l.primary) || man.minecraft.modLoaders?.[0]
  let loader: LoaderType = 'vanilla'
  let loaderVersion: string | undefined
  if (primary) {
    const [name, ...rest] = primary.id.split('-')
    loader = (['forge', 'fabric', 'quilt', 'neoforge'].includes(name) ? name : 'forge') as LoaderType
    loaderVersion = rest.join('-')
    if (loader === 'neoforge' && man.minecraft.version === '1.20.1' && !loaderVersion.startsWith('1.20.1-')) loaderVersion = `1.20.1-${loaderVersion}`
  }
  const inst = createInstance({
    name: meta.name || man.name,
    mcVersion: man.minecraft.version,
    loader,
    loaderVersion,
    icon: meta.icon,
    source: meta.source || { type: 'file', name: man.name }
  })
  try {
    const gdir = gameDir(inst.id)
    const required = man.files.filter((f) => f.required !== false)
    task.detail('Получение списка файлов CurseForge')
    const filesRes = await cfPost<{ data: CfFile[] }>('/mods/files', { fileIds: required.map((f) => f.fileID) })
    const modsRes = await cfPost<{ data: { id: number; classId: number }[] }>('/mods', { modIds: [...new Set(required.map((f) => f.projectID))] })
    // удалённые автором файлы CurseForge не возвращает — модпак без них может не работать, молчать нельзя
    const got = new Set(filesRes.data.map((f) => f.id))
    const lost = required.filter((f) => !got.has(f.fileID))
    if (lost.length) console.warn('[curseforge] нет файлов:', lost.map((f) => `${f.projectID}/${f.fileID}`).join(', '))
    const classOf = new Map(modsRes.data.map((m) => [m.id, m.classId]))
    const folder = (cls?: number): string => (cls === 12 ? 'resourcepacks' : cls === 6552 ? 'shaderpacks' : cls === 17 ? 'saves' : 'mods')
    const items: DownloadItem[] = filesRes.data.map((f) => ({
      url: cfDownloadUrl(f),
      path: safeJoin(gdir, path.join(folder(classOf.get(f.modId)), path.basename(f.fileName))),
      sha1: cfSha1(f),
      size: f.fileLength
    }))
    await downloadAll(items, {
      concurrency: getSettings().concurrency,
      signal: task.signal,
      onProgress: (d, t, _b, src) => task.update(0.05 + 0.4 * (t ? d / t : 1), `Моды: ${d}/${t}${src}`)
    })
    task.detail('Распаковка конфигов и файлов сборки')
    await extractDirs(file, [man.overrides || 'overrides'], gdir, task.signal)
    task.detail('Установка Minecraft и загрузчика')
    await ensureInstalled(getInstance(inst.id), task)
    if (lost.length) task.done(`Установлено, но ${lost.length} файл(ов) модпака CurseForge не отдал (удалены авторами): проекты ${lost.slice(0, 5).map((f) => f.projectID).join(', ')}${lost.length > 5 ? '…' : ''}`)
    return getInstance(inst.id)
  } catch (e) {
    discardInstance(inst.id)
    throw e
  }
}

/** Импорт сборки из файла: .mrpack (Modrinth) или .zip (CurseForge / архив Aurora/Prism). */
export function importPackFile(file: string): Promise<Instance> {
  return withCancellableTask(`Импорт ${path.basename(file)}`, async (t) => {
    const names = new Set(await zipEntryNames(file))
    if (names.has('modrinth.index.json')) return installMrpack(file, t)
    if (names.has('manifest.json')) return installCfZip(file, t)
    throw new Error('Неизвестный формат: нужен .mrpack (Modrinth) или .zip с manifest.json (CurseForge)')
  })
}

/** Без versionId берётся самая новая версия сборки, а если в каталоге выбрана версия Minecraft (mc) — самая новая для неё. */
export function installModrinthPack(projectId: string, versionId?: string, mc?: string): Promise<Instance> {
  return withCancellableTask("Установка сборки Modrinth", async (t) => {
    const project = await getModrinthProject(projectId)
    t.detail(project.title)
    const v: MrVersion = versionId ? await getModrinthVersion(versionId) : (mc && (await modrinthVersions(projectId, mc))[0]) || (await modrinthVersions(projectId))[0]
    if (!v) throw new Error('У сборки нет версий')
    const f = v.files.find((x) => x.primary) || v.files[0]
    const file = path.join(dirs.cache(), 'packs', path.basename(f.filename))
    await downloadFile({ url: f.url, path: file, sha1: f.hashes.sha1 }, undefined, 3, t.signal)
    const inst = await installMrpack(file, t, {
      name: project.title,
      icon: project.icon_url,
      source: { type: 'modrinth', projectId, versionId: v.id, name: project.title }
    })
    fs.rmSync(file, { force: true })
    return inst
  })
}

export function installCurseforgePack(projectId: string, fileId?: string, mc?: string): Promise<Instance> {
  return withCancellableTask("Установка сборки CurseForge", async (t) => {
    const mod = (await cfGet<{ data: { name: string; logo?: { thumbnailUrl: string }; latestFiles: CfFile[] } }>(`/mods/${projectId}`)).data
    t.detail(mod.name)
    const pick = fileId || (mc ? (await curseforgeFiles(projectId, mc))[0]?.id : undefined)
    const f = pick
      ? (await cfGet<{ data: CfFile }>(`/mods/${projectId}/files/${pick}`)).data
      : [...mod.latestFiles].sort((a, b) => +new Date(b.fileDate) - +new Date(a.fileDate))[0]
    if (!f) throw new Error('У сборки нет файлов')
    const file = path.join(dirs.cache(), 'packs', path.basename(f.fileName))
    await downloadFile({ url: cfDownloadUrl(f), path: file, sha1: cfSha1(f) }, undefined, 3, t.signal)
    const inst = await installCfZip(file, t, {
      name: mod.name,
      icon: mod.logo?.thumbnailUrl,
      source: { type: 'curseforge', projectId, versionId: String(f.id), name: mod.name }
    })
    fs.rmSync(file, { force: true })
    return inst
  })
}

/** Сборка по прямой ссылке (например, .mrpack из релизов GitHub). */
export function installPackFromUrl(url: string, name?: string): Promise<Instance> {
  return withCancellableTask(`Скачивание ${name || "сборки"}`, async (t) => {
    // «%2F» в адресе после декодирования стал бы путём — берём только имя файла
    const fname = path.basename(decodeURIComponent(new URL(url).pathname.split('/').pop() || '')).replace(/[\\/:*?"<>|]/g, '_') || 'pack.mrpack'
    const file = path.join(dirs.cache(), 'packs', fname)
    let got = 0
    await downloadFile({ url, path: file }, (n) => { got += n; t.update(0.02, `Скачано ${(got / 1048576).toFixed(1)} МБ`) }, 3, t.signal)
    const meta: Partial<Instance> = { name, source: { type: 'github', name } }
    const inst = (await zipEntryNames(file)).includes('modrinth.index.json') ? await installMrpack(file, t, meta) : await installCfZip(file, t, meta)
    fs.rmSync(file, { force: true })
    return inst
  })
}

// ---------------- Установка отдельных модов ----------------

const TYPE_DIR: Record<string, string> = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' }

/** Совместимость со старыми вызовами (пресеты, самопроверка): возвращает имена установленных файлов. */
export async function installModrinthProject(
  instanceId: string,
  projectId: string,
  type: 'mod' | 'resourcepack' | 'shader',
  versionId?: string,
  loaderOverride?: string
): Promise<string[]> {
  const r = await installProject('modrinth', instanceId, projectId, type, { versionId, loaderOverride })
  return r.installed
}

export async function installCurseforgeProject(instanceId: string, projectId: string, type: 'mod' | 'resourcepack' | 'shader', fileId?: string): Promise<string[]> {
  return (await installProject('curseforge', instanceId, projectId, type, { versionId: fileId })).installed
}

/** Экспорт сборки в .mrpack-совместимый zip (моды кладутся целиком в overrides). */
export function exportInstance(instanceId: string, target: string): Promise<void> {
  const inst = getInstance(instanceId)
  return withCancellableTask(`Экспорт «${inst.name}»`, async (t) => {
    const files: ZipInput[] = []
    const deps: Record<string, string> = { minecraft: inst.mcVersion }
    const key = { fabric: 'fabric-loader', quilt: 'quilt-loader', forge: 'forge', neoforge: 'neoforge', vanilla: '' }[inst.loader]
    if (key && inst.loaderVersion) deps[key] = inst.loader === 'neoforge' ? inst.loaderVersion.replace(/^1\.20\.1-/, '') : inst.loaderVersion
    const index = Buffer.from(JSON.stringify({ formatVersion: 1, game: 'minecraft', versionId: '1.0.0', name: inst.name, files: [], dependencies: deps }, null, 2))
    files.push({ name: 'modrinth.index.json', data: index, size: index.length })
    const gdir = gameDir(instanceId)
    for (const d of ['mods', 'config', 'resourcepacks', 'shaderpacks', 'kubejs', 'defaultconfigs', 'scripts']) {
      const p = path.join(gdir, d)
      if (fs.existsSync(p)) files.push(...(await zipFolder(p, `overrides/${d}`)))
    }
    for (const f of ['options.txt', 'servers.dat']) {
      const p = path.join(gdir, f)
      if (fs.existsSync(p)) files.push({ file: p, name: `overrides/${f}`, size: fs.statSync(p).size })
    }
    await writeZip(target, files, (done, total) => t.update(done / total, `${Math.round(done / 1048576)} из ${Math.round(total / 1048576)} МБ`), t.signal)
  })
}
