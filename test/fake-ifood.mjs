// Servidor falso do iFood para testes locais: simula o servidor de autenticação
// (device flow RFC 8628 + refresh + revoke) e os quatro MCPs do gateway
// (transporte streamable HTTP, respostas em JSON e em SSE).
//
// Usado por test/run-test.mjs; nunca é iniciado pelo plugin.

import { createServer } from 'node:http'

const FAKE_TOOLS = {
  user: [
    {
      name: 'getUser',
      description: 'Perfil do usuário autenticado (fake).',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'listAddresses',
      description: 'Endereços salvos do usuário (fake).',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
  discovery: [
    {
      name: 'searchOffers',
      description: 'Busca restaurantes e itens (fake).',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
      },
    },
  ],
  cart: [
    {
      name: 'createCart',
      description: 'Cria carrinho (fake).',
      inputSchema: {
        type: 'object',
        properties: { merchantId: { type: 'string' }, addressId: { type: 'string' } },
      },
    },
    {
      name: 'submitOrder',
      description: 'Submete pedido (fake).',
      inputSchema: {
        type: 'object',
        properties: { cartId: { type: 'string' }, userConsent: { type: 'boolean' } },
      },
    },
  ],
  order: [
    {
      name: 'trackOrder',
      description: 'Acompanha status do pedido (fake).',
      inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
    },
  ],
}

/** Domínios cujo tools/list responde via SSE (exercita o parser SSE do cliente). */
const SSE_DOMAINS = new Set(['user', 'discovery', 'order'])

export async function startFakeIfood() {
  const state = {
    devicePolls: 0,
    pendingApprovals: 1, // quantos polls devolvem authorization_pending antes de aprovar
    refreshCount: 0,
    revokeCount: 0,
    calls: [],
    tokenSeq: 0,
  }

  const sessions = new Set()

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')

    // --- Autenticação -------------------------------------------------------
    if (url.pathname === '/device' && req.method === 'POST') {
      const params = new URLSearchParams(body)
      if (!params.get('client_id')) {
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'client_id ausente' })
      }
      return sendJson(res, 200, {
        device_code: 'device-code-1',
        user_code: 'WQJT-MHTK',
        verification_uri: `http://${req.headers.host}/device`,
        interval: 1,
        expires_in: 120,
      })
    }

    if (url.pathname === '/token' && req.method === 'POST') {
      const params = new URLSearchParams(body)
      const grant = params.get('grant_type')

      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
        state.devicePolls++
        if (state.devicePolls <= state.pendingApprovals) {
          return sendJson(res, 400, { error: 'authorization_pending' })
        }
        state.tokenSeq++
        return sendJson(res, 200, {
          access_token: `at-${state.tokenSeq}`,
          refresh_token: 'rt-1',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: params.get('scope') ?? 'openid',
        })
      }

      if (grant === 'refresh_token') {
        if (!params.get('refresh_token')) {
          return sendJson(res, 400, { error: 'invalid_request' })
        }
        state.refreshCount++
        state.tokenSeq++
        return sendJson(res, 200, {
          access_token: `at-${state.tokenSeq}`,
          refresh_token: 'rt-2', // rotação de refresh token
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'openid',
        })
      }

      return sendJson(res, 400, { error: 'unsupported_grant_type' })
    }

    if (url.pathname === '/revoke' && req.method === 'POST') {
      state.revokeCount++
      return sendJson(res, 200, {})
    }

    // --- Gateway MCP ---------------------------------------------------------
    const domainMatch = url.pathname.match(/^\/v3\/(user|discovery|cart|order)$/)
    if (domainMatch) {
      const domain = domainMatch[1]

      const auth = req.headers.authorization ?? ''
      if (!auth.startsWith('Bearer at-')) {
        return sendJson(res, 401, { error: 'invalid_token', error_description: 'Bearer ausente ou inválido' })
      }

      let message
      try {
        message = JSON.parse(body)
      } catch {
        return sendJson(res, 400, { error: 'invalid_json' })
      }

      // initialize cria a sessão
      if (message.method === 'initialize') {
        const sessionId = `sess-${domain}-${Date.now()}`
        sessions.add(sessionId)
        res.setHeader('mcp-session-id', sessionId)
        res.setHeader('content-type', 'application/json')
        res.statusCode = 200
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: `fake-${domain}`, version: '0.0.1' },
            },
          })
        )
        return
      }

      // demais métodos exigem sessão
      if (!req.headers['mcp-session-id'] || !sessions.has(req.headers['mcp-session-id'])) {
        return sendJson(res, 400, { error: 'bad_request', error_description: 'sessão ausente' })
      }

      if (message.method === 'notifications/initialized') {
        res.statusCode = 202
        return res.end()
      }

      if (message.method === 'tools/list') {
        const tools = FAKE_TOOLS[domain]
        if (SSE_DOMAINS.has(domain)) {
          res.statusCode = 200
          res.setHeader('content-type', 'text/event-stream')
          res.setHeader('cache-control', 'no-cache')
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools } })}\n\n`)
          return res.end()
        }
        return sendJson(res, 200, { jsonrpc: '2.0', id: message.id, result: { tools } })
      }

      if (message.method === 'tools/call') {
        const { name, arguments: args } = message.params ?? {}
        state.calls.push({ domain, name, args })
        const result = {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: true, fake: true, domain, name, args: args ?? {} }),
            },
          ],
        }
        return sendJson(res, 200, { jsonrpc: '2.0', id: message.id, result })
      }

      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Método não suportado: ${message.method}` },
      })
    }

    return sendJson(res, 404, { error: 'not_found' })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  return {
    port,
    state,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        sessions.clear()
        server.close(resolve)
      }),
  }
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(payload))
}

// Permite rodar o servidor falso sozinho: node test/fake-ifood.mjs
if (process.argv[1] && process.argv[1].endsWith('fake-ifood.mjs')) {
  const fake = await startFakeIfood()
  console.log(`Fake iFood rodando em ${fake.baseUrl}`)
}
