// Autenticação OAuth 2.1 do iFood para clientes públicos (agentes/CLI).
//
// Usa o fluxo "Pending Action" (RFC 8628 — OAuth 2.1 + Device Authorization Grant),
// recomendado pela documentação do iFood MCP para agentes e ferramentas de linha
// de comando: o usuário aprova no celular, o agente nunca vê credenciais.
//
// Endpoints (configuráveis em config.mjs):
//   POST {authBaseUrl}/device  → solicita o device code
//   POST {authBaseUrl}/token   → polls/troca o token; também faz refresh
//   POST {authBaseUrl}/revoke  → revoga o token (logout)

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  chmodSync,
  existsSync,
  rmSync,
  renameSync,
} from 'node:fs'
import { dirname } from 'node:path'

const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
/** Renova o access token com esta antecedência da expiração. */
const REFRESH_BUFFER_MS = 5 * 60 * 1000

export class AuthRequiredError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AuthRequiredError'
    this.code = 'AUTHENTICATION_REQUIRED'
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function postForm(url, params, { timeoutMs = 30_000 } = {}) {
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`Falha de rede ao falar com ${url}: ${error.message}`)
  }
  const text = await res.text().catch(() => '')
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    // resposta não-JSON (ex.: redirect da edge); mantemos o texto para a mensagem de erro
  }
  return { status: res.status, ok: res.ok, json, text }
}

function errorDetail({ json, text, status }) {
  return (
    json?.error_description ||
    json?.error ||
    (text ? text.slice(0, 200).replace(/\s+/g, ' ') : '') ||
    `HTTP ${status}`
  )
}

/**
 * Solicita um device code (Pending Action). Retorna os dados para exibir ao usuário.
 */
export async function requestDeviceCode(cfg, { timeoutMs = 30_000 } = {}) {
  if (!cfg.clientId) {
    throw new Error(
      'clientId não configurado. Crie um agente no portal do desenvolvedor iFood MCP e ' +
        'defina clientId em ~/.config/orca-ifood-mcp/config.json (ou na variável IFOOD_CLIENT_ID). ' +
        'O README tem o passo a passo.'
    )
  }
  const params = { client_id: cfg.clientId, scope: cfg.scopes }
  if (cfg.clientSecret) params.client_secret = cfg.clientSecret

  const result = await postForm(`${cfg.authBaseUrl}/device`, params, { timeoutMs })
  if (!result.ok || !result.json?.device_code) {
    throw new Error(
      `Falha ao iniciar o login iFood (${errorDetail(result)}). ` +
        'Verifique clientId, ambiente e se o agente está habilitado no portal do iFood.'
    )
  }
  const json = result.json
  return {
    deviceCode: json.device_code,
    userCode: json.user_code ?? '',
    verificationUri:
      json.verification_uri_complete ||
      json.verification_uri ||
      `${cfg.authBaseUrl}/device`,
    interval: Math.max(1, json.interval ?? 5),
    expiresAt: Date.now() + (json.expires_in ?? 1800) * 1000,
  }
}

/**
 * Faz polling do token até o usuário aprovar, o código expirar ou `timeoutMs` estourar.
 * Retorna o par de tokens, ou `null` se ainda estiver pendente no timeout (o chamador
 * pode continuar o polling em background).
 */
export async function pollDeviceToken(cfg, device, { timeoutMs, onTick } = {}) {
  let interval = device.interval
  const deadline = Math.min(
    device.expiresAt,
    timeoutMs ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY
  )

  for (;;) {
    const params = {
      grant_type: DEVICE_GRANT_TYPE,
      client_id: cfg.clientId,
      device_code: device.deviceCode,
    }
    if (cfg.clientSecret) params.client_secret = cfg.clientSecret

    const result = await postForm(`${cfg.authBaseUrl}/token`, params)
    if (result.ok && result.json?.access_token) {
      const json = result.json
      return {
        accessToken: json.access_token,
        refreshToken: json.refresh_token ?? null,
        expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
        tokenType: json.token_type ?? 'Bearer',
        scope: json.scope ?? cfg.scopes,
        obtainedAt: Date.now(),
      }
    }

    const error = result.json?.error ?? ''
    if (error === 'authorization_pending') {
      onTick?.({ status: 'pending' })
    } else if (error === 'slow_down') {
      interval += 5
      onTick?.({ status: 'slow_down', interval })
    } else if (error === 'expired_token' || error === 'device_code_expired') {
      throw new Error('O código de login do iFood expirou. Rode ifood_connect novamente.')
    } else if (error === 'access_denied') {
      throw new Error('O login foi negado no dispositivo do usuário.')
    } else {
      throw new Error(`Erro no login iFood: ${errorDetail(result)}`)
    }

    if (Date.now() >= deadline) return null
    await sleep(interval * 1000)
  }
}

function saveTokensFile(tokensPath, tokens) {
  mkdirSync(dirname(tokensPath), { recursive: true })
  const tmp = `${tokensPath}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // Windows pode não suportar chmod; o arquivo continua restrito ao perfil do usuário
  }
  renameSync(tmp, tokensPath)
}

function loadTokensFile(tokensPath) {
  if (!existsSync(tokensPath)) return null
  try {
    const tokens = JSON.parse(readFileSync(tokensPath, 'utf8'))
    return tokens?.accessToken ? tokens : null
  } catch {
    return null
  }
}

/**
 * Gerencia o ciclo de vida dos tokens: carga, refresh automático (com mutex para
 * evitar refresh duplo em chamadas concorrentes) e revogação.
 */
export class TokenManager {
  constructor(cfg) {
    this.cfg = cfg
    this.tokens = loadTokensFile(cfg.tokensPath)
    this._refreshing = null
  }

  /** Tokens atuais (ou null). */
  get current() {
    return this.tokens
  }

  isExpired(tokens = this.tokens) {
    if (!tokens?.expiresAt) return true
    return Date.now() >= tokens.expiresAt - REFRESH_BUFFER_MS
  }

  status() {
    return {
      connected: Boolean(this.tokens?.accessToken),
      expired: this.isExpired(),
      expiresAt: this.tokens?.expiresAt ?? null,
      scope: this.tokens?.scope ?? null,
      obtainedAt: this.tokens?.obtainedAt ?? null,
    }
  }

  /** Salva um novo par de tokens (após login). */
  set(tokens) {
    this.tokens = tokens
    saveTokensFile(this.cfg.tokensPath, tokens)
  }

  clear() {
    this.tokens = null
    try {
      rmSync(this.cfg.tokensPath, { force: true })
    } catch {
      // ignore
    }
  }

  async _doRefresh() {
    const current = this.tokens
    if (!current?.refreshToken) {
      this.clear()
      throw new AuthRequiredError(
        'A sessão do iFood expirou. Conecte-se novamente com a ferramenta ifood_connect ' +
          '(ou rode orca-ifood-login no terminal).'
      )
    }
    const params = {
      grant_type: 'refresh_token',
      client_id: this.cfg.clientId,
      refresh_token: current.refreshToken,
    }
    if (this.cfg.clientSecret) params.client_secret = this.cfg.clientSecret

    const result = await postForm(`${this.cfg.authBaseUrl}/token`, params)
    if (!result.ok || !result.json?.access_token) {
      const detail = errorDetail(result)
      this.clear()
      throw new AuthRequiredError(
        `Não foi possível renovar a sessão do iFood (${detail}). ` +
          'Conecte-se novamente com a ferramenta ifood_connect.'
      )
    }
    const json = result.json
    this.set({
      accessToken: json.access_token,
      // o iFood pode rotacionar o refresh token; mantemos o anterior se não vier novo
      refreshToken: json.refresh_token ?? current.refreshToken,
      expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
      tokenType: json.token_type ?? 'Bearer',
      scope: json.scope ?? current.scope ?? this.cfg.scopes,
      obtainedAt: Date.now(),
    })
  }

  /**
   * Retorna um access token válido, fazendo refresh automático quando necessário.
   * Lança AuthRequiredError quando não há sessão ou o refresh falhou.
   */
  async accessToken({ forceRefresh = false } = {}) {
    if (!this.tokens?.accessToken) {
      throw new AuthRequiredError(
        'Você ainda não conectou sua conta iFood. Use a ferramenta ifood_connect: ela gera ' +
          'um código para o usuário aprovar no celular (ou rode orca-ifood-login no terminal).'
      )
    }
    if (!forceRefresh && !this.isExpired()) return this.tokens.accessToken

    if (!this._refreshing) {
      this._refreshing = this._doRefresh().finally(() => {
        this._refreshing = null
      })
    }
    await this._refreshing
    return this.tokens.accessToken
  }

  /** Revoga os tokens no iFood (best effort) e apaga o armazenamento local. */
  async revoke() {
    const tokens = this.tokens
    this.clear()
    if (!tokens) return { revoked: false, reason: 'no_tokens' }
    const params = { client_id: this.cfg.clientId }
    let lastError = null
    for (const token of [tokens.refreshToken, tokens.accessToken]) {
      if (!token) continue
      try {
        await postForm(`${this.cfg.authBaseUrl}/revoke`, { ...params, token })
      } catch (error) {
        lastError = error
      }
    }
    return lastError ? { revoked: false, error: lastError.message } : { revoked: true }
  }
}
