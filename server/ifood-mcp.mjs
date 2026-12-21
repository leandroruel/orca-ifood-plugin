#!/usr/bin/env node
// Servidor MCP (stdio) do plugin iFood para o Orca.
//
// O Orca inicia este processo (via `npx -y github:leandroruel/orca-ifood-plugin`,
// declarado em orca-plugin.json → contributes.mcpServers) e os agentes o usam
// como qualquer outro servidor MCP.
//
// Superfície de ferramentas:
//   - 3 meta-ferramentas: ifood_connect, ifood_status, ifood_disconnect
//   - as ~25 ferramentas dos quatro MCPs do iFood (User, Discovery, Cart, Order),
//     descobertas em tempo de execução e roteadas para o gateway agêntico.
//
// Transporte: JSON-RPC 2.0 linha a linha em stdin/stdout; logs vão para stderr.

import readline from 'node:readline'
import { loadConfig, VERSION } from './config.mjs'
import { TokenManager, AuthRequiredError, requestDeviceCode, pollDeviceToken } from './auth.mjs'
import { IfoodHub } from './hub.mjs'

const SERVER_INFO = { name: 'ifood', title: 'iFood para Orca', version: VERSION }

/** Quanto tempo ifood_connect espera a aprovação do usuário antes de devolver "pending". */
const CONNECT_WAIT_MS = 90_000

const INSTRUCTIONS = [
  'Ferramentas do iFood: buscar restaurantes, montar carrinho, finalizar pedido e acompanhar entrega.',
  '',
  'Fluxo obrigatório de um pedido:',
  '1) Se ifood_status mostrar connected=false, chame ifood_connect e repasse ao usuário o link e o código para ele aprovar no celular.',
  '2) listAddresses (ou createAddress) para o endereço de entrega — SEMPRE primeiro.',
  '3) searchOffers/browseOffers → getMerchant → getItem para escolher itens (nunca invente merchantId/itemId).',
  '4) listCarts → createCart → addItemToCart (salve o cartItemId retornado).',
  '5) getCartDeliveryMethods → setCartDelivery (obrigatório antes de submitOrder).',
  '6) listPaymentMethods → setCartPayment (obrigatório antes de submitOrder).',
  '7) Opcional: listVouchers → setVoucher com code+campaignId exatos.',
  '8) getCart para revisar itens e totais e MOSTRAR ao usuário.',
  '9) submitOrder SOMENTE com consentimento explícito do usuário nesta conversa (userConsent: true). Nunca finalize sem ele pedir para enviar o pedido.',
  '10) trackOrder para acompanhar: siga agentHints.retryMessage e PARE quando agentHints.pollingStop for true. getOrder mostra os detalhes estáticos.',
  '',
  'Regras: IDs (merchantId, itemId, cartId, cartItemId, addressId, orderId, code/campaignId) vêm SEMPRE das respostas, nunca são inventados. Distinga cartItemId de itemId. Repasse status.description verbatim ao usuário, nunca o code. Mostra preços e tempo de entrega antes de finalizar.',
].join('\n')

const META_TOOLS = [
  {
    name: 'ifood_connect',
    description:
      'Conecta a conta iFood do usuário (OAuth 2.1, fluxo "Pending Action"). Se já estiver conectado, retorna o status. ' +
      'Caso contrário gera um link + código: repasse-os ao usuário para aprovar no celular e chame novamente (ou aguarde e cheque com ifood_status) até connected=true.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ifood_status',
    description:
      'Estado da conexão com o iFood: se está logado, até quando vale o token, ambiente (sandbox/produção) e saúde de cada MCP (user, discovery, cart, order). Use antes de fluxos longos para confirmar a conexão.',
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
    this.hub = new IfoodHub(this.cfg, this.tokens, log)
    this.pendingLogin = null
    this.backgroundPoll = null
    log(
      `[ifood] servidor iniciado (v${VERSION}, ambiente=${this.cfg.environment}, ` +
        `auth=${this.cfg.authBaseUrl})`
    )
    if (this.tokens.current?.accessToken) {
      // já há tokens: descobre as ferramentas em background
      this.hub.discover().catch((error) => log(`[ifood] descoberta inicial falhou: ${error.message}`))
    }
  }

  notifyToolsChanged() {
    send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  }

  async handle(msg) {
    const { id, method, params } = msg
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
    return [...META_TOOLS, ...this.hub.listTools()]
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

    if (this.pendingLogin && Date.now() < this.pendingLogin.expiresAt) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'pending',
              verificationUri: this.pendingLogin.verificationUri,
              userCode: this.pendingLogin.userCode,
              expiresAt: new Date(this.pendingLogin.expiresAt).toISOString(),
              message:
                'O usuário ainda não aprovou. Mostre o link e o código acima e chame ifood_connect de novo em ~30s.',
            }),
          },
        ],
      }
    }

    let device
    try {
      device = await requestDeviceCode(this.cfg)
    } catch (error) {
      return errorResult(error)
    }
    this.pendingLogin = device
    log(`[ifood] login pendente: código ${device.userCode} → ${device.verificationUri}`)

    try {
      const tokens = await pollDeviceToken(this.cfg, device, { timeoutMs: CONNECT_WAIT_MS })
      if (tokens) {
        this.finishLogin(tokens)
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
    } catch (error) {
      this.pendingLogin = null
      this.backgroundPoll = null
      return errorResult(error)
    }

    // ainda pendente: continua o polling em background até o código expirar
    this.startBackgroundPoll(device)
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              status: 'pending',
              verificationUri: device.verificationUri,
              userCode: device.userCode,
              expiresAt: new Date(device.expiresAt).toISOString(),
              message:
                'Peça ao usuário para abrir o link acima (ou digitar o código) e aprovar no app do iFood. ' +
                'Estou aguardando em background; chame ifood_status para conferir. Se expirar, chame ifood_connect de novo.',
            },
            null,
            2
          ),
        },
      ],
    }
  }

  startBackgroundPoll(device) {
    if (this.backgroundPoll) return
    this.backgroundPoll = (async () => {
      try {
        const tokens = await pollDeviceToken(this.cfg, device, {})
        if (tokens) {
          this.finishLogin(tokens)
          log('[ifood] login aprovado em background')
        }
      } catch (error) {
        log(`[ifood] polling em background falhou: ${error.message}`)
      } finally {
        this.pendingLogin = null
        this.backgroundPoll = null
      }
    })()
    this.backgroundPoll.catch(() => {})
  }

  finishLogin(tokens) {
    this.tokens.set(tokens)
    this.pendingLogin = null
    this.hub.reset()
    this.hub
      .discover({ force: true })
      .then(() => {
        log(`[ifood] descobertas: ${this.hub.listTools().length} ferramentas do iFood`)
        this.notifyToolsChanged()
      })
      .catch((error) => log(`[ifood] descoberta pós-login falhou: ${error.message}`))
  }

  toolStatus() {
    const status = this.tokens.status()
    const domains = this.hub.domainStatus()
    const report = {
      connected: status.connected && !status.expired,
      tokenExpired: status.expired,
      tokenExpiresAt: status.expiresAt ? new Date(status.expiresAt).toISOString() : null,
      scopes: status.scope,
      environment: this.cfg.environment,
      authBaseUrl: this.cfg.authBaseUrl,
      gatewayBaseUrl: this.cfg.gatewayBaseUrl,
      clientId: this.cfg.clientId || null,
      configPath: this.cfg.configPath,
      toolsPath: this.cfg.tokensPath,
      domains,
      discoveredTools: this.hub.listTools().length,
    }
    if (this.pendingLogin && Date.now() < this.pendingLogin.expiresAt) {
      report.pendingLogin = {
        verificationUri: this.pendingLogin.verificationUri,
        userCode: this.pendingLogin.userCode,
        expiresAt: new Date(this.pendingLogin.expiresAt).toISOString(),
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] }
  }

  async toolDisconnect() {
    const result = await this.tokens.revoke()
    this.hub.reset()
    this.pendingLogin = null
    this.backgroundPoll = null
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
          'Você ainda não conectou sua conta iFood. Chame ifood_connect primeiro: ele gera um ' +
            'link + código para o usuário aprovar no celular.'
        )
      }
      await this.hub.ensureDiscovered()
      const entry = this.hub.toolEntry(name)
      if (!entry) {
        throw new Error(
          `Ferramenta "${name}" não encontrada. Ferramentas disponíveis: ` +
            this.hub.listTools().map((tool) => tool.name).join(', ')
        )
      }
      const result = await this.hub.callTool(name, args)
      // repassa o resultado MCP cru ({content, isError?, structuredContent?})
      return result ?? { content: [{ type: 'text', text: 'OK' }] }
    } catch (error) {
      return errorResult(error)
    }
  }
}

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
        'ifood_connect de novo. Se persistir, confira os scopes do agente no portal do iFood.'
      )
    }
    if (error.status === 404 || error.status === 405 || error.status === 302) {
      return (
        `O gateway do iFood respondeu HTTP ${error.status} — o endpoint pode ter mudado. ` +
        'Confira endpoints em ~/.config/orca-ifood-mcp/config.json (veja o README, seção "Problemas comuns").'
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
