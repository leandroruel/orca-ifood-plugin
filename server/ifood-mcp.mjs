#!/usr/bin/env node
// Servidor MCP (stdio) do plugin iFood para o Orca.
//
// O Orca inicia este processo (via `npx -y github:leandroruel/orca-ifood-plugin`,
// declarado em orca-plugin.json → contributes.mcpServers) e os agentes o usam
// como qualquer outro servidor MCP.
//
// Superfície de ferramentas:
//   - 3 meta-ferramentas: ifood_connect, ifood_status, ifood_disconnect
//   - as ferramentas do gateway MCP do iFood (User, Discovery, Cart e Order num MCP
//     só), descobertas em tempo de execução via tools/list e roteadas ao gateway.
//
// Transporte: JSON-RPC 2.0 linha a linha em stdin/stdout; logs vão para stderr.

import readline from 'node:readline'
import { loadConfig, VERSION } from './config.mjs'
import { TokenManager, AuthRequiredError, interactiveLogin } from './auth.mjs'
import { IfoodGateway } from './gateway.mjs'

const SERVER_INFO = { name: 'ifood', title: 'iFood para Orca', version: VERSION }

/** Quanto tempo ifood_connect espera o login terminar DENTRO da chamada antes de devolver "pending". */
const CONNECT_WAIT_MS = 45_000
/** Tempo máximo aguardando o usuário concluir o login no navegador (em background). */
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000

const INSTRUCTIONS = [
  'Ferramentas do iFood: buscar restaurantes, montar carrinho, finalizar pedido e acompanhar entrega (gateway MCP único com os domínios User, Discovery, Cart e Order).',
  '',
  'Login: se ifood_status mostrar connected=false, chame ifood_connect. Ele abre o navegador do usuário para entrar na conta iFood (o callback é localhost, então o login precisa acontecer no MESMO computador onde o Orca roda). Se a chamada devolver status "pending", informe a URL ao usuário e chame ifood_status mais tarde para confirmar.',
  '',
  'Fluxo obrigatório de um pedido:',
  '1) listAddresses (ou createAddress) para o endereço de entrega — SEMPRE primeiro.',
  '2) searchOffers/browseOffers → getMerchant → getItem para escolher itens (nunca invente merchantId/itemId).',
  '3) listCarts → createCart → addItemToCart (salve o cartItemId retornado).',
  '4) getCartDeliveryMethods → setCartDelivery (obrigatório antes de submitOrder).',
  '5) listPaymentMethods → setCartPayment (obrigatório antes de submitOrder).',
  '6) Opcional: listVouchers → setVoucher com code+campaignId exatos.',
  '7) getCart para revisar itens e totais e MOSTRAR ao usuário.',
  '8) submitOrder SOMENTE com consentimento explícito do usuário nesta conversa (userConsent: true). Nunca finalize sem ele pedir para enviar o pedido.',
  '9) trackOrder para acompanhar: siga agentHints.retryMessage e PARE quando agentHints.pollingStop for true. getOrder mostra os detalhes estáticos.',
  '',
  'Regras: IDs (merchantId, itemId, cartId, cartItemId, addressId, orderId, code/campaignId) vêm SEMPRE das respostas, nunca são inventados. Distinga cartItemId de itemId. Repasse status.description verbatim ao usuário, nunca o code. Mostra preços e tempo de entrega antes de finalizar.',
].join('\n')

const META_TOOLS = [
  {
    name: 'ifood_connect',
    description:
      'Conecta a conta iFood do usuário (OAuth 2.1 com PKCE). Abre o navegador dele para entrar na conta iFood ' +
      '(o callback é localhost: o login deve acontecer no mesmo computador do Orca). Se já estiver conectado, retorna o status. ' +
      'Se a resposta vier com status "pending", mostre a URL ao usuário e confirme depois com ifood_status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ifood_status',
    description:
      'Estado da conexão com o iFood: se está logado, até quando vale o token, URLs do gateway e auth, e se as ' +
      'ferramentas do gateway foram descobertas. Use antes de fluxos longos para confirmar a conexão.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ifood_disconnect',
    description:
      'Encerra a conexão com o iFood: revoga o token no servidor e apaga os tokens locais. O usuário precisará rodar ifood_connect de novo depois.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

function log(message) {
  console.error(message)
}

class IfoodMcpServer {
  constructor() {
    this.cfg = loadConfig()
    this.tokens = new TokenManager(this.cfg)
    this.gateway = new IfoodGateway(this.cfg, this.tokens, log)
    /** @type {{url: string | null, startedAt: number} | null} */
    this.pendingLogin = null
    this.loginPromise = null
    log(
      `[ifood] servidor iniciado (v${VERSION}, gateway=${this.cfg.gatewayUrl}, auth=${this.cfg.authBaseUrl})`
    )
    if (this.tokens.current?.accessToken) {
      // já há tokens: descobre as ferramentas em background
      this.gateway.discover().catch((error) => log(`[ifood] descoberta inicial falhou: ${error.message}`))
    }
  }

  notifyToolsChanged() {
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  }

  async handle(msg) {
    const { method, params } = msg
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: true } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: this.visibleTools() }
      case 'tools/call':
        return await this.callTool(params?.name, params?.arguments ?? {})
      case 'resources/list':
        return { resources: [] }
      case 'prompts/list':
        return { prompts: [] }
      default:
        return { __error: { code: -32601, message: `Método não suportado: ${method}` } }
    }
  }

  visibleTools() {
    return [...META_TOOLS, ...this.gateway.listTools()]
  }

  async callTool(name, args) {
    switch (name) {
      case 'ifood_connect':
        return await this.toolConnect()
      case 'ifood_status':
        return this.toolStatus()
      case 'ifood_disconnect':
        return await this.toolDisconnect()
      default:
        return await this.callIfoodTool(name, args)
    }
  }

  async toolConnect() {
    const status = this.tokens.status()
    if (status.connected && !status.expired) {
      return {
        content: [
          {
            type: 'text',
            text: `Já conectado ao iFood (token válido até ${new Date(status.expiresAt).toISOString()}).`,
          },
        ],
      }
    }

    if (this.pendingLogin) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                status: 'pending',
                url: this.pendingLogin.url,
                message:
                  'O login no navegador ainda não foi concluído. Mostre a URL acima ao usuário ' +
                  '(ela precisa ser aberta no mesmo computador onde o Orca roda) e chame ifood_status mais tarde.',
              },
              null,
              2
            ),
          },
        ],
      }
    }

    this.pendingLogin = { url: null, startedAt: Date.now() }
    this.loginPromise = interactiveLogin(this.cfg, {
      timeoutMs: LOGIN_TIMEOUT_MS,
      onUrl: (url) => {
        if (this.pendingLogin) this.pendingLogin.url = url
      },
    }).catch((error) => {
      this.pendingLogin = null
      this.loginPromise = null
      throw error
    })

    const outcome = await Promise.race([
      this.loginPromise.then(
        (result) => ({ done: true, result }),
        (error) => ({ done: true, error })
      ),
      sleep(CONNECT_WAIT_MS).then(() => ({ done: false })),
    ])

    if (!outcome.done) {
      // continua em background; o usuário conclui no navegador
      this.loginPromise
        .then((result) => this.finishLogin(result.tokens))
        .catch((error) => {
          log(`[ifood] login em background falhou: ${error.message}`)
          this.pendingLogin = null
        })
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                status: 'pending',
                url: this.pendingLogin?.url ?? '(abrindo o navegador…)',
                message:
                  'O navegador do usuário foi aberto para o login no iFood (se não abriu, informe a URL acima — ' +
                  'ela precisa ser aberta no mesmo computador onde o Orca roda). Estou aguardando em background; ' +
                  'chame ifood_status para conferir. Se expirar, chame ifood_connect de novo.',
              },
              null,
              2
            ),
          },
        ],
      }
    }

    if (outcome.error) return errorResult(outcome.error)
    this.finishLogin(outcome.result.tokens)
    return {
      content: [
        {
          type: 'text',
          text:
            'Conectado ao iFood com sucesso! As ferramentas de busca, carrinho e pedidos já estão disponíveis. ' +
            'Siga o fluxo: listAddresses → searchOffers → createCart → ... → submitOrder (com consentimento do usuário).',
        },
      ],
    }
  }

  finishLogin(tokens) {
    this.tokens.set(tokens)
    this.pendingLogin = null
    this.loginPromise = null
    this.gateway.reset()
    this.gateway
      .discover({ force: true })
      .then(() => this.notifyToolsChanged())
      .catch((error) => log(`[ifood] descoberta pós-login falhou: ${error.message}`))
  }

  toolStatus() {
    const status = this.tokens.status()
    const gateway = this.gateway.status()
    const report = {
      connected: status.connected && !status.expired,
      tokenExpired: status.expired,
      tokenExpiresAt: status.expiresAt ? new Date(status.expiresAt).toISOString() : null,
      scopes: status.scope,
      gatewayUrl: gateway.gatewayUrl,
      authBaseUrl: this.cfg.authBaseUrl,
      redirectUri: this.cfg.redirectUri,
      clientId: this.cfg.clientId || null,
      configPath: this.cfg.configPath,
      toolsPath: this.cfg.tokensPath,
      gateway: {
        discovered: gateway.discovered,
        toolCount: gateway.toolCount,
        error: gateway.error,
      },
    }
    if (this.pendingLogin) {
      report.pendingLogin = {
        url: this.pendingLogin.url,
        startedAt: new Date(this.pendingLogin.startedAt).toISOString(),
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] }
  }

  async toolDisconnect() {
    const result = await this.tokens.revoke()
    this.gateway.reset()
    this.pendingLogin = null
    this.loginPromise = null
    return {
      content: [
        {
          type: 'text',
          text: result.revoked
            ? 'Desconectado do iFood: tokens revogados e removidos.'
            : `Desconectado localmente. (Aviso ao revogar no iFood: ${result.error ?? result.reason})`,
        },
      ],
    }
  }

  async callIfoodTool(name, args) {
    try {
      if (!this.tokens.current?.accessToken) {
        throw new AuthRequiredError(
          'Você ainda não conectou sua conta iFood. Chame ifood_connect primeiro: ele abre o navegador ' +
            'para o usuário entrar na conta iFood.'
        )
      }
      await this.gateway.ensureDiscovered()
      if (!this.gateway.toolEntry(name)) {
        throw new Error(
          `Ferramenta "${name}" não encontrada no gateway do iFood. Ferramentas disponíveis: ` +
            this.gateway.listTools().map((tool) => tool.name).join(', ')
        )
      }
      const result = await this.gateway.callTool(name, args)
      // repassa o resultado MCP cru ({content, isError?, structuredContent?})
      return result ?? { content: [{ type: 'text', text: 'OK' }] }
    } catch (error) {
      return errorResult(error)
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function errorResult(error) {
  const text = friendlyError(error)
  log(`[ifood] erro: ${text}`)
  return { content: [{ type: 'text', text }], isError: true }
}

function friendlyError(error) {
  if (error instanceof AuthRequiredError) return error.message
  if (error?.name === 'McpHttpError') {
    if (error.status === 401 || error.status === 403) {
      return (
        'O iFood rejeitou a sessão (token inválido ou sem permissão). Rode ifood_disconnect e ' +
        'ifood_connect de novo. Se persistir, confira os scopes e as credenciais do agente no portal do iFood.'
      )
    }
    if (error.status === 404 || error.status === 405) {
      return (
        `O gateway do iFood respondeu HTTP ${error.status} — a URL pode ter mudado. ` +
        'Confira gatewayUrl em ~/.config/orca-ifood-mcp/config.json (veja o README, seção "Problemas comuns").'
      )
    }
    return `O gateway do iFood respondeu inesperadamente: ${error.message}`
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network/i.test(error?.message ?? '')) {
    return (
      'Não consegui alcançar os servidores do iFood (erro de rede). Verifique sua conexão/VPN ' +
      `e as URLs configuradas. Detalhe: ${error.message}`
    )
  }
  return error?.message ?? String(error)
}

// ---------------------------------------------------------------------------
// Loop stdio (JSON-RPC linha a linha)
// ---------------------------------------------------------------------------

const server = new IfoodMcpServer()

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch (error) {
    log(`[ifood] falha ao escrever no stdout: ${error.message}`)
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    log('[ifood] linha recebida não é JSON; ignorando')
    return
  }
  const isRequest = msg.id !== undefined && msg.id !== null
  try {
    const result = await server.handle(msg)
    if (isRequest) {
      if (result?.__error) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: result.__error.code, message: result.__error.message } })
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result })
      }
    }
    // notificações (sem id) não recebem resposta
  } catch (error) {
    if (isRequest) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: friendlyError(error) },
      })
    } else {
      log(`[ifood] erro em notificação: ${error.message}`)
    }
  }
})

rl.on('close', () => {
  log('[ifood] stdin fechado; encerrando')
  process.exit(0)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.exit(0))
}

// Mantém o processo vivo mesmo sem stdin por instantes (agentes reinizam conexões)
process.stdin.resume()
