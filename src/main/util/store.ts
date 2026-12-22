import fs from 'fs'
import path from 'path'

function parseFile<T>(file: string): T | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as T | null
    return v ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Читает JSON. Если файл есть, но испорчен (выключили питание, сбойный диск), берёт резервную копию .bak,
 * а испорченный сохраняет рядом как .corrupt — чтобы следующая запись не стёрла данные насовсем.
 */
export function readJson<T>(file: string, fallback: T): T {
  const main = parseFile<T>(file)
  if (main !== undefined) return main
  if (!exists(file)) return fallback
  const backup = parseFile<T>(file + '.bak')
  try {
    fs.copyFileSync(file, file + '.corrupt')
    if (backup !== undefined) fs.copyFileSync(file + '.bak', file)
  } catch {
    /* диск не даёт писать — работаем с тем, что прочитали */
  }
  console.warn(`[store] ${path.basename(file)} повреждён${backup !== undefined ? ' — восстановлен из резервной копии' : ''}`)
  return backup ?? fallback
}

const BACKUP_EVERY = 60_000

/** Раз в минуту (не чаще) откладывает рабочую версию файла в .bak: она уже точно записана на диск. */
function backupJson(file: string): void {
  const bak = file + '.bak'
  try {
    const st = fs.statSync(bak, { throwIfNoEntry: false })
    if (st && Date.now() - st.mtimeMs < BACKUP_EVERY) return
    if (parseFile(file) === undefined) return
    fs.copyFileSync(file, bak + '.tmp')
    renameRetry(bak + '.tmp', bak)
    // копия наследует время исходника (Windows) — отмечаем, когда сделан бэкап
    const now = new Date()
    fs.utimesSync(bak, now, now)
  } catch {
    /* резервная копия необязательна */
  }
}

/** Переименование с повторами: антивирус и индексатор Windows на миг держат только что записанный файл. */
export function renameRetry(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(from, to)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (i >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1))
    }
  }
}

/** backup — для файлов, потеря которых заметна игроку (настройки, аккаунты, сборки). */
export function writeJson(file: string, data: unknown, backup = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (backup) backupJson(file)
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameRetry(tmp, file)
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function exists(p: string): boolean {
  try {
    fs.accessSync(p)
    return true
  } catch {
    return false
  }
}

/** Защита от путей вида ../../ из архивов и индексов сборок. */
export function safeJoin(root: string, rel: string): string {
  const target = path.resolve(root, rel)
  const base = path.resolve(root)
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`Небезопасный путь в архиве: ${rel}`)
  }
  return target
}

export function uid(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

/**
 * Рекурсивное копирование папки. fs.cpSync на Windows падает с «EPERM, Неверная функция»
 * на путях с русскими буквами, поэтому копируем сами.
 */
export async function copyDir(src: string, dst: string, onFile?: (name: string) => void): Promise<void> {
  await fs.promises.mkdir(dst, { recursive: true })
  for (const e of await fs.promises.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    const d = path.join(dst, e.name)
    if (e.isDirectory()) await copyDir(s, d, onFile)
    else if (e.isFile()) await fs.promises.copyFile(s, d)
    onFile?.(e.name)
  }
}
