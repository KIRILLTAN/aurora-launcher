import fs from 'fs'
import path from 'path'
import type { Instance } from '@shared/types'
import { dirs } from './settings'
import { readJson, writeJson, exists, ensureDir, uid, copyDir } from './util/store'
import { emit, withTask, type TaskHandle } from './events'

const META = 'aurora-instance.json'
/** Папки удаляемых сборок: сначала переименовываем (мгновенно), потом стираем в фоне. */
const TRASH_PREFIX = '.trash-'

export function instanceDir(id: string): string {
  return path.join(dirs.instances(), id)
}

export function gameDir(id: string): string {
  return ensureDir(path.join(instanceDir(id), '.minecraft'))
}

export function listInstances(): Instance[] {
  const root = dirs.instances()
  const out: Instance[] = []
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith(TRASH_PREFIX)) continue
    const meta = path.join(root, name, META)
    if (!exists(meta)) continue
    const inst = readJson<Instance | null>(meta, null)
    if (inst) out.push({ ...inst, id: name })
  }
  return out.sort((a, b) => (b.lastPlayed || b.createdAt) - (a.lastPlayed || a.createdAt))
}

export function getInstance(id: string): Instance {
  const inst = readJson<Instance | null>(path.join(instanceDir(id), META), null)
  if (!inst) throw new Error('Сборка не найдена')
  return { ...inst, id }
}

export function saveInstance(inst: Instance): Instance {
  writeJson(path.join(instanceDir(inst.id), META), inst, true)
  emit('instances:changed')
  return inst
}

const LATIN: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
}

/** Имя папки новой сборки — латиницей: Java и часть модов не открывают русские пути, если язык системы не русский. */
function slug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[а-яё]/g, (c) => LATIN[c] ?? '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '') || 'instance'
  // CON, NUL, COM1… — имена устройств Windows: папку с таким именем создать нельзя
  let id = /^(con|prn|aux|nul|com\d|lpt\d)$/.test(base) ? `${base}-mc` : base
  while (exists(instanceDir(id))) id = `${base}-${uid().slice(-4)}`
  return id
}

/** fixedId — сохранить id сборки при переносе из облака */
export function createInstance(data: Omit<Instance, 'id' | 'createdAt'>, fixedId?: string): Instance {
  const id = fixedId && /^[^\\/:*?"<>|.][^\\/:*?"<>|]*$/.test(fixedId) && !exists(instanceDir(fixedId)) ? fixedId : slug(data.name)
  const inst: Instance = { ...data, id, createdAt: Date.now() }
  ensureDir(gameDir(inst.id))
  return saveInstance(inst)
}

export function updateInstance(id: string, patch: Partial<Instance>): Instance {
  const cur = getInstance(id)
  const next = { ...cur, ...patch, id }
  // смена версии/загрузчика — потребуется переустановка
  if (patch.mcVersion !== undefined || patch.loader !== undefined || patch.loaderVersion !== undefined) {
    if (patch.mcVersion !== cur.mcVersion || patch.loader !== cur.loader || patch.loaderVersion !== cur.loaderVersion) {
      next.versionId = undefined
    }
  }
  return saveInstance(next)
}

/** Путь сборки строго внутри папки сборок — защита от удаления чужих файлов. */
function safeInstancePath(id: string): string {
  if (!id || /[\\/:*?"<>|]/.test(id) || id === '.' || id === '..' || id.startsWith(TRASH_PREFIX)) throw new Error('Некорректный идентификатор сборки')
  const root = path.resolve(dirs.instances())
  const dir = path.resolve(root, id)
  if (path.dirname(dir) !== root) throw new Error('Путь сборки вне папки сборок')
  return dir
}

/** Подсчёт файлов без рекурсии по стеку (большие сборки — сотни тысяч файлов). */
async function countEntries(dir: string): Promise<number> {
  let n = 0
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop() as string
    let list: fs.Dirent[]
    try {
      list = await fs.promises.readdir(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of list) {
      n++
      if (e.isDirectory() && !e.isSymbolicLink()) stack.push(path.join(cur, e.name))
    }
  }
  return n
}

/** Асинхронное удаление дерева с прогрессом. Ссылки (junction/symlink) удаляются, но не обходятся. */
async function removeTree(dir: string, total: number, t: TaskHandle): Promise<void> {
  let done = 0
  const tick = (name: string): void => {
    done++
    if (done % 50 === 0 || done === total) t.update(total ? done / total : 1, `Удалено ${done} из ${total}: ${name}`)
  }
  const walk = async (cur: string): Promise<void> => {
    const list = await fs.promises.readdir(cur, { withFileTypes: true })
    for (const e of list) {
      const p = path.join(cur, e.name)
      if (e.isDirectory() && !e.isSymbolicLink()) {
        await walk(p)
        await fs.promises.rmdir(p)
      } else {
        await fs.promises.rm(p, { force: true, maxRetries: 3, retryDelay: 200 })
      }
      tick(e.name)
    }
  }
  await walk(dir)
  await fs.promises.rmdir(dir)
}

async function purgeTrash(trash: string, title: string): Promise<void> {
  await withTask(title, async (t) => {
    t.update(0, 'Подсчёт файлов…')
    const total = await countEntries(trash)
    await removeTree(trash, total, t)
  })
}

/**
 * Удаление без зависания: папка сразу переименовывается во временную (сборка мгновенно
 * пропадает из списка), затем файлы стираются в фоне с прогрессом в панели задач.
 */
function moveToTrash(dir: string, id: string): string {
  const trash = path.join(path.dirname(dir), `${TRASH_PREFIX}${id}-${Date.now()}`)
  try {
    fs.renameSync(dir, trash)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') throw new Error('Файлы сборки заняты другой программой (игра, проводник или антивирус). Закройте их и повторите.')
    throw e
  }
  return trash
}

/**
 * Удаление без зависания: папка сразу переименовывается во временную (сборка мгновенно
 * пропадает из списка), затем файлы стираются в фоне с прогрессом в панели задач.
 */
export async function deleteInstance(id: string, isRunning: (id: string) => boolean): Promise<void> {
  const dir = safeInstancePath(id)
  if (isRunning(id)) throw new Error('Сборка запущена или занята другой операцией — дождитесь её окончания')
  if (!exists(path.join(dir, META))) throw new Error('Сборка не найдена')
  const name = getInstance(id).name
  const trash = moveToTrash(dir, id)
  emit('instances:changed')
  // ошибки фона видны в панели задач; остатки дочистятся при следующем запуске
  purgeTrash(trash, `Удаление «${name}»`).catch((e) => console.error('[delete]', e))
}

/** Откат недоустановленной сборки (импорт, модпак, самопроверка): без проверок запуска, в фоне. */
export function discardInstance(id: string): void {
  let dir: string
  try {
    dir = safeInstancePath(id)
  } catch {
    return
  }
  if (!exists(dir)) return
  try {
    const trash = moveToTrash(dir, id)
    emit('instances:changed')
    purgeTrash(trash, 'Очистка недоустановленной сборки').catch((e) => console.error('[discard]', e))
  } catch (e) {
    console.error('[discard]', e)
  }
}

/** Дочистить остатки удалений, прерванных закрытием лаунчера. */
export function cleanupTrash(): void {
  let root: string
  try {
    root = dirs.instances()
  } catch {
    return
  }
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith(TRASH_PREFIX)) continue
    purgeTrash(path.join(root, name), 'Удаление остатков сборки').catch((e) => console.error('[trash]', e))
  }
}

export async function duplicateInstance(id: string): Promise<Instance> {
  const src = getInstance(id)
  return copyInto(`Копирование «${src.name}»`, { ...src, name: src.name + ' (копия)', lastPlayed: undefined, playTime: 0, syncedAt: undefined }, async (copy, t) => {
    const from = gameDir(id)
    const total = await countEntries(from)
    let done = 0
    await copyDir(from, gameDir(copy.id), (name) => {
      done++
      if (done % 20 === 0) t.update(total ? done / total : 1, `Скопировано ${done} из ${total}: ${name}`)
    })
  })
}

/** Копия сборки задачей с прогрессом и отменой; при ошибке недокопированная сборка убирается. */
function copyInto(title: string, data: Omit<Instance, 'id' | 'createdAt'>, fill: (copy: Instance, t: TaskHandle) => Promise<void>): Promise<Instance> {
  return withTask(title, async (t) => {
    const copy = createInstance(data)
    try {
      await fill(copy, t)
      t.throwIfCancelled()
      return copy
    } catch (e) {
      discardInstance(copy.id)
      throw e
    }
  }, true)
}

/**
 * Копия сборки на Rust-движке Pomme: ресурспаки и шейдеры переносятся, миры — нет
 * (у Pomme свой формат мира, открывать в нём миры Java нельзя). Исходная сборка не меняется.
 */
export async function rustCopy(id: string): Promise<Instance> {
  const src = getInstance(id)
  if ((src.engine || 'java') === 'rust') throw new Error('Сборка уже на Rust-движке')
  return copyInto(`Копия «${src.name}» на Rust`, {
    name: src.name + ' (Rust)',
    mcVersion: src.mcVersion,
    loader: 'vanilla',
    engine: 'rust',
    icon: src.icon,
    group: src.group,
    width: src.width,
    height: src.height
  }, async (copy, t) => {
    for (const sub of ['resourcepacks', 'shaderpacks']) {
      const from = path.join(gameDir(id), sub)
      if (exists(from)) await copyDir(from, path.join(gameDir(copy.id), sub), (name) => t.detail(name))
    }
  })
}
