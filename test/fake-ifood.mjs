// Servidor falso do iFood para testes locais: simula o servidor de autorização
// (authorization code + PKCE + refresh + revoke, como o id.ifood.com.br real) e o
// gateway MCP único (transporte streamable HTTP; tools/list em SSE, tools/call em JSON).
//
// Usado por test/run-test.mjs; nunca é iniciado pelo plugin.

import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

const FAKE_TOOLS = [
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
  {
    name: 'searchOffers',
    description: 'Busca restaurantes e itens (fake).',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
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
  {
    name: 'trackOrder',
    description: 'Acompanha status do pedido (fake).',
    inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
  },
]

const base64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export async function startFakeIfood() {
  const state = {
    refreshCount: 0,
    revokeCount: 0,
    calls: [],
    tokenSeq: 0,
    authorizeCount: 0,
    pkceFailures: 0,
    /** codes emitidos no /authorize → {challenge, redirectUri} */
    codes: new Map(),
  }

  const sessions = new Set()

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')

    // --- Autorização (authorization code + PKCE) ----------------------------
    if (url.pathname === '/authorize' && req.method === 'GET') {
      state.authorizeCount++
      const clientId = url.searchParams.get('client_id')
      const redirectUri = url.searchParams.get('redirect_uri')
      const redirectUriRegistered = url.searchParams.get('redirect_uri')
      const codeChallenge = url.searchParams.get('code_challenge')
      const codeChallengeMethod = url.searchParams.get('code_challenge_method')
      const returnedState = url.searchParams.get('state')

      if (!clientId || !redirectUri || !codeChallenge) {
        return sendJson(res, 400, { error: 'invalid_request' })
      }
      if (codeChallengeMethod !== 'S256') {
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'use PKCE S256' })
      }
      const code = `code-${randomBytes(6).toString('hex')}`
      state.codes.set(code, { challenge: codeChallenge, redirectUri, clientId })
      const location = new URL(redirectUri)
      location.searchParams.set('code', code)
      if (returnedState) location.searchParams.set('state', returnedState)
      res.statusCode = 302
      res.setHeader('location', location.toString())
      return res.end()
    }

    if (url.pathname === '/token' && req.method === 'POST') {
      const params = new URLSearchParams(body)
      const grant = params.get('grant_type')

      if (grant === 'authorization_code') {
        const code = params.get('code')
        const verifier = params.get('code_verifier')
        const redirectUri = params.get('redirect_uri')
        const issued = state.codes.get(code)
        if (!issued) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'código desconhecido' })
        if (issued.redirectUri !== redirectUri) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri não confere' })
        }
        const hash = base64url(createHash('sha256').update(verifier ?? '').digest())
        if (hash !== issued.challenge) {
          state.pkceFailures++
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE não confere' })
        }
        state.codes.delete(code)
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

    // --- Gateway MCP único (marketplace) ------------------------------------
    if (url.pathname === '/marketplace') {
      const auth = req.headers.authorization ?? ''
      if (!auth.startsWith('Bearer at-')) {
        return sendJson(res, 401, {
          error: 'invalid_token',
          error_description: 'Bearer ausente ou inválido',
        })
      }

      let message
      try {
        message = JSON.parse(body)
      } catch {
        return sendJson(res, 400, { error: 'invalid_json' })
      }

      if (message.method === 'initialize') {
        const sessionId = `sess-mkt-${Date.now()}`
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
              serverInfo: { name: 'fake-ifood-marketplace', version: '0.0.1' },
            },
          })
        )
        return
      }

      if (!req.headers['mcp-session-id'] || !sessions.has(req.headers['mcp-session-id'])) {
        return sendJson(res, 400, { error: 'bad_request', error_description: 'sessão ausente' })
      }

      if (message.method === 'notifications/initialized') {
        res.statusCode = 202
        return res.end()
      }

      if (message.method === 'tools/list') {
        // responde via SSE para exercitar o parser SSE do cliente
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream')
        res.setHeader('cache-control', 'no-cache')
        res.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: FAKE_TOOLS } })}\n\n`
        )
        return res.end()
      }

      if (message.method === 'tools/call') {
        const { name, arguments: args } = message.params ?? {}
        state.calls.push({ name, args })
        const result = {
          content: [
            { type: 'text', text: JSON.stringify({ ok: true, fake: true, name, args: args ?? {} }) },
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
