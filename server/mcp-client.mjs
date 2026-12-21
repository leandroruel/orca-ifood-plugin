// Cliente MCP mínimo sobre o transporte "streamable HTTP" do Model Context Protocol.
//
// Fala com o gateway agêntico do iFood (https://api-mcp.ifood.com.br/v3/<dominio>):
//   - POST de JSON-RPC 2.0 com Accept: application/json, text/event-stream
//   - resposta em JSON puro ou em SSE (event-stream)
//   - sessão via header mcp-session-id (reinicializa em 404/400 de sessão expirada)
//   - 401 dispara refresh do token e uma única repetição da chamada
//
// Sem dependências externas: usa apenas fetch nativo do Node (>= 18).

import { VERSION } from './config.mjs'

export const MCP_PROTOCOL_VERSION = '2025-06-18'

export class McpHttpError extends Error {
  constructor(status, detail) {
    super(`HTTP ${status}${detail ? `: ${detail}` : ''}`)
    this.name = 'McpHttpError'
    this.status = status
  }
}

export class McpProtocolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'McpProtocolError'
  }
}

export class StreamableMcpClient {
  /**
   * @param {object} opts
   * @param {string} opts.name Identificador do domínio (user/discovery/cart/order), usado em logs.
   * @param {string} opts.url Endpoint streamable HTTP do MCP.
   * @param {(opts?: {forceRefresh?: boolean}) => Promise<string>} opts.getToken Provedor de access token.
   * @param {number} [opts.timeoutMs]
   * @param {(msg: string) => void} [opts.log]
   */
  constructor({ name, url, getToken, timeoutMs = 120_000, log = () => {} }) {
    this.name = name
    this.url = url
    this.getToken = getToken
    this.timeoutMs = timeoutMs
    this.log = log
    this.sessionId = null
    this.protocolVersion = MCP_PROTOCOL_VERSION
    this.initialized = false
    this.nextId = 1
  }

  reset() {
    this.sessionId = null
    this.initialized = false
  }

  async _post(body, { expectResponse = true } = {}) {
    const token = await this.getToken()
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId

    let res
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new Error(`Falha de rede ao falar com o MCP ${this.name}: ${error.message}`)
    }

    const sessionId = res.headers.get('mcp-session-id')
    if (sessionId) this.sessionId = sessionId

    if (!res.ok) {
      let detail = ''
      try {
        detail = (await res.text()).slice(0, 300).replace(/\s+/g, ' ')
      } catch {
        // corpo indisponível
      }
      throw new McpHttpError(res.status, detail)
    }

    if (!expectResponse || res.status === 202 || res.status === 204) return null

    const contentType = res.headers.get('content-type') ?? ''
    if (contentType.includes('text/event-stream')) {
      return await this._readSse(res, body.id)
    }
    const text = await res.text()
    if (!text.trim()) return null
    try {
      return JSON.parse(text)
    } catch {
      throw new McpProtocolError(
        `O MCP ${this.name} respondeu algo que não é JSON nem SSE: ${text.slice(0, 200)}`
      )
    }
  }

  /** Lê um stream SSE e resolve a mensagem cuja resposta bate com `wantId`. */
  async _readSse(res, wantId) {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        let separator
        while ((separator = findChunkEnd(buffer)) >= 0) {
          const chunk = buffer.slice(0, separator)
          buffer = buffer.slice(separator + chunkSeparatorLength(buffer, separator))
          const dataLines = chunk
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
          if (dataLines.length === 0) continue
          const payload = dataLines.join('\n')
          if (payload === '[DONE]') continue

          let message
          try {
            message = JSON.parse(payload)
          } catch {
            continue
          }
          if (wantId !== undefined && message.id === wantId) {
            try {
              await reader.cancel()
            } catch {
              // já encerrado
            }
            return message
          }
          // notificações não solicitadas são ignoradas por enquanto
        }
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    }
    throw new McpProtocolError(`O MCP ${this.name} fechou o stream sem responder à requisição`)
  }

  async ensureSession() {
    if (this.initialized) return
    const id = this.nextId++
    const response = await this._post({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: { name: 'orca-ifood-plugin', version: VERSION },
      },
    })
    if (response?.error) {
      throw new McpProtocolError(
        `initialize no MCP ${this.name} falhou: ${response.error.message}`
      )
    }
    if (response?.result?.protocolVersion) {
      this.protocolVersion = response.result.protocolVersion
    }
    this.initialized = true
    // notificação obrigatória após o initialize; alguns gateways respondem 202
    await this._post({ jsonrpc: '2.0', method: 'notifications/initialized' }, {
      expectResponse: false,
    }).catch(() => {})
  }

  /** Lista ferramentas (com paginação opcional por cursor). */
  async listTools() {
    return await this._withRetry(async () => {
      await this.ensureSession()
      const id = this.nextId++
      const response = await this._post({
        jsonrpc: '2.0',
        id,
        method: 'tools/list',
        params: {},
      })
      if (response?.error) {
        throw new McpProtocolError(`tools/list no MCP ${this.name} falhou: ${response.error.message}`)
      }
      return response?.result ?? { tools: [] }
    })
  }

  /** Chama uma ferramenta remota e retorna o resultado MCP cru. */
  async callTool(name, args) {
    return await this._withRetry(async () => {
      await this.ensureSession()
      const id = this.nextId++
      const response = await this._post({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args ?? {} },
      })
      if (response?.error) {
        const error = new Error(response.error.message)
        error.code = response.error.code
        throw error
      }
      return response?.result
    })
  }

  /**
   * Repete a chamada uma vez em casos recuperáveis:
   * 401 → força refresh do token; 400/404 com sessão → reinicializa a sessão.
   */
  async _withRetry(fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn()
      } catch (error) {
        const recoverable =
          error instanceof McpHttpError &&
          ((error.status === 401 && attempt === 0) ||
            ((error.status === 400 || error.status === 404) && this.sessionId && attempt === 0))
        if (!recoverable) throw error
        if (error.status === 401) {
          this.log(`[ifood] MCP ${this.name}: token rejeitado, renovando`)
          await this.getToken({ forceRefresh: true })
        } else {
          this.log(`[ifood] MCP ${this.name}: sessão expirada (${error.status}), reinicializando`)
          this.reset()
        }
      }
    }
  }
}

// SSE: eventos são separados por linha em branco (\n\n). Alguns servidores usam \r\n.
function findChunkEnd(buffer) {
  const lf = buffer.indexOf('\n\n')
  const crlf = buffer.indexOf('\r\n\r\n')
  if (lf === -1 && crlf === -1) return -1
  if (lf === -1) return crlf
  if (crlf === -1) return lf
  return Math.min(lf, crlf)
}

function chunkSeparatorLength(buffer, separator) {
  return buffer.startsWith('\r\n\r\n', separator) ? 4 : 2
}
