# orca-ifood-plugin

Plugin do [Orca](https://orca.dev) que permite pedir comida no **iFood** direto dos seus
agentes: buscar restaurantes, montar o carrinho, finalizar o pedido e acompanhar a entrega —
tudo via [iFood MCP](https://mcp-developer.ifood.com.br/pt-BR/docs/guides).

> ⚠️ Projeto de estúdio, **não afiliado ao iFood**. Usar o iFood MCP exige acesso ao programa
> de desenvolvedores do iFood (criar um "agente" no portal e obter um `clientId`). Sem isso,
> o plugin instala e roda, mas o login (`ifood_connect`) não completa.

## Como funciona

O marketplace do iFood é **um MCP remoto único** (`https://consumer-mcp.ifood.com.br/marketplace`)
que reúne os quatro domínios (User, Offer Discovery, Cart, Order Tracking) e exige
**OAuth 2.1 com PKCE** contra o authorization server `https://id.ifood.com.br`.

O Orca até sabe iniciar sign-in OAuth em servidores MCP remotos, mas o sign-in embutido dele
exige *Dynamic Client Registration* (RFC 7591) — o `id.ifood.com.br` **não oferece** (verificado:
sem `registration_endpoint` no metadata, `/register` → 404). Por isso este plugin traz um
**servidor MCP local** (stdio) que faz o papel de cliente OAuth do iFood:

```
┌─────────┐  MCP/stdio  ┌───────────────────────┐  streamable HTTP   ┌──────────────────────────┐
│ Agentes │◄───────────►│ orca-ifood-plugin     │◄──────────────────►│ consumer-mcp.ifood.com.br│
│ (Orca)  │  N tools    │ server/ifood-mcp.mjs  │  Bearer + JSON-RPC │ /marketplace (MCP único: │
└─────────┘             │  OAuth 2.1 + PKCE     │                    │  user/discovery/cart/order)│
                        │  refresh automático   │                    └──────────────────────────┘
                        └──────────┬────────────┘
                                   │ authorization code + PKCE (navegador)
                                   ▼
                        id.ifood.com.br/authorize  ◄── usuário entra com a conta iFood
                        (callback: http://localhost:8765/callback)
```

- **Login**: o plugin sobe um callback local, abre o navegador, e o usuário entra na conta
  iFood. Tokens ficam em `~/.config/orca-ifood-mcp/tokens.json` (permissão `0600`).
- **Descoberta automática de ferramentas**: as ferramentas são listadas em tempo de execução
  do gateway (`tools/list`); se o iFood adicionar ferramentas, aparecem sozinhas.
- **Refresh automático**: renova o access token com antecedência e lida com rotação do
  refresh token.

> **Nota sobre a documentação oficial do iFood:** a documentação pública (o `llms.txt` do
> portal de desenvolvedores) descreve endpoints que não existem na prática
> (`auth.ifood.com.br`, `api-mcp.ifood.com/v3/*`, device flow "Pending Action",
> `@ifood/mcp-sdk`). Este plugin usa os endpoints **reais**, verificados por descoberta
> OAuth (RFC 9728/8414) em dezembro/2026. Como tudo é configurável, qualquer mudança de
> endpoint do iFood é ajuste de configuração, não de código.

## Requisitos

- **Orca ≥ 1.4.276** (versão em que `contributes.mcpServers` foi introduzido).
- **Node.js ≥ 20** no PATH da máquina onde o Orca roda (o servidor usa `fetch` nativo; zero
  dependências npm).
- **git** (o `npx` baixa o servidor do repositório).
- **Conta no portal do desenvolvedor iFood MCP** com um agente criado (`clientId`).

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
2. Crie um **agente** (nome, descrição, logo).
3. **Cadastre a URI de redirect** do agente como:
   ```
   http://localhost:8765/callback
   ```
   (é o callback local que este plugin usa; se quiser outra porta, ajuste `redirectUri` na
   configuração **e** no portal — as duas precisam ser idênticas.)
4. Selecione os scopes em cascata: **User Data → Discovery → Orders**.
5. Na página do agente, seção **Credenciais de acesso**, copie o **Client ID** (e o
   **Client Secret**, se o seu agente for confidencial — clientes públicos com PKCE não
   precisam).

### 2. Configurar o plugin

Crie `~/.config/orca-ifood-mcp/config.json` (Windows: `%APPDATA%\orca-ifood-mcp\config.json`):

```json
{
  "clientId": "seu-client-id-aqui"
}
```

Se o seu agente for confidencial, adicione `"clientSecret": "..."`. Você também pode usar
variáveis de ambiente (`IFOOD_CLIENT_ID`, `IFOOD_CLIENT_SECRET`, …) — a precedência é
**env > arquivo > padrão**. A tabela completa está em [Configuração](#configuração).

### 3. Conectar a conta iFood

De dois jeitos (equivalentes):

- **Pelo agente** (recomendado): pergunte no chat do Orca *"conecta no iFood"*. O agente chama
  `ifood_connect`, que **abre o navegador** para você entrar na sua conta iFood. A chamada pode
  responder `pending` enquanto você termina o login no navegador — aí é só chamar
  `ifood_status` (ou pedir de novo) até conectar.
- **No terminal**:

  ```bash
  npx -y -p github:leandroruel/orca-ifood-plugin orca-ifood-login
  # ou, com a pasta clonada:
  node server/login.mjs
  ```

  O navegador abre, você entra com a conta iFood, e os tokens são salvos em
  `~/.config/orca-ifood-mcp/tokens.json`.

> **Importante:** o login precisa acontecer no navegador do **mesmo computador onde o Orca
> roda** — o retorno da autenticação é um `localhost`. Se o agente te passar uma URL, abra-a
> aí, não no celular.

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
| `ifood_connect`    | Inicia/completa o login OAuth (abre o navegador). Retorna o status ou `pending` com a URL. |
| `ifood_status`     | Conexão, expiração do token, URLs do gateway e auth, descoberta de ferramentas. |
| `ifood_disconnect` | Revoga o token no iFood e apaga os tokens locais.                      |

### Ferramentas do iFood (descobertas do gateway)

O gateway reúne os quatro domínios; as ferramentas são descobertas em runtime. Conforme a
documentação oficial, são ~25:

| Domínio    | Ferramentas                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| **User**   | `getUser`, `listAddresses`, `createAddress`                                                              |
| **Discovery** | `listItemTaxonomy`, `searchOffers`, `browseOffers`, `getRecommendations`, `getMerchant`, `getItem`    |
| **Cart**   | `listCarts`, `createCart`, `getCart`, `getCartDeliveryMethods`, `addItemToCart`, `updateCartItem`, `removeItemFromCart`, `removeVoucher`, `listVouchers`, `setVoucher`, `setCartDelivery`, `listPaymentMethods`, `setCartPayment`, `submitOrder` |
| **Order**  | `trackOrder`, `getOrder`                                                                                 |

## Configuração

Arquivo: `~/.config/orca-ifood-mcp/config.json` (sobreponível com `IFOOD_MCP_CONFIG`).
Veja [`config.example.json`](config.example.json).

| Campo (arquivo)     | Variável de ambiente        | Padrão                                          | Descrição |
| ------------------- | --------------------------- | ----------------------------------------------- | --------- |
| `clientId`          | `IFOOD_CLIENT_ID`           | —                                               | Client ID do agente no portal iFood (obrigatório para login). |
| `clientSecret`      | `IFOOD_CLIENT_SECRET`       | —                                               | Só para clientes confidenciais; público com PKCE não precisa. |
| `gatewayUrl`        | `IFOOD_GATEWAY_URL`         | `https://consumer-mcp.ifood.com.br/marketplace` | URL do MCP gateway (sem barra final). |
| `authBaseUrl`       | `IFOOD_AUTH_BASE_URL`       | `https://id.ifood.com.br`                       | Base do servidor OAuth (`/authorize`, `/token`, `/revoke`). |
| `redirectUri`       | `IFOOD_REDIRECT_URI`        | `http://localhost:8765/callback`                | Callback local do login — **precisa estar cadastrada no portal iFood**. |
| `scopes`            | `IFOOD_SCOPES`              | `openid profile email phone address user:read user:write discovery:read cart:read cart:write order:read order:track` | Scopes OAuth solicitados no login. |
| `sendResource`      | `IFOOD_SEND_RESOURCE`       | `true`                                          | Envia o parâmetro `resource` (RFC 8707) nas chamadas OAuth. |
| `callTimeoutMs`     | `IFOOD_CALL_TIMEOUT_MS`     | `120000`                                        | Timeout de chamadas de ferramenta. |
| `discoveryTimeoutMs`| `IFOOD_DISCOVERY_TIMEOUT_MS`| `20000`                                         | Timeout da descoberta de ferramentas. |
| —                   | `IFOOD_MCP_TOKENS`          | `~/.config/orca-ifood-mcp/tokens.json`          | Onde os tokens ficam. |

### Endpoints reais (verificados)

Descobertos via `https://consumer-mcp.ifood.com.br/.well-known/oauth-protected-resource/marketplace`
e `https://id.ifood.com.br/.well-known/openid-configuration`:

| Papel | Valor |
| --- | --- |
| Gateway MCP (recurso protegido) | `https://consumer-mcp.ifood.com.br/marketplace` |
| Authorization server | `https://id.ifood.com.br` (issuer `https://id.ifood.com.br/3p`) |
| Authorization / Token / Revogação | `/authorize` · `/token` · `/revoke` |
| Grants | `authorization_code` (+ PKCE S256, PAR) e `refresh_token` |
| Sem | device flow, dynamic client registration |

## Segurança

- Tokens ficam em `tokens.json` com permissão `0600`, no diretório de configuração do usuário.
- O manifesto do plugin é público e **não contém nenhum segredo** (o Orca nem aceita `headers`
  em `contributes.mcpServers` justamente por isso).
- `client_secret` é opcional e só é usado se configurado localmente.
- PKCE (S256) em todo login; `state` aleatório validado no callback.
- Logs (stderr) nunca imprimem tokens.
- `submitOrder` exige `userConsent: true`; as instruções do servidor mandam o agente pedir
  consentimento explícito do usuário antes de finalizar qualquer pedido.

## Problemas comuns

| Sintoma | Causa provável / solução |
| ------- | ------------------------ |
| `Command not found` no servidor MCP | Node/npx fora do PATH do Orca. Instale Node ≥ 20 e garanta que `npx` resolve num shell de login (`which npx`). |
| `clientId não configurado` | Crie o `~/.config/orca-ifood-mcp/config.json` (ou `IFOOD_CLIENT_ID`) — seção [Primeiro uso](#primeiro-uso). |
| `invalid_client` / `unauthorized_client` no login | `clientId` (ou `clientSecret`) errado, ou agente não aprovado no portal. |
| Erro de redirect_uri no portal/iFood | A `redirectUri` da config precisa ser **exatamente** a cadastrada no agente (`http://localhost:8765/callback` por padrão). |
| `A porta 8765 está em uso` | Libere a porta ou configure outra `redirectUri` (e cadastre-a no portal). |
| Login não completa | O navegador tem que abrir no **mesmo computador do Orca** (callback localhost). Confira também se o agente está habilitado no portal. |
| HTTP 401/403 do gateway | Sessão revogada ou scopes insuficientes: `ifood_disconnect` + `ifood_connect` de novo; confira os scopes do agente no portal. |
| HTTP 404 do gateway | A URL do gateway mudou: ajuste `gatewayUrl` na config. |
| Ferramentas iFood não aparecem no agente | Confira em **Settings → MCP servers** se o `ifood` está ligado para aquele agente/workspace; rode `ifood_status` para ver o estado da descoberta. |
| Nada funciona de jeito nenhum | Rode `npm test` — a suíte sobe um iFood fake em loopback e valida o fluxo completo (OAuth + PKCE + gateway). |

## Desenvolvimento

```
server/
  ifood-mcp.mjs   # servidor MCP stdio (entry declarado no manifesto)
  login.mjs       # CLI de login/status/logout
  auth.mjs        # OAuth 2.1: authorization code + PKCE, callback localhost, refresh, revoke, store 0600
  mcp-client.mjs  # cliente MCP streamable HTTP (JSON + SSE, sessões, retry 401/404)
  gateway.mjs     # gateway MCP único: descoberta de ferramentas, roteamento, cache
  config.mjs      # config/env/padrões
test/
  fake-ifood.mjs  # autorização OAuth + gateway MCP falsos (loopback, valida PKCE)
  run-test.mjs    # teste ponta-a-ponta (npm test)
```

```bash
npm test          # suíte ponta-a-ponta (fake iFood em loopback, sem rede)
npm run login     # CLI de login
npm run mcp       # roda o servidor stdio direto (para depurar com um cliente MCP)
```

O teste cobre: initialize, descoberta, erros sem login, login completo (authorization code +
PKCE com verificação de challenge/state), roteamento de chamadas (SSE + JSON), refresh com
rotação de token, disconnect/revoke e o CLI.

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
