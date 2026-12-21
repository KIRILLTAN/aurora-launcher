export type LoaderType = 'vanilla' | 'fabric' | 'quilt' | 'forge' | 'neoforge'

export interface Instance {
  id: string
  name: string
  mcVersion: string
  loader: LoaderType
  loaderVersion?: string
  /** игровой движок: java (по умолчанию), rust (клиент Pomme, только 1.20+) или horizon (Horizon на Rust, со своими модами) */
  engine?: GameEngine
  /** сборка Horizon, которой управляет эта сборка Aurora: id и игровая папка в данных Horizon */
  horizon?: { id: string; home: string }
  /** id установленной версии (например fabric-loader-0.16.5-1.21.1) */
  versionId?: string
  /** при первом запуске скачать и проверить файлы версии заново */
  cleanInstall?: boolean
  icon?: string
  group?: string
  createdAt: number
  lastPlayed?: number
  playTime?: number
  memoryMax?: number
  memoryMin?: number
  /** пусто = автоматический выбор Java */
  javaPath?: string
  jvmArgs?: string
  gameArgs?: string
  width?: number
  height?: number
  fullscreen?: boolean
  source?: { type: 'modrinth' | 'curseforge' | 'file' | 'github'; projectId?: string; versionId?: string; name?: string }
  /** когда сборка последний раз совпадала с облаком */
  syncedAt?: number
}

/** Rust-движок Pomme на этом компьютере. */
export interface PommeInfo {
  /** есть ли сборка Pomme для этой ОС и процессора */
  supported: boolean
  installed: boolean
  version?: string
  /** версии Minecraft, на которые Pomme умеет заходить */
  versions: string[]
}

/** Движок Horizon на этом компьютере. */
export interface HorizonInfo {
  /** есть ли лаунчер Horizon для этой ОС и процессора */
  supported: boolean
  installed: boolean
  version?: string
  /** версия Minecraft, которую повторяет Horizon */
  mcVersion: string
  /** аккаунты Microsoft, вошедшие в Horizon */
  accounts: { name: string; uuid: string; selected: boolean; status?: string }[]
  /** есть ли среди них владелец Minecraft: Java Edition (без него Horizon не запускается) */
  owner: boolean
  /** вшит ли в эту сборку лаунчера вход Microsoft */
  signInConfigured: boolean
  /** установленные версии игры Horizon и готовы ли их ресурсы */
  gameVersions: { tag: string; prepared: boolean; selected: boolean }[]
  error?: string
}

export type HorizonKind = 'mod' | 'resource' | 'shader' | 'modpack' | 'datapack'
export type HorizonSource = 'horizon' | 'modrinth' | 'curseforge'

/** Проект в поиске модов Horizon. */
export interface HorizonProject {
  id: string
  slug: string
  title: string
  summary: string
  author: string
  downloads: number
  page?: string
  license?: string
  /** оценка Horizon: подходит ли проект (Works / Partly / Doesn't run…) */
  support?: string
  reason?: string
  builtFor?: string
  /** для модов реестра Horizon: подпись и что мод может делать */
  about: string[]
}

/** Установленный в сборку Horizon проект (из `mods list`). */
export interface HorizonMod {
  source: HorizonSource
  project: string
  slug: string
  title: string
  kind: HorizonKind
  number: string
  file: string
  page?: string
  /** поставлен как зависимость другого */
  dependency: boolean
  /** для перенесённых Java-модов: насколько работает */
  verdict?: string
  /** что из Java-мода не перенеслось */
  skipped: string[]
  /** нативный Rust-мод (лаунчер Horizon собирает его перед игрой) */
  native: boolean
  /** включён ли мод; у ресурспаков и шейдеров нет переключателя */
  enabled?: boolean
}

export interface HorizonModUpdate {
  title: string
  from: string
  to: string
}

export type AccountType = 'microsoft' | 'offline' | 'elyby' | 'yggdrasil'

export interface Account {
  id: string
  type: AccountType
  name: string
  uuid: string
  skinUrl?: string
  capeUrl?: string
  /** адрес сервера для authlib-injector (Ely.by / LittleSkin / свой) */
  server?: string
  serverName?: string
  addedAt: number
}

export interface Settings {
  dataDir: string
  memoryMin: number
  memoryMax: number
  jvmArgs: string
  width: number
  height: number
  afterLaunch: 'keep' | 'hide' | 'close'
  concurrency: number
  showSnapshots: boolean
  curseforgeKey: string
  anthropicKey: string
  aiEnabled: boolean
  /** чем разбирать краши: LLM7 (облако, бесплатно), Ollama (на этом ПК) или Claude (свой ключ) */
  aiProvider: AiProvider
  /** «больше не спрашивать» перед отправкой лога в облако */
  aiCloudConsent: boolean
  /** необязательный токен LLM7 — больше бесплатный лимит */
  llm7Key: string
  ollamaUrl: string
  /** пусто — первая установленная модель */
  ollamaModel: string
  accent: AccentId
  /** свои цвета (accent = 'custom'); пусто — стандартная тема */
  theme?: CustomTheme
  selectedAccount?: string
  selectedInstance?: string
  autoUpdate: boolean
  autoJava: boolean
  msClientId: string
  githubRepo: string
  /** мод-помощник Aurora Helper (F6) */
  helperEnabled: boolean
  /** автоотправка сборки в облако после игры */
  syncAuto: boolean
  githubClientId: string
  servers: SavedServer[]
  /** анимации интерфейса: полные или облегчённые */
  animations: 'full' | 'reduced'
  /** автоподбор памяти по числу модов и ОЗУ */
  memoryAuto: boolean
  /** выполненные разовые миграции настроек */
  migrations?: string[]
  /** профиль JVM: оптимизированный G1, ZGC (Java 21+) или только свои аргументы */
  jvmPreset: 'g1' | 'zgc' | 'custom'
  /** повышенный приоритет процесса игры */
  highPriority: boolean
  /** настройки оверлея-помощника (F6) */
  overlay?: OverlayConfig
  /** свой VPN/прокси */
  proxy?: ProxyConfig
  /** зеркала для Modrinth, CurseForge и Mojang: авто, всегда или никогда */
  mirrors: 'auto' | 'always' | 'never'
}

export interface Task {
  id: string
  title: string
  detail?: string
  progress: number
  status: 'running' | 'done' | 'error' | 'cancelled'
  error?: string
  cancellable?: boolean
}

export interface JavaInstall {
  path: string
  version: string
  major: number
  arch: string
  vendor?: string
  source: 'detected' | 'manual' | 'aurora'
}

export interface JavaRelease {
  major: number
  lts: boolean
  hint: string
  recommendedFor: string
}

export interface McVersion {
  id: string
  type: 'release' | 'snapshot' | 'old_beta' | 'old_alpha'
  releaseTime: string
}

export interface LoaderVersion {
  version: string
  stable: boolean
}

export interface CrashCause {
  severity: 'high' | 'medium' | 'low'
  title: string
  detail: string
  mods?: string[]
  fix?: string
}

export type AiProvider = 'llm7' | 'ollama' | 'claude'

export interface AiStatus {
  provider: AiProvider
  label: string
  enabled: boolean
  /** лог уходит в интернет */
  cloud: boolean
  /** согласие «больше не спрашивать» уже дано */
  consent: boolean
  ready: boolean
  problem?: string
  /** Ollama: установленные модели и выбранная */
  models?: string[]
  model?: string
}

export interface CrashAnalysis {
  instanceId: string
  exitCode: number | null
  title: string
  summary: string
  causes: CrashCause[]
  suspectedMods: string[]
  crashReport?: string
  logTail: string
  aiAvailable: boolean
}

export interface ModInfo {
  file: string
  enabled: boolean
  id?: string
  name: string
  version?: string
  description?: string
  loaders: string[]
  size: number
}

export interface CatalogItem {
  source: 'modrinth' | 'curseforge'
  id: string
  slug?: string
  title: string
  description: string
  author?: string
  icon?: string
  downloads: number
  follows?: number
  categories: string[]
  versions?: string[]
  url?: string
}

export interface CatalogVersion {
  id: string
  name: string
  versionNumber: string
  gameVersions: string[]
  loaders: string[]
  date: string
  downloads?: number
  fileName?: string
}

export interface NewsItem {
  title: string
  date: string
  body: string
  image?: string
  url?: string
  tag?: string
}

export interface FeaturedPack {
  title: string
  description: string
  image?: string
  /** modrinth:<projectId> | curseforge:<projectId> | url:<https://...mrpack> */
  ref: string
  tag?: string
}

export interface RemoteInfo {
  news: NewsItem[]
  featured: FeaturedPack[]
  motd?: string
  latestVersion?: string
}

export interface UpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'none' | 'error' | 'dev'
  version?: string
  progress?: number
  error?: string
}

export interface GameLog {
  instanceId: string
  line: string
  level?: 'info' | 'warn' | 'error'
}

export interface SyncStatus {
  connected: boolean
  provider?: 'github' | 'folder'
  login?: string
  avatar?: string
  folder?: string
  lastSync?: number
  device: string
  githubLoginAvailable: boolean
}

export interface SyncRemoteInstance {
  id: string
  name: string
  mcVersion: string
  loader: LoaderType
  loaderVersion?: string
  icon?: string
  updatedAt: number
  device: string
  files: number
  state?: 'cloud' | 'synced' | 'cloud-newer'
}

export interface SavedServer {
  name: string
  address: string
}

export interface ServerStatus {
  online: boolean
  latency?: number
  players?: number
  maxPlayers?: number
  version?: string
  motd?: string
  favicon?: string
  error?: string
}

export interface ModUpdate {
  file: string
  newFile: string
  version: string
  url: string
  sha1: string
}

export interface WorldInfo {
  folder: string
  lastPlayed: number
  size: number
  icon?: string
}

export interface ScreenshotInfo {
  file: string
  path: string
  time: number
  thumb: string
}

export interface ImportPreview {
  file: string
  format: 'prism' | 'curseforge-app' | 'atlauncher' | 'minecraft' | 'mrpack' | 'curseforge-pack'
  formatLabel: string
  name: string
  mcVersion?: string
  loader: LoaderType
  loaderVersion?: string
  playTime?: number
  memoryMax?: number
  jvmArgs?: string
  mods: number
  worlds: number
  sizeMb: number
}

export interface OverlayConfig {
  loot: boolean
  worldIcons: boolean
  radius: number
  arrows: boolean
  coords: boolean
  fps: boolean
  clock: boolean
  armor: boolean
  offhand: boolean
  rightSide: boolean
  maxLines: number
  /** полноэкранный режим игры заменяется на окно без рамки, чтобы оверлей был виден */
  borderless: boolean
  /** автоподмена: новый стак в руку, тотем в левую руку, запасная броня */
  autoRefill: boolean
  /** аварийный тотем: при здоровье ≤ totemHp тотем из инвентаря ставится в левую руку */
  emergencyTotem: boolean
  totemHp: number
  /** при TNT рядом — тотем и в правую руку */
  totemBoth: boolean
  /** игроки рядом: список в панели и метки над игроками */
  players: boolean
  /** радиус поиска игроков, блоков */
  playerRadius: number
  /** ники, которые не показываются нигде (без учёта регистра) */
  playerExclude: string[]
  /** рамки хитбоксов других игроков */
  hitboxes: boolean
  /** цвет рамки, когда игрок виден */
  hitboxColor: string
  /** цвет рамки, когда игрок за непрозрачными блоками (ярче и заметнее) */
  hitboxHiddenColor: string
  /** непрозрачность 0.1–1 */
  hitboxOpacity: number
  /** яркость 0.5–2 */
  hitboxBrightness: number
  /** ники над игроками всегда (присед, невидимость, за стенами) */
  nametags: boolean
  nametagScale: number
  nametagStyle: 'dark' | 'clear' | 'accent'
  nametagHealth: boolean
  nametagDistance: boolean
}

export interface ProxyConfig {
  enabled: boolean
  type: 'http' | 'socks5'
  host: string
  port: number
  user?: string
  pass?: string
  /** передавать прокси игре (вход, скины, Realms) */
  game: boolean
}

/** Откуда лаунчер качал файлы: напрямую или через зеркало (Настройки → Сеть). */
export interface DownloadSource {
  host: string
  via: 'direct' | 'mirror'
  mirror?: 'MCIM' | 'BMCLAPI'
  ok: number
  fail: number
  lastError?: string
  at: number
}
export interface MirrorHealth {
  ok: boolean | null
  checkedAt: number
  error?: string
}

export type GameEngine = 'java' | 'rust' | 'horizon'
export type ProjectType = 'mod' | 'resourcepack' | 'shader'

/** Можно ли поставить проект из каталога в сборку. */
export interface InstallCompat {
  instanceId: string
  /** ok — подходит, warn — может работать, no — несовместимо */
  level: 'ok' | 'warn' | 'no'
  reason?: string
  version?: string
  installed: boolean
  /** стоит ровно та версия, что будет установлена */
  installedSame: boolean
}

export interface InstallResult {
  installed: string[]
  skipped: string[]
  replaced: string[]
  warnings: string[]
}

export type AccentId = 'aurora' | 'emerald' | 'violet' | 'sunset' | 'ice' | 'ocean' | 'rose' | 'forest' | 'gold' | 'crimson' | 'mono' | 'custom'

/** Свои цвета интерфейса (#rrggbb). */
export interface CustomTheme {
  a1: string
  a2: string
  a3: string
  bg: string
  panel: string
  border: string
  button: string
  highlight: string
}
