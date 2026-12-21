// Autenticação OAuth 2.1 do iFood para o plugin Orca.
//
// Fluxo real do servidor de autorização (https://id.ifood.com.br, verificado via
// /.well-known/openid-configuration): authorization_code + PKCE (S256) com refresh_token.
// NÃO existe device flow nem dynamic client registration nesse servidor.
//
// Como funciona aqui:
//   1. O plugin sobe um servidor HTTP local em redirectUri (padrão http://localhost:8765/callback).
//      Essa URI precisa estar cadastrada no agente, no portal do desenvolvedor iFood MCP.
//   2. Abre o navegador do usuário em /authorize com code_challenge (PKCE) e state.
//   3. O usuário entra com a conta iFood e aprova; o iFood redireciona ao callback local.
//   4. O plugin troca o code por tokens (com o code_verifier) e salva em tokens.json (0600).
//
// O login precisa acontecer no navegador do MESMO computador onde o Orca roda, porque o
// callback é um localhost.

import { createServer } from 'node:http'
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
import { randomBytes, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'

/** Renova o access token com esta antecedência da expiração. */
const REFRESH_BUFFER_MS = 5 * 60 * 1000
/** Tempo máximo aguardando o callback do navegador. */
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1000

export class AuthRequiredError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AuthRequiredError'
    this.code = 'AUTHENTICATION_REQUIRED'
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// PKCE (RFC 7636) + state
// ---------------------------------------------------------------------------

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function createPkce() {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

const randomState = () => base64url(randomBytes(16))

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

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
    // resposta não-JSON; mantemos o texto para a mensagem de erro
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

function tokensFromJson(json, cfg) {
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? null,
    expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
    tokenType: json.token_type ?? 'Bearer',
    scope: json.scope ?? cfg.scopes,
    obtainedAt: Date.now(),
  }
}

// ---------------------------------------------------------------------------
// Login interativo (authorization code + PKCE + callback localhost)
// ---------------------------------------------------------------------------

const CALLBACK_HTML = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>iFood — login concluído</title></head>
<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f7f7f7">
<div style="text-align:center;max-width:420px;padding:24px">
<div style="font-size:48px">🍕</div>
<h1 style="font-size:20px;margin:12px 0 4px">Login no iFood concluído!</h1>
<p style="color:#555">Você já pode fechar esta janela e voltar ao Orca.</p>
</div></body></html>`

/**
 * Inicia o login interativo. Abre o navegador, sobe o servidor de callback e aguarda.
 *
 * @param {object} cfg configuração efetiva
 * @param {object} [options]
 * @param {number} [options.timeoutMs] tempo máximo aguardando o callback
 * @param {boolean} [options.openBrowser=true] abre o navegador do usuário
 * @param {(url: string) => void} [options.onUrl] chamado com a URL de autorização assim
 *        que o callback local estiver pronto (antes de abrir o navegador)
 * @returns {Promise<{authorizeUrl: string, tokens: object}>}
 */
export async function interactiveLogin(cfg, options = {}) {
  if (!cfg.clientId) {
    throw new Error(
      'clientId não configurado. Crie um agente no portal do desenvolvedor iFood MCP e ' +
        'defina clientId em ~/.config/orca-ifood-mcp/config.json (ou na variável IFOOD_CLIENT_ID). ' +
        'O README tem o passo a passo.'
    )
  }

  let redirect
  try {
    redirect = new URL(cfg.redirectUri)
  } catch {
    throw new Error(`redirectUri inválida: ${cfg.redirectUri}`)
  }
  if (!['http:', 'https:'].includes(redirect.protocol)) {
    throw new Error(`redirectUri precisa ser http(s): ${cfg.redirectUri}`)
  }

  const state = randomState()
  const { verifier, challenge } = createPkce()

  const authorizeUrl = new URL(`${cfg.authBaseUrl}/authorize`)
  authorizeUrl.searchParams.set('response_type', 'code')
  authorizeUrl.searchParams.set('client_id', cfg.clientId)
  authorizeUrl.searchParams.set('redirect_uri', cfg.redirectUri)
  authorizeUrl.searchParams.set('scope', cfg.scopes)
  authorizeUrl.searchParams.set('state', state)
  authorizeUrl.searchParams.set('code_challenge', challenge)
  authorizeUrl.searchParams.set('code_challenge_method', 'S256')
  if (cfg.sendResource) authorizeUrl.searchParams.set('resource', cfg.gatewayUrl)

  const timeoutMs = options.timeoutMs ?? CALLBACK_TIMEOUT_MS
  const openBrowser = options.openBrowser !== false && process.env.IFOOD_NO_BROWSER !== '1'

  const callbackResult = await new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://${req.headers.host}`)
      if (url.pathname !== redirect.pathname) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Não encontrado')
        return
      }
      const code = url.searchParams.get('code')
      const returnedState = url.searchParams.get('state')
      const oauthError = url.searchParams.get('error')

      if (oauthError) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<h2>Não foi possível concluir o login no iFood</h2><p>' + oauthError + '</p>')
        cleanup()
        reject(new Error(`O iFood recusou o login: ${oauthError}`))
        return
      }
      if (!code || returnedState !== state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<h2>Callback inválido</h2><p>Código ausente ou state não confere.</p>')
        cleanup()
        reject(new Error('Callback de login inválido (código ausente ou state não confere).'))
        return
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(CALLBACK_HTML)
      cleanup()
      resolve(code)
    })

    const cleanup = () => {
      clearTimeout(timer)
      try {
        server.close()
      } catch {
        // já encerrado
      }
    }

    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Tempo esgotado aguardando o login no navegador.'))
    }, timeoutMs)
    timer.unref?.()

    server.on('error', (error) => {
      cleanup()
      if (error.code === 'EADDRINUSE') {
        reject(
          new Error(
            `A porta de ${redirect.port || (redirect.protocol === 'https:' ? 443 : 80)} está em uso. ` +
              `Libere-a ou configure outra redirectUri (que precisa estar cadastrada no portal iFood).`
          )
        )
      } else {
        reject(new Error(`Erro no servidor de callback: ${error.message}`))
      }
    })

    server.listen(Number(redirect.port || (redirect.protocol === 'https:' ? 443 : 80)), redirect.hostname, () => {
      options.onUrl?.(authorizeUrl.toString())
      if (openBrowser) openInBrowser(authorizeUrl.toString())
    })
  })

  // Troca o code pelos tokens (com o code_verifier — PKCE)
  const params = {
    grant_type: 'authorization_code',
    code: callbackResult,
    code_verifier: verifier,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
  }
  if (cfg.clientSecret) params.client_secret = cfg.clientSecret
  if (cfg.sendResource) params.resource = cfg.gatewayUrl

  const result = await postForm(`${cfg.authBaseUrl}/token`, params)
  if (!result.ok || !result.json?.access_token) {
    throw new Error(
      `Falha ao trocar o código por tokens: ${errorDetail(result)}. ` +
        'Confira clientId, clientSecret e a redirectUri cadastrada no portal.'
    )
  }
  return { authorizeUrl: authorizeUrl.toString(), tokens: tokensFromJson(result.json, cfg) }
}

function openInBrowser(url) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {
      // sem navegador disponível; a URL já foi impressa/devolvida ao chamador
    })
    child.unref()
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Persistência de tokens
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// TokenManager: carga, refresh automático (mutex) e revogação
// ---------------------------------------------------------------------------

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
    if (this.cfg.sendResource !== false) params.resource = this.cfg.gatewayUrl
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
    this.set(tokensFromJson(result.json, this.cfg))
  }

  /**
   * Retorna um access token válido, fazendo refresh automático quando necessário.
   * Lança AuthRequiredError quando não há sessão ou o refresh falhou.
   */
  async accessToken({ forceRefresh = false } = {}) {
    if (!this.tokens?.accessToken) {
      throw new AuthRequiredError(
        'Você ainda não conectou sua conta iFood. Use a ferramenta ifood_connect: ela abre o ' +
          'navegador para você entrar com sua conta iFood (ou rode orca-ifood-login no terminal).'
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
