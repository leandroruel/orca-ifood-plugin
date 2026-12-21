// Configuração do plugin iFood para o Orca.
//
// Precedência: variáveis de ambiente > arquivo de configuração > padrões por ambiente.
//
// Arquivo padrão: ~/.config/orca-ifood-mcp/config.json  (Windows: %APPDATA%\orca-ifood-mcp\config.json)
// Tokens:         ~/.config/orca-ifood-mcp/tokens.json  (permissão 0600)
//
// Os valores de URL são todos configuráveis porque a documentação pública do iFood
// diverge entre `*.ifood.com` e `*.ifood.com.br`; usamos como padrão os domínios
// `.com.br`, que resolvem publicamente hoje.

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const VERSION = '0.1.0'

/** Os quatro MCPs do iFood atrás do gateway agêntico. */
export const DOMAINS = ['user', 'discovery', 'cart', 'order']

export const ENVIRONMENTS = {
  sandbox: {
    authBaseUrl: 'https://dev-auth.ifood.com.br',
    gatewayBaseUrl: 'https://dev-api-mcp.ifood.com.br',
  },
  production: {
    authBaseUrl: 'https://auth.ifood.com.br',
    gatewayBaseUrl: 'https://api-mcp.ifood.com.br',
  },
}

/** Scopes mínimos para o fluxo completo: perfil, endereços, busca, carrinho e pedidos. */
export const DEFAULT_SCOPES =
  'openid profile email phone address user:read user:write discovery:read cart:read cart:write order:read order:track'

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

  const environment =
    overrides.environment || process.env.IFOOD_ENVIRONMENT || file.environment || 'sandbox'
  const preset = ENVIRONMENTS[environment] ?? ENVIRONMENTS.sandbox

  const authBaseUrl = trimEnd(
    overrides.authBaseUrl ||
      process.env.IFOOD_AUTH_BASE_URL ||
      file.authBaseUrl ||
      preset.authBaseUrl
  )
  const gatewayBaseUrl = trimEnd(
    overrides.gatewayBaseUrl ||
      process.env.IFOOD_GATEWAY_BASE_URL ||
      file.gatewayBaseUrl ||
      preset.gatewayBaseUrl
  )

  const endpoints = {}
  for (const domain of DOMAINS) {
    const envKey = `IFOOD_ENDPOINT_${domain.toUpperCase()}`
    endpoints[domain] =
      overrides.endpoints?.[domain] ||
      process.env[envKey] ||
      file.endpoints?.[domain] ||
      `${gatewayBaseUrl}/v3/${domain}`
  }

  return {
    configPath,
    tokensPath:
      overrides.tokensPath || process.env.IFOOD_MCP_TOKENS || join(configDir(), 'tokens.json'),
    environment,
    authBaseUrl,
    gatewayBaseUrl,
    endpoints,
    clientId: overrides.clientId || process.env.IFOOD_CLIENT_ID || file.clientId || '',
    clientSecret:
      overrides.clientSecret || process.env.IFOOD_CLIENT_SECRET || file.clientSecret || '',
    scopes: overrides.scopes || process.env.IFOOD_SCOPES || file.scopes || DEFAULT_SCOPES,
    callTimeoutMs: toInt(
      overrides.callTimeoutMs ?? process.env.IFOOD_CALL_TIMEOUT_MS ?? file.callTimeoutMs,
      120_000
    ),
    discoveryTimeoutMs: toInt(
      overrides.discoveryTimeoutMs ??
        process.env.IFOOD_DISCOVERY_TIMEOUT_MS ??
        file.discoveryTimeoutMs,
      20_000
    ),
  }
}
