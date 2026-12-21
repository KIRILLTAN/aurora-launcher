import type { CustomTheme } from '@shared/types'

/*
 * Свои цвета интерфейса. Чтобы текст оставался читаемым, фон и панели принудительно
 * затемняются, а цвет текста на кнопке выбирается по её яркости.
 */

export const DEFAULT_THEME: CustomTheme = {
  a1: '#3dffb0',
  a2: '#38c6ff',
  a3: '#a477ff',
  bg: '#050816',
  panel: '#111732',
  border: '#ffffff',
  button: '#38c6ff',
  highlight: '#38c6ff'
}

const HEX = /^#[0-9a-f]{6}$/i

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function toHex([r, g, b]: number[]): string {
  return '#' + [r, g, b].map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, '0')).join('')
}

/** Относительная яркость по WCAG (0 — чёрный, 1 — белый). */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Затемнить цвет, пока его яркость не станет не выше max (сохраняя оттенок). */
export function darkenTo(hex: string, max: number): string {
  let c = rgb(hex)
  for (let i = 0; i < 40 && luminance(toHex(c)) > max; i++) c = c.map((v) => v * 0.88) as [number, number, number]
  return toHex(c)
}

export function sanitizeTheme(t: Partial<CustomTheme> | undefined): CustomTheme {
  const out = { ...DEFAULT_THEME }
  for (const k of Object.keys(out) as (keyof CustomTheme)[]) {
    const v = t?.[k]
    if (typeof v === 'string' && HEX.test(v)) out[k] = v.toLowerCase()
  }
  // фон и панели — тёмные, иначе светлый текст интерфейса станет нечитаемым
  out.bg = darkenTo(out.bg, 0.012)
  out.panel = darkenTo(out.panel, 0.05)
  return out
}

/** Применить свои цвета поверх стандартной темы (или убрать их). */
export function applyCustomTheme(root: HTMLElement, theme: CustomTheme | null): void {
  const vars = ['--a1', '--a2', '--a3', '--bg', '--bg-2', '--panel', '--panel-strong', '--border', '--border-strong', '--btn', '--btn-text', '--hl', '--glow']
  if (!theme) {
    for (const v of vars) root.style.removeProperty(v)
    return
  }
  const t = sanitizeTheme(theme)
  const [pr, pg, pb] = rgb(t.panel)
  const [br, bgc, bb] = rgb(t.border)
  const set = (k: string, v: string): void => root.style.setProperty(k, v)
  set('--a1', t.a1)
  set('--a2', t.a2)
  set('--a3', t.a3)
  set('--bg', t.bg)
  set('--bg-2', toHex(rgb(t.bg).map((v) => v + 6)))
  set('--panel', `rgba(${pr}, ${pg}, ${pb}, 0.58)`)
  set('--panel-strong', `rgba(${pr}, ${pg}, ${pb}, 0.86)`)
  set('--border', `rgba(${br}, ${bgc}, ${bb}, 0.075)`)
  set('--border-strong', `rgba(${br}, ${bgc}, ${bb}, 0.14)`)
  set('--btn', t.button)
  set('--btn-text', luminance(t.button) > 0.35 ? '#06101f' : '#ffffff')
  set('--hl', t.highlight)
  set('--glow', `color-mix(in srgb, ${t.bg} 70%, ${t.a3})`)
}
