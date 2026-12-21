import { app, BrowserWindow, ipcMain, shell, dialog, nativeTheme, screen } from 'electron'
import path from 'path'
import fs from 'fs'
import os from 'os'
import type { Instance, Settings, CrashAnalysis, LoaderType, ModUpdate, ProjectType, HorizonKind, HorizonSource } from '@shared/types'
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
import { launchInstance, stopInstance, runningIds, getLog, reinstallInstance, changeLoaderVersion } from './minecraft/launch'
import { pommeInfo, isPommeVersion } from './minecraft/pomme'
import * as horizon from './minecraft/horizon'
import { askAi, aiStatus, buildPrompt } from './crash/ai'
import { analyzeLastCrash } from './crash/analyzer'
import { getRemoteInfo, initUpdater, checkForUpdates, installUpdate, getUpdateStatus } from './remote'
import { withTask, withCancellableTask, emit, cancelTask, setMainWindow } from './events'
import { applyOverlayConfig, overlayIcon, shutdownOverlay } from './overlay'
import { applyProxy, testConnection, downloadSources } from './util/net'
import { runSelfTest, runAutoTest } from './selftest'
import * as sync from './sync'
import * as features from './features'
import * as importer from './importer'
import { helperSupported } from './helper'

let win: BrowserWindow | null = null

/** Связка сборки Aurora со сборкой Horizon. */
function horizonOf(id: string): { id: string; home: string } {
  const inst = instances.getInstance(id)
  if (inst.engine !== 'horizon' || !inst.horizon) throw new Error('Это не сборка Horizon')
  return inst.horizon
}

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
  win.on('ready-to-show', () => win?.show())
  win.on('maximize', () => emit('win:maximized', true))
  win.on('unmaximize', () => emit('win:maximized', false))
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env['ELECTRON_RENDERER_URL']) win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  else win.loadFile(path.join(__dirname, '../renderer/index.html'))
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => unknown
const handlers: Record<string, Handler> = {
  // окно и система
  'app:info': () => ({ version: app.getVersion(), platform: process.platform, arch: process.arch, dataDir: getSettings().dataDir, totalMem: Math.round(os.totalmem() / 1048576) }),
  'win:minimize': () => win?.minimize(),
  'win:close': () => win?.close(),
  'shell:openPath': (p: string) => shell.openPath(p),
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
  'instances:create': async (data: Omit<Instance, 'id' | 'createdAt'>) => {
    if (data.engine === 'horizon') {
      // сначала сборка в самом Horizon (общие с его лаунчером данные), потом её описание в Aurora
      const name = data.name.trim() || 'Horizon'
      const h = await withTask(`Создание сборки Horizon «${name}»`, async (t) => {
        await horizon.ensureHorizon(t)
        t.detail('Создание сборки в Horizon')
        return horizon.createHorizonInstance(name)
      })
      data = { ...data, name, loader: 'vanilla', loaderVersion: undefined, mcVersion: horizon.horizonMcVersion(), horizon: h }
    }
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

  // Horizon: управление его лаунчером
  'horizon:info': () => horizon.horizonInfo(),
  'horizon:download': () => withCancellableTask('Лаунчер Horizon', (t) => horizon.ensureHorizon(t, true)).then(() => horizon.horizonInfo()),
  'horizon:signIn': () => withCancellableTask('Вход в Horizon (Microsoft)', (t) => horizon.horizonSignIn(t)),
  'horizon:signOut': (uuid: string) => horizon.horizonSignOut(uuid),
  'horizon:prepare': (update?: boolean) => withCancellableTask(update ? 'Обновление Horizon' : 'Подготовка Horizon', (t) => horizon.horizonPrepare(t, { update })),
  'horizon:mods': (id: string) => {
    const h = horizonOf(id)
    return horizon.horizonMods(h.id, h.home)
  },
  'horizon:search': (text: string, kind: HorizonKind, source: HorizonSource, id?: string) => horizon.horizonSearch(text, kind, source, id ? horizonOf(id).id : undefined),
  'horizon:install': (id: string, project: string, source: HorizonSource) => {
    const inst = instances.getInstance(id)
    const h = horizonOf(id)
    return withCancellableTask(`Установка в «${inst.name}»`, (t) => horizon.horizonInstall(h.id, h.home, project, source, t))
  },
  'horizon:updates': (id: string) => horizon.horizonModUpdates(horizonOf(id).id),
  'horizon:update': (id: string, project?: string) => {
    const inst = instances.getInstance(id)
    return withCancellableTask(`Обновление модов «${inst.name}»`, (t) => horizon.horizonUpdate(horizonOf(id).id, t, project))
  },
  'horizon:remove': (id: string, project: string) => horizon.horizonRemove(horizonOf(id).id, project),
  'horizon:toggle': (id: string, project: string, on: boolean) => horizon.horizonToggle(horizonOf(id).id, project, on),
  'instances:delete': (id: string) => instances.deleteInstance(id, (x) => runningIds().includes(x)),
  'instances:duplicate': (id: string) => instances.duplicateInstance(id),
  'instances:openFolder': (id: string, sub?: string) => {
    const dir = path.join(instances.gameDir(id), sub || '')
    fs.mkdirSync(dir, { recursive: true })
    return shell.openPath(dir)
  },
  'instances:reinstall': (id: string) => reinstallInstance(id),
  'instances:changeLoader': (id: string, version: string) => changeLoaderVersion(id, version),
  'instances:export': async (id: string) => {
    const inst = instances.getInstance(id)
    if (inst.engine === 'horizon') throw new Error('Сборку Horizon нельзя выгрузить в .mrpack: моды Horizon — не моды Modrinth')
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
  'catalog:installPack': (source: 'modrinth' | 'curseforge', projectId: string, versionId?: string) =>
    source === 'modrinth' ? packs.installModrinthPack(projectId, versionId) : packs.installCurseforgePack(projectId, versionId),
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

for (const [channel, fn] of Object.entries(handlers)) {
  ipcMain.handle(channel, async (_e, ...args: unknown[]) => {
    try {
      return { ok: true, data: await (fn as (...a: unknown[]) => unknown)(...args) }
    } catch (e) {
      console.error(`[ipc ${channel}]`, e)
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}

// Показываем окно лаунчера обратно, когда игра закрылась
ipcMain.on('win:show', () => {
  win?.show()
  win?.focus()
})

// окно оверлея лежит поверх игры: Chromium на Windows считает его «перекрытым» и замедляет отрисовку
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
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
    // первичный поиск Java в фоне
    java.detectJavas().catch(() => undefined)
  })
}

app.on('will-quit', () => shutdownOverlay())

// логин/пароль для своего прокси
app.on('login', (event, _wc, _details, authInfo, callback) => {
  const p = getSettings().proxy
  if (authInfo.isProxy && p?.enabled && p.user) {
    event.preventDefault()
    callback(p.user, p.pass || '')
  }
})

app.on('window-all-closed', () => {
  if (runningIds().length === 0) app.quit()
})
