#!/usr/bin/env node
// CLI de login do iFood para o plugin Orca (opcional — o agente também consegue
// conectar via ferramenta ifood_connect).
//
//   orca-ifood-login                 inicia o login (navegador abre; você entra na conta iFood)
//   orca-ifood-login --status        mostra o estado da conexão
//   orca-ifood-login --logout        revoga os tokens e apaga o armazenamento local
//
// Opções:
//   --client-id <id>          clientId do agente (portal do desenvolvedor iFood MCP)
//   --client-secret <segredo> client secret (só para clientes confidenciais)
//   --auth-url <url>          base do servidor de autenticação (padrão https://id.ifood.com.br)
//   --gateway-url <url>       URL do gateway MCP do iFood
//   --redirect-uri <uri>      URI de callback (precisa estar cadastrada no portal iFood)
//   --config <path>           caminho do config.json
//   --tokens <path>           caminho do tokens.json
//   --scopes <lista>          scopes OAuth (valor único, sem espaços — entre aspas)
//   --no-browser              não abre o navegador; só imprime a URL
//   --help                    esta ajuda

import { loadConfig, VERSION } from './config.mjs'
import { TokenManager, interactiveLogin } from './auth.mjs'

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
      case '--no-browser':
        opts.noBrowser = true
        break
      case '--client-id':
        opts.clientId = next()
        break
      case '--client-secret':
        opts.clientSecret = next()
        break
      case '--auth-url':
        opts.authBaseUrl = next()
        break
      case '--gateway-url':
        opts.gatewayUrl = next()
        break
      case '--redirect-uri':
        opts.redirectUri = next()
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
  console.log(`
  orca-ifood-login                 inicia o login (navegador; você entra na conta iFood)
  orca-ifood-login --status        mostra o estado da conexão
  orca-ifood-login --logout        revoga tokens e limpa o login local

Opções:
  --client-id <id>       clientId do agente iFood MCP
  --client-secret <s>    client secret (clientes confidenciais)
  --auth-url <url>       base do servidor de autenticação
  --gateway-url <url>    URL do gateway MCP do iFood
  --redirect-uri <uri>   URI de callback (cadastrada no portal iFood)
  --config <path>        caminho do config.json
  --tokens <path>        caminho do tokens.json
  --scopes <lista>       scopes OAuth (um único valor, entre aspas)
  --no-browser           não abre o navegador; só imprime a URL
  --help                 esta ajuda`)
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
    console.log(`  gateway:     ${cfg.gatewayUrl}`)
    console.log(`  auth:        ${cfg.authBaseUrl}`)
    console.log(`  redirectUri: ${cfg.redirectUri}`)
    console.log(`  clientId:    ${cfg.clientId || '(não configurado)'}`)
    if (status.connected) {
      console.log('  conectado:   sim')
      console.log(
        `  expira em:   ${status.expiresAt ? new Date(status.expiresAt).toLocaleString() : '?'}`
      )
      console.log(`  scopes:      ${status.scope ?? '?'}`)
    } else {
      console.log('  conectado:   não')
      if (status.expiresAt) {
        console.log('  (token local existe mas está expirado; rode o login de novo)')
      }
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

  // Login interativo (authorization code + PKCE)
  console.log('Iniciando login no iFood…')
  console.log(
    'O navegador vai abrir para você entrar na sua conta iFood. O login precisa acontecer'
  )
  console.log('neste mesmo computador (o retorno é um localhost).\n')

  let printedUrl = false
  const { tokens: newTokens } = await interactiveLogin(cfg, {
    openBrowser: !opts.noBrowser,
    onUrl: (url) => {
      printedUrl = true
      console.log('Se o navegador não abrir sozinho, acesse:\n')
      console.log(`  ${url}\n`)
    },
  })

  if (!printedUrl && opts.noBrowser) {
    console.log('(nenhuma URL impressa — verifique a configuração)')
  }

  tokens.set(newTokens)
  console.log('\nLogin concluído! Tokens salvos em ' + cfg.tokensPath)
  console.log(`  token válido até: ${new Date(newTokens.expiresAt).toLocaleString()}`)
  console.log(`  scopes:           ${newTokens.scope}`)
  console.log('\nAgora é só pedir comida no Orca. 🍕')
}

main().catch((error) => {
  console.error(`\nErro: ${error.message}`)
  process.exit(1)
})
