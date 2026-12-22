import { useEffect, useState } from 'react'
import { Search, Download, ExternalLink, Heart, ListFilter, ChevronLeft, ChevronRight, KeyRound } from 'lucide-react'
import type { CatalogItem, CatalogVersion, InstallCompat, Instance, LoaderType } from '@shared/types'
import { api, type CatalogType } from '../api'
import { useStore } from '../store'
import { fmtNum, Modal, Spinner, LOADERS, InstanceIcon, LoaderIcon, loaderLabel, Switch } from '../components/ui'

export default function CatalogPage() {
  const [type, setType] = useState<CatalogType>('modpack')
  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Каталог</h1>
          <p>Модпаки, моды, ресурспаки и шейдеры с Modrinth и CurseForge</p>
        </div>
        <div className="actions">
          <div className="seg">
            {([
              ['modpack', 'Модпаки'],
              ['mod', 'Моды'],
              ['resourcepack', 'Ресурспаки'],
              ['shader', 'Шейдеры']
            ] as [CatalogType, string][]).map(([id, label]) => (
              <button key={id} className={type === id ? 'active' : ''} onClick={() => setType(id)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <CatalogBrowser key={type} type={type} />
    </div>
  )
}

/** Поиск и установка. Без instance — модпаки ставятся как новые сборки; с instance — моды ставятся в неё. */
export function CatalogBrowser({ type, instance, onInstalled }: { type: CatalogType; instance?: Instance; onInstalled?: (inst?: Instance) => void }) {
  const { toast, settings, go, refreshInstances } = useStore()
  const [source, setSource] = useState<'modrinth' | 'curseforge'>('modrinth')
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [versionText, setVersionText] = useState(instance?.mcVersion || '')
  const [gameVersion, setGameVersion] = useState(instance?.mcVersion || '')
  const [loader, setLoader] = useState<LoaderType | ''>(instance && type === 'mod' ? instance.loader : '')
  const [sort, setSort] = useState('relevance')
  const [offset, setOffset] = useState(0)
  const [res, setRes] = useState<{ items: CatalogItem[]; total: number } | null>(null)
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [versionsFor, setVersionsFor] = useState<CatalogItem | null>(null)

  useEffect(() => {
    const t = setTimeout(() => {
      setDebounced(query)
      setGameVersion(versionText)
    }, 350)
    return () => clearTimeout(t)
  }, [query, versionText])
  useEffect(() => setOffset(0), [debounced, source, gameVersion, loader, sort])
  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(undefined)
    api
      .search(source, { query: debounced, type, gameVersion: gameVersion || undefined, loader: (loader || undefined) as LoaderType | undefined, sort, offset })
      .then((r) => alive && setRes(r))
      .catch((e) => alive && (setError(e.message), setRes(null)))
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [source, debounced, type, gameVersion, loader, sort, offset])

  const [pickFor, setPickFor] = useState<{ item: CatalogItem; versionId?: string } | null>(null)

  /** Установка в конкретную сборку с понятным итогом. */
  const installInto = async (target: Instance, item: CatalogItem, opts: { versionId?: string; deps?: boolean; force?: boolean }): Promise<void> => {
    if (type === 'modpack') return
    setBusy((b) => ({ ...b, [item.id]: true }))
    try {
      const r = await api.installProject(item.source, target.id, item.id, type, opts)
      if (r.installed.length) toast(`«${target.name}»: установлено ${r.installed.join(', ')}${r.replaced.length ? ` (заменено: ${r.replaced.join(', ')})` : ''}`, 'success')
      else if (r.skipped.length) toast(`«${item.title}» уже установлен в «${target.name}»`, 'info')
      for (const w of r.warnings) toast(w, 'info')
      // шейдерпак без Iris/Oculus не заработает — ставим их сразу (для Java-сборок)
      if (type === 'shader' && r.installed.length && (target.engine || 'java') === 'java') {
        const st = await api.shaderStatus(target.id)
        if (!st.installed && st.supported) {
          const extra = await api.ensureShaders(target.id)
          if (extra.length) toast(`Для шейдеров добавлено: ${extra.join(', ')}`, 'success')
        } else if (!st.supported && st.reason) toast(st.reason, 'error')
      }
      onInstalled?.()
    } catch (e) {
      const msg = (e as Error).message
      if (msg !== 'Отменено') toast(msg, 'error')
    } finally {
      setBusy((b) => ({ ...b, [item.id]: false }))
    }
  }

  const install = async (item: CatalogItem, versionId?: string): Promise<void> => {
    if (type !== 'modpack') {
      // из общего каталога — спрашиваем, в какую сборку ставить
      if (!instance) return setPickFor({ item, versionId })
      return installInto(instance, item, { versionId })
    }
    setBusy((b) => ({ ...b, [item.id]: true }))
    try {
      const inst = await api.installPack(item.source, item.id, versionId, gameVersion || undefined)
      toast(`Сборка «${inst.name}» установлена`, 'success')
      await refreshInstances()
      onInstalled?.(inst)
      if (!instance) go('instance', inst.id)
    } catch (e) {
      const msg = (e as Error).message
      if (msg !== 'Отменено') toast(msg, 'error')
    } finally {
      setBusy((b) => ({ ...b, [item.id]: false }))
    }
  }

  return (
    <div>
      <div className="row wrap" style={{ marginBottom: 16 }}>
        <div className="seg">
          <button className={source === 'modrinth' ? 'active' : ''} onClick={() => setSource('modrinth')}>Modrinth</button>
          <button className={source === 'curseforge' ? 'active' : ''} onClick={() => setSource('curseforge')}>CurseForge</button>
        </div>
        <div className="search grow" style={{ minWidth: 220 }}>
          <Search size={16} />
          <input className="input" placeholder="Поиск…" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
        </div>
        <input className="input" style={{ width: 120 }} placeholder="Версия MC" value={versionText} onChange={(e) => setVersionText(e.target.value.trim())} />
        {type === 'mod' && (
          <select className="select" style={{ width: 140 }} value={loader} onChange={(e) => setLoader(e.target.value as LoaderType | '')}>
            <option value="">Любой загрузчик</option>
            {LOADERS.filter((l) => l.id !== 'vanilla').map((l) => (
              <option key={l.id} value={l.id}>{l.label}</option>
            ))}
          </select>
        )}
        {source === 'modrinth' && (
          <select className="select" style={{ width: 200 }} value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="relevance">По релевантности</option>
            <option value="downloads">По загрузкам</option>
            <option value="follows">По популярности</option>
            <option value="newest">Новые</option>
            <option value="updated">Обновлённые</option>
          </select>
        )}
      </div>

      {loading && <div className="row muted" style={{ padding: 20 }}><Spinner /> Поиск…</div>}
      {error && <div className="card pad" style={{ color: "var(--danger)" }}>{error}</div>}
      {res && !loading && res.items.length === 0 && <div className="empty"><ListFilter size={40} />Ничего не найдено</div>}
      {res && !loading && (
        <div className="catalog-list">
          {res.items.map((it) => (
            <div key={it.id} className="card catalog-item">
              {it.icon ? <img src={it.icon} loading="lazy" /> : <div className="ph" />}
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="row">
                  <h4 className="ellipsis">{it.title}</h4>
                  {it.author && <span className="small muted ellipsis">от {it.author}</span>}
                </div>
                <div className="desc">{it.description}</div>
                <div className="row wrap" style={{ gap: 6 }}>
                  <span className="chip"><Download size={11} /> {fmtNum(it.downloads)}</span>
                  {it.follows !== undefined && <span className="chip"><Heart size={11} /> {fmtNum(it.follows)}</span>}
                  {it.categories.slice(0, 3).map((c) => <span key={c} className="chip">{c}</span>)}
                </div>
              </div>
              <div className="col" style={{ justifyContent: 'center' }}>
                <button className="btn sm primary" disabled={busy[it.id]} onClick={() => install(it)}>
                  {busy[it.id] ? <Spinner /> : <Download size={14} />} Установить
                </button>
                <button className="btn sm" onClick={() => setVersionsFor(it)}>Версии</button>
                {it.url && <button className="btn sm ghost" onClick={() => api.openUrl(it.url!)}><ExternalLink size={13} /> Сайт</button>}
              </div>
            </div>
          ))}
        </div>
      )}
      {res && res.total > 24 && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 18 }}>
          <button className="btn icon" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 24))}><ChevronLeft size={16} /></button>
          <span className="muted">Страница {offset / 24 + 1} из {Math.ceil(Math.min(res.total, 10000) / 24)}</span>
          <button className="btn icon" disabled={offset + 24 >= Math.min(res.total, 10000 - 24)} onClick={() => setOffset(offset + 24)}><ChevronRight size={16} /></button>
        </div>
      )}

      {pickFor && type !== 'modpack' && (
        <PickInstanceModal
          item={pickFor.item}
          type={type}
          versionId={pickFor.versionId}
          onClose={() => setPickFor(null)}
          onPick={(target, opts) => {
            const it = pickFor.item
            setPickFor(null)
            void installInto(target, it, { ...opts, versionId: pickFor.versionId })
          }}
        />
      )}

      {versionsFor && (
        <VersionsModal
          item={versionsFor}
          mc={type === 'modpack' ? gameVersion : instance?.mcVersion}
          loader={type === 'mod' ? instance?.loader : undefined}
          onClose={() => setVersionsFor(null)}
          onPick={(v) => {
            const it = versionsFor
            setVersionsFor(null)
            install(it, v.id)
          }}
        />
      )}
    </div>
  )
}

const TYPE_WORD: Record<Exclude<CatalogType, 'modpack'>, string> = { mod: 'мод', resourcepack: 'ресурспак', shader: 'шейдер' }

/** «Куда установить?» — только подходящие сборки; несовместимые свёрнуты и ставятся лишь после предупреждения. */
function PickInstanceModal(props: {
  item: CatalogItem
  type: Exclude<CatalogType, 'modpack'>
  versionId?: string
  onClose: () => void
  onPick: (inst: Instance, opts: { deps: boolean; force?: boolean }) => void
}) {
  const { instances } = useStore()
  const [compat, setCompat] = useState<InstallCompat[] | null>(null)
  const [err, setErr] = useState('')
  const [deps, setDeps] = useState(true)
  const [showBad, setShowBad] = useState(false)
  const [confirmForce, setConfirmForce] = useState<string>()
  useEffect(() => {
    api.compat(props.item.source, props.item.id, props.type).then(setCompat).catch((e) => setErr((e as Error).message))
  }, [props.item.id])
  const byId = new Map(instances.map((i) => [i.id, i]))
  const rows = (compat || []).filter((c) => byId.has(c.instanceId))
  const good = rows.filter((c) => c.level !== 'no')
  const bad = rows.filter((c) => c.level === 'no')
  const row = (c: InstallCompat, forceable: boolean) => {
    const inst = byId.get(c.instanceId)!
    return (
      <div key={c.instanceId} className="list-row">
        <InstanceIcon inst={inst} />
        <div className="grow" style={{ minWidth: 0 }}>
          <b className="ellipsis">{inst.name}</b>
          <div className="small muted row" style={{ gap: 6 }}>
            {inst.engine === 'rust' ? 'Rust (Pomme)' : <><LoaderIcon loader={inst.loader} size={12} /> {loaderLabel(inst.loader)}</>} · {inst.mcVersion}
            {c.version && <> · будет {c.version}</>}
          </div>
          {c.reason && <div className="small" style={{ color: c.level === 'no' ? 'var(--danger)' : 'var(--warn)' }}>{c.reason}</div>}
        </div>
        {c.installedSame ? (
          <span className="chip">Уже установлен</span>
        ) : forceable ? (
          confirmForce === c.instanceId ? (
            <button className="btn sm danger" onClick={() => props.onPick(inst, { deps, force: true })}>Точно установить</button>
          ) : (
            <button className="btn sm" onClick={() => setConfirmForce(c.instanceId)}>Всё равно…</button>
          )
        ) : (
          <button className="btn sm primary" onClick={() => props.onPick(inst, { deps })}>
            <Download size={14} /> {c.installed ? 'Обновить' : 'Сюда'}
          </button>
        )}
      </div>
    )
  }
  return (
    <Modal title={`Куда установить ${TYPE_WORD[props.type]} «${props.item.title}»?`} onClose={props.onClose}>
      {!compat && !err && <div className="row muted"><Spinner /> Проверяю совместимость со сборками…</div>}
      {err && <div style={{ color: 'var(--danger)' }}>Не удалось проверить совместимость: {err}</div>}
      {compat && instances.length === 0 && <div className="muted">У вас пока нет сборок — создайте сборку, затем добавьте в неё {TYPE_WORD[props.type]}.</div>}
      {compat && instances.length > 0 && good.length === 0 && (
        <div className="muted" style={{ marginBottom: 10 }}>
          Нет подходящих сборок. {props.type === 'mod' ? 'Создайте сборку с нужной версией Minecraft и загрузчиком.' : 'Создайте сборку с подходящей версией Minecraft.'}
        </div>
      )}
      {props.type === 'mod' && good.length > 0 && (
        <label className="row small" style={{ marginBottom: 10 }}>
          <Switch on={deps} onChange={setDeps} /> Автоматически ставить обязательные зависимости
        </label>
      )}
      <div className="list">{good.map((c) => row(c, false))}</div>
      {bad.length > 0 && (
        <>
          <button className="btn ghost sm" style={{ marginTop: 10 }} onClick={() => setShowBad(!showBad)}>
            {showBad ? 'Скрыть' : 'Показать'} несовместимые ({bad.length})
          </button>
          {showBad && <div className="list" style={{ marginTop: 6 }}>{bad.map((c) => row(c, true))}</div>}
        </>
      )}
    </Modal>
  )
}

function VersionsModal({ item, mc, loader, onClose, onPick }: { item: CatalogItem; mc?: string; loader?: string; onClose: () => void; onPick: (v: CatalogVersion) => void }) {
  const [list, setList] = useState<CatalogVersion[] | null>(null)
  const [err, setErr] = useState<string>()
  useEffect(() => {
    api.catalogVersions(item.source, item.id, mc || undefined, loader).then(setList).catch((e) => setErr(e.message))
  }, [item.id])
  return (
    <Modal title={`Версии: ${item.title}`} onClose={onClose}>
      {!list && !err && <div className="row muted"><Spinner /> Загрузка…</div>}
      {err && <div style={{ color: 'var(--danger)' }}>{err}</div>}
      {list && list.length === 0 && <div className="muted">Нет подходящих версий{mc ? ` для ${mc}` : ''}.</div>}
      <div className="list">
        {list?.map((v) => (
          <div key={v.id} className="list-row">
            <div className="grow">
              <b>{v.name}</b>
              <div className="small muted">
                {v.gameVersions.slice(0, 6).join(', ')} · {v.loaders.join(', ')} · {new Date(v.date).toLocaleDateString('ru-RU')}
              </div>
            </div>
            <button className="btn sm primary" onClick={() => onPick(v)}>Установить</button>
          </div>
        ))}
      </div>
    </Modal>
  )
}
