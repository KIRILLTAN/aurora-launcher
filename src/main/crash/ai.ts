import os from 'os'
import Anthropic from '@anthropic-ai/sdk'
import type { AiProvider, AiStatus, CrashAnalysis, Instance } from '@shared/types'
import { getSettings } from '../settings'
import { listMods } from '../mods'
import { httpFetch, describeNetError } from '../util/net'

/*
 * ИИ-разбор краша. Три источника на выбор:
 *  • LLM7 — облачный, бесплатный без регистрации (есть дневной лимит), можно свой токен для большего лимита;
 *  • Ollama — нейросеть на этом компьютере, ничего не уходит в интернет;
 *  • Claude — по своему ключу Anthropic.
 * Встроенный анализатор (analyzer.ts) работает всегда и без интернета — это запасной вариант.
 * В облако лог отправляется только после явного согласия, а личные данные (имя пользователя Windows
 * в путях, токены, IP-адреса) вырезаются заранее.
 */

const SYSTEM = `Ты — эксперт по Minecraft: Java Edition, модам (Fabric, Quilt, Forge, NeoForge), Java и нативным сбоям.
Тебе присылают лог и краш-репорт игры, запущенной из Aurora Launcher, а также список модов сборки и предварительный автоматический разбор.

Ответь по-русски, в Markdown, коротко и по делу:
## Причина
Одним-двумя предложениями: почему игра закрылась.
## Виноватые моды
Список модов (имя и файл), которые вызвали проблему или конфликтуют друг с другом, и почему. Если моды ни при чём — так и напиши.
## Как исправить
Нумерованные конкретные шаги для игрока (что отключить/обновить/скачать, какую Java выбрать, сколько памяти выделить).

Опирайся только на то, что есть в логах. Не выдумывай имена модов, которых нет в списке или логе. Если уверенности нет — скажи, что проверить.`

const LLM7_URL = 'https://api.llm7.io/v1/chat/completions'
export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434'

/** Сколько текста лога влезает в запрос: у бесплатного LLM7 и локальных моделей окно контекста меньше. */
const BUDGET: Record<AiProvider, { mods: number; report: number; log: number }> = {
  claude: { mods: 20000, report: 60000, log: 60000 },
  llm7: { mods: 4000, report: 9000, log: 9000 },
  ollama: { mods: 4000, report: 12000, log: 12000 }
}

export const PROVIDER_LABEL: Record<AiProvider, string> = { llm7: 'LLM7', ollama: 'Ollama', claude: 'Claude' }

function trim(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, Math.floor(max * 0.35)) + '\n\n[... вырезано ...]\n\n' + text.slice(-Math.floor(max * 0.65))
}

/** Убирает личные данные: имя пользователя в путях, токены доступа, e-mail, IP-адреса. */
export function redact(text: string): string {
  const user = os.userInfo().username
  let t = text
  // имя пользователя ОС — только целым словом в путях и строках вида «user.name=…», чтобы не испортить имена модов
  if (user && user.length >= 3) t = t.replace(new RegExp(`([\\\\/=:]\\s?)${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\\\/\\s"']|$)`, 'gm'), '$1<user>')
  return t
    .replace(/(Setting user: |Logged in as |Username: )\S+/g, '$1<ник>')
    .replace(/([A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/])[^\\/\s"']+/gi, '$1<user>')
    .replace(/(\/(?:home|Users)\/)[^/\s"']+/g, '$1<user>')
    .replace(/(--accessToken|--uuid|--xuid|--clientId|accessToken[=:]\s*)\s*\S+/gi, '$1 <скрыто>')
    .replace(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g, '<токен>')
    .replace(/(Session ID is |token:)[^\s,)]+/gi, '$1<скрыто>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<e-mail>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, (ip) => (/^(127\.|0\.0\.0\.0)/.test(ip) ? ip : '<ip>'))
}

/** Текст запроса — его же пользователь видит перед отправкой. */
export async function buildPrompt(inst: Instance, analysis: CrashAnalysis, javaInfo: string, provider: AiProvider): Promise<string> {
  const b = BUDGET[provider]
  let modsList = 'нет'
  try {
    const mods = await listMods(inst.id)
    if (mods.length) modsList = mods.map((m) => `- ${m.enabled ? '' : '[ОТКЛЮЧЁН] '}${m.name} ${m.version || ''} (${m.id || '?'}, ${m.file})`).join('\n')
  } catch {
    /* нет папки mods */
  }
  const text = [
    `Сборка: ${inst.name}`,
    `Minecraft ${inst.mcVersion}, загрузчик: ${inst.loader}${inst.loaderVersion ? ' ' + inst.loaderVersion : ''}`,
    `Java: ${javaInfo}`,
    `Код выхода: ${analysis.exitCode}`,
    '',
    '<mods>',
    trim(modsList, b.mods),
    '</mods>',
    '',
    '<auto_analysis>',
    analysis.causes.map((c) => `- ${c.title}: ${c.detail}`).join('\n'),
    '</auto_analysis>',
    '',
    '<crash_report>',
    trim(analysis.crashReport || 'нет', b.report),
    '</crash_report>',
    '',
    '<log_tail>',
    trim(analysis.logTail, b.log),
    '</log_tail>'
  ].join('\n')
  return redact(text)
}

const cloud = (p: AiProvider): boolean => p !== 'ollama'

export async function askAi(inst: Instance, analysis: CrashAnalysis, javaInfo: string, consent: boolean): Promise<string> {
  const s = getSettings()
  const provider = s.aiProvider || 'llm7'
  if (!s.aiEnabled) throw new Error('ИИ-разбор выключен в настройках')
  // в интернет — только с согласия (разовое «отправить» или «больше не спрашивать» в настройках)
  if (cloud(provider) && !consent && !s.aiCloudConsent) throw new Error('Нужно согласие на отправку лога в ' + PROVIDER_LABEL[provider])
  const prompt = await buildPrompt(inst, analysis, javaInfo, provider)
  if (provider === 'claude') return askClaude(prompt)
  if (provider === 'ollama') return askOllama(prompt)
  return askLlm7(prompt)
}

// ---------------- LLM7 ----------------

async function askLlm7(prompt: string): Promise<string> {
  const key = getSettings().llm7Key?.trim()
  let res: Response
  try {
    res = await httpFetch(LLM7_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key || 'unused'}` },
      body: JSON.stringify({
        model: 'default',
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: prompt }
        ],
        max_tokens: 1500,
        temperature: 0.2
      }),
      signal: AbortSignal.timeout(120000)
    })
  } catch (e) {
    throw new Error('Нет связи с LLM7: ' + describeNetError(e))
  }
  const body = (await res.json().catch(() => null)) as {
    choices?: { message?: { content?: string } }[]
    error?: { message?: string; code?: string; retry_after?: number }
  } | null
  if (!res.ok || body?.error) {
    const err = body?.error
    if (err?.code === 'quota_exceeded' || res.status === 429 || res.status === 402) {
      const wait = err?.retry_after ? waitText(err.retry_after) : 'позже'
      throw new Error(`Бесплатный лимит LLM7 исчерпан — попробуйте ${wait}, выберите Ollama (на своём ПК) или укажите токен LLM7 в настройках. Встроенный разбор выше работает без лимитов.`)
    }
    if (res.status === 401 || res.status === 403) throw new Error('LLM7 не принял токен — проверьте его в настройках или очистите поле, чтобы работать без токена')
    throw new Error(`Ошибка LLM7 (HTTP ${res.status})${err?.message ? ': ' + err.message.slice(0, 200) : ''}`)
  }
  const text = body?.choices?.[0]?.message?.content?.trim()
  if (!text) throw new Error('LLM7 вернул пустой ответ, попробуйте ещё раз')
  return text
}

function waitText(sec: number): string {
  if (sec < 90) return `через ${Math.max(1, Math.round(sec))} с`
  if (sec < 5400) return `через ${Math.round(sec / 60)} мин`
  return `через ${Math.round(sec / 3600)} ч`
}

// ---------------- Ollama ----------------

function ollamaBase(): string {
  return (getSettings().ollamaUrl?.trim() || OLLAMA_DEFAULT_URL).replace(/\/+$/, '')
}

/** Установленные в Ollama модели (пустой список — Ollama запущена, но моделей нет). */
export async function ollamaModels(): Promise<string[]> {
  let res: Response
  try {
    res = await httpFetch(ollamaBase() + '/api/tags', { signal: AbortSignal.timeout(4000) })
  } catch {
    throw new Error(`Ollama не отвечает по адресу ${ollamaBase()} — установите её с ollama.com и запустите`)
  }
  if (!res.ok) throw new Error(`Ollama ответила HTTP ${res.status}`)
  const body = (await res.json()) as { models?: { name: string }[] }
  return (body.models || []).map((m) => m.name)
}

async function askOllama(prompt: string): Promise<string> {
  const models = await ollamaModels()
  if (!models.length) throw new Error('В Ollama нет ни одной модели. Скачайте, например: ollama pull qwen3:8b')
  const wanted = getSettings().ollamaModel?.trim()
  const model = wanted && models.includes(wanted) ? wanted : models[0]
  let res: Response
  try {
    res = await httpFetch(ollamaBase() + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        // окно контекста по умолчанию у Ollama маленькое — лог бы обрезался
        options: { num_ctx: 16384, temperature: 0.2 },
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: prompt }
        ]
      }),
      // локальная модель на слабом ПК думает долго
      signal: AbortSignal.timeout(600000)
    })
  } catch (e) {
    throw new Error((e as Error)?.name === 'TimeoutError' ? `Модель ${model} не ответила за 10 минут — выберите модель поменьше` : 'Ollama не отвечает: ' + describeNetError(e))
  }
  const body = (await res.json().catch(() => null)) as { message?: { content?: string }; error?: string } | null
  if (!res.ok || body?.error) throw new Error(`Ошибка Ollama (${model}): ${body?.error || 'HTTP ' + res.status}`)
  // у «думающих» моделей рассуждения приходят в тегах <think> — показываем только ответ
  const text = body?.message?.content?.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
  if (!text) throw new Error(`Модель ${model} вернула пустой ответ`)
  return text
}

// ---------------- Claude ----------------

async function askClaude(prompt: string): Promise<string> {
  const s = getSettings()
  if (!s.anthropicKey) throw new Error('Добавьте ключ Claude API в настройках или выберите LLM7/Ollama')
  const client = new Anthropic({ apiKey: s.anthropicKey, fetch: (url, init) => httpFetch(url instanceof Request ? url.url : String(url), init) })
  try {
    const response = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }]
    })
    if (response.stop_reason === 'refusal') {
      throw new Error('ИИ отказался анализировать этот лог. Посмотрите автоматический разбор выше.')
    }
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim()
    if (!text) throw new Error('ИИ вернул пустой ответ')
    return text
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Неверный ключ Claude API — проверьте его в настройках')
    if (e instanceof Anthropic.RateLimitError) throw new Error('Превышен лимит запросов Claude API, попробуйте через минуту')
    if (e instanceof Anthropic.APIConnectionError) throw new Error('Нет соединения с Claude API')
    if (e instanceof Anthropic.APIError) throw new Error(`Ошибка Claude API ${e.status}: ${e.message}`)
    throw e
  }
}

/** Что сейчас доступно — для подсказок в окне краша и в настройках. */
export async function aiStatus(): Promise<AiStatus> {
  const s = getSettings()
  const provider = s.aiProvider || 'llm7'
  const base: AiStatus = { provider, label: PROVIDER_LABEL[provider], enabled: s.aiEnabled, cloud: cloud(provider), consent: !!s.aiCloudConsent, ready: false }
  if (!s.aiEnabled) return { ...base, problem: 'ИИ-разбор выключен в настройках' }
  if (provider === 'claude') return s.anthropicKey ? { ...base, ready: true } : { ...base, problem: 'Не задан ключ Claude API' }
  if (provider === 'ollama') {
    try {
      const models = await ollamaModels()
      if (!models.length) return { ...base, models, problem: 'В Ollama нет моделей (ollama pull qwen3:8b)' }
      const wanted = s.ollamaModel?.trim()
      return { ...base, models, model: wanted && models.includes(wanted) ? wanted : models[0], ready: true }
    } catch (e) {
      return { ...base, problem: (e as Error).message }
    }
  }
  return { ...base, ready: true }
}
