// Configuração do plugin iFood para o Orca.
//
// Precedência: variáveis de ambiente > arquivo de configuração > padrões.
//
// Arquivo padrão: ~/.config/orca-ifood-mcp/config.json  (Windows: %APPDATA%\orca-ifood-mcp\config.json)
// Tokens:         ~/.config/orca-ifood-mcp/tokens.json  (permissão 0600)
//
// Endpoints reais verificados em produção (descoberta OAuth RFC 9728/8414):
//   Gateway MCP (único, reúne os 4 domínios): https://consumer-mcp.ifood.com.br/marketplace
//   Metadata do recurso:  https://consumer-mcp.ifood.com.br/.well-known/oauth-protected-resource/marketplace
//   Authorization server: https://id.ifood.com.br  (issuer https://id.ifood.com.br/3p)
//     /authorize  /token  /revoke  /introspect  /userinfo
//   Grant suportado: authorization_code + PKCE (S256) e refresh_token.
//   Sem device flow e sem dynamic client registration.
//
// Observação: a documentação pública do iFood (llms.txt do portal de desenvolvedores) descreve
// outros endpoints (auth.ifood.com.br, api-mcp.ifood.com/v3/*, device flow) que não existem
// ou não resolvem. Por isso TUDO aqui é configurável.

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const VERSION = '0.1.0'

export const DEFAULTS = {
  gatewayUrl: 'https://consumer-mcp.ifood.com.br/marketplace',
  authBaseUrl: 'https://id.ifood.com.br',
  /**
   * URI de redirect do login. Precisa ser EXATAMENTE uma das redirect URIs cadastradas
   * no seu agente no portal do desenvolvedor iFood MCP.
   */
  redirectUri: 'http://localhost:8765/callback',
  scopes:
    'openid profile email phone address user:read user:write discovery:read cart:read cart:write order:read order:track',
  callTimeoutMs: 120_000,
  discoveryTimeoutMs: 20_000,
  /** RFC 8707: envia o parâmetro `resource` nas requisições OAuth. */
  sendResource: true,
}

export function configDir() {
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(base, 'orca-ifood-mcp')
}

function trimEnd(s) {
  return String(s).replace(/\/+$/, '')
}

function toInt(value, fallback) {
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/**
 * Carrega a configuração efetiva. `overrides` (do CLI de login) tem a maior precedência.
 */
export function loadConfig(overrides = {}) {
  const configPath =
    overrides.configPath || process.env.IFOOD_MCP_CONFIG || join(configDir(), 'config.json')

  let file = {}
  if (existsSync(configPath)) {
    try {
      file = JSON.parse(readFileSync(configPath, 'utf8'))
    } catch (error) {
      console.error(
        `[ifood] aviso: não consegui ler ${configPath}: ${error.message}. Usando padrões.`
      )
    }
  }

  const gatewayUrl = trimEnd(
    overrides.gatewayUrl || process.env.IFOOD_GATEWAY_URL || file.gatewayUrl || DEFAULTS.gatewayUrl
  )

  return {
    configPath,
    tokensPath:
      overrides.tokensPath || process.env.IFOOD_MCP_TOKENS || join(configDir(), 'tokens.json'),
    gatewayUrl,
    authBaseUrl: trimEnd(
      overrides.authBaseUrl || process.env.IFOOD_AUTH_BASE_URL || file.authBaseUrl || DEFAULTS.authBaseUrl
    ),
    redirectUri:
      overrides.redirectUri || process.env.IFOOD_REDIRECT_URI || file.redirectUri || DEFAULTS.redirectUri,
    clientId: overrides.clientId || process.env.IFOOD_CLIENT_ID || file.clientId || '',
    clientSecret:
      overrides.clientSecret || process.env.IFOOD_CLIENT_SECRET || file.clientSecret || '',
    scopes: overrides.scopes || process.env.IFOOD_SCOPES || file.scopes || DEFAULTS.scopes,
    callTimeoutMs: toInt(
      overrides.callTimeoutMs ?? process.env.IFOOD_CALL_TIMEOUT_MS ?? file.callTimeoutMs,
      DEFAULTS.callTimeoutMs
    ),
    discoveryTimeoutMs: toInt(
      overrides.discoveryTimeoutMs ??
        process.env.IFOOD_DISCOVERY_TIMEOUT_MS ??
        file.discoveryTimeoutMs,
      DEFAULTS.discoveryTimeoutMs
    ),
    sendResource:
      overrides.sendResource ??
      (process.env.IFOOD_SEND_RESOURCE ? process.env.IFOOD_SEND_RESOURCE !== '0' : undefined) ??
      file.sendResource ??
      DEFAULTS.sendResource,
  }
}
