// Hub dos quatro MCPs do iFood (User, Discovery, Cart, Order).
//
// Descobre as ferramentas de cada domínio em paralelo, funde as listas num só
// namespace (prefixando com o domínio em caso de colisão de nomes) e roteia
// cada tools/call para o cliente MCP certo.

import { DOMAINS } from './config.mjs'
import { StreamableMcpClient } from './mcp-client.mjs'

const DOMAIN_LABELS = {
  user: 'User (perfil e endereços)',
  discovery: 'Discovery (busca de restaurantes e itens)',
  cart: 'Cart (carrinho e checkout)',
  order: 'Order (acompanhamento do pedido)',
}

export class IfoodHub {
  /**
   * @param {object} cfg configuração efetiva (ver config.mjs)
   * @param {import('./auth.mjs').TokenManager} tokens
   * @param {(msg: string) => void} [log]
   */
  constructor(cfg, tokens, log = () => {}) {
    this.cfg = cfg
    this.tokens = tokens
    this.log = log
    this.clients = new Map()
    /** @type {Array<{name, description?, inputSchema?, domain, remoteName}>} */
    this.tools = []
    this.domainByTool = new Map()
    /** @type {{at: number, errors: Record<string, string>} | null} */
    this.discovery = null
    this.discovering = null
    for (const domain of DOMAINS) {
      this.clients.set(
        domain,
        new StreamableMcpClient({
          name: domain,
          url: cfg.endpoints[domain],
          getToken: (opts) => this.tokens.accessToken(opts),
          timeoutMs: cfg.callTimeoutMs,
          log,
        })
      )
    }
  }

  get hasConnection() {
    return this.tokens.current?.accessToken != null
  }

  /**
   * Descobre (ou reaproveita) a lista de ferramentas. `force` refaz a descoberta
   * (usado após login). Nunca lança: erros por domínio ficam em `discovery.errors`.
   */
  async discover({ force = false } = {}) {
    if (this.discovering) return this.discovering
    if (this.discovery && !force) return this.discovery
    this.discovering = this._discover().finally(() => {
      this.discovering = null
    })
    return this.discovering
  }

  async _discover() {
    const perDomain = await Promise.allSettled(
      DOMAINS.map(async (domain) => {
        const timeoutMs = this.cfg.discoveryTimeoutMs
        const result = await withTimeout(
          this.clients.get(domain).listTools(),
          timeoutMs,
          `tempo esgotado (${timeoutMs} ms)`
        )
        return [domain, result.tools ?? []]
      })
    )

    const tools = []
    const domainByTool = new Map()
    const errors = {}
    const raw = new Map()

    perDomain.forEach((outcome, index) => {
      const domain = DOMAINS[index]
      if (outcome.status === 'fulfilled') {
        const [name, list] = outcome.value
        raw.set(name, list)
      } else {
        errors[domain] = describeError(outcome.reason)
        this.log(`[ifood] domínio ${domain} indisponível: ${errors[domain]}`)
      }
    })

    // Detecção de colisões de nomes entre domínios
    const counts = new Map()
    for (const [domain, list] of raw) {
      for (const tool of list) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
    }

    for (const [domain, list] of raw) {
      for (const tool of list) {
        const collides = (counts.get(tool.name) ?? 0) > 1
        const name = collides ? `${domain}_${tool.name}` : tool.name
        if (domainByTool.has(name)) {
          // colisão mesmo após prefixo: mantém a primeira e ignora a outra
          continue
        }
        tools.push({
          name,
          description: tool.description,
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
          domain,
          remoteName: tool.name,
        })
        domainByTool.set(name, { domain, remoteName: tool.name })
      }
    }

    this.tools = tools
    this.domainByTool = domainByTool
    this.discovery = { at: Date.now(), errors }
    return this.discovery
  }

  /** Ferramentas já descobertas (sem as meta-ferramentas do plugin). */
  listTools() {
    return this.tools
  }

  toolEntry(name) {
    return this.domainByTool.get(name)
  }

  /** Garante que a descoberta já aconteceu (bloqueia até descobrir ou falhar). */
  async ensureDiscovered() {
    if (!this.discovery && !this.discovering) await this.discover()
    else if (this.discovering) await this.discovering
    if (this.tools.length === 0) {
      const details = Object.entries(this.discovery?.errors ?? {})
        .map(([domain, message]) => `  - ${DOMAIN_LABELS[domain] ?? domain}: ${message}`)
        .join('\n')
      throw new Error(
        `Nenhuma ferramenta do iFood pôde ser descoberta.${details ? `\n${details}` : ''}\n` +
          'Verifique a conexão, o login (ifood_connect) e as URLs do gateway na configuração.'
      )
    }
  }

  async callTool(name, args) {
    const entry = this.domainByTool.get(name)
    if (!entry) throw new Error(`Ferramenta desconhecida: ${name}`)
    return await this.clients.get(entry.domain).callTool(entry.remoteName, args)
  }

  /** Estado por domínio para o ifood_status. */
  domainStatus() {
    const status = {}
    for (const domain of DOMAINS) {
      const error = this.discovery?.errors?.[domain] ?? null
      const toolCount = this.tools.filter((tool) => tool.domain === domain).length
      status[domain] = {
        ok: this.discovery != null && !error && toolCount > 0,
        discovered: this.discovery != null,
        toolCount,
        error,
      }
    }
    return status
  }

  reset() {
    for (const client of this.clients.values()) client.reset()
    this.tools = []
    this.domainByTool = new Map()
    this.discovery = null
    this.discovering = null
  }
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label)), ms)),
  ])
}

function describeError(error) {
  if (!error) return 'erro desconhecido'
  return error.message ?? String(error)
}
