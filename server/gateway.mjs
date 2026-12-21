// Gateway único do iFood MCP.
//
// A documentação oficial confirma: "o marketplace do iFood é um único MCP (gateway) que reúne
// os quatro domínios" (User, Offer Discovery, Cart, Order Tracking). A URL padrão é
// https://consumer-mcp.ifood.com.br/marketplace (configurável).
//
// Este módulo:
//   - mantém UM cliente MCP streamable HTTP para o gateway;
//   - descobre as ferramentas em tempo de execução (tools/list) e cacheia;
//   - roteia tools/call para o mesmo endpoint.

import { StreamableMcpClient } from './mcp-client.mjs'

export class IfoodGateway {
  /**
   * @param {object} cfg configuração efetiva (ver config.mjs)
   * @param {import('./auth.mjs').TokenManager} tokens
   * @param {(msg: string) => void} [log]
   */
  constructor(cfg, tokens, log = () => {}) {
    this.cfg = cfg
    this.tokens = tokens
    this.log = log
    this.client = new StreamableMcpClient({
      name: 'marketplace',
      url: cfg.gatewayUrl,
      getToken: (opts) => this.tokens.accessToken(opts),
      timeoutMs: cfg.callTimeoutMs,
      log,
    })
    /** @type {Array<{name, description?, inputSchema?}>} */
    this.tools = []
    /** @type {{at: number, error?: string} | null} */
    this.discovery = null
    this.discovering = null
  }

  /**
   * Descobre (ou reaproveita) a lista de ferramentas. `force` refaz a descoberta
   * (usado após login). Nunca lança: o erro fica em `discovery.error`.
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
    try {
      const result = await withTimeout(
        this.client.listTools(),
        this.cfg.discoveryTimeoutMs,
        `tempo esgotado (${this.cfg.discoveryTimeoutMs} ms)`
      )
      this.tools = (result.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
      }))
      this.discovery = { at: Date.now() }
      this.log(`[ifood] gateway: ${this.tools.length} ferramentas descobertas`)
    } catch (error) {
      this.tools = []
      this.discovery = { at: Date.now(), error: error.message ?? String(error) }
      this.log(`[ifood] descoberta de ferramentas falhou: ${this.discovery.error}`)
    }
    return this.discovery
  }

  /** Ferramentas já descobertas (sem as meta-ferramentas do plugin). */
  listTools() {
    return this.tools
  }

  toolEntry(name) {
    return this.tools.find((tool) => tool.name === name)
  }

  /** Garante que a descoberta já aconteceu (bloqueia até descobrir ou falhar). */
  async ensureDiscovered() {
    if (!this.discovery && !this.discovering) await this.discover()
    else if (this.discovering) await this.discovering
    if (this.tools.length === 0) {
      const detail = this.discovery?.error ? `\nDetalhe: ${this.discovery.error}` : ''
      throw new Error(
        `Nenhuma ferramenta do iFood pôde ser descoberta no gateway.${detail}\n` +
          'Verifique a conexão, o login (ifood_connect) e a URL do gateway na configuração.'
      )
    }
  }

  async callTool(name, args) {
    return await this.client.callTool(name, args)
  }

  /** Estado para o ifood_status. */
  status() {
    return {
      gatewayUrl: this.cfg.gatewayUrl,
      discovered: this.discovery != null,
      toolCount: this.tools.length,
      error: this.discovery?.error ?? null,
    }
  }

  reset() {
    this.client.reset()
    this.tools = []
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
