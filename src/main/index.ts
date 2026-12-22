import { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, screen, session } from 'electron'
import path from 'path'
import fs from 'fs'
import os from 'os'
import type { Instance, Settings, CrashAnalysis, LoaderType, ModUpdate, ProjectType } from '@shared/types'
import { getSettings, updateSettings, publicSettings, dirs } from './settings'
import * as instances from './instances'
import * as accounts from './auth/accounts'
import * as java from './java/java'
import * as mods from './mods'
import * as skins from './skins'
import * as modrinth from './catalog/modrinth'
import * as curseforge from './catalog/curseforge'
import * as packs from './catalog/modpacks'
import { installProject, compatibility, type InstallOptions } from './catalog/projects'
import { listVersions } from './minecraft/versions'
import { listLoaderVersions } from './minecraft/loaders'
import { setGamesOverHandler, launchInstance, stopInstance, runningIds, gamesActive, isBusy, getLog, reinstallInstance, changeLoaderVersion } from './minecraft/launch'
import { pommeInfo, isPommeVersion } from './minecraft/pomme'
import { askAi, aiStatus, buildPrompt } from './crash/ai'
import { analyzeLastCrash } from './crash/analyzer'
import { getRemoteInfo, initUpdater, checkForUpdates, installUpdate, getUpdateStatus } from './remote'
import { withTask, withCancellableTask, emit, cancelTask, setMainWindow } from './events'
import { applyOverlayConfig, overlayIcon, shutdownOverlay } from './overlay'
import { applyProxy, testConnection, downloadSources } from './util/net'
import { safeJoin } from './util/store'
import { runSelfTest, runAutoTest } from './selftest'
import * as sync from './sync'
import * as features from './features'
import * as importer from './importer'
import { helperSupported } from './helper'

let win: BrowserWindow | null = null

function createWindow(): void {
  nativeTheme.themeSource = 'dark'
  // Окно фиксированного размера: без разворачивания и растягивания
  const area = screen.getPrimaryDisplay().workAreaSize
  win = new BrowserWindow({
    width: Math.min(1280, area.width - 24),
    height: Math.min(800, area.height - 24),
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    show: false,
    backgroundColor: '#070a18',
    title: 'Aurora Launcher',
    icon: path.join(__dirname, '../../build/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  setMainWindow(win)
  win.on('closed', () => (win = null))
  win.on('ready-to-show', () => win?.show())
  win.on('maximize', () => emit('win:maximized', true))
  win.on('unmaximize', () => emit('win:maximized', false))
  // свёрнутое окно анимации не рисует: фон и баннер ставятся на паузу (рендер не тормозится Chromium — см. флаги ниже)
  win.on('minimize', () => emit('win:visible', false))
  win.on('hide', () => emit('win:visible', false))
  win.on('restore', () => emit('win:visible', true))
  win.on('show', () => emit('win:visible', true))
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else win.loadFile(path.join(__dirname, '../renderer/index.html'))
}

/** Показать окно; если его закрыли, пока шла игра, — открыть заново. */
function showWindow(): void {
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => unknown
const handlers: Record<string, Handler> = {
  // окно и система
  'app:info': () => ({ version: app.getVersion(), platform: process.platform, arch: process.arch, dataDir: getSettings().dataDir, totalMem: Math.round(os.totalmem() / 1048576) }),
  'win:minimize': () => win?.minimize(),
  'win:close': () => win?.close(),
  // только папки: shell.openPath на файле запустил бы его (например .exe) — окну это не нужно
  'shell:openPath': (p: string) => {
    if (typeof p !== 'string' || !fs.statSync(p, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Открыть можно только папку')
    return shell.openPath(p)
  },
  'shell:openUrl': (url: string) => {
    if (/^https?:\/\//.test(url)) return shell.openExternal(url)
  },
  'dialog:openFile': async (filters: Electron.FileFilter[], multi = false) => {
    const r = await dialog.showOpenDialog(win!, { properties: multi ? ['openFile', 'multiSelections'] : ['openFile'], filters })
    return r.canceled ? [] : r.filePaths
  },
  'dialog:openDir': async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  },
  'dialog:saveFile': async (name: string, filters: Electron.FileFilter[]) => {
    const r = await dialog.showSaveDialog(win!, { defaultPath: name, filters })
    return r.canceled ? null : r.filePath
  },

  // настройки
  'settings:get': () => publicSettings(),
  'settings:update': (patch: Partial<Settings>) => {
    const p = { ...patch }
    if (p.anthropicKey?.startsWith('••••')) delete p.anthropicKey
    if (p.curseforgeKey?.startsWith('••••')) delete p.curseforgeKey
    if (p.llm7Key?.startsWith('••••')) delete p.llm7Key
    if (p.proxy?.pass === '••••') p.proxy = { ...p.proxy, pass: getSettings().proxy?.pass }
    delete p.githubRepo
    updateSettings(p)
    if (p.proxy) void applyProxy()
    if (p.overlay) applyOverlayConfig()
    return publicSettings()
  },

  // версии
  'versions:list': () => listVersions(),
  'loaders:list': (loader: LoaderType, mc: string) => listLoaderVersions(loader, mc),

  // сборки
  'instances:list': () => instances.listInstances(),
  'instances:get': (id: string) => instances.getInstance(id),
  'instances:create': (data: Omit<Instance, 'id' | 'createdAt'>) => {
    if (data.engine === 'rust') {
      if (!pommeInfo().supported) throw new Error('Для этой системы нет сборки Pomme')
      if (!isPommeVersion(data.mcVersion)) throw new Error(`Pomme не поддерживает Minecraft ${data.mcVersion}`)
      data = { ...data, loader: 'vanilla', loaderVersion: undefined }
    }
    const inst = instances.createInstance(data)
    updateSettings({ selectedInstance: inst.id })
    return inst
  },
  'instances:update': (id: string, patch: Partial<Instance>) => {
    // движок не меняется у готовой сборки: миры Java и Pomme несовместимы (для этого есть «Копия на Rust»)
    if (patch.engine !== undefined && patch.engine !== (instances.getInstance(id).engine || 'java')) throw new Error('Движок сборки нельзя сменить — создайте копию на другом движке')
    return instances.updateInstance(id, patch)
  },
  'instances:rustCopy': (id: string) => {
    if (!isPommeVersion(instances.getInstance(id).mcVersion)) throw new Error('Pomme не поддерживает эту версию Minecraft')
    return instances.rustCopy(id)
  },
  'pomme:info': () => pommeInfo(),
  'instances:delete': (id: string) => instances.deleteInstance(id, isBusy),
  'instances:duplicate': (id: string) => instances.duplicateInstance(id),
  'instances:openFolder': (id: string, sub?: string) => {
    // подпапка строго внутри сборки: «../../» вывело бы на любой файл диска
    let dir: string
    try {
      // «../backups» — бэкапы миров, они лежат рядом с .minecraft
      dir = safeJoin(instances.instanceDir(instances.getInstance(id).id), path.join('.minecraft', sub || ''))
    } catch {
      throw new Error('Папка вне сборки')
    }
    fs.mkdirSync(dir, { recursive: true })
    return shell.openPath(dir)
  },
  'instances:reinstall': (id: string) => reinstallInstance(id),
  'instances:changeLoader': (id: string, version: string) => changeLoaderVersion(id, version),
  'instances:export': async (id: string) => {
    const inst = instances.getInstance(id)
    const r = await dialog.showSaveDialog(win!, { defaultPath: `${inst.name}.mrpack`, filters: [{ name: 'Modrinth pack', extensions: ['mrpack'] }] })
    if (!r.canceled && r.filePath) await packs.exportInstance(id, r.filePath)
    return !r.canceled
  },

  // запуск игры
  'game:launch': async (id: string, accountId?: string, server?: string) => {
    updateSettings({ selectedInstance: id })
    await launchInstance(id, accountId || getSettings().selectedAccount, server)
    const after = getSettings().afterLaunch
    if (after === 'hide') win?.hide()
    else if (after === 'close') setTimeout(() => app.quit(), 3000)
  },
  'game:stop': (id: string) => stopInstance(id),
  'game:running': () => runningIds(),
  'game:log': (id: string) => getLog(id),
  'crash:ai': (instanceId: string, analysis: CrashAnalysis, javaInfo: string, consent?: boolean) => askAi(instances.getInstance(instanceId), analysis, javaInfo, !!consent),
  'crash:aiPreview': async (instanceId: string, analysis: CrashAnalysis, javaInfo: string) => buildPrompt(instances.getInstance(instanceId), analysis, javaInfo, getSettings().aiProvider || 'llm7'),
  'crash:aiStatus': () => aiStatus(),
  'crash:analyzeLast': (instanceId: string) => analyzeLastCrash(instances.getInstance(instanceId)),

  // моды
  'mods:list': (id: string) => mods.listMods(id),
  'mods:toggle': (id: string, file: string, enabled: boolean) => mods.toggleMod(id, file, enabled),
  'mods:delete': (id: string, file: string) => mods.deleteMod(id, file),
  'mods:addFiles': (id: string, files: string[]) => {
    const dir = mods.modsDir(id)
    return Promise.all(files.filter((f) => /\.jar$/i.test(f)).map((f) => fs.promises.copyFile(f, path.join(dir, path.basename(f)))))
  },

  // каталог
  'catalog:search': (source: 'modrinth' | 'curseforge', opts: Parameters<typeof modrinth.searchModrinth>[0]) =>
    source === 'modrinth' ? modrinth.searchModrinth(opts) : curseforge.searchCurseforge(opts),
  'catalog:versions': async (source: 'modrinth' | 'curseforge', projectId: string, mc?: string, loader?: string) =>
    source === 'modrinth'
      ? (await modrinth.modrinthVersions(projectId, mc, loader)).map(modrinth.toCatalogVersion)
      : curseforge.curseforgeFiles(projectId, mc, loader),
  'catalog:installPack': (source: 'modrinth' | 'curseforge', projectId: string, versionId?: string, mc?: string) =>
    source === 'modrinth' ? packs.installModrinthPack(projectId, versionId, mc) : packs.installCurseforgePack(projectId, versionId, mc),
  'catalog:installProject': (source: 'modrinth' | 'curseforge', instanceId: string, projectId: string, type: ProjectType, opts?: InstallOptions) =>
    installProject(source, instanceId, projectId, type, opts),
  'catalog:compat': (source: 'modrinth' | 'curseforge', projectId: string, type: ProjectType) => compatibility(source, projectId, type),
  'catalog:importFile': (file: string) => packs.importPackFile(file),
  'import:inspect': (file: string) => importer.inspectImport(file),
  'import:run': (file: string, opts?: importer.ImportOptions) => importer.importInstance(file, opts),
  'catalog:installUrl': (url: string, name?: string) => packs.installPackFromUrl(url, name),

  // аккаунты
  'accounts:list': () => accounts.listAccounts(),
  'accounts:addOffline': (name: string) => accounts.addOffline(name),
  'accounts:loginMicrosoft': () => accounts.loginMicrosoft(win || undefined),
  'accounts:loginYggdrasil': (server: string, user: string, pass: string, name?: string) => accounts.loginYggdrasil(server, user, pass, name),
  'accounts:remove': (id: string) => accounts.removeAccount(id),
  'accounts:select': (id: string) => updateSettings({ selectedAccount: id }),

  // java
  'java:list': () => java.cachedJavas(),
  'java:detect': () => java.detectJavas(),
  'java:add': (p: string) => java.addManualJava(p),
  'java:remove': (p: string) => java.removeJava(p),
  'java:releases': () => java.availableJavaReleases(),
  'java:install': (major: number, image: 'jre' | 'jdk') => withCancellableTask(`Установка Java ${major}`, (t) => java.installJava(major, t, image)),
  'java:required': (mc: string) => java.requiredJavaMajor(mc),
  'java:hint': (major: number) => java.javaHint(major),

  // скины
  'skins:fetch': (url: string) => skins.fetchImage(url),
  'skins:byName': (name: string, source: 'mojang' | 'ely') => skins.skinByName(name, source),
  'skins:list': () => skins.listSavedSkins(),
  'skins:save': (name: string, data: string, slim: boolean) => skins.saveSkin(name, data, slim),
  'skins:delete': (file: string) => skins.deleteSkin(file),
  'skins:uploadMs': (accountId: string, data: string, slim: boolean) => skins.uploadSkinMicrosoft(accountId, data, slim),
  'skins:setOffline': (accountId: string, data: string, slim: boolean) => skins.setOfflineSkinFromData(accountId, data, slim),
  'skins:openFolder': () => shell.openPath(dirs.skins()),

  // облачная синхронизация сборок
  'sync:status': () => sync.syncStatus(),
  'sync:githubStart': () => sync.startGithubLogin(),
  'sync:githubCancel': () => sync.cancelGithubLogin(),
  'sync:githubToken': (token: string) => sync.loginGithubToken(token),
  'sync:folder': async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Папка в облаке (Яндекс Диск, OneDrive, Google Drive…)', properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? sync.syncStatus() : sync.useFolder(r.filePaths[0])
  },
  'sync:disconnect': () => sync.disconnect(),
  'sync:list': () => sync.listRemote(),
  'sync:push': (ids?: string[]) => sync.pushInstances(ids),
  'sync:pull': (id: string) => sync.pullInstance(id),
  'sync:remove': (id: string) => sync.removeRemote(id),

  // дополнительные возможности
  'helper:supported': (id: string) => helperSupported(instances.getInstance(id)),
  'servers:ping': (address: string) => features.pingServer(address),
  'features:boostFps': (id: string) => features.boostFps(id),
  'features:modUpdates': (id: string) => features.checkModUpdates(id),
  'features:applyUpdates': (id: string, updates: ModUpdate[]) => features.applyModUpdates(id, updates),
  'features:worlds': (id: string) => features.listWorlds(id),
  'features:backupWorld': (id: string, folder: string) => features.backupWorld(id, folder),
  'features:screenshots': (id: string) => features.listScreenshots(id),
  'features:screenshot': (id: string, file: string) => features.readScreenshot(id, file),
  'shell:showItem': (p: string) => shell.showItemInFolder(p),
  'task:cancel': (id: string) => cancelTask(id),
  'overlay:icon': (id: string) => overlayIcon(id),
  'net:test': () => testConnection(),
  'net:sources': () => downloadSources(),
  'shaders:status': (id: string) => features.shaderStatus(id),
  'shaders:ensure': (id: string) => features.ensureShaderSupport(id),

  // онлайн и обновления
  'remote:info': () => getRemoteInfo(),
  'update:status': () => getUpdateStatus(),
  'update:check': () => checkForUpdates(),
  'update:install': () => installUpdate()
}

/** Медленные синхронные обработчики держат весь главный процесс — окно в это время «замирает». Пишем их в журнал. */
const SLOW_SYNC_MS = 60
for (const [channel, fn] of Object.entries(handlers)) {
  ipcMain.handle(channel, async (_e, ...args: unknown[]) => {
    const t0 = performance.now()
    try {
      const result = (fn as (...a: unknown[]) => unknown)(...args)
      const sync = performance.now() - t0
      if (sync > SLOW_SYNC_MS) console.warn(`[ipc ${channel}] синхронная часть заняла ${Math.round(sync)} мс`)
      return { ok: true, data: await result }
    } catch (e) {
      console.error(`[ipc ${channel}]`, e)
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}

// Показываем окно лаунчера обратно, когда игра закрылась
ipcMain.on('win:show', () => showWindow())

// окно оверлея лежит поверх игры: Chromium на Windows считает его «перекрытым» и замедляет отрисовку
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (app.isReady()) showWindow()
  })
  app.whenReady().then(() => {
    app.setAppUserModelId('com.kirilltan.aurora')
    dirs.root()
    void applyProxy()
    createWindow()
    win?.webContents.once('did-finish-load', () => instances.cleanupTrash())
    const selftest = process.env['AURORA_SELFTEST']
    if (selftest && win) {
      const w = win
      w.webContents.once('did-finish-load', () => void runSelfTest(w, selftest))
    }
    const autotest = process.env['AURORA_AUTOTEST']
    if (autotest && win) win.webContents.once('did-finish-load', () => void runAutoTest(autotest, process.env['AURORA_AUTOTEST_OUT'] || path.join(app.getPath('temp'), 'aurora-autotest.json')))
    initUpdater()
    // сторож главного процесса: если он был занят дольше 200 мс подряд, окно в это время не отвечало
    let tick = performance.now()
    setInterval(() => {
      const now = performance.now()
      const lag = now - tick - 500
      if (lag > 200) console.warn(`[lag] главный процесс был занят ${Math.round(lag)} мс`)
      tick = now
    }, 500).unref()
    // первичный поиск Java в фоне
    java.detectJavas().catch(() => undefined)
  })
}

/**
 * Защита окон лаунчера: у окна и оверлея есть мост window.aurora, поэтому в них не должна открыться
 * чужая страница — ни переходом по ссылке, ни перетаскиванием файла в окно, ни через <webview>.
 * Окно входа Microsoft (своя сессия, без моста) ходит по страницам Microsoft как обычно.
 */
function isAppUrl(url: string): boolean {
  const dev = process.env['ELECTRON_RENDERER_URL']
  if (dev && url.startsWith(dev)) return true
  if (!url.startsWith('file://')) return false
  try {
    const file = path.resolve(decodeURIComponent(new URL(url).pathname).replace(/^\/([A-Za-z]:)/, '$1'))
    return file.startsWith(path.resolve(__dirname, '../renderer') + path.sep)
  } catch {
    return false
  }
}

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault())
  if (contents.session !== session.defaultSession) return
  contents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return
    e.preventDefault()
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
  })
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
})

app.whenReady().then(() => {
  // окну лаунчера из разрешений нужна только запись в буфер обмена (кнопки «Копировать»)
  const allowed = new Set(['clipboard-sanitized-write'])
  session.defaultSession.setPermissionRequestHandler((_wc, permission, done) => done(allowed.has(permission)))
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission))
})

app.on('will-quit', () => shutdownOverlay())

app.on('window-all-closed', () => {
  if (!gamesActive()) app.quit()
})

// окно закрыли, пока шла игра: лаунчер ждёт её конца (время игры, разбор краша, облако) и затем выходит сам
setGamesOverHandler((crash) => {
  if (win) return
  if (!crash) return app.quit()
  // игра упала — открываем лаунчер с разбором
  createWindow()
  win!.webContents.once('did-finish-load', () => setTimeout(() => emit('game:exit', crash), 800))
})

app.on('activate', () => showWindow())
