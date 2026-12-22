import { useEffect, useRef, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { Account, Instance, LoaderType } from '@shared/types'
import { api } from '../api'

export const LOADERS: { id: LoaderType; label: string; color: string }[] = [
  { id: 'vanilla', label: 'Vanilla', color: '#7bd88f' },
  { id: 'fabric', label: 'Fabric', color: '#dbb98a' },
  { id: 'quilt', label: 'Quilt', color: '#c79bff' },
  { id: 'forge', label: 'Forge', color: '#8ea6ff' },
  { id: 'neoforge', label: 'NeoForge', color: '#ff9a62' }
]
export const loaderLabel = (l: LoaderType): string => LOADERS.find((x) => x.id === l)?.label || l

/** Иконки загрузчиков: свои SVG в стиле каждого проекта. */
export function LoaderIcon({ loader, size = 22 }: { loader: LoaderType; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 32 32', 'aria-hidden': true, style: { display: 'block', flex: 'none' } } as const
  switch (loader) {
    case 'fabric':
      // свёрток ткани со строчкой
      return (
        <svg {...common}>
          <path d="M7 9.5 16.5 4 25 9l-9.5 5.5z" fill="#efd9b4" />
          <path d="M7 9.5v12l8.5 5v-12z" fill="#c9a36c" />
          <path d="M15.5 14.5v12l9.5-5.5V9z" fill="#a9824f" />
          <path d="M9.5 12.3v7.6M12.5 14v7.6" stroke="#7a5a30" strokeWidth="1.2" strokeDasharray="1.6 1.4" />
          <path d="M18 16.8 22.5 14.2M18 20 22.5 17.4" stroke="#efd9b4" strokeWidth="1.2" strokeDasharray="1.6 1.4" />
        </svg>
      )
    case 'quilt':
      // лоскутное одеяло 2×2
      return (
        <svg {...common}>
          <rect x="4" y="4" width="11" height="11" rx="3" fill="#dcb6ff" />
          <rect x="17" y="4" width="11" height="11" rx="3" fill="#9f6bff" />
          <rect x="4" y="17" width="11" height="11" rx="3" fill="#7b4fe0" />
          <rect x="17" y="17" width="11" height="11" rx="3" fill="#c491ff" />
          <path d="M6.5 9.5h6M19.5 22.5h6" stroke="#fff" strokeOpacity=".7" strokeWidth="1.3" strokeDasharray="1.5 1.3" />
        </svg>
      )
    case 'forge':
      // наковальня
      return (
        <svg {...common}>
          <path d="M3 9h17.5c3.6 0 6.3 1.4 8.5 3.6-2.6.3-5 .9-6.6 2.6-.8.9-1 2-1 3.3V20h-9v-1.5c0-2-1.3-3.4-3.5-4.1C6.4 13.8 4 12.4 3 9z" fill="#9db0ff" />
          <path d="M3 9h17.5c2 0 3.8.4 5.4 1.2H3.7z" fill="#d3dcff" />
          <path d="M10 20h12l2.5 5.5h-17z" fill="#5c6fc2" />
        </svg>
      )
    case 'neoforge':
      // наковальня с искрой
      return (
        <svg {...common}>
          <path d="M3 11h16.5c3.5 0 6 1.3 8 3.4-2.4.3-4.7.9-6.2 2.5-.8.8-1 1.9-1 3.1V21h-8.6v-1.4c0-1.9-1.2-3.2-3.3-3.9C6.2 15.2 3.9 13.9 3 11z" fill="#ffa36e" />
          <path d="M9.2 21h11.6l2.4 5h-16.4z" fill="#d9612c" />
          <path d="M24 2.5l1.2 3.1 3.3.4-2.5 2.1.8 3.2L24 9.6l-2.8 1.7.8-3.2-2.5-2.1 3.3-.4z" fill="#ffd36e" />
        </svg>
      )
    default:
      // блок травы
      return (
        <svg {...common}>
          <path d="M16 3.5 28 10 16 16.5 4 10z" fill="#7bd88f" />
          <path d="M4 10v12.5L16 29V16.5z" fill="#8a5a3b" />
          <path d="M16 16.5V29l12-6.5V10z" fill="#6b4329" />
          <path d="M4 10l12 6.5v3.2L4 13.2zM16 16.5 28 10v3.2l-12 6.5z" fill="#5cbf6f" />
        </svg>
      )
  }
}

/** Значок GitHub (в lucide 1.x логотипы брендов убраны). */
export function GithubIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden style={{ display: 'block', flex: 'none' }}>
      <path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.53-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.75.11 3.04.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.26 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z" />
    </svg>
  )
}

export const ACCOUNT_LABEL: Record<Account['type'], string> = {
  microsoft: 'Microsoft',
  offline: 'Оффлайн',
  elyby: 'Ely.by',
  yggdrasil: 'Authlib'
}

export function fmtNum(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.0', '') + ' млн'
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace('.0', '') + ' тыс'
  return String(n)
}

export function fmtPlaytime(sec = 0): string {
  if (sec < 60) return 'не играли'
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return h ? `${h} ч ${m} мин` : `${m} мин`
}

export function timeAgo(ts?: number): string {
  if (!ts) return 'ещё не запускали'
  const d = (Date.now() - ts) / 1000
  if (d < 60) return 'только что'
  if (d < 3600) return `${Math.floor(d / 60)} мин назад`
  if (d < 86400) return `${Math.floor(d / 3600)} ч назад`
  if (d < 86400 * 30) return `${Math.floor(d / 86400)} дн назад`
  return new Date(ts).toLocaleDateString('ru-RU')
}

/** Открытые окна по порядку: Escape закрывает только верхнее. */
const modalStack: object[] = []

export function Modal(props: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; size?: 'wide' | 'narrow'; icon?: ReactNode }) {
  const [closing, setClosing] = useState(false)
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose
  const self = useRef({})
  useEffect(() => {
    const me = self.current
    modalStack.push(me)
    return () => void modalStack.splice(modalStack.indexOf(me), 1)
  }, [])
  /** Сначала проигрываем анимацию закрытия, потом убираем окно. */
  const close = (): void => {
    if (closing) return
    setClosing(true)
    setTimeout(() => onCloseRef.current(), document.documentElement.classList.contains('reduced-effects') ? 0 : 190)
  }
  useEffect(() => {
    const k = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && modalStack[modalStack.length - 1] === self.current) close()
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  })
  return (
    <div className={`backdrop ${closing ? 'closing' : ''}`} onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className={`modal ${props.size || ''}`}>
        <div className="modal-head">
          {props.icon}
          <h2>{props.title}</h2>
          <button className="btn ghost icon close" onClick={close}>
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  )
}

export function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return <button className={`switch ${on ? 'on' : ''}`} onClick={() => onChange(!on)} />
}

/** Число: печатать можно свободно, сохраняется готовое значение — по Enter или при выходе из поля. */
export function NumberInput({ value, min, max, width, onCommit }: { value: number; min: number; max: number; width?: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])
  const commit = (): void => {
    const n = parseInt(text)
    const v = Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : value
    setText(String(v))
    if (v !== value) onCommit(v)
  }
  return <input className="input" type="number" min={min} max={max} style={width ? { width } : undefined} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
}

/** Голова игрока, нарисованная из текстуры скина (лицо + слой шапки). */
export function SkinHead({ src, size = 40, className = '' }: { src?: string; size?: number; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = ref.current
    if (!c) return
    const ctx = c.getContext('2d')!
    ctx.imageSmoothingEnabled = false
    ctx.clearRect(0, 0, 8, 8)
    if (!src) {
      drawDefaultHead(ctx)
      return
    }
    let alive = true
    const img = new Image()
    img.onload = () => {
      if (!alive) return
      ctx.clearRect(0, 0, 8, 8)
      ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8)
      ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8)
    }
    img.onerror = () => alive && drawDefaultHead(ctx)
    img.src = src
    return () => {
      alive = false
    }
  }, [src])
  return <canvas ref={ref} width={8} height={8} className={`avatar ${className}`} style={{ width: size, height: size }} />
}

function drawDefaultHead(ctx: CanvasRenderingContext2D): void {
  ctx.fillStyle = '#6b4a2f'
  ctx.fillRect(0, 0, 8, 8)
  ctx.fillStyle = '#c99a72'
  ctx.fillRect(0, 2, 8, 6)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(1, 4, 2, 1)
  ctx.fillRect(5, 4, 2, 1)
  ctx.fillStyle = '#3b6cd8'
  ctx.fillRect(2, 4, 1, 1)
  ctx.fillRect(5, 4, 1, 1)
  ctx.fillStyle = '#8a5a3c'
  ctx.fillRect(3, 6, 2, 1)
}

const skinCache = new Map<string, Promise<string>>()
/** Загружает скин аккаунта через main-процесс (обход CORS). */
export function useSkin(account?: Account): string | undefined {
  const [data, setData] = useState<string>()
  useEffect(() => {
    setData(undefined)
    if (!account?.skinUrl) return
    let alive = true
    let p = skinCache.get(account.skinUrl)
    if (!p) {
      p = api.fetchImage(account.skinUrl)
      skinCache.set(account.skinUrl, p)
      p.catch(() => skinCache.delete(account.skinUrl!))
    }
    p.then((d) => alive && setData(d)).catch(() => undefined)
    return () => {
      alive = false
    }
  }, [account?.skinUrl])
  return data
}

export function AccountAvatar({ account, size = 40 }: { account?: Account; size?: number }) {
  const skin = useSkin(account)
  return <SkinHead src={skin} size={size} />
}

export function InstanceIcon({ inst, size }: { inst: Pick<Instance, 'name' | 'icon'>; size?: 'lg' }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [inst.icon])
  return (
    <div className={`inst-icon ${size || ''}`}>
      {inst.icon && !broken ? <img src={inst.icon} onError={() => setBroken(true)} /> : inst.name.slice(0, 1).toUpperCase()}
    </div>
  )
}

/** Мини-рендер Markdown без innerHTML: заголовки, списки, жирный, код. */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  const lines = text.split(/\r?\n/)
  let list: { ordered: boolean; items: string[] } | null = null
  let code: string[] | null = null
  const flush = (): void => {
    if (list) {
      const items = list.items.map((t, i) => <li key={i}>{inline(t)}</li>)
      blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>)
      list = null
    }
  }
  for (const line of lines) {
    if (line.startsWith('```')) {
      if (code) {
        blocks.push(<pre key={blocks.length}><code>{code.join('\n')}</code></pre>)
        code = null
      } else {
        flush()
        code = []
      }
      continue
    }
    if (code) {
      code.push(line)
      continue
    }
    const h = /^(#{1,4})\s+(.*)/.exec(line)
    const ul = /^\s*[-*•]\s+(.*)/.exec(line)
    const ol = /^\s*\d+[.)]\s+(.*)/.exec(line)
    if (h) {
      flush()
      blocks.push(<h3 key={blocks.length}>{inline(h[2])}</h3>)
    } else if (ul || ol) {
      const ordered = !!ol
      if (!list || list.ordered !== ordered) {
        flush()
        list = { ordered, items: [] }
      }
      list.items.push((ul || ol)![1])
    } else if (line.trim()) {
      flush()
      blocks.push(<p key={blocks.length}>{inline(line)}</p>)
    } else flush()
  }
  flush()
  // ответ могли оборвать посреди блока кода — его строки тоже показываем
  if (code) blocks.push(<pre key={blocks.length}><code>{(code as string[]).join('\n')}</code></pre>)
  return <div className="md selectable">{blocks}</div>
}

function inline(t: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(t))) {
    if (m.index > last) out.push(t.slice(last, m.index))
    const s = m[0]
    if (s.startsWith('**')) out.push(<b key={m.index}>{s.slice(2, -2)}</b>)
    else if (s.startsWith('`')) out.push(<code key={m.index}>{s.slice(1, -1)}</code>)
    else {
      const lm = /\[([^\]]+)\]\(([^)]+)\)/.exec(s)!
      out.push(
        <a key={m.index} href="#" onClick={(e) => (e.preventDefault(), api.openUrl(lm[2]))}>
          {lm[1]}
        </a>
      )
    }
    last = m.index + s.length
  }
  if (last < t.length) out.push(t.slice(last))
  return out
}

export function Spinner({ lg }: { lg?: boolean }) {
  return <div className={`spinner ${lg ? 'lg' : ''}`} />
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): { data?: T; error?: string; loading: boolean; reload: () => void } {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true })
  const [n, setN] = useState(0)
  useEffect(() => {
    let alive = true
    setState((s) => ({ ...s, loading: true, error: undefined }))
    fn()
      .then((data) => alive && setState({ data, loading: false }))
      .catch((e) => alive && setState({ error: (e as Error).message, loading: false }))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n])
  return { ...state, reload: () => setN((x) => x + 1) }
}
