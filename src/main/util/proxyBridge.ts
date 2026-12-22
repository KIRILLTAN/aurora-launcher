import http from 'http'
import net from 'net'

/*
 * Локальный мост к прокси с логином и паролем. Chromium (net.fetch) не подставляет логин к запросам
 * лаунчера, а авторизацию SOCKS5 не поддерживает совсем. Поэтому лаунчер ходит на 127.0.0.1,
 * а мост добавляет логин и пароль и передаёт соединение дальше. Слушает только этот компьютер.
 */

export interface UpstreamProxy {
  type: 'http' | 'socks5'
  host: string
  port: number
  user: string
  pass: string
}

const CONNECT_TIMEOUT = 20_000

let server: http.Server | null = null
let upstream: UpstreamProxy | null = null
const sockets = new Set<net.Socket>()

const basic = (p: UpstreamProxy): string => 'Basic ' + Buffer.from(`${p.user}:${p.pass}`).toString('base64')

function connectUpstream(p: UpstreamProxy): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: p.host, port: p.port })
    const timer = setTimeout(() => s.destroy(new Error('Прокси не отвечает')), CONNECT_TIMEOUT)
    s.once('connect', () => {
      clearTimeout(timer)
      s.off('error', reject)
      resolve(s)
    })
    s.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
  })
}

/** Читает из сокета, пока parse не вернёт длину разобранного ответа; лишнее возвращается в поток. */
function readUntil(s: net.Socket, parse: (buf: Buffer) => number | null): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => finish(new Error('Прокси не отвечает')), CONNECT_TIMEOUT)
    const finish = (err: Error | null, used = 0): void => {
      clearTimeout(timer)
      s.off('data', onData)
      s.off('error', onError)
      s.off('close', onClose)
      s.pause()
      if (err) return reject(err)
      if (buf.length > used) s.unshift(buf.subarray(used))
      resolve(buf.subarray(0, used))
    }
    const onError = (e: Error): void => finish(e)
    const onClose = (): void => finish(new Error('Прокси закрыл соединение'))
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d])
      if (buf.length > 65536) return finish(new Error('Непонятный ответ прокси'))
      const used = parse(buf)
      if (used !== null) finish(null, used)
    }
    s.on('data', onData)
    s.on('error', onError)
    s.on('close', onClose)
    s.resume()
  })
}

class ProxyRefused extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

/** Туннель до host:port через прокси. */
async function tunnel(p: UpstreamProxy, host: string, port: number): Promise<net.Socket> {
  const s = await connectUpstream(p)
  try {
    if (p.type === 'http') {
      const target = `${host.includes(':') ? `[${host}]` : host}:${port}`
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${basic(p)}\r\nProxy-Connection: keep-alive\r\n\r\n`)
      const head = (await readUntil(s, (b) => (b.indexOf('\r\n\r\n') < 0 ? null : b.indexOf('\r\n\r\n') + 4))).toString('latin1')
      const status = parseInt(/^HTTP\/1\.\d (\d{3})/.exec(head)?.[1] || '0')
      if (status !== 200) throw new ProxyRefused(status, status === 407 ? 'Прокси не принял логин или пароль' : `Прокси отказал: HTTP ${status}`)
      return s
    }
    // SOCKS5 (RFC 1928) с логином и паролем (RFC 1929)
    s.write(Buffer.from([5, 2, 0, 2]))
    const hello = await readUntil(s, (b) => (b.length < 2 ? null : 2))
    if (hello[0] !== 5 || (hello[1] !== 0 && hello[1] !== 2)) throw new ProxyRefused(407, 'SOCKS5: способ входа не поддерживается')
    if (hello[1] === 2) {
      const u = Buffer.from(p.user).subarray(0, 255)
      const w = Buffer.from(p.pass).subarray(0, 255)
      s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([w.length]), w]))
      const r = await readUntil(s, (b) => (b.length < 2 ? null : 2))
      if (r[1] !== 0) throw new ProxyRefused(407, 'Прокси не принял логин или пароль')
    }
    // имя сайта разрешает сам прокси: так не нужен DNS, который может быть заблокирован
    const name = Buffer.from(host)
    s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]))
    const rep = await readUntil(s, (b) => {
      if (b.length < 5) return null
      const need = b[3] === 1 ? 10 : b[3] === 4 ? 22 : 7 + b[4]
      return b.length < need ? null : need
    })
    if (rep[1] !== 0) throw new ProxyRefused(502, `SOCKS5: отказ ${rep[1]}`)
    return s
  } catch (e) {
    s.destroy()
    throw e
  }
}

function splitTarget(t: string, defPort: number): { host: string; port: number } {
  const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(t)
  return { host: m?.[1] || m?.[2] || t, port: parseInt(m?.[3] || '') || defPort }
}

function onConnect(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
  client.on('error', () => client.destroy())
  const p = upstream
  if (!p) return void client.destroy()
  const { host, port } = splitTarget(req.url || '', 443)
  tunnel(p, host, port).then(
    (s) => {
      if (client.destroyed) return void s.destroy()
      track(s)
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) s.write(head)
      s.on('error', () => client.destroy())
      s.on('close', () => client.destroy())
      client.on('close', () => s.destroy())
      s.pipe(client)
      client.pipe(s)
    },
    (e: Error) => {
      console.warn('[proxy]', e.message)
      // 407 Chromium понял бы как запрос пароля у моста — отвечаем обычным отказом
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
    }
  )
}

/** Обычные http://-запросы (без туннеля). */
function onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const p = upstream
  const fail = (): void => {
    if (!res.headersSent) res.writeHead(502)
    res.end()
  }
  let url: URL
  try {
    url = new URL(req.url || '')
  } catch {
    return fail()
  }
  if (!p || url.protocol !== 'http:') return fail()
  const headers = { ...req.headers }
  delete headers['proxy-connection']
  const send = (opts: http.RequestOptions): void => {
    const out = http.request({ method: req.method, ...opts }, (r) => {
      res.writeHead(r.statusCode || 502, r.headers)
      r.pipe(res)
    })
    out.on('error', fail)
    res.on('close', () => out.destroy())
    req.pipe(out)
  }
  if (p.type === 'http') return send({ host: p.host, port: p.port, path: req.url, headers: { ...headers, 'proxy-authorization': basic(p) } })
  tunnel(p, url.hostname, parseInt(url.port) || 80).then((s) => {
    track(s)
    send({ createConnection: () => s, path: url.pathname + url.search, headers: { ...headers, connection: 'close' } })
  }, fail)
}

function track(s: net.Socket): void {
  sockets.add(s)
  s.on('close', () => sockets.delete(s))
}

/** Запускает мост (или переключает работающий на другой прокси) и возвращает его порт. */
export function startProxyBridge(p: UpstreamProxy): Promise<number> {
  upstream = p
  for (const s of sockets) s.destroy()
  if (server) return Promise.resolve((server.address() as net.AddressInfo).port)
  return new Promise((resolve, reject) => {
    const s = http.createServer(onRequest)
    s.on('connect', onConnect)
    s.on('connection', track)
    s.on('clientError', (_e, sock) => sock.destroy())
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      server = s
      s.unref()
      resolve((s.address() as net.AddressInfo).port)
    })
  })
}

export function stopProxyBridge(): void {
  upstream = null
  server?.close()
  server = null
  for (const s of sockets) s.destroy()
}
