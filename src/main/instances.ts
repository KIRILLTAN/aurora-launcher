import fs from 'fs'
import path from 'path'
import type { Instance } from '@shared/types'
import { dirs } from './settings'
import { readJson, writeJson, exists, ensureDir, uid, copyDir } from './util/store'
import { emit, withTask, type TaskHandle } from './events'
import { createHorizonInstance, deleteHorizonInstance, listHorizonInstances } from './minecraft/horizon'

const META = 'aurora-instance.json'
/** Папки удаляемых сборок: сначала переименовываем (мгновенно), потом стираем в фоне. */
const TRASH_PREFIX = '.trash-'

export function instanceDir(id: string): string {
  return path.join(dirs.instances(), id)
}

/**
 * Игровая папка сборки (миры, настройки, ресурспаки). У сборки Horizon она лежит в данных Horizon —
 * общая с его собственным лаунчером, — в папке Aurora хранится только описание сборки.
 */
export function gameDir(id: string): string {
  const meta = readJson<Instance | null>(path.join(instanceDir(id), META), null)
  if (meta?.engine === 'horizon' && meta.horizon?.home) return ensureDir(meta.horizon.home)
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
  writeJson(path.join(instanceDir(inst.id), META), inst)
  emit('instances:changed')
  return inst
}

function slug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9а-яё_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'instance'
  let id = base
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
  if (isRunning(id)) throw new Error('Сборка запущена — сначала закройте игру')
  if (!exists(path.join(dir, META))) throw new Error('Сборка не найдена')
  const inst = getInstance(id)
  const name = inst.name
  if (inst.engine === 'horizon' && inst.horizon) {
    // сначала сама сборка Horizon (уходит в корзину системы); если её уже удалили в лаунчере Horizon — пропускаем
    const hid = inst.horizon.id
    const known = await listHorizonInstances().catch((e) => {
      throw new Error(`Не удалось связаться с лаунчером Horizon: ${(e as Error).message}`)
    })
    if (known.some((h) => h.id === hid)) await deleteHorizonInstance(hid)
  }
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
  if (src.engine === 'horizon') {
    // копию делает сам Horizon: миры, настройки и паки переносятся в его новую сборку
    if (!src.horizon) throw new Error('Сборка Horizon не связана с данными Horizon')
    const name = src.name + ' (копия)'
    const h = await createHorizonInstance(name, src.horizon.id)
    return createInstance({ ...src, name, horizon: h, lastPlayed: undefined, playTime: 0 })
  }
  const copy = createInstance({ ...src, name: src.name + ' (копия)', lastPlayed: undefined, playTime: 0 })
  await copyDir(gameDir(id), gameDir(copy.id))
  return copy
}

/**
 * Копия сборки на Rust-движке Pomme: ресурспаки и шейдеры переносятся, миры — нет
 * (у Pomme свой формат мира, открывать в нём миры Java нельзя). Исходная сборка не меняется.
 */
export async function rustCopy(id: string): Promise<Instance> {
  const src = getInstance(id)
  if ((src.engine || 'java') === 'rust') throw new Error('Сборка уже на Rust-движке')
  if (src.engine === 'horizon') throw new Error('Сборка Horizon уже на Rust — копия на Pomme из неё не делается')
  const copy = createInstance({
    name: src.name + ' (Rust)',
    mcVersion: src.mcVersion,
    loader: 'vanilla',
    engine: 'rust',
    icon: src.icon,
    group: src.group,
    width: src.width,
    height: src.height
  })
  for (const sub of ['resourcepacks', 'shaderpacks']) {
    const from = path.join(gameDir(id), sub)
    if (exists(from)) await copyDir(from, path.join(gameDir(copy.id), sub))
  }
  return copy
}
