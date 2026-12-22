import { useEffect, useRef, useState } from 'react'
import { FolderOpen, RefreshCw, KeyRound, Sparkles, MemoryStick, Palette, Rocket, ExternalLink, Keyboard, X } from 'lucide-react'
import type { Settings, OverlayConfig, CustomTheme, AiProvider, AiStatus } from '@shared/types'
import { applyCustomTheme, sanitizeTheme } from '../theme'
import { NetworkCard } from '../components/Network'
import { api } from '../api'
import { useStore } from '../store'
import { Switch, GithubIcon, Spinner, NumberInput } from '../components/ui'

const ACCENTS: { id: Settings['accent']; label: string; grad: string }[] = [
  { id: 'aurora', label: 'Аврора', grad: 'linear-gradient(135deg,#3dffb0,#38c6ff,#a477ff)' },
  { id: 'emerald', label: 'Изумруд', grad: 'linear-gradient(135deg,#6ee7b7,#10b981,#22d3ee)' },
  { id: 'violet', label: 'Фиалка', grad: 'linear-gradient(135deg,#f0abfc,#a855f7,#6366f1)' },
  { id: 'sunset', label: 'Закат', grad: 'linear-gradient(135deg,#fde047,#fb923c,#f43f5e)' },
  { id: 'ice', label: 'Лёд', grad: 'linear-gradient(135deg,#e0f2fe,#7dd3fc,#818cf8)' },
  { id: 'ocean', label: 'Океан', grad: 'linear-gradient(135deg,#5eead4,#0ea5e9,#2563eb)' },
  { id: 'rose', label: 'Роза', grad: 'linear-gradient(135deg,#fda4af,#f472b6,#c084fc)' },
  { id: 'forest', label: 'Лес', grad: 'linear-gradient(135deg,#bef264,#4ade80,#14b8a6)' },
  { id: 'gold', label: 'Золото', grad: 'linear-gradient(135deg,#fef08a,#fbbf24,#f97316)' },
  { id: 'crimson', label: 'Багрянец', grad: 'linear-gradient(135deg,#fca5a5,#ef4444,#be123c)' },
  { id: 'mono', label: 'Графит', grad: 'linear-gradient(135deg,#f8fafc,#cbd5e1,#94a3b8)' }
]

const THEME_FIELDS: [keyof CustomTheme, string][] = [
  ['a1', 'Акцент 1'],
  ['a2', 'Акцент 2'],
  ['a3', 'Акцент 3'],
  ['button', 'Кнопки'],
  ['highlight', 'Выделение'],
  ['bg', 'Фон'],
  ['panel', 'Панели'],
  ['border', 'Рамки']
]

/** Свои цвета: предпросмотр сразу, сохранение — после паузы, чтобы не писать файл на каждое движение. */
function CustomThemeEditor({ theme, onSave }: { theme?: CustomTheme; onSave: (t: CustomTheme) => void }) {
  const [t, setT] = useState<CustomTheme>(sanitizeTheme(theme))
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const unsaved = useRef<CustomTheme | undefined>(undefined)
  const flush = (): void => {
    clearTimeout(timer.current)
    if (unsaved.current) onSave(unsaved.current)
    unsaved.current = undefined
  }
  const change = (k: keyof CustomTheme, v: string): void => {
    const next = { ...t, [k]: v }
    setT(next)
    applyCustomTheme(document.documentElement, sanitizeTheme(next))
    clearTimeout(timer.current)
    unsaved.current = sanitizeTheme(next)
    timer.current = setTimeout(flush, 450)
  }
  // ушли со страницы раньше паузы — последний цвет не теряем
  useEffect(() => flush, [])
  const fixedBg = sanitizeTheme(t).bg !== t.bg.toLowerCase() || sanitizeTheme(t).panel !== t.panel.toLowerCase()
  return (
    <div className="col" style={{ gap: 10, marginTop: 12 }}>
      <div className="theme-colors">
        {THEME_FIELDS.map(([k, label]) => (
          <label key={k}>
            {label}
            <input type="color" value={t[k]} onChange={(e) => change(k, e.target.value)} />
          </label>
        ))}
      </div>
      {fixedBg && <span className="small muted">Фон и панели автоматически затемнены, чтобы текст оставался читаемым.</span>}
      <div className="theme-preview">
        <button className="btn primary sm">Кнопка</button>
        <button className="btn sm">Обычная</button>
        <span className="chip accent">Выделение</span>
        <span className="grad-text" style={{ fontWeight: 700 }}>Акцент</span>
      </div>
    </div>
  )
}

const OVERLAY_TOGGLES: [keyof OverlayConfig, string][] = [
  ['loot', 'Лут списком'],
  ['worldIcons', 'Иконки над лутом'],
  ['armor', 'HUD брони'],
  ['offhand', 'Предметы в руках и прочность'],
  ['arrows', 'Стрелки к луту'],
  ['coords', 'Координаты'],
  ['fps', 'FPS'],
  ['clock', 'Часы'],
  ['rightSide', 'Панель справа'],
  ['borderless', 'Полный экран без рамки'],
  ['autoRefill', 'Автоподмена предметов'],
  ['emergencyTotem', 'Аварийный тотем'],
  ['totemBoth', 'Тотем и в правую руку при TNT']
]

const DEFAULT_OVERLAY: OverlayConfig = { loot: true, worldIcons: true, radius: 24, arrows: true, coords: false, fps: false, clock: false, armor: true, offhand: true, rightSide: false, maxLines: 8, borderless: true, autoRefill: false, emergencyTotem: false, totemHp: 0, totemBoth: true, players: false, playerRadius: 64, playerExclude: [], hitboxes: false, hitboxColor: '#38c6ff', hitboxHiddenColor: '#ff3d6e', hitboxOpacity: 0.85, hitboxBrightness: 1, nametags: false, nametagScale: 1, nametagStyle: 'dark', nametagHealth: true, nametagDistance: true }

/** Ползунок: значение меняется на лету, а сохраняется, когда отпустили (без записи настроек на каждый пиксель). */
function Slider({ value, min, max, step, format, onCommit }: { value: number; min: number; max: number; step: number; format: (v: number) => string; onCommit: (v: number) => void }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  const commit = (): void => {
    if (v !== value) onCommit(v)
  }
  return (
    <div className="row" style={{ gap: 10, flex: 1 }}>
      <input type="range" min={min} max={max} step={step} value={v} onChange={(e) => setV(parseFloat(e.target.value))} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
      <span className="small muted" style={{ width: 44, textAlign: 'right' }}>{format(v)}</span>
    </div>
  )
}

/** Цвет: пока его выбирают, событие приходит на каждое движение — сохраняем после паузы. */
function ColorInput({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [v, setV] = useState(value)
  const commit = useRef(onCommit)
  commit.current = onCommit
  useEffect(() => setV(value), [value])
  useEffect(() => {
    if (v === value) return
    const t = setTimeout(() => commit.current(v), 300)
    return () => clearTimeout(t)
  }, [v, value])
  return <input type="color" value={v} onChange={(e) => setV(e.target.value)} />
}

/** Игроки рядом, хитбоксы и ники — три независимые функции и общий список исключений. */
function PlayersHelper({ overlay, save }: { overlay: OverlayConfig; save: (p: Partial<OverlayConfig>) => void }) {
  const [nick, setNick] = useState('')
  const exclude = overlay.playerExclude || []
  const add = (): void => {
    const names = nick.split(/[\s,;]+/).map((n) => n.trim()).filter((n) => /^[A-Za-z0-9_]{1,16}$/.test(n))
    const fresh = names.filter((n) => !exclude.some((e) => e.toLowerCase() === n.toLowerCase()))
    if (fresh.length) save({ playerExclude: [...exclude, ...fresh] })
    setNick('')
  }
  const line = { justifyContent: 'space-between', padding: '6px 2px' }
  return (
    <div className="col" style={{ gap: 4, marginTop: 6 }}>
      <div className="row" style={line}>
        <span className="small"><b>Игроки рядом</b> — список, как у лута</span>
        <Switch on={overlay.players} onChange={(v) => save({ players: v })} />
      </div>
      {overlay.players && (
        <div className="row" style={line}>
          <span className="small muted">Радиус поиска</span>
          <select className="select" style={{ width: 130, height: 32 }} value={overlay.playerRadius} onChange={(e) => save({ playerRadius: parseInt(e.target.value) })}>
            {[16, 32, 48, 64, 96, 128].map((r) => <option key={r} value={r}>{r} блоков</option>)}
          </select>
        </div>
      )}
      <div className="row" style={line}>
        <span className="small"><b>Хитбоксы игроков</b></span>
        <Switch on={overlay.hitboxes} onChange={(v) => save({ hitboxes: v })} />
      </div>
      {overlay.hitboxes && (
        <>
          <div className="theme-colors" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <label>
              Цвет рамки
              <ColorInput value={overlay.hitboxColor} onCommit={(hitboxColor) => save({ hitboxColor })} />
            </label>
            <label>
              Цвет, если игрок за блоками
              <ColorInput value={overlay.hitboxHiddenColor} onCommit={(hitboxHiddenColor) => save({ hitboxHiddenColor })} />
            </label>
          </div>
          <div className="row" style={line}>
            <span className="small muted" style={{ width: 110 }}>Прозрачность</span>
            <Slider value={overlay.hitboxOpacity} min={0.2} max={1} step={0.05} format={(v) => Math.round(v * 100) + '%'} onCommit={(v) => save({ hitboxOpacity: v })} />
          </div>
          <div className="row" style={line}>
            <span className="small muted" style={{ width: 110 }}>Яркость</span>
            <Slider value={overlay.hitboxBrightness} min={0.5} max={2} step={0.05} format={(v) => Math.round(v * 100) + '%'} onCommit={(v) => save({ hitboxBrightness: v })} />
          </div>
        </>
      )}
      <div className="row" style={line}>
        <span className="small"><b>Ники над игроками всегда</b> — даже если присел или невидим</span>
        <Switch on={overlay.nametags} onChange={(v) => save({ nametags: v })} />
      </div>
      {overlay.nametags && (
        <>
          <div className="row" style={line}>
            <span className="small muted">Стиль</span>
            <select className="select" style={{ width: 160, height: 32 }} value={overlay.nametagStyle} onChange={(e) => save({ nametagStyle: e.target.value as OverlayConfig['nametagStyle'] })}>
              <option value="dark">Тёмная плашка</option>
              <option value="clear">Без фона</option>
              <option value="accent">С рамкой</option>
            </select>
          </div>
          <div className="row" style={line}>
            <span className="small muted" style={{ width: 110 }}>Размер</span>
            <Slider value={overlay.nametagScale} min={0.6} max={1.8} step={0.05} format={(v) => Math.round(v * 100) + '%'} onCommit={(v) => save({ nametagScale: v })} />
          </div>
          <div className="row" style={line}>
            <span className="small muted">Здоровье рядом с ником</span>
            <Switch on={overlay.nametagHealth} onChange={(v) => save({ nametagHealth: v })} />
          </div>
          <div className="row" style={line}>
            <span className="small muted">Расстояние рядом с ником</span>
            <Switch on={overlay.nametagDistance} onChange={(v) => save({ nametagDistance: v })} />
          </div>
        </>
      )}
      <div className="col" style={{ gap: 6, marginTop: 6 }}>
        <span className="small"><b>Не показывать игроков</b> <span className="muted">— эти ники не появятся ни в списке, ни в хитбоксах, ни над головой</span></span>
        <div className="row" style={{ gap: 8 }}>
          <input className="input" style={{ flex: 1, height: 32 }} placeholder="Ник (можно несколько через пробел)" value={nick} maxLength={200} onChange={(e) => setNick(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button className="btn sm" disabled={!nick.trim()} onClick={add}>Добавить</button>
        </div>
        {exclude.length > 0 && (
          <div className="row wrap" style={{ gap: 6 }}>
            {exclude.map((n) => (
              <span key={n} className="chip">
                {n}
                <X size={12} style={{ cursor: 'pointer' }} onClick={() => save({ playerExclude: exclude.filter((e) => e !== n) })} />
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

const AI_PROVIDERS: { id: AiProvider; title: string; text: string }[] = [
  { id: 'llm7', title: 'LLM7', text: 'Облако, бесплатно и без регистрации. Есть дневной лимит' },
  { id: 'ollama', title: 'Ollama', text: 'Нейросеть на вашем ПК: ничего не уходит в интернет' },
  { id: 'claude', title: 'Claude', text: 'Самый точный разбор, нужен свой ключ Anthropic' }
]

/** Настройки ИИ-разбора крашей: выбор нейросети, ключи, согласие на отправку. */
function AiSettings({ settings, patch }: { settings: Settings & { hasAnthropicKey?: boolean }; patch: (p: Partial<Settings>) => Promise<void> }) {
  const { toast } = useStore()
  const [status, setStatus] = useState<AiStatus>()
  const [checking, setChecking] = useState(false)
  const [aiKey, setAiKey] = useState('')
  const [llmKey, setLlmKey] = useState('')
  const [url, setUrl] = useState(settings.ollamaUrl)
  const provider = settings.aiProvider || 'llm7'
  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      setStatus(await api.aiStatus())
    } catch (e) {
      toast((e as Error).message, 'error')
    } finally {
      setChecking(false)
    }
  }
  useEffect(() => {
    void check()
  }, [provider, settings.ollamaUrl, settings.aiEnabled, settings.hasAnthropicKey])
  return (
    <>
      <h3 className="row"><Sparkles size={17} /> ИИ-анализ крашей</h3>
      <div className="small muted" style={{ marginBottom: 12 }}>
        Встроенный анализатор работает всегда и без интернета. ИИ даёт подробный разбор, когда вы нажмёте «Спросить ИИ» в окне краша. В облако (LLM7, Claude) лог уходит только с вашего согласия и без имени пользователя, ника, токенов и IP.
      </div>
      <div className="setting-row">
        <div className="text">
          <b>Включить ИИ-разбор</b>
          <span>{status ? (status.ready ? `Готово: ${status.label}${status.model ? ' · ' + status.model : ''}` : status.problem) : 'Проверяю…'}</span>
        </div>
        <Switch on={settings.aiEnabled} onChange={(v) => patch({ aiEnabled: v })} />
      </div>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 10 }}>
        {AI_PROVIDERS.map((p) => (
          <div key={p.id} className={`version-opt ${provider === p.id ? 'active' : ''}`} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4, border: '1px solid var(--border)' }} onClick={() => patch({ aiProvider: p.id })}>
            <b>{p.title}</b>
            <span className="small muted">{p.text}</span>
          </div>
        ))}
      </div>
      {provider === 'llm7' && (
        <>
          <div className="small muted" style={{ marginBottom: 6 }}>Токен не обязателен. С бесплатным токеном с сайта LLM7 лимит выше. {settings.llm7Key ? 'Сохранён: ' + settings.llm7Key : ''}</div>
          <div className="row">
            <input className="input mono" type="password" placeholder="Токен LLM7 (необязательно)" value={llmKey} onChange={(e) => setLlmKey(e.target.value)} />
            <button className="btn primary" disabled={!llmKey} onClick={async () => { await patch({ llm7Key: llmKey.trim() }); setLlmKey(''); toast('Токен LLM7 сохранён', 'success') }}>Сохранить</button>
            {settings.llm7Key && <button className="btn ghost" onClick={() => patch({ llm7Key: '' })}>Убрать</button>}
          </div>
          <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={() => api.openUrl('https://token.llm7.io/')}><ExternalLink size={13} /> Получить токен LLM7</button>
        </>
      )}
      {provider === 'ollama' && (
        <>
          <div className="row" style={{ marginBottom: 8 }}>
            <input className="input mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:11434" />
            <button className="btn" disabled={url === settings.ollamaUrl} onClick={() => patch({ ollamaUrl: url.trim() || 'http://127.0.0.1:11434' })}>Сохранить</button>
            <button className="btn icon" title="Проверить" disabled={checking} onClick={check}>{checking ? <Spinner /> : <RefreshCw size={15} />}</button>
          </div>
          {status?.models && status.models.length > 0 && (
            <div className="setting-row">
              <div className="text">
                <b>Модель</b>
                <span>Чем больше модель, тем точнее разбор и тем дольше ответ</span>
              </div>
              <select className="select" style={{ width: 220 }} value={status.model} onChange={(e) => patch({ ollamaModel: e.target.value })}>
                {status.models.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
          )}
          <button className="btn ghost sm" onClick={() => api.openUrl('https://ollama.com/download')}><ExternalLink size={13} /> Скачать Ollama</button>
        </>
      )}
      {provider === 'claude' && (
        <>
          <div className="small muted" style={{ marginBottom: 6 }}>{settings.hasAnthropicKey ? 'Ключ сохранён: ' + settings.anthropicKey : 'Ключ не задан'}</div>
          <div className="row">
            <input className="input mono" type="password" placeholder="sk-ant-…" value={aiKey} onChange={(e) => setAiKey(e.target.value)} />
            <button className="btn primary" disabled={!aiKey} onClick={async () => { await patch({ anthropicKey: aiKey.trim() }); setAiKey(''); toast('Ключ Claude сохранён', 'success') }}>
              <KeyRound size={15} /> Сохранить
            </button>
          </div>
          <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={() => api.openUrl('https://platform.claude.com/settings/keys')}><ExternalLink size={13} /> Получить ключ Claude API</button>
        </>
      )}
      {provider !== 'ollama' && settings.aiCloudConsent && (
        <div className="setting-row">
          <div className="text">
            <b>Отправлять лог без вопроса</b>
            <span>Вы разрешили отправку в облако. Выключите, чтобы снова спрашивать каждый раз</span>
          </div>
          <Switch on={settings.aiCloudConsent} onChange={(v) => patch({ aiCloudConsent: v })} />
        </div>
      )}
    </>
  )
}

export default function SettingsPage() {
  const { settings, setSettings, toast, update, refreshInstances } = useStore()
  const [info, setInfo] = useState<{ version: string; dataDir: string; totalMem: number }>()
  const [cfKey, setCfKey] = useState('')
  useEffect(() => {
    api.appInfo().then(setInfo)
  }, [])
  if (!settings) return null

  const patch = async (p: Partial<Settings>): Promise<void> => {
    try {
      setSettings(await api.updateSettings(p))
    } catch (e) {
      toast((e as Error).message, 'error')
    }
  }
  const overlay = { ...DEFAULT_OVERLAY, ...(settings.overlay || {}) }
  const maxMem = Math.max(4096, Math.floor(((info?.totalMem || 8192) * 0.8) / 512) * 512)

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Настройки</h1>
          <p>Aurora Launcher {info?.version}</p>
        </div>
      </div>

      <div className="grid two">
        <div className="card pad">
          <h3 className="row"><Palette size={17} /> Оформление</h3>
          <div className="row wrap" style={{ gap: 14 }}>
            {ACCENTS.map((a) => (
              <div key={a.id} className="col" style={{ alignItems: 'center', gap: 6, width: 58 }}>
                <div className={`accent-dot ${settings.accent === a.id ? 'active' : ''}`} style={{ background: a.grad }} onClick={() => patch({ accent: a.id })} />
                <span className="small muted">{a.label}</span>
              </div>
            ))}
            <div className="col" style={{ alignItems: 'center', gap: 6, width: 58 }}>
              <div
                className={`accent-dot ${settings.accent === 'custom' ? 'active' : ''}`}
                style={{ background: 'conic-gradient(#f43f5e,#fbbf24,#4ade80,#38c6ff,#a477ff,#f43f5e)' }}
                onClick={() => patch({ accent: 'custom', theme: settings.theme || sanitizeTheme(undefined) })}
              />
              <span className="small muted">Свои</span>
            </div>
          </div>
          {settings.accent === 'custom' && <CustomThemeEditor theme={settings.theme} onSave={(theme) => void patch({ theme })} />}
          {settings.accent !== 'aurora' && (
            <button className="btn ghost sm" style={{ marginTop: 10 }} onClick={() => patch({ accent: 'aurora' })}>
              Вернуть стандартную тему
            </button>
          )}
          <div className="divider" />
          <h3 className="row"><Keyboard size={17} /> Кастомный помощник в игре</h3>
          <div className="setting-row">
            <div className="text">
              <b>Aurora Helper — оверлей по F6</b>
              <span>
                Не мод: работает на ванилле и любом загрузчике (Minecraft 1.14.4+, Forge 1.17+). В игре нажмите <span className="kbd">F6</span> — меню, ↑↓ выбор, ←→ изменить. Полный экран помощник сам делает «без рамки», чтобы оверлей был виден. Автоподмена: когда в руке кончился стак, сломался инструмент или броня либо сработал тотем, такая же вещь берётся из инвентаря. Аварийный тотем: прямо перед смертельным ударом, падением или в огне тотем из инвентаря сам встаёт в левую руку, а когда опасность пройдёт — возвращается прежний предмет. Игроки рядом, хитбоксы и ники видны только вам, в оверлее (на некоторых серверах такие функции запрещены правилами).
              </span>
            </div>
            <Switch on={settings.helperEnabled} onChange={(v) => patch({ helperEnabled: v })} />
          </div>
          {settings.helperEnabled && (
            <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              {OVERLAY_TOGGLES.map(([key, label]) => (
                <div key={key} className="row" style={{ justifyContent: 'space-between', padding: '6px 2px' }}>
                  <span className="small">{label}</span>
                  <Switch on={!!overlay[key]} onChange={(v) => patch({ overlay: { ...overlay, [key]: v } })} />
                </div>
              ))}
              <div className="row" style={{ justifyContent: 'space-between', padding: '6px 2px' }}>
                <span className="small">Радиус лута</span>
                <select className="select" style={{ width: 110, height: 32 }} value={overlay.radius} onChange={(e) => patch({ overlay: { ...overlay, radius: parseInt(e.target.value) } })}>
                  {[8, 16, 24, 32, 48, 64].map((r) => <option key={r} value={r}>{r} блоков</option>)}
                </select>
              </div>
              {overlay.emergencyTotem && (
                <div className="row" style={{ justifyContent: 'space-between', padding: '6px 2px' }}>
                  <span className="small">Когда ставить тотем</span>
                  <select className="select" style={{ width: 170, height: 32 }} value={overlay.totemHp} onChange={(e) => patch({ overlay: { ...overlay, totemHp: parseInt(e.target.value) } })}>
                    <option value={0}>перед смертью (умно)</option>
                    <option value={-1}>всегда в руке</option>
                    {[4, 6, 8, 10].map((h) => <option key={h} value={h}>≤ {h / 2} сердец</option>)}
                  </select>
                </div>
              )}
            </div>
          )}
          {settings.helperEnabled && <PlayersHelper overlay={overlay} save={(p) => void patch({ overlay: { ...overlay, ...p } })} />}
          <div className="divider" />
          <h3 className="row"><Rocket size={17} /> Запуск</h3>
          <div className="setting-row">
            <div className="text">
              <b>После запуска игры</b>
              <span>Что делать с окном лаунчера</span>
            </div>
            <select className="select" style={{ width: 200 }} value={settings.afterLaunch} onChange={(e) => patch({ afterLaunch: e.target.value as Settings['afterLaunch'] })}>
              <option value="hide">Свернуть в фон</option>
              <option value="keep">Оставить открытым</option>
              <option value="close">Закрыть лаунчер</option>
            </select>
          </div>
          <div className="setting-row">
            <div className="text">
              <b>Автоматическая Java</b>
              <span>Скачивать нужную Java при запуске, если её нет</span>
            </div>
            <Switch on={settings.autoJava} onChange={(v) => patch({ autoJava: v })} />
          </div>
          <div className="setting-row">
            <div className="text">
              <b>Анимации интерфейса</b>
              <span>Облегчённый режим отключает анимации — для слабых ПК</span>
            </div>
            <select className="select" style={{ width: 200 }} value={settings.animations} onChange={(e) => patch({ animations: e.target.value as Settings['animations'] })}>
              <option value="full">Плавные</option>
              <option value="reduced">Облегчённые</option>
            </select>
          </div>
          <div className="setting-row">
            <div className="text">
              <b>Потоков загрузки</b>
              <span>Больше — быстрее на хорошем интернете</span>
            </div>
            <NumberInput min={1} max={64} width={90} value={settings.concurrency} onCommit={(concurrency) => void patch({ concurrency })} />
          </div>
        </div>

        <div className="card pad">
          <h3 className="row"><MemoryStick size={17} /> Оптимизация игры</h3>
          <div className="setting-row">
            <div className="text">
              <b>Автоподбор памяти</b>
              <span>Лаунчер сам выделит память по числу модов и объёму ОЗУ (если в сборке не задано вручную)</span>
            </div>
            <Switch on={settings.memoryAuto} onChange={(v) => patch({ memoryAuto: v })} />
          </div>
          <div className="setting-row">
            <div className="text">
              <b>Профиль сборщика мусора (JVM)</b>
              <span>G1 — оптимизированные флаги для ровного FPS; ZGC — почти без фризов на Java 21+ при 8+ ГБ</span>
            </div>
            <select className="select" style={{ width: 200 }} value={settings.jvmPreset} onChange={(e) => patch({ jvmPreset: e.target.value as Settings['jvmPreset'] })}>
              <option value="g1">G1 (рекомендуется)</option>
              <option value="zgc">ZGC (Java 21+)</option>
              <option value="custom">Только свои аргументы</option>
            </select>
          </div>
          <div className="setting-row">
            <div className="text">
              <b>Высокий приоритет игры</b>
              <span>Система отдаёт игре больше процессорного времени</span>
            </div>
            <Switch on={settings.highPriority} onChange={(v) => patch({ highPriority: v })} />
          </div>
          <div className="field" style={{ opacity: settings.memoryAuto ? 0.55 : 1 }}>
            <label>Максимум памяти: {settings.memoryMax} МБ ({(settings.memoryMax / 1024).toFixed(1)} ГБ)</label>
            <input type="range" min={1024} max={maxMem} step={512} value={settings.memoryMax} onChange={(e) => setSettings({ ...settings, memoryMax: parseInt(e.target.value) })} onPointerUp={() => patch({ memoryMax: settings.memoryMax })} onKeyUp={() => patch({ memoryMax: settings.memoryMax })} onBlur={() => patch({ memoryMax: settings.memoryMax })} />
            <span className="hint">В системе {Math.round((info?.totalMem || 0) / 1024)} ГБ ОЗУ</span>
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <div className="field grow">
              <label>Минимум памяти, МБ</label>
              <NumberInput min={256} max={maxMem} value={settings.memoryMin} onCommit={(memoryMin) => void patch({ memoryMin })} />
            </div>
            <div className="field grow">
              <label>Окно игры</label>
              <div className="row">
                <NumberInput min={320} max={16384} value={settings.width} onCommit={(width) => void patch({ width })} />
                ×
                <NumberInput min={240} max={16384} value={settings.height} onCommit={(height) => void patch({ height })} />
              </div>
            </div>
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <label>Дополнительные аргументы JVM</label>
            <textarea className="textarea" defaultValue={settings.jvmArgs} placeholder="добавляются к оптимизированному профилю" onBlur={(e) => patch({ jvmArgs: e.target.value })} />
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <label>Папка данных (версии, библиотеки, сборки)</label>
            <div className="row">
              <input className="input mono" readOnly value={settings.dataDir} />
              <button className="btn icon" title="Открыть" onClick={() => api.openPath(settings.dataDir)}><FolderOpen size={16} /></button>
              <button className="btn" onClick={async () => { const d = await api.openDir(); if (d) { await patch({ dataDir: d }); await refreshInstances(); toast('Папка изменена. Существующие сборки остались в старой папке.') } }}>Изменить</button>
            </div>
          </div>
        </div>

        <div className="card pad">
          <AiSettings settings={settings} patch={patch} />
          <div className="divider" />
          <h3 className="row"><KeyRound size={17} /> CurseForge</h3>
          <div className="small muted" style={{ marginBottom: 10 }}>{settings.hasCurseforgeKey ? 'Ключ сохранён: ' + settings.curseforgeKey : 'Необязателен: без ключа поиск и установка идут через зеркало MCIM. Со своим ключом лаунчер обращается к CurseForge напрямую.'}</div>
          <div className="row">
            <input className="input mono" type="password" placeholder="$2a$10$…" value={cfKey} onChange={(e) => setCfKey(e.target.value)} />
            <button className="btn primary" disabled={!cfKey} onClick={async () => { await patch({ curseforgeKey: cfKey.trim() }); setCfKey(''); toast('Ключ CurseForge сохранён', 'success') }}>Сохранить</button>
          </div>
          <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={() => api.openUrl('https://console.curseforge.com/')}><ExternalLink size={13} /> Получить ключ CurseForge</button>
        </div>

        <div className="card pad">
          <h3 className="row"><GithubIcon size={17} /> Онлайн и обновления</h3>
          <div className="setting-row">
            <div className="text">
              <b>Автообновление</b>
              <span>Новые версии скачиваются из GitHub Releases</span>
            </div>
            <Switch on={settings.autoUpdate} onChange={(v) => patch({ autoUpdate: v })} />
          </div>
          <div className="setting-row">
            <div className="text">
              <b>Статус</b>
              <span>
                {{
                  idle: 'Ожидание',
                  checking: 'Проверка…',
                  available: `Найдена версия ${update.version}, скачивание…`,
                  downloading: `Скачивание ${Math.round((update.progress || 0) * 100)}%`,
                  ready: `Версия ${update.version} готова к установке`,
                  none: 'У вас последняя версия',
                  error: 'Ошибка: ' + update.error,
                  dev: 'Режим разработки — обновления отключены'
                }[update.state]}
              </span>
              {(update.state === 'downloading' || update.state === 'available') && (
                <div className="progress" style={{ marginTop: 8 }}>
                  <div style={{ transform: `scaleX(${update.progress || 0.02})` }} />
                </div>
              )}
            </div>
            {update.state === 'ready' ? (
              <button className="btn primary" onClick={() => api.installUpdate()}>Перезапустить</button>
            ) : (
              <button className="btn" onClick={() => api.checkUpdates()}><RefreshCw size={15} /> Проверить</button>
            )}
          </div>
          <div className="field" style={{ marginTop: 4 }}>
            <label>Свой Azure Client ID для входа Microsoft (необязательно)</label>
            <input className="input mono" defaultValue={settings.msClientId} placeholder="по умолчанию — встроенный" onBlur={(e) => patch({ msClientId: e.target.value.trim() })} />
          </div>
          <div className="field" style={{ marginTop: 12 }}>
            <label>GitHub OAuth Client ID для облака (кнопка «Войти через GitHub»)</label>
            <input className="input mono" defaultValue={settings.githubClientId} placeholder="Ov23li…" onBlur={(e) => patch({ githubClientId: e.target.value.trim() })} />
          </div>
          <div className="row" style={{ marginTop: 14 }}>
            <button className="btn" onClick={() => api.openUrl('https://github.com/KIRILLTAN/aurora-launcher')}><GithubIcon size={15} /> Страница проекта</button>
            <button className="btn ghost" onClick={() => api.openUrl('https://github.com/KIRILLTAN/aurora-launcher/issues')}>Сообщить об ошибке</button>
          </div>
        </div>

        <NetworkCard />
      </div>
    </div>
  )
}
