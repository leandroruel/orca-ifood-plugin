// Teste ponta-a-ponta do servidor MCP do plugin iFood.
//
// Sobe o fake-iFood (auth + gateway MCP), inicia server/ifood-mcp.mjs com config
// temporário apontando para ele, e exercita o fluxo completo:
//   initialize → tools/list → chamada sem login (erro de auth) → ifood_connect
//   (device flow com aprovação simulada) → descoberta das ferramentas remotas
//   → tools/call roteado → refresh automático de token → ifood_disconnect.
//
// Rode com: npm test

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFakeIfood } from './fake-ifood.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = join(ROOT, 'server', 'ifood-mcp.mjs')
const LOGIN_CLI = join(ROOT, 'server', 'login.mjs')

let passed = 0
let failed = 0

function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log(`  ✔ ${name}`)
  } else {
    failed++
    console.error(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/** Sobe uma instância do servidor MCP e devolve um driver JSON-RPC sobre o stdio dela. */
function spawnServer(env) {
  const server = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let log = ''
  server.stderr.on('data', (chunk) => {
    log += chunk.toString()
  })

  let nextId = 1
  let buffer = ''
  const pending = new Map()
  const notifications = []
  const notificationWaiters = []

  server.stdout.on('data', (chunk) => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      } else if (msg.method) {
        notifications.push(msg)
        for (const waiter of notificationWaiters.splice(0)) waiter()
      }
    }
  })

  function request(method, params, timeoutMs = 20_000) {
    const id = nextId++
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`timeout esperando resposta de ${method}`))
        }
      }, timeoutMs)
      timer.unref?.()
    })
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return promise
  }

  function notify(method, params) {
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async function waitForNotification(method, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = notifications.find((n) => n.method === method)
      if (found) return found
      if (Date.now() >= deadline) return null
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 250)
        notificationWaiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  return {
    server,
    request,
    notify,
    waitForNotification,
    getLog: () => log,
    kill: () => server.kill('SIGTERM'),
  }
}

const textOf = (result) =>
  (result?.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n')

async function main() {
  const fake = await startFakeIfood()
  const dir = mkdtempSync(join(tmpdir(), 'orca-ifood-test-'))
  const configPath = join(dir, 'config.json')
  const tokensPath = join(dir, 'tokens.json')
  writeFileSync(configPath, JSON.stringify({ clientId: 'test-client' }))

  const env = {
    ...process.env,
    IFOOD_MCP_CONFIG: configPath,
    IFOOD_MCP_TOKENS: tokensPath,
    IFOOD_ENVIRONMENT: 'sandbox',
    IFOOD_AUTH_BASE_URL: fake.baseUrl,
    IFOOD_GATEWAY_BASE_URL: fake.baseUrl,
  }

  let conn = spawnServer(env)
  const { request, notify, waitForNotification } = conn

  try {
    console.log('\n1) initialize')
    const init = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-harness', version: '0.0.0' },
    })
    check('serverInfo.name é "ifood"', init?.serverInfo?.name === 'ifood', JSON.stringify(init?.serverInfo))
    check('instructions presentes', typeof init?.instructions === 'string' && init.instructions.length > 100)
    check('capabilities.tools.listChanged', init?.capabilities?.tools?.listChanged === true)

    console.log('\n2) tools/list antes do login (só meta-ferramentas)')
    const list1 = await request('tools/list', {})
    const names1 = (list1?.tools ?? []).map((t) => t.name)
    check(
      'expõe as 3 meta-ferramentas',
      ['ifood_connect', 'ifood_status', 'ifood_disconnect'].every((n) => names1.includes(n)),
      names1.join(',')
    )
    check('ainda sem ferramentas remotas', names1.length === 3, `got ${names1.length}`)

    console.log('\n3) chamada remota sem login → erro de autenticação amigável')
    const noAuth = await request('tools/call', { name: 'searchOffers', arguments: { query: 'pizza' } })
    check('isError=true', noAuth?.isError === true)
    check('mensagem cita ifood_connect', textOf(noAuth).includes('ifood_connect'), textOf(noAuth).slice(0, 120))

    console.log('\n4) ifood_status desconectado')
    const status1 = JSON.parse(textOf(await request('tools/call', { name: 'ifood_status', arguments: {} })))
    check('connected=false', status1.connected === false)
    check('clientId visível', status1.clientId === 'test-client')

    console.log('\n5) ifood_connect (device flow com aprovação simulada)')
    const connectStarted = Date.now()
    const connect = await request('tools/call', { name: 'ifood_connect', arguments: {} }, 30_000)
    check('conectou em uma chamada', textOf(connect).includes('Conectado ao iFood'), textOf(connect).slice(0, 160))
    check('demorou o esperado (~1s de polling)', Date.now() - connectStarted >= 900)
    check('device_polls no fake >= 2', fake.state.devicePolls >= 2, `polls=${fake.state.devicePolls}`)

    const tokenStat = statSync(tokensPath)
    check('tokens.json com permissão 0600', (tokenStat.mode & 0o777) === 0o600, (tokenStat.mode & 0o777).toString(8))

    console.log('\n6) descoberta das ferramentas remotas + list_changed')
    const changed = await waitForNotification('notifications/tools/list_changed')
    check('notificação tools/list_changed recebida', changed !== null)
    const list2 = await request('tools/list', {})
    const names2 = (list2?.tools ?? []).map((t) => t.name)
    const expectedRemote = ['getUser', 'listAddresses', 'searchOffers', 'createCart', 'submitOrder', 'trackOrder']
    check('todas as 6 ferramentas fake descobertas', expectedRemote.every((n) => names2.includes(n)), names2.join(','))
    check('total = 3 meta + 6 remotas', names2.length === 9, `got ${names2.length}`)

    console.log('\n7) tools/call roteado para o domínio certo (SSE e JSON)')
    const viaSse = await request('tools/call', { name: 'searchOffers', arguments: { query: 'pizza' } })
    const ssePayload = JSON.parse(textOf(viaSse))
    check('searchOffers ok via SSE', ssePayload.ok === true && ssePayload.domain === 'discovery')
    const viaJson = await request('tools/call', { name: 'createCart', arguments: { merchantId: 'm-1', addressId: 'a-1' } })
    const jsonPayload = JSON.parse(textOf(viaJson))
    check('createCart ok via JSON', jsonPayload.ok === true && jsonPayload.domain === 'cart')
    check('argumentos repassados', jsonPayload.args?.merchantId === 'm-1')
    check('chamadas chegam ao gateway fake', fake.state.calls.length >= 2, `calls=${fake.state.calls.length}`)

    console.log('\n8) refresh automático com token expirado (reinicia o servidor relendo o disco)')
    const stored = JSON.parse(readFileSync(tokensPath, 'utf8'))
    stored.expiresAt = Date.now() - 1000 // expirado no disco
    writeFileSync(tokensPath, JSON.stringify(stored))
    conn.kill()
    await new Promise((r) => setTimeout(r, 150))
    const refreshesBefore = fake.state.refreshCount
    conn = spawnServer(env)
    // O servidor recarrega o token expirado; a primeira chamada (ou o auto-discover no boot)
    // faz refresh antes de usar.
    const afterRefresh = await conn.request('tools/call', { name: 'trackOrder', arguments: { orderId: 'o-1' } })
    const refreshPayload = JSON.parse(textOf(afterRefresh))
    check('chamada funcionou após refresh', refreshPayload.ok === true && refreshPayload.domain === 'order')
    check('fake recebeu refresh_token grant', fake.state.refreshCount > refreshesBefore, `refreshes=${fake.state.refreshCount - refreshesBefore}`)
    const rotated = JSON.parse(readFileSync(tokensPath, 'utf8'))
    check('refresh token rotacionado no disco', rotated.refreshToken === 'rt-2', rotated.refreshToken)

    console.log('\n9) ifood_disconnect')
    const disc = await conn.request('tools/call', { name: 'ifood_disconnect', arguments: {} })
    check('mensagem de desconexão', textOf(disc).includes('Desconectado'), textOf(disc).slice(0, 120))
    check('fake recebeu revoke', fake.state.revokeCount >= 1)
    let tokensGone = false
    try {
      statSync(tokensPath)
    } catch {
      tokensGone = true
    }
    check('tokens.json removido', tokensGone)

    const afterDisc = await conn.request('tools/call', { name: 'getUser', arguments: {} })
    check('chamada remota após disconnect falha com auth', afterDisc?.isError === true)

    console.log('\n10) CLI: orca-ifood-login --status')
    const cliStatus = await new Promise((resolve) => {
      const child = spawn(process.execPath, [LOGIN_CLI, '--status'], { env })
      let out = ''
      child.stdout.on('data', (c) => (out += c))
      child.on('exit', (code) => resolve({ code, out }))
    })
    check('CLI --status sai com código 0', cliStatus.code === 0, `code=${cliStatus.code}`)
    check('CLI mostra config', cliStatus.out.includes('config:'), cliStatus.out.slice(0, 120))

    console.log('\n10b) CLI: login completo e logout')
    const cliLogin = await new Promise((resolve) => {
      const child = spawn(process.execPath, [LOGIN_CLI], { env })
      let out = ''
      child.stdout.on('data', (c) => (out += c))
      child.on('exit', (code) => resolve({ code, out }))
    })
    check('CLI login sai com código 0', cliLogin.code === 0, cliLogin.out.slice(-200))
    check('CLI imprime link de verificação', cliLogin.out.includes('http'), cliLogin.out.slice(0, 120))
    check('CLI salva tokens', (() => { try { statSync(tokensPath); return true } catch { return false } })())
    const cliLogout = await new Promise((resolve) => {
      const child = spawn(process.execPath, [LOGIN_CLI, '--logout'], { env })
      let out = ''
      child.stdout.on('data', (c) => (out += c))
      child.on('exit', (code) => resolve({ code, out }))
    })
    check('CLI logout sai com código 0', cliLogout.code === 0)
    check('CLI logout remove tokens', (() => { try { statSync(tokensPath); return false } catch { return true } })())

    console.log('\n11) ping e método desconhecido')
    const ping = await conn.request('ping', {})
    check('ping responde {}', ping !== undefined)
    const badMethod = await conn.request('resources/subscribe', {}).catch((e) => e.message)
    check('método desconhecido → erro JSON-RPC', /não suportado/i.test(String(badMethod)), String(badMethod))

    notify('notifications/cancelled', { requestId: 1 })
    await new Promise((r) => setTimeout(r, 100))
    check('notificação não quebra o servidor', conn.server.exitCode === null)
  } finally {
    conn.kill()
    await fake.close()
    rmSync(dir, { recursive: true, force: true })
  }

  console.log(`\n${passed} passaram, ${failed} falharam`)
  if (failed > 0) {
    console.error('\n--- logs do servidor ---\n' + conn.getLog())
    process.exit(1)
  }
}

main().catch((error) => {
  console.error('FALHA NO HARNESS:', error)
  process.exit(1)
})
