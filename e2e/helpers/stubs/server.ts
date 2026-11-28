// The listener every stub under `e2e/helpers/stubs/` runs on (#717): one
// `http.Server` per stub, on its own port, that can go down and come back on
// that same port, so the app's configured origin stays valid across the outage.
//
// `stop()` drops every open socket before it awaits the close. `server.close()`
// alone stops new connections but keeps serving a keep-alive socket the app
// already holds, and its callback waits until that socket ends: a "stopped"
// stub would still answer, and the awaited close could stall until the
// client's idle timeout.

import http from 'node:http'

export type StubHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void

export interface StubServer {
  /** `http://127.0.0.1:<port>`, the same before and after a `restart()`. */
  readonly origin: string
  readonly port: number
  /** True between `stop()` and `restart()`. */
  readonly stopped: boolean
  /** Drops open sockets, then stops listening; the port is free once it resolves. */
  stop(): Promise<void>
  /** Listens again on the same port, retrying while the old listener's port is still held. */
  restart(): Promise<void>
  /** `stop()`, for a spec's cleanup; a no-op on a stopped stub. */
  close(): Promise<void>
}

const LISTEN_RETRIES = 20
const LISTEN_RETRY_MS = 100

function listen(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

export async function startStubServer(handler: StubHandler): Promise<StubServer> {
  let server = http.createServer(handler)
  await listen(server, 0)
  const port = (server.address() as { port: number }).port
  let stopped = false

  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    const closing = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await closing
  }

  const restart = async (): Promise<void> => {
    if (!stopped) return
    for (let attempt = 0; ; attempt++) {
      const next = http.createServer(handler)
      try {
        await listen(next, port)
        server = next
        stopped = false
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'EADDRINUSE' || attempt >= LISTEN_RETRIES) throw err
        await new Promise((r) => setTimeout(r, LISTEN_RETRY_MS))
      }
    }
  }

  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    get stopped() {
      return stopped
    },
    stop,
    restart,
    close: stop
  }
}

/** The request body, read whole. */
export function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function sendJson(
  res: http.ServerResponse,
  code: number,
  value: unknown,
  headers: Record<string, string> = {}
): void {
  res.writeHead(code, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(value))
}
