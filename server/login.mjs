#!/usr/bin/env node
// CLI de login do iFood para o plugin Orca (opcional — o agente também consegue
// conectar via ferramenta ifood_connect).
//
//   orca-ifood-login                 inicia o login (Pending Action: aprova no celular)
//   orca-ifood-login --status        mostra o estado da conexão
//   orca-ifood-login --logout        revoga os tokens e apaga o armazenamento local
//
// Opções:
//   --client-id <id>          clientId do agente (portal do desenvolvedor iFood MCP)
//   --environment <env>       sandbox (padrão) ou production
//   --auth-url <url>          base do servidor de autenticação
//   --gateway-url <url>       base do gateway MCP
//   --config <path>           caminho do config.json
//   --scopes <lista>          scopes OAuth (espaço entre aspas)
//   --open                    abre o link de verificação no navegador (best effort)

import { spawn } from 'node:child_process'
import { loadConfig, VERSION } from './config.mjs'
import { TokenManager, requestDeviceCode, pollDeviceToken } from './auth.mjs'

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => argv[++i]
    switch (arg) {
      case '--status':
        opts.status = true
        break
      case '--logout':
        opts.logout = true
        break
      case '--open':
        opts.open = true
        break
      case '--client-id':
        opts.clientId = next()
        break
      case '--environment':
        opts.environment = next()
        break
      case '--auth-url':
        opts.authBaseUrl = next()
        break
      case '--gateway-url':
        opts.gatewayBaseUrl = next()
        break
      case '--config':
        opts.configPath = next()
        break
      case '--tokens':
        opts.tokensPath = next()
        break
      case '--scopes':
        opts.scopes = next()
        break
      case '--help':
      case '-h':
        opts.help = true
        break
      default:
        console.error(`Opção desconhecida: ${arg} (use --help)`)
        process.exit(2)
    }
  }
  return opts
}

function printHelp() {
  const script = `
  orca-ifood-login                 inicia o login (aprovação no celular)
  orca-ifood-login --status        mostra o estado da conexão
  orca-ifood-login --logout        revoga tokens e limpa o login local

Opções:
  --client-id <id>       clientId do agente iFood MCP
  --environment <env>    sandbox (padrão) | production
  --auth-url <url>       base do servidor de autenticação
  --gateway-url <url>    base do gateway MCP
  --config <path>        caminho do config.json
  --tokens <path>        caminho do tokens.json
  --scopes <lista>       scopes OAuth separados por espaço
  --open                 abre o link de verificação no navegador
  --help                 esta ajuda`
  console.log(script)
}

function openBrowser(url) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  } catch {
    // sem navegador disponível; o link já foi impresso
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const cfg = loadConfig(opts)
  const tokens = new TokenManager(cfg)

  if (opts.status) {
    const status = tokens.status()
    console.log('Plugin iFood para Orca v' + VERSION)
    console.log(`  config:      ${cfg.configPath}`)
    console.log(`  tokens:      ${cfg.tokensPath}`)
    console.log(`  ambiente:    ${cfg.environment}`)
    console.log(`  auth:        ${cfg.authBaseUrl}`)
    console.log(`  gateway:     ${cfg.gatewayBaseUrl}`)
    console.log(`  clientId:    ${cfg.clientId || '(não configurado)'}`)
    if (status.connected) {
      console.log(`  conectado:   sim`)
      console.log(`  expira em:   ${status.expiresAt ? new Date(status.expiresAt).toLocaleString() : '?'}`)
      console.log(`  scopes:      ${status.scope ?? '?'}`)
    } else {
      console.log('  conectado:   não')
      if (status.expiresAt) console.log('  (token local existe mas está expirado; rode o login de novo)')
    }
    return
  }

  if (opts.logout) {
    const result = await tokens.revoke()
    console.log(
      result.revoked
        ? 'Tokens revogados no iFood e removidos do disco. Pode rodar o login de novo quando quiser.'
        : `Login local removido. (revogação no iFood falhou: ${result.error ?? result.reason})`
    )
    return
  }

  // Login (Pending Action)
  if (!tokens.status().connected) {
    // segue para o fluxo de device code mesmo com token expirado
  }

  console.log('Solicitando código de acesso no iFood…')
  const device = await requestDeviceCode(cfg)

  console.log('')
  console.log('  ┌────────────────────────────────────────────────────────────┐')
  console.log('   1. Abra no celular (ou em outro dispositivo):')
  console.log(`      ${device.verificationUri}`)
  if (device.userCode) {
    console.log('   2. Se pedir, digite o código:')
    console.log(`      ${device.userCode}`)
  }
  console.log('   3. Entre com sua conta iFood e aprove o acesso.')
  console.log('  └────────────────────────────────────────────────────────────┘')
  console.log('')
  console.log('Aguardando aprovação… (Ctrl+C cancela)')

  if (opts.open) openBrowser(device.verificationUri)

  const result = await pollDeviceToken(cfg, device, {
    onTick: ({ status }) => {
      if (status === 'slow_down') process.stdout.write('.')
    },
  })

  if (!result) {
    console.log('\nO tempo esperado acabou, mas o código ainda pode estar válido.')
    console.log('Rode o comando de novo para tentar mais uma vez.')
    process.exitCode = 1
    return
  }

  tokens.set(result)
  console.log('\nLogin concluído! Tokens salvos em ' + cfg.tokensPath)
  console.log(`  token válido até: ${new Date(result.expiresAt).toLocaleString()}`)
  console.log(`  scopes:           ${result.scope}`)
  console.log('\nAgora é só pedir comida no Orca. 🍕')
}

main().catch((error) => {
  console.error(`\nErro: ${error.message}`)
  process.exit(1)
})
