import fs from 'fs'
import path from 'path'
import type { CrashAnalysis, CrashCause, Instance } from '@shared/types'
import { gameDir } from '../instances'
import { listMods, type ModMeta } from '../mods'
import { getSettings } from '../settings'

/** Известные несовместимые пары модов (id из метаданных). */
const KNOWN_CONFLICTS: [string, string, string][] = [
  ['optifine', 'sodium', 'OptiFine и Sodium заменяют один и тот же рендер'],
  ['optifine', 'iris', 'Iris не работает вместе с OptiFine'],
  ['optifine', 'embeddium', 'OptiFine и Embeddium несовместимы'],
  ['optifine', 'rubidium', 'OptiFine и Rubidium несовместимы'],
  ['optifine', 'oculus', 'Oculus не работает вместе с OptiFine'],
  ['embeddium', 'rubidium', 'Embeddium — это форк Rubidium, оставьте один'],
  ['sodium', 'embeddium', 'Sodium и Embeddium — две версии одного мода'],
  ['sodium', 'rubidium', 'Sodium и Rubidium — две версии одного мода'],
  ['canvas', 'sodium', 'Canvas и Sodium заменяют рендер'],
  ['iris', 'oculus', 'Iris и Oculus — один и тот же мод для разных загрузчиков'],
  ['phosphor', 'starlight', 'Phosphor и Starlight оба переписывают освещение'],
  ['lithium', 'canary', 'Lithium и Canary — один мод для разных загрузчиков'],
  ['modernfix', 'ferritecore', 'Иногда конфликтуют на старых версиях ModernFix']
]

function newestFile(dir: string, since: number, re: RegExp): string | undefined {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => re.test(f))
      .map((f) => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .filter((x) => x.t >= since - 2000)
      .sort((a, b) => b.t - a.t)[0]?.f
  } catch {
    return undefined
  }
}

function readTail(file: string | undefined, max = 60000): string {
  if (!file) return ''
  try {
    const t = fs.readFileSync(file, 'utf8')
    return t.length > max ? t.slice(0, 20000) + '\n...\n' + t.slice(-(max - 20000)) : t
  } catch {
    return ''
  }
}

/** Пакеты популярных библиотек: по недостающему классу понятно, какой мод нужно установить. */
const LIBRARY_PACKAGES: [string, string][] = [
  ['net.fabricmc.fabric.', 'Fabric API'],
  ['me.shedaniel.clothconfig', 'Cloth Config API'],
  ['me.shedaniel.autoconfig', 'Cloth Config API'],
  ['dev.architectury.', 'Architectury API'],
  ['software.bernie.geckolib', 'GeckoLib'],
  ['kotlin.', 'Fabric Language Kotlin / Kotlin for Forge'],
  ['fuzs.forgeconfigapiport', 'Forge Config API Port'],
  ['fuzs.puzzleslib', 'Puzzles Lib'],
  ['top.theillusivec4.curios', 'Curios API'],
  ['dev.emi.trinkets', 'Trinkets'],
  ['io.wispforest.owo', 'oωo (owo-lib)'],
  ['dev.isxander.yacl', 'YetAnotherConfigLib'],
  ['net.blay09.mods.balm', 'Balm'],
  ['dev.onyxstudios.cca', 'Cardinal Components API'],
  ['org.ladysnake.cca', 'Cardinal Components API'],
  ['terrablender.', 'TerraBlender'],
  ['net.darkhax.bookshelf', 'Bookshelf'],
  ['com.github.alexthe666.citadel', 'Citadel'],
  ['net.mehvahdjukaar.moonlight', 'Moonlight Lib'],
  ['com.teamresourceful.resourcefullib', 'Resourceful Lib'],
  ['mezz.jei', 'JEI'],
  ['com.terraformersmc.modmenu', 'Mod Menu'],
  ['net.minecraftforge.', 'Forge (мод для Forge запущен не на Forge)'],
  ['net.neoforged.', 'NeoForge (мод для NeoForge запущен не на NeoForge)']
]

function modName(mods: ModMeta[], id: string): string {
  const m = mods.find((x) => x.id === id)
  return m ? `${m.name} (${m.file})` : id
}

export async function analyzeCrash(inst: Instance, exitCode: number | null, logLines: string[], startedAt: number): Promise<CrashAnalysis> {
  const dir = gameDir(inst.id)
  const crashFile = newestFile(path.join(dir, 'crash-reports'), startedAt, /\.txt$/)
  const hsErr = newestFile(dir, startedAt, /^hs_err_pid\d+\.log$/)
  const crashReport = readTail(crashFile)
  const hs = readTail(hsErr, 20000)
  // вывод процесса пустой (например, игра упала до вывода в консоль) — берём logs/latest.log этого запуска
  let lines = logLines
  if (lines.length < 20) {
    const latest = path.join(dir, 'logs', 'latest.log')
    try {
      if (fs.statSync(latest).mtimeMs >= startedAt - 2000) lines = readTail(latest, 120000).split(/\r?\n/)
    } catch {
      /* лога нет */
    }
  }
  const log = lines.join('\n')
  const all = `${log}\n${crashReport}\n${hs}`
  const mods = inst.loader === 'vanilla' ? [] : await safeMods(inst.id)
  const enabled = mods.filter((m) => m.enabled)
  const causes: CrashCause[] = []
  const suspected = new Set<string>()
  const add = (c: CrashCause): void => {
    if (!causes.some((x) => x.title === c.title)) causes.push(c)
    c.mods?.forEach((m) => suspected.add(m))
  }

  // --- Rust-движки (Pomme и Horizon): паники и системные библиотеки
  const engine = inst.engine || 'java'
  if (engine === 'rust' || engine === 'horizon') {
    const who = engine === 'rust' ? 'Pomme' : 'Horizon'
    const lib = /(lib[\w.+-]+\.so[\d.]*)(?::)? (?:could not be loaded|cannot open shared object file)|Library (lib[\w.+-]+\.so[\d.]*) could not be loaded/.exec(all)
    const panic = /panicked at [^\n]*:\d+:\d+:\n([^\n]+)/.exec(all)
    if (lib) {
      const name = lib[1] || lib[2]
      add({ severity: 'high', title: 'Не хватает системной библиотеки', detail: `${who} не нашёл ${name}.`, fix: `Установите пакет с этой библиотекой через менеджер пакетов системы (например, для ${name.replace(/\.so.*$/, '')} в Ubuntu — пакет ${name.replace(/\.so.*$/, '')}-0 или похожий) и запустите снова.` })
    }
    if (/VK_ERROR_INCOMPATIBLE_DRIVER|VK_ERROR_INITIALIZATION_FAILED|VK_ERROR_DEVICE_LOST/.test(all)) {
      add({ severity: 'high', title: 'Видеодрайвер не дал Vulkan', detail: `${who} рисует через Vulkan, а драйвер видеокарты его не поддерживает или сбросился.`, fix: 'Обновите драйвер видеокарты с сайта производителя. Если видеокарта старая (без Vulkan 1.2), играйте на Java-движке.' })
    }
    if (panic && !lib) {
      add({
        severity: 'medium',
        title: `${who} аварийно завершился`,
        detail: `Сообщение движка: ${panic[1].trim().slice(0, 300)}`,
        fix: engine === 'rust'
          ? 'Нажмите ⟳ на странице сборки, чтобы проверить обновление Pomme. Если ошибка повторяется — сообщите о ней разработчикам Pomme на GitHub (PommeMC/Client), приложив журнал.'
          : 'Нажмите ⟳ на странице сборки, чтобы обновить Horizon. Если ошибка повторяется — выключите недавно добавленные моды во вкладке «Моды» или сообщите разработчикам Horizon на GitHub (horizon-rust/horizon), приложив журнал.'
      })
    }
    // лаунчер Horizon сам объясняет, почему не запустил игру: «error: …» последней строкой
    const said = engine === 'horizon' ? [...log.matchAll(/^error: (.+)$/gm)].pop()?.[1] : undefined
    if (said) add({ severity: 'high', title: 'Horizon не запустил игру', detail: said.slice(0, 400), fix: /account|sign/i.test(said) ? 'Войдите в аккаунт Microsoft с купленной Minecraft: Java Edition на странице сборки (настройки → Horizon).' : 'Исправьте причину, которую назвал Horizon, и запустите снова. Обновить Horizon можно кнопкой ⟳ на странице сборки.' })
  }

  // --- Память
  if (/java\.lang\.OutOfMemoryError|Could not reserve enough space|There is insufficient memory/i.test(all)) {
    add({
      severity: 'high',
      title: 'Не хватило оперативной памяти',
      detail: 'Java исчерпала выделенную память (OutOfMemoryError) или не смогла её зарезервировать.',
      fix: `Увеличьте «Максимум памяти» в настройках сборки (сейчас ${inst.memoryMax || getSettings().memoryMax} МБ). Для больших модпаков нужно 6–8 ГБ. Если не помогает — закройте браузер и другие программы.`
    })
  }

  // --- Неподходящая Java
  const ucv = /UnsupportedClassVersionError.*?class file version (\d+)(?:\.\d+)?/s.exec(all)
  if (ucv) {
    const need = parseInt(ucv[1]) - 44
    add({
      severity: 'high',
      title: `Нужна Java ${need} или новее`,
      detail: `Мод или игра скомпилированы под Java ${need}, а запущена более старая версия.`,
      fix: `Откройте вкладку «Java», установите Java ${need} и выберите «Авто» в настройках сборки.`
    })
  }
  if (/ClassLoaders\$AppClassLoader cannot be cast to class java\.net\.URLClassLoader|Unsupported major\.minor|sun\.misc\.Unsafe\.defineClass|Nashorn/i.test(all)) {
    add({
      severity: 'high',
      title: 'Слишком новая Java для этой версии',
      detail: 'Старые версии Forge (1.7.10–1.16.5) работают только на Java 8.',
      fix: 'Во вкладке «Java» скачайте Java 8 и выберите её в настройках сборки (или режим «Авто»).'
    })
  }
  if (/Could not create the Java Virtual Machine|Unrecognized VM option|Unrecognized option/i.test(all)) {
    const opt = /Unrecognized (?:VM )?option[: ]+'?([^\s']+)/i.exec(all)?.[1]
    add({
      severity: 'high',
      title: 'Java не приняла аргументы запуска',
      detail: opt ? `Неизвестный параметр JVM: ${opt}` : 'Один из JVM-аргументов не поддерживается этой версией Java.',
      fix: 'Удалите лишние аргументы в настройках сборки/лаунчера или смените Java.'
    })
  }

  // --- Fabric/Quilt: несовместимый набор модов
  const fabricBlock = /(?:Incompatible mods? found!|Mod resolution encountered an incompatible mod set!|Some of your mods are incompatible)([\s\S]{0,6000}?)(?:\n\s*at |\n\[|\n\n\n|$)/.exec(all)
  if (fabricBlock) {
    const lines = fabricBlock[1].split('\n').map((l) => l.trim()).filter((l) => /^[-*]|requires|incompatible|is missing|which is missing|breaks/i.test(l))
    const involved = new Set<string>()
    for (const l of lines) {
      for (const m of l.matchAll(/'([^']+)' \(([\w-]+)\)/g)) {
        if (!['minecraft', 'java', 'fabricloader', 'quilt_loader'].includes(m[2])) involved.add(`${m[1]} (${m[2]})`)
      }
    }
    const missing = lines.filter((l) => /missing/i.test(l))
    const wrongGame = lines.filter((l) => /of 'Minecraft' \(minecraft\)/.test(l))
    add({
      severity: 'high',
      title: missing.length
        ? 'Не хватает зависимостей модов'
        : wrongGame.length
          ? `Мод сделан для другой версии Minecraft (у вас ${inst.mcVersion})`
          : 'Моды несовместимы между собой',
      detail: lines.slice(0, 12).join('\n') || 'Загрузчик Fabric/Quilt отказался загружать этот набор модов.',
      mods: [...involved],
      fix: missing.length
        ? 'Установите недостающие моды нужных версий (вкладка «Моды» → «Добавить»), часто это Fabric API.'
        : wrongGame.length
          ? `Удалите ${[...involved].join(', ') || 'этот мод'} или скачайте его версию для Minecraft ${inst.mcVersion} (вкладка «Моды» → «Добавить»).`
          : 'Удалите или обновите один из указанных модов, чтобы версии совпадали.'
    })
  }

  // --- Forge/NeoForge: отсутствующие зависимости
  const forgeMissing = [...all.matchAll(/Mod ID: '([\w-]+)', Requested by: '([\w-]+)', Expected range: '([^']+)', Actual version: '([^']+)'/g)]
  if (forgeMissing.length) {
    add({
      severity: 'high',
      title: 'Не хватает зависимостей модов',
      detail: forgeMissing
        .map((m) => `• ${modName(mods, m[2])} требует ${m[1]} ${m[3]} (сейчас: ${m[4] === '[MISSING]' ? 'не установлен' : m[4]})`)
        .join('\n'),
      mods: forgeMissing.map((m) => modName(mods, m[2])),
      fix: 'Установите недостающие моды подходящих версий или удалите моды, которые их требуют.'
    })
  }
  if (/DuplicateModsFoundException|Found duplicate mods|Duplicate mods found|duplicate mod/i.test(all)) {
    const dup = [...all.matchAll(/Mod ID: '([\w-]+)' from mod files: ([^\n]+)/g)]
    add({
      severity: 'high',
      title: 'Один и тот же мод установлен дважды',
      detail: dup.length ? dup.map((d) => `• ${d[1]}: ${d[2]}`).join('\n') : 'В папке mods есть дубликаты (разные версии одного мода).',
      mods: dup.map((d) => d[1]),
      fix: 'Оставьте только одну, самую новую версию каждого мода.'
    })
  }

  // --- Mixin
  for (const m of all.matchAll(/Mixin \[([^\]]+)\] from mod ([\w-]+) failed injection check|from mod ([\w-]+)[^\n]*?(?:failed|InvalidInjectionException|MixinApplyError)/g)) {
    const id = m[2] || m[3]
    if (!id || id === 'minecraft') continue
    add({
      severity: 'high',
      title: `Мод ${modName(mods, id)} не смог внедриться в игру (Mixin)`,
      detail: 'Обычно это значит, что мод не подходит к версии игры/загрузчика или конфликтует с другим модом, меняющим тот же код.',
      mods: [modName(mods, id)],
      fix: 'Обновите этот мод до версии под вашу версию Minecraft или временно отключите его.'
    })
  }
  const mixinCfg = /Mixin apply for mod ([\w-]+) failed/.exec(all)
  if (mixinCfg) {
    add({ severity: 'high', title: `Ошибка Mixin в моде ${modName(mods, mixinCfg[1])}`, detail: 'Мод не смог применить свои изменения.', mods: [modName(mods, mixinCfg[1])], fix: 'Обновите или отключите мод.' })
  }

  // --- Подозреваемые моды из краш-репорта
  for (const m of crashReport.matchAll(/Suspected Mods?:\s*([^\n]+)/g)) {
    if (/NONE|Unknown/i.test(m[1])) continue
    m[1].split(',').map((s) => s.trim()).filter(Boolean).forEach((s) => suspected.add(s))
  }
  for (const m of crashReport.matchAll(/-- MOD ([\w-]+) --[\s\S]{0,300}?Failure message: ([^\n]+)/g)) {
    add({ severity: 'high', title: `Мод ${modName(mods, m[1])} упал при загрузке`, detail: m[2], mods: [modName(mods, m[1])], fix: 'Обновите мод или удалите его; проверьте его зависимости.' })
  }

  // --- Анализ стектрейса по пакетам модов
  if (enabled.length) {
    const frames = [...`${crashReport}\n${log.slice(-40000)}`.matchAll(/\bat ([\w$.]+)\.[\w$<>]+\(/g)].map((f) => f[1])
    const score = new Map<ModMeta, number>()
    for (const f of frames) {
      for (const mod of enabled) {
        if (mod.packages.some((p) => f.startsWith(p + '.'))) score.set(mod, (score.get(mod) || 0) + 1)
      }
    }
    const top = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
    if (top.length) {
      top.forEach(([m]) => suspected.add(`${m.name} (${m.file})`))
      add({
        severity: 'medium',
        title: 'Моды, найденные в стеке ошибки',
        detail: top.map(([m, n]) => `• ${m.name} ${m.version || ''} — ${n} упоминаний`).join('\n'),
        mods: top.map(([m]) => `${m.name} (${m.file})`),
        fix: 'Попробуйте отключить эти моды по одному во вкладке «Моды» и запустить игру снова.'
      })
    }
  }

  // --- Известные конфликты
  const ids = new Set(enabled.map((m) => (m.id || m.name).toLowerCase()))
  const fileIds = enabled.map((m) => m.file.toLowerCase())
  const has = (id: string): boolean => ids.has(id) || fileIds.some((f) => f.startsWith(id))
  for (const [a, b, why] of KNOWN_CONFLICTS) {
    if (has(a) && has(b)) {
      add({ severity: 'high', title: `Конфликт: ${a} + ${b}`, detail: why, mods: [a, b], fix: `Отключите один из модов: ${a} или ${b}.` })
    }
  }

  // --- Моды не того загрузчика
  if (inst.loader !== 'vanilla') {
    const wrong = enabled.filter((m) => {
      if (!m.loaders.length) return false
      if (m.loaders.includes(inst.loader)) return false
      if (inst.loader === 'quilt' && m.loaders.includes('fabric')) return false
      if (inst.loader === 'neoforge' && m.loaders.includes('forge') && /^1\.20\.1/.test(inst.mcVersion)) return false
      if (has('connector') || has('sinytra')) return false
      return true
    })
    if (wrong.length) {
      add({
        severity: 'high',
        title: `Моды для другого загрузчика (нужен ${inst.loader})`,
        detail: wrong.slice(0, 10).map((m) => `• ${m.name} — для ${m.loaders.join('/')}`).join('\n'),
        mods: wrong.map((m) => `${m.name} (${m.file})`),
        fix: `Удалите эти моды или скачайте их версии для ${inst.loader}.`
      })
    }
  }

  // --- NeoForge 1.20.2+: «Mod X (x) requires Y (y) 1.2 or above»
  for (const m of all.matchAll(/Mod [`']?([^`'\n(]+?)[`']? \(([\w-]+)\) requires [`']?([^`'\n(]+?)[`']?(?: \(([\w-]+)\))? ([^\n]{0,60})/g)) {
    add({
      severity: 'high',
      title: 'Не хватает зависимостей модов',
      detail: `• ${m[1]} требует ${m[3]} ${m[5].trim()}`,
      mods: [modName(mods, m[2])],
      fix: `Установите ${m[3]} подходящей версии (Каталог → поиск) или удалите ${m[1]}.`
    })
  }

  // --- Недостающий класс: мод требует библиотеку, которой нет
  const missingCls = /(?:NoClassDefFoundError|ClassNotFoundException):? ([\w$/.]+)/.exec(all)
  if (missingCls && !/^net\.minecraft\.|^com\.mojang\./.test(missingCls[1].replace(/\//g, '.'))) {
    const cls = missingCls[1].replace(/\//g, '.')
    const lib = LIBRARY_PACKAGES.find(([p]) => cls.startsWith(p))
    add({
      severity: 'high',
      title: lib ? `Не установлен ${lib[1]}` : 'Мод не нашёл нужный класс',
      detail: `Не найден класс ${cls}.`,
      fix: lib
        ? `Установите ${lib[1]} для Minecraft ${inst.mcVersion} (Каталог → поиск), версия должна подходить к загрузчику ${inst.loader}.`
        : 'Скорее всего, не хватает мода-библиотеки или мод сделан для другой версии. Проверьте зависимости модов из стека ниже.'
    })
  }

  // --- Мод собран под другую версию игры или другого мода
  const linkage = /java\.lang\.(NoSuchMethodError|NoSuchFieldError|AbstractMethodError|IncompatibleClassChangeError)(?::\s*([^\n]{0,200}))?/.exec(all)
  if (linkage) {
    add({
      severity: 'high',
      title: 'Мод не подходит к версии игры или другого мода',
      detail: `${linkage[1]}${linkage[2] ? ': ' + linkage[2] : ''}\nМод обращается к коду, которого нет в этой версии.`,
      fix: `Обновите моды из стека ошибки до версий для Minecraft ${inst.mcVersion}; если ошибка в библиотеке — обновите и её (или откатите мод, который её требует).`
    })
  }

  // --- Файл не является модом этого загрузчика
  for (const m of all.matchAll(/File ([^\s]+\.jar) is not a valid mod file|([^\s/\\]+\.jar) is a (Fabric|Forge|NeoForge|Quilt) mod/gi)) {
    const file = m[1] || m[2]
    add({ severity: 'high', title: 'Файл не подходит к загрузчику', detail: `${file} — не мод для ${inst.loader}.`, mods: [file], fix: `Удалите ${file} или скачайте версию для ${inst.loader}.` })
  }

  // --- Сбой из-за конкретного места в мире
  const tick = /Description: (Ticking entity|Ticking block entity|Ticking player|Exception ticking world|Exception in server tick loop)/.exec(crashReport)
  if (tick) {
    const type = /Entity Type: ([\w-]+):([\w/.-]+)/.exec(crashReport) || /Block entity type: ([\w-]+):([\w/.-]+)/i.exec(crashReport)
    const where = /Entity's Exact location: ([^\n]+)|Block location: World: \(([^)]+)\)/.exec(crashReport)
    const ownerMod = type && type[1] !== 'minecraft' ? modName(mods, type[1]) : undefined
    add({
      severity: 'high',
      title: tick[1].includes('entity') ? 'Сбой из-за сущности в мире' : 'Сбой при обработке мира',
      detail: [type ? `Тип: ${type[1]}:${type[2]}` : '', where ? `Место: ${where[1] || where[2]}` : ''].filter(Boolean).join('\n') || 'Игра упала, обрабатывая мир.',
      mods: ownerMod ? [ownerMod] : undefined,
      fix: ownerMod
        ? `Обновите мод ${ownerMod}. Если не помогает — сделайте копию мира и уберите эту сущность/блок (например, командой /kill рядом с координатами).`
        : 'Сделайте резервную копию мира. Попробуйте обновить моды, добавляющие этот объект, или убрать его из мира.'
    })
  }
  if (/Feature order cycle found|Feature order cycle didn't resolve/i.test(all)) {
    add({ severity: 'high', title: 'Моды генерации мира конфликтуют', detail: 'Два мода добавляют структуры/биомы в несовместимом порядке (Feature order cycle).', fix: 'Отключите по одному моды генерации мира (биомы, руды, структуры) или обновите их до совместимых версий.' })
  }
  if (/java\.lang\.StackOverflowError/.test(all)) {
    add({ severity: 'medium', title: 'Бесконечная рекурсия (StackOverflowError)', detail: 'Код зациклился — обычно из-за конфликта двух модов, меняющих одно и то же.', fix: 'Посмотрите моды из стека ошибки и отключите их по одному. Добавить -Xss4M в аргументы JVM помогает, только если моды очень «глубокие».' })
  }
  if (/UnsatisfiedLinkError|Failed to load library|Can't load (?:IA )?32-bit \.dll|lwjgl\.dll/i.test(all) && /lwjgl|glfw|openal/i.test(all)) {
    add({ severity: 'high', title: 'Не загрузились нативные библиотеки (LWJGL)', detail: 'Файлы .dll/.so игры повреждены или Java не той разрядности.', fix: 'Используйте 64-битную Java (вкладка «Java») и нажмите «Переустановить версию» в меню сборки.' })
  }
  if (/GL_OUT_OF_MEMORY|Out of video memory|VK_ERROR_OUT_OF_DEVICE_MEMORY/i.test(all)) {
    add({ severity: 'high', title: 'Не хватило видеопамяти', detail: 'Видеокарте не хватило памяти под текстуры или шейдеры.', fix: 'Уменьшите дальность прорисовки, отключите тяжёлые шейдеры и ресурспаки высокого разрешения.' })
  }

  // --- Видеодрайвер / OpenGL
  if (/EXCEPTION_ACCESS_VIOLATION|0xC0000005|-1073741819/i.test(all) || exitCode === -1073741819) {
    const drv = /(atio6axx|atig6pxx|amdxx|nvoglv64|nvoglv32|ig\w*icd\d+|igxelpicd64)\.dll/i.exec(all)?.[1]
    add({
      severity: drv ? 'high' : 'medium',
      title: 'Сбой видеодрайвера',
      detail: drv ? `Игра упала внутри драйвера видеокарты (${drv}.dll).` : 'Нативный сбой (ACCESS_VIOLATION) — чаще всего видеодрайвер или моды рендера.',
      fix: 'Обновите драйвер видеокарты с сайта NVIDIA/AMD/Intel. На ноутбуке выберите дискретную видеокарту для javaw.exe. Попробуйте отключить шейдеры и OptiFine/Sodium.'
    })
  }
  if (/Pixel format not accelerated|GLFW error 65542|WGL: The driver does not appear to support OpenGL|Couldn't set pixel format/i.test(all)) {
    add({ severity: 'high', title: 'Видеокарта не поддерживает OpenGL', detail: 'Драйвер не дал OpenGL-контекст.', fix: 'Установите драйвер видеокарты (не стандартный «Microsoft Basic Display»).' })
  }

  // --- Аккаунт
  if (/Invalid session|Failed to verify username|401 Unauthorized.*minecraftservices/i.test(all)) {
    add({ severity: 'medium', title: 'Проблема с сессией аккаунта', detail: 'Сервер не принял токен.', fix: 'Перезайдите в аккаунт во вкладке «Аккаунты».' })
  }

  // --- Повреждённые файлы
  if (/ZipException|invalid LOC header|java\.util\.zip|Error opening zip file|ClassNotFoundException: net\.minecraft/i.test(all) && !causes.length) {
    add({ severity: 'medium', title: 'Повреждённые файлы', detail: 'Какой-то .jar повреждён или не докачан.', fix: 'В меню сборки нажмите «Переустановить версию». Если виноват мод — перекачайте его.' })
  }

  // --- Общий случай
  const exception = /(?:Exception in thread "[^"]+" |Caused by: |Description: [^\n]*\n\n)?([\w.$]+(?:Exception|Error))(?::\s*([^\n]{0,240}))?/.exec(crashReport || log.slice(-20000))
  if (!causes.length) {
    add({
      severity: 'low',
      title: exception ? `Ошибка: ${exception[1].split('.').pop()}` : `Игра завершилась с кодом ${exitCode}`,
      detail: exception?.[2] || 'Точную причину по логу определить не удалось.',
      fix: suspected.size
        ? 'Попробуйте отключить подозрительные моды. Также можно нажать «Спросить ИИ» для подробного разбора.'
        : 'Нажмите «Спросить ИИ» для подробного разбора лога или проверьте последние строки лога ниже.'
    })
  }

  const desc = /^Description: (.+)$/m.exec(crashReport)?.[1]
  const s = getSettings()
  return {
    instanceId: inst.id,
    exitCode,
    title: causes[0].severity === 'low' ? 'Игра неожиданно закрылась' : causes[0].title,
    summary: desc ? `Краш-репорт: «${desc}»` : `Код выхода: ${exitCode}`,
    causes,
    suspectedMods: [...suspected].slice(0, 10),
    crashReport: crashReport || undefined,
    logTail: lines.slice(-400).join('\n'),
    aiAvailable: s.aiEnabled
  }
}

async function safeMods(id: string): Promise<ModMeta[]> {
  try {
    return await listMods(id, true)
  } catch {
    return []
  }
}

/** Разбор последнего краша сборки вручную (например, если игра упала, когда лаунчер был закрыт). */
export async function analyzeLastCrash(inst: Instance): Promise<CrashAnalysis | null> {
  const dir = gameDir(inst.id)
  const crash = newestFile(path.join(dir, 'crash-reports'), 0, /\.txt$/)
  const latest = path.join(dir, 'logs', 'latest.log')
  const hasLog = fs.existsSync(latest)
  if (!crash && !hasLog) return null
  const lines = hasLog ? readTail(latest, 120000).split(/\r?\n/) : []
  // берём файлы последнего запуска: краш-репорт старше лога на 10+ минут — от прошлых запусков
  const t = Math.max(...[crash, hasLog ? latest : undefined].filter((f): f is string => !!f).map((f) => fs.statSync(f).mtimeMs))
  return analyzeCrash(inst, null, lines, t - 600000)
}
