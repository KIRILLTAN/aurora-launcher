import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'
import { app } from 'electron'
import type { CrashAnalysis, GameLog, Instance, JavaInstall } from '@shared/types'
import { dirs, getSettings } from '../settings'
import { emit, TaskHandle } from '../events'
import { gameDir, getInstance, saveInstance } from '../instances'
import { getLaunchAuth, listAccounts } from '../auth/accounts'
import { exists, ensureDir } from '../util/store'
import { analyzeCrash } from '../crash/analyzer'
import { cachedJavas, detectJavas, installJava, launchBinary, pickJava, probeJava, requiredJavaMajor } from '../java/java'
import { installVersion, collectLibraries, clientJarPath, nativesDir, ensureAuthlibInjector } from './install'
import { installLoader, listLoaderVersions } from './loaders'
import { optimizedJvmArgs, autoMemory } from './jvm'
import { removeLegacyHelper } from '../helper'
import { asciiPath, prepareOverlay } from '../overlay'
import { mainWindow } from '../events'
import { autoPush } from '../sync'
import { resolveVersion, rulesAllow, type Argument, type ResolvedVersion } from './versions'
import { checkPomme, ensurePomme, isPommeVersion, pommeInfo } from './pomme'

interface Running {
  proc: ChildProcess
  /** игру закрыли кнопкой в лаунчере — это не краш */
  stoppedByUser?: boolean
  startedAt: number
  log: string[]
  /** чем запущена игра — для окна краша */
  runtime: string
}

const running = new Map<string, Running>()

/** Сборки, которые прямо сейчас готовятся к запуску, переустанавливаются или меняют загрузчик. */
const busy = new Map<string, string>()

export function runningIds(): string[] {
  return [...running.keys()]
}

/** Сборка запущена или занята — её файлы трогать нельзя. */
export function isBusy(id: string): boolean {
  return running.has(id) || busy.has(id)
}

/** Одна операция над файлами сборки за раз: двойной клик по «Играть» не должен запустить две установки. */
export async function exclusive<T>(id: string, what: string, fn: () => Promise<T>): Promise<T> {
  if (running.has(id)) throw new Error(what === 'запуск' ? 'Эта сборка уже запущена' : 'Сборка запущена — сначала закройте игру')
  const cur = busy.get(id)
  if (cur) throw new Error(cur === what && what === 'запуск' ? 'Сборка уже запускается' : `Сборка занята: идёт ${cur}`)
  busy.set(id, what)
  try {
    return await fn()
  } finally {
    busy.delete(id)
  }
}

export interface GameExit {
  instanceId: string
  code: number | null
  analysis: CrashAnalysis | null
  java: string
}
let finishing = 0
/** Игра идёт или только что закрылась и лаунчер ещё сохраняет время игры и сборку в облако. */
export function gamesActive(): boolean {
  return running.size > 0 || finishing > 0
}

let onGamesOver: (crash: GameExit | null) => void = () => undefined
/** Вызывается, когда закрылась последняя игра и всё после неё сохранено. */
export function setGamesOverHandler(fn: (crash: GameExit | null) => void): void {
  onGamesOver = fn
}

export function stopInstance(id: string): void {
  const r = running.get(id)
  if (!r) return
  r.stoppedByUser = true
  r.proc.kill()
}

export function getLog(id: string): string[] {
  return running.get(id)?.log || lastLogs.get(id) || []
}

const lastLogs = new Map<string, string[]>()

/** Подбирает Java для версии: из настроек сборки, установленных или скачивает автоматически. */
export async function resolveJava(inst: Instance, required: number, task?: TaskHandle): Promise<JavaInstall> {
  if (inst.javaPath) {
    const info = await probeJava(inst.javaPath)
    if (!info) throw new Error(`Указанная Java не запускается: ${inst.javaPath}`)
    return { ...info, source: 'manual' }
  }
  let java = pickJava(required)
  if (!java) {
    await detectJavas()
    java = pickJava(required, cachedJavas())
  }
  if (!java) {
    if (!getSettings().autoJava) throw new Error(`Нужна Java ${required}. Установите её во вкладке «Java».`)
    task?.detail(`Скачивание Java ${required}`)
    java = await installJava(required, task)
  }
  return java
}

/** Устанавливает версию и загрузчик сборки, если ещё не установлены. */
export async function ensureInstalled(inst: Instance, task: TaskHandle, force = false): Promise<ResolvedVersion> {
  let versionId = inst.versionId
  if (force || !versionId || !exists(path.join(dirs.versions(), versionId, `${versionId}.json`))) {
    task.detail('Установка версии')
    versionId = await installLoader(
      inst.loader,
      inst.mcVersion,
      inst.loaderVersion,
      async () => (await resolveJava(inst, requiredJavaMajor(inst.mcVersion), task)).path,
      task
    )
    inst.versionId = versionId
    // установка идёт минутами: сохраняем только версию, не затирая то, что игрок успел поменять
    saveInstance({ ...getInstance(inst.id), loaderVersion: inst.loaderVersion, versionId })
  }
  if (force) {
    // чистая установка: маппинги помощника тоже строим заново
    const cache = path.join(dirs.cache(), 'overlay')
    if (exists(cache)) for (const f of await fs.promises.readdir(cache)) if (f.startsWith(versionId + '-') && f.endsWith('.tsv')) await fs.promises.rm(path.join(cache, f), { force: true })
  }
  return installVersion(versionId, task, gameDir(inst.id), force)
}

function substitute(s: string, vars: Record<string, string>): string {
  return s.replace(/\$\{([^}]+)\}/g, (m, k: string) => (k in vars ? vars[k] : m))
}

function expandArgs(args: Argument[] | undefined, vars: Record<string, string>, features: Record<string, boolean>): string[] {
  const out: string[] = []
  for (const a of args || []) {
    if (typeof a === 'string') out.push(substitute(a, vars))
    else if (rulesAllow(a.rules, features)) {
      for (const v of Array.isArray(a.value) ? a.value : [a.value]) out.push(substitute(v, vars))
    }
  }
  return out
}

function splitArgs(s: string | undefined): string[] {
  if (!s) return []
  return (s.match(/(?:[^\s"]+|"[^"]*")+/g) || []).map((x) => x.replace(/"/g, ''))
}

/** log4j XML-события в обычные строки */
function createLogParser(onLine: (line: string, level?: 'info' | 'warn' | 'error') => void): (chunk: string) => void {
  let buf = ''
  return (chunk) => {
    buf += chunk
    for (;;) {
      const xmlStart = buf.indexOf('<log4j:Event')
      const nl = buf.indexOf('\n')
      if (xmlStart === 0) {
        const end = buf.indexOf('</log4j:Event>')
        if (end < 0) return
        const ev = buf.slice(0, end + 14)
        buf = buf.slice(end + 14).replace(/^\r?\n/, '')
        const level = /level="(\w+)"/.exec(ev)?.[1] || 'INFO'
        const thread = /thread="([^"]*)"/.exec(ev)?.[1] || ''
        const ts = parseInt(/timestamp="(\d+)"/.exec(ev)?.[1] || '0')
        const msg = /<log4j:Message><!\[CDATA\[([\s\S]*?)\]\]><\/log4j:Message>/.exec(ev)?.[1] || ''
        const thr = /<log4j:Throwable><!\[CDATA\[([\s\S]*?)\]\]><\/log4j:Throwable>/.exec(ev)?.[1]
        const time = ts ? new Date(ts).toTimeString().slice(0, 8) : ''
        const lv = level === 'ERROR' || level === 'FATAL' ? 'error' : level === 'WARN' ? 'warn' : 'info'
        onLine(`[${time}] [${thread}/${level}]: ${msg}`, lv)
        if (thr) for (const l of thr.split(/\r?\n/)) if (l) onLine(l, 'error')
        continue
      }
      if (nl < 0) return
      if (xmlStart > 0 && xmlStart < nl) {
        const pre = buf.slice(0, xmlStart)
        buf = buf.slice(xmlStart)
        if (pre.trim()) onLine(pre.trimEnd())
        continue
      }
      const line = buf.slice(0, nl).replace(/\r$/, '')
      buf = buf.slice(nl + 1)
      const lv = /\/(ERROR|FATAL)\]|Exception|^\s+at /.test(line) ? 'error' : /\/WARN\]/.test(line) ? 'warn' : 'info'
      onLine(line, lv)
    }
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g
const TRACING_RE = /^\d{4}-\d\d-\d\dT[\d:.]+Z\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s/

export function launchInstance(id: string, accountId: string | undefined, quickPlayServer?: string): Promise<void> {
  return exclusive(id, 'запуск', () => launch(id, accountId, quickPlayServer))
}

async function launch(id: string, accountId: string | undefined, quickPlayServer?: string): Promise<void> {
  const inst = getInstance(id)
  const s = getSettings()
  const rust = (inst.engine || 'java') === 'rust'
  if (!accountId && !rust) throw new Error('Выберите аккаунт для игры')
  const task = new TaskHandle(`Запуск «${inst.name}»`, true)
  try {
    if (rust) return await launchRust(inst, accountId, task, quickPlayServer)
    task.detail('Проверка аккаунта')
    const auth = await getLaunchAuth(accountId!)

    const v = await ensureInstalled(inst, task, !!inst.cleanInstall)
    if (inst.cleanInstall) {
      saveInstance({ ...getInstance(id), cleanInstall: undefined })
    }
    const required = requiredJavaMajor(inst.mcVersion, v.javaVersion?.majorVersion)
    task.detail('Подбор Java')
    const java = await resolveJava(inst, required, task)
    // только для самопроверки на Windows без видеокарты: программный OpenGL (Mesa) рядом с java.exe
    const glDir = process.env['AURORA_SELFTEST_GL']
    if (glDir && process.platform === 'win32') {
      for (const f of fs.readdirSync(glDir)) {
        const dst = path.join(path.dirname(java.path), f)
        if (f.endsWith('.dll') && !exists(dst)) fs.copyFileSync(path.join(glDir, f), dst)
      }
    }

    const gdir = gameDir(id)
    removeLegacyHelper(inst)
    const libs = collectLibraries(v)
    const jar = clientJarPath(v.id)
    const classpath = [...libs.classpath.filter((p) => exists(p)), exists(jar) ? jar : clientJarPath(v.rootId)]
    const natives = ensureDir(nativesDir(v.id))
    const assetsRoot = dirs.assets()
    const assetId = v.assetIndex?.id || v.assets || 'legacy'
    const virtual = path.join(assetsRoot, 'virtual', assetId)

    const vars: Record<string, string> = {
      auth_player_name: auth.name,
      version_name: v.id,
      game_directory: gdir,
      assets_root: assetsRoot,
      game_assets: exists(virtual) ? virtual : assetsRoot,
      assets_index_name: assetId,
      auth_uuid: auth.uuid,
      auth_access_token: auth.accessToken,
      auth_session: auth.accessToken === '0' ? '-' : `token:${auth.accessToken}:${auth.uuid}`,
      auth_xuid: auth.xuid,
      clientid: '0',
      user_type: auth.userType,
      user_properties: '{}',
      version_type: 'Aurora',
      natives_directory: natives,
      launcher_name: 'Aurora Launcher',
      launcher_version: app.getVersion(),
      classpath: classpath.join(path.delimiter),
      classpath_separator: path.delimiter,
      library_directory: dirs.libraries(),
      resolution_width: String(inst.width || s.width),
      resolution_height: String(inst.height || s.height),
      quickPlayMultiplayer: quickPlayServer || '',
      quickPlayPath: path.join(gdir, 'quickPlay.json')
    }
    const features: Record<string, boolean> = { has_custom_resolution: true, has_quick_plays_support: false, is_quick_play_multiplayer: !!quickPlayServer }

    const maxMem = inst.memoryMax || (s.memoryAuto ? autoMemory(inst, gdir) : s.memoryMax)
    const minMem = Math.min(inst.memoryMin || s.memoryMin, maxMem)
    const jvm: string[] = [`-Xms${minMem}M`, `-Xmx${maxMem}M`]
    jvm.push(...optimizedJvmArgs(s.jvmPreset, java.major, maxMem))
    jvm.push(...splitArgs(inst.jvmArgs ?? s.jvmArgs))
    jvm.push('-Dlog4j2.formatMsgNoLookups=true')
    task.detail('Подготовка помощника')
    const overlay = await prepareOverlay(inst, v).catch((e: Error) => ({ arg: null, reason: e.message }))
    if (overlay.arg) jvm.push(overlay.arg)
    const notes = overlay.reason ? [`[Aurora] Помощник F6 не запущен: ${overlay.reason}`] : []
    if (auth.injector) {
      task.detail('Подготовка authlib-injector')
      const injector = await ensureAuthlibInjector().catch((e: Error) => {
        // оффлайн-аккаунту он нужен только для своего скина — играть можно и без него
        if (task.cancelled || auth.account.type !== 'offline') throw e
        notes.push(`[Aurora] Свой скин в этот раз не покажется: не скачался authlib-injector (${e.message})`)
        return null
      })
      if (injector) jvm.push(`-javaagent:${asciiPath(injector)}=${auth.injector}`, '-Dauthlibinjector.side=client')
    }
    if (v.logging?.client?.argument) {
      const logCfg = path.join(assetsRoot, 'log_configs', v.logging.client.file.id)
      if (exists(logCfg)) jvm.push(v.logging.client.argument.replace('${path}', logCfg))
    }
    if (v.arguments?.jvm) {
      jvm.push(...expandArgs(v.arguments.jvm, vars, features))
    } else {
      if (process.platform === 'darwin') jvm.push('-XstartOnFirstThread')
      if (process.platform === 'win32') jvm.push('-XX:HeapDumpPath=MojangTricksIntelDriversForPerformance_javaw.exe_minecraft.exe.heapdump')
      jvm.push(`-Djava.library.path=${natives}`, '-cp', vars.classpath)
    }
    // некоторые загрузчики не передают classpath — добавляем сами
    if (!jvm.includes('-cp') && !jvm.includes('-classpath')) jvm.push('-cp', vars.classpath)

    let game: string[] = v.arguments?.game
      ? expandArgs(v.arguments.game, vars, features)
      : splitArgs(v.minecraftArguments).map((a) => substitute(a, vars))
    if (!v.arguments?.game) game.push('--width', vars.resolution_width, '--height', vars.resolution_height)
    if (quickPlayServer && !v.arguments?.game?.some((a) => typeof a !== 'string' && JSON.stringify(a).includes('quickPlayMultiplayer'))) {
      const [host, port] = quickPlayServer.split(':')
      game.push('--server', host, '--port', port || '25565')
    }
    if (inst.fullscreen) game.push('--fullscreen')
    // прокси/VPN из настроек — для входа, скинов и Realms внутри игры
    const px = s.proxy
    if (px?.enabled && px.game && px.type === 'socks5' && px.host && px.port) {
      game.push('--proxyHost', px.host, '--proxyPort', String(px.port))
      if (px.user) game.push('--proxyUser', px.user, '--proxyPass', px.pass || '')
    }
    game.push(...splitArgs(inst.gameArgs))
    game = game.filter((g, i, arr) => !(g === '--quickPlayPath' || arr[i - 1] === '--quickPlayPath'))

    const bin = launchBinary(java.path)
    const args = [...jvm, v.mainClass, ...game]
    task.update(1, 'Игра запускается')

    const logFile = path.join(ensureDir(path.join(gdir, 'logs')), 'aurora-launcher.log')
    const out = fs.createWriteStream(logFile)
    const secrets = [auth.accessToken, px?.pass].filter((x): x is string => !!x && x.length > 2)
    const mask = (s: string): string => secrets.reduce((acc, x) => acc.split(x).join('••••••'), s)
    out.write(
      `Aurora Launcher ${app.getVersion()} | ${inst.name} | ${v.id}\nJava: ${java.path} (${java.version})\nПамять: ${maxMem} МБ\n` +
        (overlay.reason ? `Помощник: ${overlay.reason}\n` : '') +
        `${bin} ${mask(args.join(' '))}\n\n`
    )

    const env: NodeJS.ProcessEnv = { ...process.env, JAVA_TOOL_OPTIONS: undefined }
    // Linux без UTF-8 в языке системы: Java не открыла бы папки с русскими буквами
    if (process.platform === 'linux' && !/utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '')) env.LC_ALL = 'C.UTF-8'
    const proc = spawn(bin, args, { cwd: gdir, windowsHide: false, env })
    watchGame(inst, proc, out, mask, `Java ${java.version} (${java.path})`, notes)
    task.done('Игра запущена')
  } catch (e) {
    task.fail(e)
    throw e
  }
}

/** Общая часть для Java и Rust: приоритет, лог в окно и файл, учёт времени, разбор краша. */
function watchGame(inst: Instance, proc: ChildProcess, out: fs.WriteStream, mask: ((s: string) => string) | undefined, runtime: string, notes: string[]): void {
  const id = inst.id
  const s = getSettings()
  if (s.highPriority && proc.pid) {
    try {
      os.setPriority(proc.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL)
    } catch {
      /* нет прав — играем с обычным приоритетом */
    }
  }
  const r: Running = { proc, startedAt: Date.now(), log: [], runtime }
  running.set(id, r)
  // журнал — не повод ронять лаунчер (диск заполнен, папка только для чтения)
  out.on('error', (e) => console.warn('[game log]', e.message))
  emit('game:state', { instanceId: id, running: true })

  // строки уходят в окно пачками раз в 150 мс: моды при загрузке пишут десятки тысяч строк
  let outbox: GameLog[] = []
  let flushTimer: NodeJS.Timeout | null = null
  const flush = (): void => {
    flushTimer = null
    if (!outbox.length) return
    emit('game:log', outbox)
    outbox = []
  }
  const push = (raw: string, level?: 'info' | 'warn' | 'error'): void => {
    // Pomme (и некоторые моды) красят вывод ANSI-кодами — в консоли лаунчера они превращаются в мусор
    const line = raw.includes('\x1b') ? raw.replace(ANSI_RE, '') : raw
    // у Pomme весь журнал идёт через tracing: «2026-…Z  WARN цель: текст» — уровень берём оттуда
    const tl = TRACING_RE.exec(line)?.[1]
    if (tl) level = tl === 'ERROR' ? 'error' : tl === 'WARN' ? 'warn' : 'info'
    const clean = mask ? mask(line) : line
    r.log.push(clean)
    if (r.log.length > 6000) r.log.splice(0, r.log.length - 5000)
    out.write(clean + '\n')
    outbox.push({ instanceId: id, line: clean, level })
    if (outbox.length > 2000) outbox.splice(0, outbox.length - 2000)
    if (!flushTimer) flushTimer = setTimeout(flush, 150)
  }
  const parseLines = createLogParser(push)
  let outTail = false
  const parse = (d: string): void => {
    outTail = !d.endsWith('\n')
    parseLines(d)
  }
  // строка может прийти двумя кусками — собираем целиком
  let errTail = ''
  const parseErr = (d: string): void => {
    const lines = (errTail + d).split(/\r?\n/)
    errTail = lines.pop() || ''
    for (const l of lines) if (l) push(l, 'error')
  }
  for (const n of notes) push(n, 'warn')
  proc.stdout?.setEncoding('utf8')
  proc.stderr?.setEncoding('utf8')
  proc.stdout?.on('data', parse)
  proc.stderr?.on('data', parseErr)
  proc.on('error', (e) => push(`[Aurora] Не удалось запустить игру: ${e.message}`, 'error'))

  proc.on('close', async (code, signal) => {
    // последняя строка без перевода строки (часто это и есть причина краша)
    if (outTail) parse('\n')
    parseErr('\n')
    if (flushTimer) clearTimeout(flushTimer)
    flush()
    out.end()
    running.delete(id)
    finishing++
    lastLogs.set(id, r.log)
    let cur = inst
    try {
      cur = getInstance(id)
      cur.lastPlayed = Date.now()
      cur.playTime = (cur.playTime || 0) + Math.round((Date.now() - r.startedAt) / 1000)
      saveInstance(cur)
    } catch (e) {
      console.warn('[game]', e)
    }
    // код null — процесс убит сигналом: свои остановки (TERM, INT, KILL) не краш, а падение JVM или драйвера — краш
    const killed = code === null ? !!signal && !['SIGTERM', 'SIGINT', 'SIGKILL', 'SIGHUP'].includes(signal) : code !== 0 && code !== 130 && code !== 143
    const crashed = !r.stoppedByUser && killed
    const analysis = crashed ? await analyzeCrash(cur, code ?? -1, r.log, r.startedAt).catch(() => null) : null
    if (running.size === 0 || crashed) {
      const main = mainWindow()
      if (main) {
        main.show()
        if (crashed) main.focus()
      }
    }
    const exit: GameExit = { instanceId: id, code, analysis, java: r.runtime }
    emit('game:exit', exit)
    await autoPush(id)
    finishing--
    if (!gamesActive() && busy.size === 0) onGamesOver(crashed ? exit : null)
  })
}

/**
 * Запуск на Rust-движке Pomme: отдельная программа, своя папка сборки (миры, настройки, ресурспаки,
 * шейдеры), общие с лаунчером ассеты Minecraft. Java, загрузчики, моды и помощник F6 здесь не участвуют.
 *
 * Аккаунт: релизные сборки Pomme намеренно не принимают ник/UUID/токен от лаунчера (флаги --username,
 * --uuid, --access-token игнорируются) и играют только под аккаунтом Microsoft с купленной Java Edition,
 * в который входят в своём окне. Поэтому токен Microsoft из лаунчера Pomme не передаётся вовсе.
 */
async function launchRust(inst: Instance, accountId: string | undefined, task: TaskHandle, quickPlayServer?: string): Promise<void> {
  if (!isPommeVersion(inst.mcVersion)) throw new Error(`Pomme не поддерживает Minecraft ${inst.mcVersion}. Поддерживаются: ${pommeInfo().versions.join(', ')}`)
  const account = accountId ? listAccounts().find((a) => a.id === accountId) : undefined
  const bin = await ensurePomme(task)
  task.detail('Проверка Pomme')
  await checkPomme(bin)
  if (!isPommeVersion(inst.mcVersion)) throw new Error(`Эта сборка Pomme не поддерживает Minecraft ${inst.mcVersion}. Поддерживаются: ${pommeInfo().versions.join(', ')}`)
  const s = getSettings()
  const gdir = gameDir(inst.id)
  const args = [
    '--version', inst.mcVersion,
    '--game-dir', gdir,
    // ассеты Minecraft общие с Java-сборками, свои файлы Pomme — отдельно
    '--assets-dir', dirs.assets(),
    '--versions-dir', ensureDir(path.join(dirs.root(), 'engines', 'pomme', 'versions')),
    '--width', String(inst.width || s.width),
    '--height', String(inst.height || s.height),
    // за обновлениями Pomme следит лаунчер
    '--launch-token', 'aurora-launcher'
  ]
  if (quickPlayServer) args.push('--quick-access-multiplayer', quickPlayServer)
  task.update(1, 'Игра запускается')
  const logFile = path.join(ensureDir(path.join(gdir, 'logs')), 'aurora-launcher.log')
  const out = fs.createWriteStream(logFile)
  const info = pommeInfo()
  out.write(`Aurora Launcher ${app.getVersion()} | ${inst.name} | Pomme ${info.version} | Minecraft ${inst.mcVersion}\n${bin} ${args.join(' ')}\n\n`)
  const proc = spawn(bin, args, { cwd: gdir, windowsHide: false })
  const notes = ['[Aurora] Pomme играет только под аккаунтом Microsoft с купленной Minecraft: Java Edition — вход в его собственном окне при первом запуске. Аккаунт, выбранный в лаунчере, в Pomme не передаётся.']
  if (account && account.type !== 'microsoft') notes.push(`[Aurora] Выбран аккаунт «${account.name}» (${account.type === 'offline' ? 'оффлайн' : 'Ely.by / свой сервер'}) — в Pomme он не работает.`)
  if (inst.jvmArgs || inst.gameArgs) notes.push('[Aurora] Аргументы JVM и игры для Pomme не применяются')
  watchGame(inst, proc, out, undefined, `Rust-движок Pomme ${info.version}`, notes)
  task.done('Игра запущена')
}

export function reinstallInstance(id: string): Promise<void> {
  return exclusive(id, 'переустановка', () => reinstall(id))
}

async function reinstall(id: string): Promise<void> {
  const inst = getInstance(id)
  const task = new TaskHandle(`Переустановка «${inst.name}»`, true)
  try {
    if ((inst.engine || 'java') === 'rust') {
      // для Rust-сборки — заново проверить и скачать Pomme
      await ensurePomme(task, true)
      task.done()
      return
    }
    if (inst.versionId) fs.rmSync(path.join(dirs.versions(), inst.versionId, 'natives'), { recursive: true, force: true })
    await ensureInstalled(inst, task, true)
    task.done()
  } catch (e) {
    task.fail(e)
    throw e
  }
}

/**
 * Смена версии загрузчика в готовой сборке. Моды, миры и настройки не трогаются;
 * если новая версия не установилась — сборка возвращается к прежней.
 */
export function changeLoaderVersion(id: string, loaderVersion: string): Promise<Instance> {
  return exclusive(id, 'смена загрузчика', () => changeLoader(id, loaderVersion))
}

async function changeLoader(id: string, loaderVersion: string): Promise<Instance> {
  const inst = getInstance(id)
  if (inst.loader === 'vanilla') throw new Error('У ванильной сборки нет загрузчика')
  if (inst.loaderVersion === loaderVersion) return inst
  const available = await listLoaderVersions(inst.loader, inst.mcVersion)
  if (!available.some((v) => v.version === loaderVersion)) throw new Error(`Версия ${loaderVersion} не подходит для Minecraft ${inst.mcVersion}`)
  const prev = { loaderVersion: inst.loaderVersion, versionId: inst.versionId }
  const task = new TaskHandle(`Смена загрузчика «${inst.name}» на ${loaderVersion}`, true)
  try {
    const next: Instance = { ...inst, loaderVersion, versionId: undefined }
    await ensureInstalled(next, task)
    task.done()
    return getInstance(id)
  } catch (e) {
    // откат: прежняя версия остаётся рабочей (её файлы не удалялись)
    saveInstance({ ...getInstance(id), ...prev })
    task.fail(e)
    throw e
  }
}

export { resolveVersion }
