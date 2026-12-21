# orca-ifood-plugin

Plugin do [Orca](https://orca.dev) que permite pedir comida no **iFood** direto dos seus
agentes: buscar restaurantes, montar o carrinho, finalizar o pedido e acompanhar a entrega —
tudo via [iFood MCP](https://mcp-developer.ifood.com.br/pt-BR/docs/guides).

> ⚠️ Projeto de estúdio, **não afiliado ao iFood**. Usar o iFood MCP exige acesso ao programa
> de desenvolvedores do iFood (criar um "agente" no portal e obter um `clientId`). Sem isso,
> o plugin instala e roda, mas o login (`ifood_connect`) não completa.

## Como funciona

O Orca sabe iniciar servidores MCP declarados em plugins (`contributes.mcpServers`). Este
plugin declara **um** servidor MCP local; ele, por sua vez, fala com os **quatro MCPs do
iFood** (User, Discovery, Cart e Order) atrás do gateway agêntico do iFood, cuidando de:

- **OAuth 2.1 + Device Flow (RFC 8628, "Pending Action")** — o usuário aprova no celular;
  o agente nunca vê senha nem token. Fluxo recomendado pela própria documentação do iFood
  para agentes e CLIs.
- **Descoberta automática de ferramentas** — as ~25 ferramentas (`searchOffers`,
  `createCart`, `submitOrder`, `trackOrder`…) são listadas em tempo de execução a partir do
  gateway; se o iFood adicionar ferramentas, aparecem sozinhas.
- **Refresh automático de tokens** — renova o access token (~1 h) com antecedência e lida com
  rotação do refresh token (~30 dias).

```
┌─────────┐  MCP/stdio  ┌──────────────────────┐  streamable HTTP   ┌─────────────────────┐
│ Agentes │◄───────────►│ orca-ifood-plugin    │◄──────────────────►│ Gateway iFood MCP   │
│ (Orca)  │  28 tools   │ server/ifood-mcp.mjs │  Bearer + JSON-RPC │ api-mcp.ifood.com.br│
└─────────┘             │  + auth OAuth 2.1    │  /v3/user|discovery│  (4 MCPs: user,     │
                        │  + refresh/revoke    │  |cart|order       │   discovery, cart,  │
                        └──────────┬───────────┘                    │   order)            │
                                   │ device flow                    └─────────────────────┘
                                   ▼
                        auth.ifood.com.br  ◄── usuário aprova no celular
```

## Requisitos

- **Orca ≥ 1.4.276** (versão em que `contributes.mcpServers` foi introduzido).
- **Node.js ≥ 20** no PATH da máquina onde o Orca roda (o servidor usa `fetch` nativo; zero
  dependências npm).
- **git** (o `npx` baixa o servidor do repositório).
- **Conta no portal de desenvolvedores do iFood MCP** com um agente criado (`clientId`).

## Instalação no Orca

### Opção A — pasta de desenvolvimento (para testar agora)

1. Clone este repositório.
2. No Orca: **Settings → Plugins → ⋯ → Development folders…** e adicione a pasta do repo.
3. Ative o plugin **iFood** quando solicitado.
4. **Settings → MCP servers → From plugins**: o servidor `ifood` aparece lá; ligue-o para os
   agentes e workspaces desejados.

> Para testar sem depender do GitHub, aponte o servidor para o caminho local. Edite
> `orca-plugin.json` e troque o `args` por um caminho absoluto:
>
> ```json
> { "name": "ifood", "command": "node", "args": ["/caminho/para/orca-ifood-plugin/server/ifood-mcp.mjs"] }
> ```
>
> (Lembre de reverter antes de publicar — caminhos absolutos não são portáteis.)

### Opção B — catálogo da comunidade (após publicar no GitHub)

Siga [Publicar](#publicar-o-plugin) abaixo. Depois, adicione o catálogo da comunidade em
**Settings → Plugins → ⋯ → Catalog sources…** e instale **iFood**.

## Primeiro uso

### 1. Criar o agente no iFood (obter o `clientId`)

1. Crie sua conta no [portal do desenvolvedor iFood MCP](https://mcp-developer.ifood.com.br)
   (perfil *Personal* dá acesso imediato ao sandbox).
2. Crie um **agente** (nome, descrição, logo) e anote o **Client ID** gerado.
3. Selecione os scopes em cascata: **User Data → Discovery → Orders**
   (o plugin pede: `openid profile email phone address user:read user:write discovery:read
   cart:read cart:write order:read order:track`).

### 2. Configurar o plugin

Crie `~/.config/orca-ifood-mcp/config.json` (Windows: `%APPDATA%\orca-ifood-mcp\config.json`):

```json
{
  "clientId": "seu-client-id-aqui",
  "environment": "sandbox"
}
```

Você também pode usar variáveis de ambiente (`IFOOD_CLIENT_ID`, `IFOOD_ENVIRONMENT`, …) —
a precedência é **env > arquivo > padrão**. A tabela completa está em
[Configuração](#configuração).

### 3. Conectar a conta iFood

De dois jeitos (equivalentes):

- **Pelo agente** (recomendado): pergunte no chat do Orca *"conecta no iFood"*. O agente chama
  `ifood_connect`, te devolve um **link + código** e você aprova no celular. Ele confere com
  `ifood_status` até conectar.
- **No terminal**:

  ```bash
  npx -y -p github:leandroruel/orca-ifood-plugin orca-ifood-login
  # ou, com a pasta clonada:
  node server/login.mjs
  ```

  O CLI imprime o link/código, aguarda a aprovação e salva os tokens em
  `~/.config/orca-ifood-mcp/tokens.json` (permissão `0600`).

### 4. Pedir comida 🍕

Exemplos de prompts que funcionam nos agentes do Orca:

- *"Me pede uma pizza margherita no iFood, delivery em casa"*
- *"O que tem de bom para abrir perto de mim no iFood?"*
- *"Cadê meu pedido do iFood? Já saiu para entrega?"*
- *"Conecta no iFood e lista meus endereços"*

O servidor expõe um `instructions` no `initialize` com o fluxo obrigatório de pedido
(endereço → busca → carrinho → entrega → pagamento → **consentimento explícito** →
`submitOrder` → acompanhamento), então o agente segue a sequência certa sem você precisar
decorar ferramenta por ferramenta. **`submitOrder` só é chamado com `userConsent: true` —
ou seja, só depois que você pedir para enviar o pedido.**

## Ferramentas

### Meta-ferramentas (do plugin)

| Ferramenta         | O que faz                                                              |
| ------------------ | ---------------------------------------------------------------------- |
| `ifood_connect`    | Inicia/completa o login (device flow). Retorna o status ou o link+código para o usuário aprovar. |
| `ifood_status`     | Conexão, expiração do token, ambiente e saúde de cada MCP.             |
| `ifood_disconnect` | Revoga o token no iFood e apaga os tokens locais.                      |

### Ferramentas do iFood (descobertas do gateway)

| MCP         | Ferramentas                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| **User**    | `getUser`, `listAddresses`, `createAddress`                                                              |
| **Discovery** | `listItemTaxonomy`, `searchOffers`, `browseOffers`, `getRecommendations`, `getMerchant`, `getItem`    |
| **Cart**    | `listCarts`, `createCart`, `getCart`, `getCartDeliveryMethods`, `addItemToCart`, `updateCartItem`, `removeItemFromCart`, `removeVoucher`, `listVouchers`, `setVoucher`, `setCartDelivery`, `listPaymentMethods`, `setCartPayment`, `submitOrder` |
| **Order**   | `trackOrder`, `getOrder`                                                                                 |

Em caso de colisão de nomes entre domínios, as ferramentas recebem o prefixo do domínio
(ex.: `cart_getCart`). Nomes atuais não colidem.

## Configuração

Arquivo: `~/.config/orca-ifood-mcp/config.json` (sobreponível com `IFOOD_MCP_CONFIG`).
Veja [`config.example.json`](config.example.json).

| Campo (arquivo)   | Variável de ambiente        | Padrão                | Descrição                                        |
| ----------------- | --------------------------- | --------------------- | ------------------------------------------------ |
| `clientId`        | `IFOOD_CLIENT_ID`           | —                     | Client ID do agente no portal iFood (obrigatório para login). |
| `clientSecret`    | `IFOOD_CLIENT_SECRET`       | —                     | Só para clientes confidenciais; público não precisa. |
| `environment`     | `IFOOD_ENVIRONMENT`         | `sandbox`             | `sandbox` ou `production`.                       |
| `authBaseUrl`     | `IFOOD_AUTH_BASE_URL`       | preset do ambiente    | Base do servidor OAuth.                          |
| `gatewayBaseUrl`  | `IFOOD_GATEWAY_BASE_URL`    | preset do ambiente    | Base do gateway MCP.                             |
| `endpoints`       | `IFOOD_ENDPOINT_<DOMÍNIO>`  | `{gateway}/v3/<domínio>` | Mapa `{user, discovery, cart, order}` com URLs completas. |
| `scopes`          | `IFOOD_SCOPES`              | scopes completos acima | Scopes OAuth solicitados no login.               |
| `callTimeoutMs`   | `IFOOD_CALL_TIMEOUT_MS`     | `120000`              | Timeout de chamadas de ferramenta.               |
| `discoveryTimeoutMs` | `IFOOD_DISCOVERY_TIMEOUT_MS` | `20000`             | Timeout da descoberta de ferramentas.            |
| —                 | `IFOOD_MCP_TOKENS`          | `~/.config/orca-ifood-mcp/tokens.json` | Onde os tokens ficam. |

### Ambientes e URLs

| Ambiente     | Auth (padrão)                | Gateway (padrão)               |
| ------------ | ---------------------------- | ------------------------------ |
| `sandbox`    | `https://dev-auth.ifood.com.br`  | `https://dev-api-mcp.ifood.com.br`  |
| `production` | `https://auth.ifood.com.br`      | `https://api-mcp.ifood.com.br`      |

> **Nota:** a documentação pública do iFood oscila entre domínios `.ifood.com` e
> `.ifood.com.br`. Este plugin usa os `.com.br` por padrão, que são os que resolvem
> publicamente hoje. Se a iFood mudar (ou o seu agente for liberado em outro domínio),
> basta ajustar `authBaseUrl`/`gatewayBaseUrl`/`endpoints` na configuração — o código não
> depende de nenhum desses valores.

## Segurança

- Tokens ficam em `tokens.json` com permissão `0600`, no diretório de configuração do usuário.
- O manifesto do plugin é público e **não contém nenhum segredo** (o Orca nem aceita `headers`
  em `contributes.mcpServers` justamente por isso).
- `client_secret` é opcional e só é usado se configurado localmente.
- Logs (stderr) nunca imprimem tokens.
- `submitOrder` exige `userConsent: true`; as instruções do servidor mandam o agente pedir
  consentimento explícito do usuário antes de finalizar qualquer pedido.

## Problemas comuns

| Sintoma | Causa provável / solução |
| ------- | ------------------------ |
| `Command not found` no servidor MCP | Node/npx fora do PATH do Orca. Instale Node ≥ 20 e garanta que `npx` resolve num shell de login (`which npx`). |
| `clientId não configurado` | Crie o `~/.config/orca-ifood-mcp/config.json` (ou `IFOOD_CLIENT_ID`) — seção [Primeiro uso](#primeiro-uso). |
| `Falha ao iniciar o login iFood` | `clientId` errado, agente não habilitado no portal, ou ambiente errado (sandbox vs produção). |
| HTTP 302/404 do gateway | O endpoint mudou ou o agente não tem acesso àquele ambiente. Ajuste `endpoints` na config. |
| `O iFood rejeitou a sessão` | Rode `ifood_disconnect` + `ifood_connect` de novo; confira os scopes do agente no portal. |
| Ferramentas iFood não aparecem no agente | Confira em **Settings → MCP servers** se o `ifood` está ligado para aquele agente/workspace; rode `ifood_status` para ver a saúde de cada domínio. |
| Nada funciona de jeito nenhum | Rode `node test/run-test.mjs` — a suíte sobe um iFood fake e valida o fluxo completo localmente. |

## Desenvolvimento

```
server/
  ifood-mcp.mjs   # servidor MCP stdio (entry declarado no manifesto)
  login.mjs       # CLI de login/status/logout
  auth.mjs        # OAuth 2.1: device flow, refresh, revoke, store 0600
  mcp-client.mjs  # cliente MCP streamable HTTP (JSON + SSE, sessões, retry 401/404)
  hub.mjs         # agrega os 4 MCPs, funde ferramentas, roteia chamadas
  config.mjs      # config/env/presets
test/
  fake-ifood.mjs  # auth + gateway MCPs falsos (loopback)
  run-test.mjs    # teste ponta-a-ponta (npm test)
```

```bash
npm test          # suíte ponta-a-ponta (fake iFood em loopback, sem rede)
npm run login     # CLI de login
npm run mcp       # roda o servidor stdio direto (para depurar com um cliente MCP)
```

O teste cobre: initialize, descoberta, erros sem login, device flow completo, roteamento
SSE+JSON, refresh com rotação de token, disconnect/revoke e o CLI.

## Publicar o plugin

### No catálogo da comunidade (Orca)

1. Tenha `orca-plugin.json` na raiz de um repositório **público** no GitHub (este repo já é).
2. Valide: `orca plugin validate .` (com o [Orca CLI](https://orca.dev/docs/cli/overview)).
3. Commit da versão + tag + push da tag:
   ```bash
   git tag -a v0.1.0 -m "v0.1.0" && git push origin v0.1.0
   ```
4. Adicione o tópico `orca-plugin` ao repositório:
   ```bash
   gh repo edit leandroruel/orca-ifood-plugin --add-topic orca-plugin
   ```
5. O [catálogo da comunidade](https://github.com/stablyai/orca-community-plugins) é gerado
   automaticamente. Confira a listagem em `https://orca.dev/plugins/leandroruel/orca-ifood-plugin`.

### Em um catálogo próprio (time/empresa)

```bash
git add -A && git commit -m "iFood plugin v0.1.0"
orca plugin release-entry .        # imprime o objeto de release (commit + contentHash)
```

Cole o objeto impresso no `releases[]` do seu `orca-catalog.json` (formato v2), valide com
`orca plugin validate ./orca-catalog.json` e compartilhe a URL do catálogo. Detalhes em
[Build a plugin and catalog](https://orca.dev/docs/plugins/publish).

### Servidor MCP via npm (opcional)

O manifesto usa `npx -y github:leandroruel/orca-ifood-plugin`. Se preferir publicar o servidor
no npm (ex.: `orca-ifood-mcp`), troque o `args` do manifesto para
`["-y", "orca-ifood-mcp"]` — o resto não muda.

## Licença

[MIT](LICENSE)
