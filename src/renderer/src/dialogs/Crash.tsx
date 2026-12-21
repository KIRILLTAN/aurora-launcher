import { useEffect, useState } from 'react'
import type { AiStatus } from '@shared/types'
import { AlertOctagon, Sparkles, Copy, Puzzle, Play, FolderOpen, Settings, Wrench, ShieldCheck, Eye } from 'lucide-react'
import { api } from '../api'
import { useStore } from '../store'
import { Modal, Markdown, Spinner } from '../components/ui'

export default function CrashDialog() {
  const { crash, setCrash, instances, play, go, toast } = useStore()
  const [ai, setAi] = useState<string>()
  const [aiErr, setAiErr] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [showLog, setShowLog] = useState(false)
  const [status, setStatus] = useState<AiStatus>()
  const [consentOpen, setConsentOpen] = useState(false)
  const [preview, setPreview] = useState<string>()
  const { setSettings } = useStore()
  useEffect(() => {
    setAi(undefined)
    setAiErr(undefined)
    setConsentOpen(false)
    setPreview(undefined)
    if (crash) api.aiStatus().then(setStatus).catch(() => setStatus(undefined))
  }, [crash])
  if (!crash) return null
  const inst = instances.find((i) => i.id === crash.instanceId)
  const close = (): void => setCrash(undefined)

  const ask = async (consent = false, remember = false): Promise<void> => {
    // в интернет лог уходит только после согласия
    if (status?.cloud && !status.consent && !consent) {
      setConsentOpen(true)
      return
    }
    setConsentOpen(false)
    setLoading(true)
    setAiErr(undefined)
    try {
      if (remember) {
        setSettings(await api.updateSettings({ aiCloudConsent: true }))
        setStatus((st) => (st ? { ...st, consent: true } : st))
      }
      setAi(await api.askAi(crash.instanceId, crash, crash.java || 'неизвестно', consent || remember))
    } catch (e) {
      setAiErr((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <Modal
      title={crash.title}
      icon={<AlertOctagon size={22} color="var(--danger)" />}
      size="wide"
      onClose={close}
      footer={
        <>
          <button className="btn ghost" onClick={() => navigator.clipboard.writeText(`${crash.crashReport || ''}\n\n${crash.logTail}`).then(() => toast('Лог скопирован'))}>
            <Copy size={15} /> Копировать лог
          </button>
          <button className="btn ghost" onClick={() => api.openInstanceFolder(crash.instanceId, 'crash-reports')}>
            <FolderOpen size={15} /> Краш-репорты
          </button>
          <span className="grow" />
          {inst && inst.loader !== 'vanilla' && (
            <button className="btn" onClick={() => { close(); go('instance', crash.instanceId) }}>
              <Puzzle size={15} /> К модам
            </button>
          )}
          <button className="btn primary" onClick={() => { close(); play(crash.instanceId) }}>
            <Play size={15} fill="currentColor" /> Запустить снова
          </button>
        </>
      }
    >
      <div className="col" style={{ gap: 14 }}>
        <div className="muted">
          {inst?.name} · Minecraft {inst?.mcVersion} · {crash.summary}
        </div>

        {crash.suspectedMods.length > 0 && (
          <div className="row wrap">
            <b>Подозреваемые моды:</b>
            {crash.suspectedMods.map((m) => (
              <span key={m} className="chip danger">{m}</span>
            ))}
          </div>
        )}

        {crash.causes.map((c, i) => (
          <div key={i} className={`cause ${c.severity}`}>
            <Wrench size={20} color={c.severity === 'high' ? 'var(--danger)' : c.severity === 'medium' ? 'var(--warn)' : 'var(--muted)'} style={{ flex: 'none', marginTop: 2 }} />
            <div className="grow">
              <h4>{c.title}</h4>
              <pre className="selectable">{c.detail}</pre>
              {c.fix && <div className="fix"><b>Как исправить:</b> {c.fix}</div>}
            </div>
          </div>
        ))}

        <div className="ai-box">
          <div className="row" style={{ marginBottom: ai || aiErr ? 10 : 0 }}>
            <Sparkles size={20} color="var(--a2)" />
            <div className="grow">
              <b>ИИ-разбор краша{status ? ` · ${status.label}` : ''}</b>
              <div className="small muted">
                {!status
                  ? 'Проверяю, какой ИИ доступен…'
                  : status.ready
                    ? status.cloud
                      ? `Нейросеть ${status.label} прочитает лог, краш-репорт и список модов и объяснит, что конфликтует`
                      : `Локальная модель ${status.model} на этом компьютере — в интернет ничего не уходит`
                    : status.problem}
              </div>
            </div>
            {crash.aiAvailable && status?.ready ? (
              <button className="btn primary" disabled={loading || consentOpen} onClick={() => ask()}>
                {loading ? <Spinner /> : <Sparkles size={15} />} {ai ? 'Спросить ещё раз' : 'Спросить ИИ'}
              </button>
            ) : (
              <button className="btn" onClick={() => { close(); go('settings') }}>
                <Settings size={15} /> Настроить ИИ
              </button>
            )}
          </div>
          {consentOpen && status && (
            <div className="col" style={{ gap: 8, marginBottom: 10 }}>
              <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
                <ShieldCheck size={18} color="var(--warn)" style={{ flex: 'none', marginTop: 2 }} />
                <span className="small">
                  Для разбора в {status.label} в интернет будут отправлены: последние строки лога, краш-репорт, список модов и версии игры, загрузчика и Java.
                  Имя пользователя в путях, ник, токены, e-mail и IP-адреса заранее вырезаются. Без вашего согласия ничего не отправляется.
                </span>
              </div>
              <div className="row wrap" style={{ gap: 8 }}>
                <button className="btn primary sm" onClick={() => ask(true)}>Отправить</button>
                <button className="btn sm" onClick={() => ask(true, true)}>Отправлять без вопроса</button>
                <button className="btn ghost sm" onClick={async () => setPreview(preview ? undefined : await api.aiPreview(crash.instanceId, crash, crash.java || 'неизвестно'))}>
                  <Eye size={14} /> {preview ? 'Скрыть' : 'Что именно уйдёт'}
                </button>
                <button className="btn ghost sm" onClick={() => setConsentOpen(false)}>Отмена</button>
              </div>
              {preview && <div className="console selectable" style={{ height: 220 }}>{preview}</div>}
            </div>
          )}
          {loading && <div className="muted small">Анализирую лог… {status?.provider === 'ollama' ? 'локальная модель может думать несколько минут.' : 'это займёт до минуты.'}</div>}
          {aiErr && <div style={{ color: 'var(--danger)' }}>{aiErr}</div>}
          {ai && <Markdown text={ai} />}
        </div>

        <button className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => setShowLog(!showLog)}>
          {showLog ? 'Скрыть лог' : 'Показать последние строки лога'}
        </button>
        {showLog && <div className="console" style={{ height: 300 }}>{crash.crashReport ? crash.crashReport.slice(0, 20000) : crash.logTail}</div>}
      </div>
    </Modal>
  )
}
