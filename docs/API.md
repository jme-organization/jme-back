# API Documentation - JME-BOT

## 🔐 Autenticação

Todos os endpoints `/api/*` exigem `Authorization: Bearer <token>`, exceto `POST /api/auth/login`,
`GET /api/status`, `GET /api/health` e `GET /api/status-stream` (este com ticket quando `SSE_PUBLICO=false`).
**Não existe mais `x-api-key`** (removido em 04/09/2026, junto com a `ADMIN_API_KEY` e a rota `/qr`).

Detalhe completo (login por pessoa, entrada de emergência, papéis, permissões por rota, pedido de
permissão, auditoria, flags e rollout): **[docs/AUTH.md](AUTH.md)**.

### `POST /api/auth/login`

```json
{ "login": "maria", "senha": "..." }          → { "token", "expiraEm": "12h", "usuario": {...}, "trocar_senha": false }
{ "senha": "<ADMIN_SENHA>" }                   → { "token", "expiraEm": "7d", "emergencia": true }   (entrada de emergência)
```

Além do 401 (`Não autorizado` / `sessao_revogada`), a porta de permissão responde **403** com `codigo`
(`precisa_permissao`, `sem_permissao`, `pop_negado`, `trocar_senha`) — ver docs/AUTH.md. O painel não
desloga no 403.

### Novos grupos de rota
- `GET /api/auth/eu`, `POST /api/auth/trocar-senha`, `/ticket-sse`, `/sair-de-todos`
- `GET|POST /api/usuarios`, `GET|PUT /api/usuarios/:id`, `POST /api/usuarios/:id/{resetar-senha,desativar,reativar,revogar-sessoes}`
- `GET /api/permissoes/catalogo`, `POST|GET /api/permissoes/pedidos`, `GET /api/permissoes/meus-pedidos`, `POST /api/permissoes/pedidos/:id/{aprovar,negar}`
- `GET /api/auditoria`, `/api/auditoria/cliente/:id`, `/api/auditoria/exportar`

## 📡 Base URL

```
Desenvolvimento: http://localhost:3001
Produção (Railway): https://jme-bot-backend-production.up.railway.app
```

---

## Endpoints Públicos (sem autenticação)

### ~~`GET /qr`~~ (removida em 04/09/2026)

O QR de pareamento sai por `GET /api/whatsapp/qr` (autenticado, permissão `bot.configurar`), em JSON com data URL.

---

### `GET /api/status-stream`

Stream SSE de status em tempo real.

**Response**: `text/event-stream`

```json
data: {"online":true,"iniciadoEm":"2026-04-29T10:00:00.000Z","botAtivo":true,"situacaoRede":"normal"}

data: {"online":false}

data: {"botAtivo":false}
```

---

### `GET /api/status`

Status do bot.

**Response**:
```json
{
  "botAtivo": true,
  "online": true,
  "iniciadoEm": "2026-04-29T10:00:00.000Z",
  "situacaoRede": "normal",
  "previsaoRetorno": "sem previsão"
}
```

---

## Clientes

### `GET /api/clientes`

Lista clientes com paginação e filtros.

**Query params**:
- `page` (number, default: 1)
- `limit` (number, default: 50, max: 200)
- `base_id` (string)
- `status` (string): `pago`, `pendente`, `isento`, `promessa`, `cancelado`
- `nome` (string) — busca por nome (usa `buscarClientePorNome`, limit 500)

**Response**:
```json
{
  "clientes": [
    {
      "id": "cliente123",
      "nome": "João Silva",
      "cpf": "123.456.789-00",
      "telefones": ["5581999999999"],
      "telefone": "5581999999999",
      "endereco": { "rua": "...", "numero": "...", "bairro": "...", "cidade": "...", "uf": "PE", "cep": "50000-000" },
      "plano": { "nome": "100 Mega", "valor": 79.90 },
      "base_id": "base1",
      "status": "pendente",
      "dia_vencimento": 10,
      "data_cadastro": "2024-01-15T10:00:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 50, "total": 150, "pages": 3 }
}
```

**⚠️ Nota**: `buscarClientePorNome` usa `limit(500)` — não escala para bases grandes.

---

### `GET /api/clientes/:id`

Busca cliente por ID.

**Response**: Documento cliente completo com subcoleção `historico_pagamentos`.

---

### `POST /api/clientes`

Cria novo cliente.

**Body**:
```json
{
  "nome": "João Silva",
  "cpf": "12345678900",
  "telefones": ["5581999999999"],
  "endereco": { "rua": "...", "numero": "...", "bairro": "...", "cidade": "...", "uf": "PE", "cep": "50000-000" },
  "plano": { "nome": "100 Mega", "valor": 79.90 },
  "base_id": "base1",
  "dia_vencimento": 10
}
```

**Response**: `201 Created` com `{ id: "novoId" }`

**Nota**: Campo `nome_normalizado` é gerado automaticamente (lowercase, sem acentos).

---

### `PUT /api/clientes/:id`

Atualiza campos de cliente.

---

### `DELETE /api/clientes/:id`

Soft delete (marca `status: 'cancelado'`).

---

### `GET /api/clientes/buscar`

Busca por telefone (tenta variantes com/sem 55, com/sem 9º dígito).

**Query**: `telefone` (string)

---

### `GET /api/clientes/buscar-nome`

Busca por nome (usa `nome_normalizado`).

**Query**: `nome` (string)

**Response**:
```json
{
  "clientes": [
    {
      "id": "cliente123",
      "nome": "João Silva",
      "nome_normalizado": "joao silva",
      ...
    }
  ]
}
```

---

### `GET /api/bases`

Lista todas as bases com `dias`, `total`, `pagos` (`pago`+`isento`), `bloqueados` e
`mes_referencia`. Totais por `count()`. Cache de 60s.

---

## Cobrança

### `POST /api/cobrar/manual`

Dispara cobrança manual para todos os clientes de um dia de vencimento.

**Body**:
```json
{
  "data": "10",
  "tipo": "lembrete",
  "forcar": false
}
```

`data`: `"10"`, `"20"` ou `"30"`
`tipo`: `"lembrete"`, `"atraso"`, `"atraso_final"`, `"limite"`, `"reconquista"`, `"reconquista_final"` (opcional, default `"auto"`)
`forcar`: `true` para reenviar mesmo quando já cobrado hoje (opcional, default `false`)

**Fluxo**:
1. Verifica se já foi disparado hoje (via `log_cobrancas`) — pulado se `forcar: true`
2. `dispararCobrancaReal` em modo **BUSCA** (busca todos os clientes do dia, filtra e envia)
3. Relatório para admins via WhatsApp

**Response**:
```json
{ "ok": true, "mensagem": "Disparo iniciado", "logId": "logId" }
```

**Response (já disparado)**:
```json
{ "ok": false, "jaDisparado": true, "aviso": "Cobrança lembrete da data 10 já foi disparada hoje." }
```

---

### `POST /api/clientes/:clienteId/cobrar-individual`

Botão "Cobrar agora" do cadastro: manda a cobrança pelo WhatsApp para **um** cliente da lista de
cobrança (`clientes`), já. Permissão `cobranca.disparar`. O texto é montado por
`services/cobrancaIndividual.js` (`montarCobrancaIndividual`), a mesma função que a ação `cobrarAgora`
da IA usa para mostrar o texto no resumo.

**Body**: `{ "offset": 0, "texto_hash": "<sha256>", "chave": "ia-<id>" }` — `offset` opcional (o painel manda
o último da config do cliente, ou 0). Só a IA manda os outros dois: `texto_hash` (hash do número + texto
mostrados na confirmação) e `chave` (8–100 `[A-Za-z0-9_.:-]`): a tentativa é reservada em
`log_cobrancas/individual-<chave>` (`status: 'enviando'`, `origem: 'ia'`) numa transação **antes** de enviar e
vira `enviado` ou `falha`; a mesma chave de novo = 409 `ja_tentada`, nada sai. Sem `chave` (o botão), tudo como antes.

**Respostas**: 200 `{ ok: true, comTituloSgp, chavesEnviadas }`; 404 cliente fora da lista; 409
`fora_do_ciclo` (cancelado/bloqueado); 400 `Cliente sem telefone`; 409 `texto_mudou` (veio `texto_hash`
e o número ou o texto de agora é outro — título do SGP atualizou — e **nada é enviado**); 409 `ja_tentada`;
400 `chave_invalida`; 502 falha no envio.

---

### `GET /api/cobrar/agenda`

Retorna agenda de cobranças do mês atual (quais dias já tiveram disparo).

**Response**:
```json
{
  "agenda": {
    "9": [{ "data": "10", "tipo": "lembrete", "clientes": 25, "status": "realizado" }],
    "13": [{ "data": "10", "tipo": "atraso", "clientes": 12, "status": "realizado" }]
  },
  "diaAtual": 14,
  "mes": 4,
  "ano": 2026,
  "pendencia": null
}
```

---

## Promessas

### `GET /api/promessas`

Lista promessas.

**Query**:
- `status` (string): `pendente`, `pago`, `cancelada`

---

### `POST /api/promessas`

Cria promessa.

**Body**:
```json
{
  "cliente_id": "cliente123",
  "nome": "João Silva",
  "numero": "5581999999999",
  "data_promessa": "2026-05-05",
  "observacao": "Recebe dia 5"
}
```

---

### `POST /api/promessas/:id/pago`

Marca promessa como paga. Dá a baixa do **ciclo atual do cliente** pela função comum (`services/baixaService.js`, origem `manual`, forma `Promessa`): `historico_pagamentos`, `status` (`pago` mesmo para bloqueado/cancelado: é ato do dono, `forcarStatus`) e caixa do dia no mesmo commit. Body opcional `{ efi_parcela: { carne_id, parcela } }` — ver *Baixa manual e liquidação na Efí*. Resposta `{ ok, resultado?, efi? }`.

---

### `POST /api/promessas/:id/cancelar`

Cancela promessa. Restaura `status` do cliente para `pendente` se necessário.

---

### `DELETE /api/promessas/:id`

Remove promessa.

---

### `POST /api/promessas/verificar`

Dispara verificação de promessas vencidas (muda status para `vencida` e clientes de `promessa` → `pendente`).

---

## Carnê

### `GET /api/carne`

Lista solicitações de carnê (mais recentes primeiro).

**Query**: `status` (opcional), `paginar`, `cursor`

**Teto e cursor** (`helpers/paginaCursor.js`): no máximo **200** itens por resposta.
Sem parâmetro novo a resposta continua um **array**, como sempre foi. Com `?paginar=1`
(primeira página) ou `?cursor=<id>` (próximas) a resposta vira
`{ "itens": [...], "proximoCursor": "<id>" | null }` — `null` = acabou. Cursor que
não existe → `400 { "erro": "cursor invalido" }`. Ao bater o teto sem paginar, o
servidor loga um aviso (hora de paginar no painel).

---

### `POST /api/carne`

Solicita carnê para cliente.

**Body**:
```json
{
  "cliente_id": "cliente123",
  "nome": "João Silva",
  "numero": "5581999999999",
  "endereco": "Rua das Flores 123, Centro",
  "observacao": "Cliente preferiu carnê físico"
}
```

---

### `POST /api/carne/:id/imprimir`

Marca carnê como impresso.

---

### `POST /api/carne/:id/entregar`

Marca como entregue. Envia notificação WhatsApp para o cliente.

---

### `DELETE /api/carne/:id`

Remove solicitação de carnê.

---

## Agendamentos

### `GET /api/agendamentos`

Lista agendamentos.

**Query**:
- `data_inicio`, `data_fim` (date)
- `status`: `pendente`, `concluido`, `cancelado`
- `tipo`: `instalacao`, `suporte`, `visita`

---

### `POST /api/agendamentos`

Cria agendamento.

---

### `PUT /api/agendamentos/:id`

Atualiza agendamento.

---

## Instalações Agendadas

### `GET /api/instalacoes-agendadas`

Lista instalações agendadas (ordenadas em memória por `data`).

**Query**: `status`, `paginar`, `cursor`

**Teto e cursor** (`helpers/paginaCursor.js`): no máximo **200** itens por resposta.
Sem parâmetro novo a resposta continua um **array**, como sempre foi. Com `?paginar=1`
(primeira página) ou `?cursor=<id>` (próximas) a resposta vira
`{ "itens": [...], "proximoCursor": "<id>" | null }` — `null` = acabou. Cursor que
não existe → `400 { "erro": "cursor invalido" }`. Ao bater o teto sem paginar, o
servidor loga um aviso (hora de paginar no painel).
Aqui o cursor segue a ordem do id do documento (sem `orderBy`, pra não exigir índice
composto); a ordem por `data` é aplicada dentro de cada página.

---

### `POST /api/instalacoes-agendadas`

Cria instalação agendada.

---

### `PUT /api/instalacoes-agendadas/:id`

Atualiza.

---

## Dashboard

### `GET /api/dashboard/resumo-bases`

Estatísticas por base. Contagens por `count()` (não lê os clientes). Cache de 60s.

---

### `GET /api/dashboard/caixa-hoje`

Movimentação do dia.

---

### `GET /api/dashboard/alertas`

Alertas ativos (promessas, inadimplência, chamados antigos, conversas sem resposta).
Cache de 30s. A versão duplicada que existia em `routes/alertas.js` (nunca respondia:
a de `routes/dashboard.js` é registrada antes) foi removida.

---

### `GET /api/dashboard/fluxo-clientes`

Fluxo de clientes (entradas/saídas do mês e dos últimos 6 meses, ativos, cancelados).
Totais por `count()`. Cache de 60s.

---

## Relatórios

> **Cache de leitura** (`services/cacheLeituras.js`): `/api/dashboard/alertas` (30s),
> `/api/dashboard/resumo-bases`, `/api/dashboard/fluxo-clientes`, `/api/bases`,
> `/api/graficos/cobrancas` e `/api/planilha/resumo` (60s) guardam a resposta em
> memória. O cache inteiro é apagado: ao fim de toda requisição de escrita em `/api/*`
> (POST/PUT/PATCH/DELETE), em todo `sseService.notificar(...)` e em toda baixa por
> `baixaService.aplicarPagamento`. O que escreve por outro caminho aparece em até 60s.

### `GET /api/planilha/resumo`

Resumo das abas dia 10/20/30: `{ "10": { pagos, pendentes, total, mes_referencia, clientes:[...] }, ... }`.
"Pago" vem do `historico_pagamentos` do **ciclo** (não do `status`). O histórico é lido em
lote (`getAll`, 100 por ida). Cache de 60s por (dia, ciclo).

### `GET /api/graficos/cobrancas`

Cobranças enviadas por dia nos últimos 7 dias (`[{ dia, total }]`). Lê só `enviado_em`. Cache de 60s.

### `GET /api/instalacoes`

Lista `novos_clientes` (mais recentes por `cadastrado_em` primeiro).

**Query**: `status` (opcional), `paginar`, `cursor` — mesmo teto de 200 e cursor de
`GET /api/cancelamentos`.

---

### `GET /api/relatorios/inadimplentes`

Lista inadimplentes por base.

**Query**: `base_id`

---

### `GET /api/relatorios/estatisticas`

Estatísticas gerais.

---

### `GET /api/relatorios/grafico`

Dados para gráficos (arrecadação por dia/mês).

---

### `GET /api/relatorios/exportar`

Exporta clientes em JSON.

---

### `GET /api/relatorios/planilha`

Exporta clientes em formato planilha.

---

## SGP — Espelho diário

Cópia local do SGP, só leitura. Uma rodada por dia (03:30 BRT) grava o backup bruto em
`/data/sgp-espelho/AAAA-MM-DD.json.gz` (30 dias) e, no Firestore, só o que mudou em `sgp_clientes`,
`sgp_contratos`, `sgp_titulos`, `sgp_onus`, `sgp_planos` e `sgp_pops` (documento = id do SGP). Campos de
segredo (senha PPPoE, senha de wifi, acesso à ONU, token) nunca são copiados. Sessões PPPoE viram um resumo
em `sgp_espelho/sessoes`. Liga/desliga: documento `config/sgp_espelho` (`{ valor: false }` desliga; sem o
documento, está ligado).

### `GET /api/sgp/espelho/status`

**Response**:
```json
{
  "ativo": true,
  "ligado": true,
  "rodando": false,
  "ultima": {
    "dia": "2026-12-06", "origem": "timer", "duracao_ms": 41000,
    "fontes": { "clientes": { "lidas": 835, "gravadas": 12, "inalteradas": 823 } },
    "backup": { "arquivo": "2026-12-06.json.gz", "bytes_gz": 1500000, "apagados": [] },
    "erros": []
  }
}
```

`ultima` é `null` antes da primeira rodada.

### `POST /api/sgp/espelho/rodar`

Dispara uma rodada agora (não reserva o dia; a das 03:30 continua valendo). Responde na hora e a rodada
segue em segundo plano — acompanhe pelo `status`.

| Código | Quando |
|---|---|
| 202 | `{ "iniciada": true }` |
| 409 | `{ "erro": "ja_em_execucao" }` — já há uma rodada em curso |
| 503 | SGP desligado (sem `SGP_APP`/`SGP_TOKEN`) |

---

## Admin

### `GET /api/admin/clientes-recentes`

Lista clientes modificados recentemente.

---

### `POST /api/admin/baixa-retroativa`

Baixa pagamento de ciclo anterior manualmente, em lote (`dia_vencimento`, `mes`, `ano`). Cada cliente sem registro naquele ciclo é baixado pela função comum (origem `manual`, forma `Retroativo`), **sem** caixa do dia, sem fechar promessa e sem mexer no `status` do cliente. Quem já tem registro é pulado. Não aceita `efi_parcela` (é correção de histórico em lote).

---

### `GET /api/admin/sgp`

Dados do SGP.

---

### `POST /api/admin/isentar-mensalidade`

Isenta mês de entrada para novo cliente.

---

## Logs

### `GET /api/logs/cobrancas`

Logs de cobranças.

---

### `GET /api/logs/comprovantes`

Logs de comprovantes.

---

### `GET /api/logs/bot`

Logs gerais do bot, mais recentes primeiro, paginados por cursor.

**Query**: `limit` (padrão e teto: 200), `numero` (opcional), `cursor` (o
`proximoCursor` da página anterior).

**Resposta**:
```json
{ "rows": [...], "total": 50, "totalGeral": 1234, "proximoCursor": "<id>" }
```
- `rows` e `total` (linhas **desta página**) ficam como eram, pra painel antigo.
- `totalGeral`: total da consulta inteira (`count()`; `null` se o count falhar).
- `proximoCursor`: `null` quando acabou. Cursor inexistente → `400`.

O parâmetro antigo `offset` é ignorado (sempre foi): usar `cursor`.

**Teto em todas as rotas `/api/logs/*`**: `limit` acima de 200 vira 200.

---

### `GET /api/logs/estatisticas`

Estatísticas de logs.

---

## Bot

### `GET /api/bot/horario`

Horário de funcionamento.

---

### `PUT /api/bot/horario`

Atualiza horário.

---

### `GET /api/bot/rede`

Status da rede.

---

### `PUT /api/bot/rede`

Atualiza status da rede.

---

### `POST /api/bot/toggle`

Liga/desliga bot.

---

### `GET /api/bot/ciclo-info`

Informações do ciclo de cobrança atual.

---

### `POST /api/whatsapp/resetar-sessao`

Deleta sessão do Firebase Storage e força novo QR.

**Response**:
```json
{ "ok": true, "mensagem": "Sessão resetada com sucesso" }
```

---

## Cancelamentos

### `GET /api/cancelamentos`

Lista cancelamentos (mais recentes primeiro).

**Query**: `status` (opcional), `paginar`, `cursor`

**Teto e cursor** (`helpers/paginaCursor.js`): no máximo **200** itens por resposta.
Sem parâmetro novo a resposta continua um **array**, como sempre foi. Com `?paginar=1`
(primeira página) ou `?cursor=<id>` (próximas) a resposta vira
`{ "itens": [...], "proximoCursor": "<id>" | null }` — `null` = acabou. Cursor que
não existe → `400 { "erro": "cursor invalido" }`. Ao bater o teto sem paginar, o
servidor loga um aviso (hora de paginar no painel).

---

### `POST /api/cancelamentos`

Cria o pedido (`status: 'solicitado'`). Desde 08/12/2026 o cliente **não é apagado**:
fica em `clientes` com `status: 'cancelado'` (fora do ciclo: sem cobrança, fora dos
totais), `status_antes_cancelamento` e `cancelamento_id`. O pedido leva
`cliente_mantido: true`. Pedido já aberto para o mesmo cliente →
`200 { ok, id: <o mesmo>, ja_existia: true }`, sem aviso novo. Cliente já `cancelado`
sem pedido aberto (pedido confirmado ou contrato) → `409 { codigo: 'ja_cancelado' }`.

### `POST /api/cancelamentos/:id/confirmar`

Só de pedido `solicitado` (senão `409 { codigo: 'pedido_fechado' }`). Cliente fica `cancelado`.

### `POST /api/cancelamentos/:id/cancelar` (desistiu / "Reverter")

Só de pedido `solicitado` (senão `409`). Se o cliente está cancelado **por este
pedido**, volta pelo histórico: `bloqueado`/`isento` voltam como eram; `pago` só com
registro pago no ciclo; `promessa` só com promessa pendente; senão `pendente`.
Resposta `{ ok, status_cliente }` (`null` = cliente não foi mexido). Só pedido **sem**
`cliente_mantido` (legado, de quando o pedido apagava) recria o cliente, no mesmo commit
que fecha o pedido, com id fixo (o `cliente_id` original ou `legado-<pedido>`), e só se
ninguém com o nome já voltou; resposta traz `cliente_recriado_id`.

---

### `DELETE /api/cancelamentos/:id`

Remove o registro de um pedido **fechado**. Pedido `solicitado` → `409 { codigo: 'pedido_aberto' }`.

---

## Boas-Vindas

### `POST /api/boas-vindas/enviar`

Envia mensagem de boas-vindas para cliente.

### `POST /api/boas-vindas/efi/previa`

Corpo: `{ cliente_id }`. Resposta: `{ mensagens: [{ tipo: 'texto'|'pdf'|'link'|'instalacao', conteudo | nome_arquivo }], bloqueios: [] }`.
Monta a partir do carne `ativo` mais recente (`efi_carnes`) e da cobranca de instalacao mais recente (`efi_cobrancas`, opcional).
`bloqueios`: `sem_telefone`, `sem_carne` (com bloqueio, `mensagens` vem vazio). `404` se o cliente nao existe em `clientes`.

### `POST /api/boas-vindas/efi/enviar`

Corpo: `{ cliente_id, reenviar? }`. Envia 4 mensagens separadas, nesta ordem: texto, PDF do carne (documento), link do carne, boleto da instalacao (se houver).
PDF: baixado com timeout de 20s e teto de 5 MB; se falhar, e pulado e o link segue.
Resposta `200`: `{ ok, texto, pdf: {ok, erro?}|null, link, instalacao }`. `422` com `bloqueios`; `404` cliente inexistente;
`409` `{ codigo: 'ja_enviada' }` (use `reenviar: true`) ou `{ codigo: 'em_andamento' }` (trava de 5 min em `clientes/{id}.boas_vindas_efi_lock`).
Registra `log_bot` com `tipo: 'boas_vindas_efi'` e grava `clientes/{id}.boas_vindas_efi_em`.

Cobranca automatica: cliente com `carne_origem: 'efi'` recebe o link da parcela aberta do ciclo cobrado (`ciclo_id`); sem ela, a aberta mais antiga com vencimento ate hoje+5d; sem nenhuma, a mensagem segue sem boleto e o `log_cobrancas` ganha `boleto_efi: false`.

---

## Alertas

### `GET /api/alertas`

Lista alertas.

---

### `POST /api/alertas/:id/reconhecer`

Marca alerta como reconhecido.

---

## Backup

### `GET /api/backup/clientes`

Exporta clientes em JSON.

---

### `POST /api/backup/restore`

Restaura clientes de backup.

---

## Migração

### `POST /api/migracao/executar`

Executa migração de planilha de clientes.

---

## Paginação

### `GET /api/paginacao/:colecao`

Paginação genérica.

---

## OLT Huawei (somente leitura)

Leitura da OLT MA5680T por SSH (só comandos `display`; qualquer outro é recusado).
Todas exigem JWT e **respondem `503 { ok:false, erro:"OLT desligada" }` enquanto `OLT_ENABLED` não for `true`**
(variáveis `OLT_HOST`, `OLT_PORT`, `OLT_USER`, `OLT_PASS`, `OLT_ENABLED` no `.env`). A OLT atende vários POPs: o módulo
nunca escreve, fala com ela um comando por vez e guarda o resultado em cache (60 s estado/sinal, 30 s alarmes).
Não há varredura automática: a OLT só é consultada quando uma destas rotas é chamada.

### `GET /api/olt/estado`

Versão e placas.

```json
{ "ok": true, "versao": "MA5600V800R018C00", "patch": "SPH102", "produto": "MA5680T", "uptimeSegundos": 50054537,
  "placas": [{ "slot": 7, "placa": "H806GPFD", "estado": "Normal", "gpon": true }] }
```

### `GET /api/olt/onu/:ident/sinal`

`:ident` é `F-S-P-ID` (ex.: `0-7-0-3`) ou o serial de 16 caracteres hexadecimais. Devolve a ONU (estado, última causa de queda,
distância), o sinal em dBm (`rxDbm`, `txDbm`, `oltRxDbm`; `null` se a ONU está offline) e o `diagnostico`
`{ causa, explicacao, acao, categoria, faixaRx, limiaresConfirmados }` (energia do cliente, fibra do tronco, drop/conector,
sinal fraco...). Os limiares de potência ainda são `limiaresConfirmados:false`.
Erros: `400` ident inválido, `404` ONU inexistente, `502` OLT não respondeu, `503` desligada ou circuito aberto.

### `GET /api/olt/alarmes`

Alarmes ativos mais recentes (`display alarm active all`, limitado a algumas páginas): `{ ok, total, truncado, alarmes:[{ id, nivel, alarmId, tipo, nome, quando, parametros:{ frame, slot, pon, ontId } }] }`.

## Gestão de clientes (somente leitura)

Lê a cópia diária do SGP no Firestore (`sgp_contratos` + `sgp_clientes`, `sgp_pops`, `sgp_planos`, `sgp_onus`). Todas exigem autenticação e **nada escreve** no SGP, na OLT nem no banco. Toda consulta ao Firestore tem `limit`. `cobrado_pelo_painel` é o rótulo gravado na cópia a partir da lista do painel — **nunca** é inferido pelo POP.

### Nome do POP

O painel manda e guarda o POP pelo **nome curto** (`JME`, `OURO`, `MANO`, `ERI`); a cópia do SGP
grava o **nome completo** (`JME-PE`). Todo `?pop=` (gestão, rede, fttx, atendimento, OS) e o escopo de
acesso (`pops` do usuário) usam a mesma regra, em `services/popNome.js` (issue #11):

1. nome completo, id ou docId do `sgp_pops`, sem caixa/acento — casando com **um** POP só;
2. senão, nome curto (o que vem antes do primeiro `-`) — **só se um único POP** tiver esse curto.
   Dois POPs com o mesmo curto (`JME-PE` e `JME-PB`): `JME` não identifica nenhum dos dois
   (`400 pop_desconhecido` no filtro; usuário salvo com `JME` não vê nenhum deles).

Prefixo solto (`J`) não resolve. Usuário salvo com `pops:['JME']` vê o `JME-PE`; recurso de outro POP
segue `404`/`403`.

### `GET /api/gestao/clientes`

Query: `pop` (nome completo, nome curto ou id — ver **Nome do POP** abaixo), `busca` (nome, CPF, login, rua ou bairro; sem diferenciar caixa/acento), `status` (`ativo|suspenso|cancelado|outros`, sem diferenciar caixa), `cobrado` (`sim|nao`, rótulo da lista do painel), `cursor`, `limite` (1–100, padrão 50). Todos opcionais e combináveis.
Resposta: `{ clientes:[{ id, id_cliente, nome, cpf, pop, plano, status, login, cobrado_pelo_painel, endereco, vencimento, onu }], proximoCursor, limite, varridos }`. Uma linha por contrato; `id` é o id do contrato. `proximoCursor` é `null` no fim da lista; mande-o de volta em `cursor`.
- `endereco`: `{ logradouro, numero, bairro }` do contrato (ou do cliente, se o contrato não tem), ou `null`.
- `vencimento`: dia de vencimento do contrato, ou `null`.
- `onu`: `{ olt, slot, pon }` da ONU cujo `login` casa com o do contrato (cópia `sgp_onus`), ou `null`. Busca em blocos `in` de 30 só para as linhas da página.
Sem `busca`, `status` nem `cobrado`, uma página lê só `limite` contratos. Com qualquer um deles, a filtragem é em memória sobre lotes de 100 (teto de 12 lotes por chamada): se a página sair curta mas vier `proximoCursor`, há mais para varrer.
Erros: `400` (`pop_desconhecido`, `cursor_invalido`, `status_invalido`, `cobrado_invalido`).

### `GET /api/gestao/clientes/contagem`

Query: `pop` (opcional; sem ele, todos os POPs). Totais por status, calculados em memória sobre leitura capada (até 12 x 100 contratos, só `status` e `cobrado_pelo_painel`) e **cacheados** pela rodada da cópia (`sgp_espelho/ultima_rodada`), como `/metricas`. Sem rodada gravada, não cacheia.

```text
{ total, por_status:{ ativo, suspenso, cancelado, outros }, cobrados, nao_cobrados, lido_em, truncado?, cache }
```

`truncado:true` só aparece se a leitura bateu no teto antes do fim. `lido_em` é de quando o cálculo rodou (igual em respostas vindas do cache). Erro `400` `pop_desconhecido`.

### `GET /api/gestao/clientes/agrupar`

Query: `por` (obrigatório: `rua|bairro|pon`), `pop`, `status` (como acima). Mesma leitura capada (12 x 100 contratos).

```text
{ por, grupos:[{ chave, total, online:null, clientes:[{ id, nome, login, status }] }], total_grupos, total_clientes, truncado }
```

Ordenado por `total` decrescente. `chave` de `pon` é `olt/slot/pon`; quem não tem o dado cai em `sem_dado`. Teto de 100 grupos e 100 clientes por grupo (`total` é sempre o real). Erros: `400` (`por_invalido`, `status_invalido`, `pop_desconhecido`).

- Com `REDE_ONLINE_ENABLED` desligada: `online` é sempre `null` (resposta igual à de antes).
- Ligada (+1 leitura de `sessoes_agora/atual`), cada grupo ganha `online` (contratos do grupo com algum login online agora), `caidos_agora` (contratos com login ausente ou com queda aberta) e `online_em` (ISO da leitura): `{ chave, total, online, caidos_agora, online_em, clientes }`. Foto com mais de 15 min: `online:null`, `caidos_agora:null`, `online_em` = a data da foto velha (ou `null`).

### `GET /api/gestao/cliente/:id`

`:id` é o id do contrato (ou do cliente, que escolhe o primeiro contrato e lista os demais em `outros_contratos`).
Resposta: `{ cliente, contrato:{ ..., pop, plano, status, login, logins }, outros_contratos, cobrado_pelo_painel, financeiro, conexao, tipo, onu, onu_sgp }`.

- `financeiro`: boletos **ao vivo** do SGP (`titulos`, `total_titulos`, `resumo_abertos`), só do contrato da ficha. Se o SGP estiver fora: `{ disponivel:false, motivo:'sgp_indisponivel' | 'sgp_desligado' | 'sem_cpf' }`.
- `conexao`: **da cópia** — `sgp_espelho/sessoes_ativas` (lista de logins com sessão PPPoE aberta, gravada pela rodada das 03:30). `{ disponivel:true, origem:'copia', conectado, atualizado_em }`; o dado tem até 24 h. Ao vivo o SGP só devolve o log de todas as sessões (~470), sem filtro por login, caro demais por clique. Antes da primeira rodada com este recurso: `{ disponivel:false, motivo:'sem_dado_de_sessao' }`.
  Com `REDE_ONLINE_ENABLED=true` e foto de menos de 15 min: `{ disponivel:true, origem:'ao_vivo', conectado, visto_em, atualizado_em, ultima_queda }` — `visto_em` é a leitura atual (conectado) ou o último momento em que foi visto (caído); `ultima_queda` é `{ caiu_em, voltou_em, duracao_min, em_massa }` ou `null`. Foto velha: volta a resposta da cópia com `ultima_queda` junto. `ultima_queda` usa o índice composto `sessoes_eventos (login ASC, caiu_em DESC)`.
- `tipo`: `'fibra'` se há ONU no SGP casando por login (ou o plano diz fibra), senão `'cabo'`.
- `onu`: cabo → `null`. Fibra → `{ disponivel:true, estado, sinal, diagnostico, detalhe }` (leitura da OLT pelo serial) ou `{ disponivel:false, motivo }` com `olt_desligada` (OLT_ENABLED != true), `olt_sem_configuracao`, `olt_indisponivel`, `onu_nao_encontrada_na_olt`, `onu_nao_encontrada` (sem ONU no SGP), `onu_ambigua` (mais de uma ONU com o login), `serial_invalido`. A OLT desligada **não** gera erro.
- `onu_sgp`: o cadastro da ONU na cópia (sem segredos), ou `null`.

Erros: `400` `id_invalido`, `404` `nao_encontrado`.

### `GET /api/gestao/pops`

`{ pops:[{ id, nome, ativos, total, cobrados }] }`, por agregação `count()` (nenhum documento lido). `ativos` conta contratos com `status` ativo (`ativo`/`Ativo`/`ATIVO`/`1`); `cobrados` conta os marcados em `cobrado_pelo_painel` (a regra da cobrança, que não é o POP).

### `GET /api/gestao/metricas`

Números do Painel Cockpit por POP, todos da cópia diária do SGP (nenhuma chamada ao SGP ou à OLT).

```text
{ pops:[{ id, nome, online, ativos, suspensos, contratos, inadimplentes, valor_vencido, recebido_mes, pagamentos_mes }],
  sem_pop?, totais:{ online, ativos, suspensos, contratos, inadimplentes, valor_vencido, recebido_mes, pagamentos_mes },
  copia_em, sessoes_em, hoje, mes, tolerancia_dias, sem_dado:['quedas_hoje','onus_criticas','serie_online_24h'], truncado, cache }
```

- `online`: foto das sessões PPPoE ativas tirada na rodada da cópia (03:30), **não é tempo real** — `sessoes_em` diz de quando (com a coleta de rede ligada, ver abaixo). Sem foto: `null` (nunca 0). `totais.online` inclui sessão de login sem contrato conhecido.
- `ativos`/`suspensos`/`contratos`: pelo `status` do contrato (`Ativo` / `Suspenso` / qualquer).
- `inadimplentes`: contratos não cancelados com boleto `aberto` vencido há **mais de 5 dias** (`tolerancia_dias`); `valor_vencido` soma esses boletos (`valorCorrigido`, ou `valor`).
- `recebido_mes`: boletos `pago` com `dataPagamento` no mês corrente (BRT). Só o que passou pelo SGP: baixa feita só no painel não entra.
- `sem_pop`: só aparece se algum contrato ou pagamento não casou com POP.
- Cache em memória até a cópia rodar de novo ou o dia virar (`cache:true`). A primeira chamada lê ~2 mil documentos e leva alguns segundos.
- **Coleta de rede** (`REDE_ONLINE_ENABLED=true`; desligada, a resposta é idêntica à de cima). Fora do cache, +4 leituras (`sessoes_agora/atual`, `sessoes_serie` de hoje e de ontem, `config/rede_sinal_turno`):
  - `online_origem`: `'ao_vivo'` quando a foto de 5 em 5 min tem menos de 15 min — aí `totais.online` e `pops[].online` vêm dela e `online_em` é a hora da leitura; senão `'copia'` (foto das 03:30, `online_em` = `sessoes_em`).
  - `quedas_hoje` (número) e `pops[].quedas_hoje`: quedas confirmadas hoje (BRT). Saem de `sem_dado` quando a coleta gravou o dia.
  - `serie_online_24h`: `[{ em, total, por_pop }]` em ordem, baldes de 5 min das últimas 24 h (hoje + ontem). Rodada que falhou **não tem balde** (buraco no gráfico, nunca 0).
  - `onus_criticas` (número), `onus_criticas_em` e `pops[].onus_criticas`: ONUs com rx < -27 ou > -8 dBm na última coleta de sinal (até 48 h).
  - `sem_dado` lista só o que ainda não tem fonte.

## ONUs da OLT (via SGP)

### `GET /api/fttx/onus` — `rede.ver`
Lista das ONUs da OLT, lida do SGP (cópia em memória de 60 s; `?fresco=1` ignora a cópia), com o
cliente casado pelo login (`_cliente`). **Sem senha:** `password`, `wifi_password*`, `onu_login`,
`onu_password` e `onu_cmd` saem antes da cópia (v1.16.1).

Sem `pagina` na query devolve a lista inteira (`{ total, resumo, onus }`). Com `pagina`, filtra,
ordena e pagina no servidor:

| Parâmetro | Valores | Padrão |
|---|---|---|
| `pagina`, `por_pagina` | inteiros; `por_pagina` máx. 200 | 1, 50 |
| `busca` | nome, login, serial, descrição, `pon 7/0` | — |
| `pon` | `slot/pon`, ex. `7/0` | — |
| `sinal` | `ok` (≥ −25 dBm) · `atencao` (−25 a −27) · `critico` (< −27 ou > −8, saturado) · `sem` | — |
| `cliente` | `com` · `sem` (sem cliente casado) | — |
| `ordem` | `recentes` (por `date_created`) · `sinal` (pior primeiro) · `pon` | `recentes` |

Resposta paginada: `{ onus, total, total_geral, pagina, paginas, por_pagina, pons, resumo, idadeMs }`.

Dois filtros valem **com ou sem** `pagina` e recortam a lista **antes** de tudo, então `total`,
`total_geral`, `paginas`, `pons` e `resumo` contam só o recorte:

| Parâmetro | Valores | O que faz |
|---|---|---|
| `pop` | nome (`OURO-PE`), nome curto (`OURO`, só se único — ver **Nome do POP**) ou id do `sgp_pops`, sem caixa/acento | Só ONUs cujo POP (login → contrato, ou a PON, pelo mesmo resolvedor do escopo de acesso) é esse. ONU sem POP conhecido só aparece sem o filtro. Usuário com POP restrito continua vendo só o dele: pedir outro POP devolve lista vazia. |
| `fora` | `1` / `true` | Só ONUs cujo login tem queda aberta agora (ausente na última rodada ou evento sem `voltou_em`), da memória da coleta de rede; sem o coletor no processo, do `sessoes_agora/atual` se lido há ≤ 15 min. A resposta ganha `fora_origem: 'memoria' \| 'espelho' \| 'sem_coleta'` (`sem_coleta` = lista vazia por falta de dado, não por ninguém fora). |

Faixa `critico` desde 08/12/2026: abaixo de −27 dBm (era −28), igual às ONUs críticas de `/api/gestao/rede/onus-criticas`.

## Rede: online, quedas e sinal (somente leitura)

Coleta em `services/redeOnline.js` (sessões a cada 5 min) e `services/redeSinal.js` (sinal às 11h/23h BRT); leitura em `services/gestao/rede.js`. Plano: `.specs/planos/online-e-quedas.md`. **Nasce desligada** (`REDE_ONLINE_ENABLED`); nada aqui chama rota de escrita do SGP. Mesma autenticação de todo `/api/*`. Nenhuma sessão guarda IP, MAC ou senha: só login e horários.

Regras da queda: some numa rodada boa → ausente; segue sumido na rodada boa seguinte → queda confirmada (`caiu_em` = última vez visto, ±5 min). Rodada que falha não muda nada. Lista vazia ou queda > 40% é lida de novo 60 s depois e só vale se as duas baterem. Mais de 20 min sem rodada boa → a próxima é linha de base (ninguém cai pelo buraco). Cair de novo até 30 min depois de voltar reabre o mesmo evento (`oscilacoes`). `em_massa`: ≥ 5 quedas na mesma PON, ou > 40% do POP, no mesmo instante. Rua não é mais grupo (08/12/2026: o endereço do cadastro erra muito); a PON leva `rua_provavel` = o logradouro (normalizado, com bairro) que mais se repete entre **todos** os clientes dela no mapa, e `rua_fracao:{ qtd, total }`.

Aviso no WhatsApp (`REDE_ALERTA_ZAP_ENABLED=true`, além da coleta): queda em massa confirmada manda **uma** mensagem aos `ADMIN_PHONE` (técnicos de `REDE_ALERTA_TECNICOS` só com `REDE_ALERTA_TECNICOS_ZAP=true`) — POP ou PON ("PON 7/2 (OURO-PE) caiu: 25 clientes — maioria cadastrada na Rua X (Bairro)"), quantos caíram, hora e a lista "Nome (login)" dos clientes/PPPoE fora, até 15) e outra quando ≥ 80% do grupo volta (tempo fora, "foi só uma queda rápida" até 15 min, e quem ainda está fora). O nome vem do mapa em memória e não é gravado em `sessoes_eventos`. Um aviso por grupo por queda (estado em `sessoes_agora/atual.alertas`); nunca de rodada falha nem de linha de base. WhatsApp desconectado: pula e loga (a volta também não é avisada).

### `GET /api/gestao/rede/quedas`

Query: `dia` (`AAAA-MM-DD`, padrão hoje BRT), `pop` (nome completo, nome curto ou id — ver **Nome do POP**), `por` (`pon` padrão, `rua`, `pop`), `abertas` (`1`/`true`). Lê `sessoes_eventos where dia == X limit 1000`.

Com `abertas=1`: só as quedas **abertas agora** (sem `voltou_em`), de qualquer dia (quem caiu 23:50 não some à meia-noite); `dia` é ignorado e volta `null`. Os ids vêm da memória do coletor se ele roda no processo, senão do `sessoes_agora/atual` (1 leitura), e os docs por `getAll` em lotes de 100 (até 1000). Evento que já voltou ou expirou (`fechado_por`) fica de fora. Agrupamento, `pop` e `rua_provavel` iguais. A resposta ganha `abertas: true`, `origem: 'memoria' | 'memoria_velha' | 'espelho' | 'espelho_velho' | 'sem_coleta'`, `obsoleto` e `lido_em` (hora da foto usada). `obsoleto: true` = a foto tem mais de 15 min (coleta parada ou falhando) ou não existe: o painel deve mostrar "dados velhos". O resultado fica em cache em memória por (foto, `pop`, `por`): muda uma vez por rodada da coleta; `obsoleto` é recalculado a cada chamada.

```text
{ dia, por, [abertas, origem, obsoleto, lido_em], total, abertos, em_massa, truncado,
  grupos:[{ chave, total, abertos, em_massa,
            eventos:[{ id, login, contrato_id, pop, pon, rua, bairro, rua_provavel, rua_fracao, caiu_em, confirmada_em, voltou_em, duracao_min, oscilacoes, em_massa }],
            rua_provavel, rua_fracao }] }
```

`rua_provavel` (`"Rua X (Bairro)"` ou `null`) e `rua_fracao` (`{ qtd, total }` ou `null`: quantos clientes da PON inteira estão cadastrados nessa rua) só vêm preenchidos nos grupos de `por=pon`; nos de `rua`/`pop`, `null`. Vêm dos eventos (gravados desde 08/12/2026); evento antigo usa o mapa em memória da coleta, se ela roda; senão `null`. Rua que não se repete (menos de 2 clientes) = `null`.

Grupos por `total` decrescente; eventos do mais recente pro mais antigo. Sem o dado do agrupamento: `chave:'sem_dado'`. `chave` de `rua` é `"Rua (Bairro)"`. `abertos` = sem `voltou_em`. Erros: `400` `dia_invalido`, `por_quedas_invalido`.

### `GET /api/gestao/rede/onus-criticas`

Query: `pop` (opcional). Última coleta de sinal (2 leituras).

```text
{ disponivel:true, turno, coletado_em, fonte:'sgp'|'olt', total_onus, criticas, atencao, degradadas, sem_sinal,
  limites:{ critico_min:-27, critico_max:-8, atencao_min:-25, degradou_db:3 },
  onus:[{ serial, login, pon, pop, rx, tx, olt_rx, nivel:'critico'|'degradou'|'atencao' }] }
```

Só as ONUs fora do normal entram em `onus` (crítico, depois degradou, depois atenção; pior rx primeiro). `degradou` = caiu ≥ 3 dB contra a mediana das 7 coletas anteriores. ONU sem `info_rx` conta em `sem_sinal`, nunca em crítico. Sem coleta ainda: `{ disponivel:false, motivo:'sem_coleta', limites }`.

### `GET /api/gestao/cliente/:id/sinal`

Últimas 14 coletas (7 dias) da ONU do cliente, do mais velho pro mais novo. Casa pelo serial da ONU (`sgp_onus` pelo login) ou, sem ele, pelo login gravado na coleta.

```text
{ disponivel:true, serial, login, pontos:[{ turno, em, rx, tx, olt_rx, nivel }], limites }
```

Sem login: `{ disponivel:false, motivo:'sem_login', limites }`; cabo/sem ONU: `{ disponivel:false, motivo:'sem_onu', limites }`. Erros: `400` `id_invalido`, `404` `nao_encontrado`.

### `GET /api/gestao/rede/estado`

Saúde da coleta (2 leituras):

```text
{ habilitado, alerta_whatsapp, lido_em, ultima_ok_em, fresco, total, ausentes, quedas_abertas, alertas_ativos,
  falhas_seguidas, ultima_falha:{ em, motivo }|null, gravacoes_hoje, sinal:{ turno, coletado_em, criticas, sem_sinal }|null,
  central:{ habilitado, ok:true|false|null, desde, ultimo_ping_ms, atualizado_em, ultimo_evento:{ caiu_em, voltou_em, duracao_min }|null } }
```

`central` = vigia da central por ping (`services/vigiaCentral.js`, `VIGIA_CENTRAL_ENABLED`): `ok:null` = sem leitura (desligado ou recém-ligado); `desde` = início do estado atual (para `ok:false`, a primeira falha); `ultimo_ping_ms` = tempo da última resposta. Da memória quando o vigia roda no processo; senão do espelho `rede_vigia/central` (+1 leitura).

`fresco` = última leitura boa há menos de 15 min. `ultima_falha.motivo`: `sem_resposta`, `http_NNN`, `nao_json`, `resposta_vazia`, `formato_inesperado`, `espera_no_portao` (mais de 2 min na fila do SGP), `queda_brusca_nao_confirmada`, `erro_leitura`. `gravacoes_hoje` conta as gravações da coleta no dia (BRT).

### Coleções

- `sessoes_agora/atual`: `{ logins, total, por_pop, ausentes:{login:visto_ISO}, ausentes_brusca, eventos:{login:{id,caiu_em,voltou_em,oscilacoes}}, alertas, lido_em, ultima_ok_em, falhas_seguidas, ultima_falha, gravacoes_hoje, gravacoes_dia }`.
- `sessoes_serie/{AAAA-MM-DD}`: `{ dia, b:{ "HHMM":{ t, p:{POP:n} } }, quedas, quedas_por_pop }`.
- `sessoes_eventos/{login}_{caiu_em}`: o evento (campos de `/rede/quedas`, mais `dia` e, se fechou depois de um buraco, `volta_apos_buraco:true`).
- `onu_sinal_hist/{AAAA-MM-DD}_{11|23}`: `{ dia, turno, coletado_em, fonte, onus:{ serial:[rx, tx, olt_rx, login, pon, pop] }, total, criticas, atencao, degradadas, sem_sinal, degradou:[serial] }`.
- `rede_vigia/central`: espelho do vigia da central `{ ok, desde, ultimo_ping_ms, atualizado_em, falhas_seguidas, evento:{ caiu_em, voltou_em, duracao_min, avisado, tentativas, oscilacoes }, avisos_dia }` (grava na mudança e de 10 em 10 min).
- `config/rede_sinal_turno`: reserva do turno + ponteiro `{ turno, ultimo, coletado_em, criticas, criticas_por_pop, sem_sinal }`.
- Retenção (limpeza das 03h, `where dia < corte limit 500`): eventos 180 dias, série 90, sinal 365.

---

## Ações do técnico pela ficha (Fase D, `routes/rede.js`)

Plano: `.specs/planos/acoes-do-tecnico.md`. Toda escrita vai pela API do SGP (nunca direto na OLT/NAS),
grava **intenção antes** na auditoria (`auditar: 'rede'`), é confirmada por **leitura de volta** e
**nunca é reenviada**. Reset/desautorizar/autorizar ONU continuam em `/api/fttx/*`.

Travas (`services/redeGuarda.js`), na ordem: só pessoa com login (token legado e emergência = 403
`pessoa_obrigatoria`; nas rotas `/api/fttx/*` o legado segue aceito enquanto `ACEITAR_TOKEN_LEGADO`
não for `false`, emergência não); `REDE_ACOES_ENABLED` (503 `rede_desligada`, só derrubar/MAC/senha);
`REDE_ACOES_SO_DONO` (403 `so_dono`, só nas rotas `/api/rede/*`); `REDE_ESCRITA_POPS` (403
`pop_sem_escrita`); disjuntor global (503 `rede_pausada`, > 20 escritas em 10 min pausa 30 min e avisa
o dono; estado em `config/disjuntor_rede`, sobrevive a restart). Login de rede = `servicos[].login` (PPPoE),
nunca o `contratoCentralLogin`; **login que não é do contrato = 404, inclusive para o dono**. Mesma
`chave` com pedido diferente = 409 `chave_reutilizada`.

### `GET /api/rede/servico/:contratoId[?login=]` — `rede.ver`

Prévia da gaveta "Conexão agora" (lê ao vivo, `Cache-Control: no-store`):

```text
{ ok, contrato:{ id, pop, popId, cliente }, login, logins:[...], onu:{ onuId, serial, slot, pon, login, rx }|null,
  sessao:{ disponivel, online, desde, ip, mac, nas, sessoes }|{ disponivel:false, motivo },
  servico:{ disponivel, id, mac }|{ disponivel:false, motivo },
  acoes:{ derrubar, reset, mac, desautorizar, autorizar, senha } }   // cada: { estado:'pode'|'pedir'|'nao', motivo, esperaS? }
```

`motivo` do `nao`: `sem_permissao`, `pessoa_obrigatoria`, `rede_desligada`, `so_dono`, `pop_sem_escrita`,
`rede_pausada`, `onu_desligada`, `offline`, `cedo_demais`, `sem_login`, `sem_onu`, `ja_tem_onu`,
`sessao_indisponivel`, `servico_indisponivel`. 404 = contrato fora da cópia/do POP; 502 = SGP mudo.

### `POST /api/rede/sessao/derrubar` — `rede.derrubar_sessao`

Corpo `{ contratoId, login, motivo?, chave }` → `202 { ok, job, reaproveitado }`. Antes de enviar, o login é
conferido nos serviços ao vivo do contrato (404 `servico_nao_encontrado`, 409 `servico_ambiguo`). 409 `ja_offline` (nada
enviado), 409 `cedo_demais` (1 por login a cada 2 min), 429 `limite_pessoa` (10 por pessoa em 10 min),
409 `ja_em_andamento`, 502 `sgp_indisponivel`. Job: confirmado quando a sessão antiga some do
`radacct/list`; `resultado.reconectou` + IP quando uma nova aparece.

### `POST /api/rede/servico/mac` — `rede.trocar_mac`

Corpo `{ contratoId, login, mac | limpar:true, confirmacao, motivo (3–200), derrubarDepois=true, chave }`.
`confirmacao` = 4 últimos do MAC novo, ou `LIMPAR`. → `202 { ok, job, antes:{ mac } }` (`antes.mac` é o
"voltar ao MAC anterior", mesma rota). 400 `mac_invalido`/`confirmacao_invalida`, 409 `mac_igual`,
429 `limite_pessoa` (5 por pessoa/hora), 404 `servico_nao_encontrado`. SGP: `change_mac`/`mac_delete`.

### `POST /api/rede/servico/senha` — `senha_pppoe.ver`

Corpo `{ contratoId, login, motivo? }` → `{ ok, login, senha, mostrarPorS: 30 }`, `Cache-Control: no-store`.
Lida ao vivo, nunca gravada; a auditoria registra quem/quando/qual contrato e nunca a senha. 10 por pessoa em
10 min: a 11ª = 429 `limite_pessoa` e aviso ao dono (1x por janela).

## Bloqueio de verdade (fatia 1, `.specs/planos/bloqueio-de-verdade.md`)

`:contratoId` = id do contrato do SGP (o da ficha). Estado em `bloqueios/{contratoId}`. Nenhuma resposta traz
senha, a cifrada nem a impressao. Flags (`.env.example`): `BLOQUEIO_REAL_ENABLED` e `BLOQUEIO_SO_LOGINS` travam
**so o bloquear**; desbloquear precisa so de `BLOQUEIO_CHAVE` e do SGP. Estas rotas nao entram no recorte de POP
da lista do painel: o POP e o do contrato (copia do SGP).

`estado` = `{ contrato_id, login, nome, estado: 'bloqueando'|'bloqueado'|'desbloqueando'|'liberado'|'falhou'|'conferir',
bloqueado_em, bloqueado_por, motivo, origem: 'painel'|'promessa_vencida', queda_confirmada, promessa_ate,
aguarda_promessa, liberado_em, liberado_por, liberado_motivo: 'manual'|'promessa'|'pagou'|'descartado',
senha_guardada, alerta, ultimo_erro, atualizado_em }`. `falhou` = troca nao confirmada; `conferir` = a senha do
SGP nao e a nossa nem a original. Nos dois a original continua guardada.

### `GET /api/clientes/:contratoId/bloqueio` — `clientes.ver`

→ `{ ok, ligado, motivo_desligado, desbloqueio_disponivel, pode_bloquear (permissao + POP), restrito_a_teste,
logins: [{ login, liberado }], bloqueio: estado|null }`. Contrato fora do POP do usuario = 404.

### `POST /api/clientes/:contratoId/bloqueio` — `cliente.bloquear` (auditada como rede)

Corpo `{ login?, motivo? }`. → `{ ok, estado, ja_estava?, aviso? }`. Recusas: 503 `bloqueio_desligado` ·
403 `login_fora_do_teste` · 404 · 400 `login_obrigatorio` · 409 `em_andamento` | `outro_login_bloqueado` |
`conferir` · 502 `sgp_recusou` | `nao_confirmado` | `sgp_indisponivel`.

### `POST /api/clientes/:contratoId/desbloqueio` — `cliente.bloquear` (auditada como rede)

Corpo `{ motivo? }`. Devolve a original so se a senha do SGP ainda e a nossa (comparacao normalizada); senao
409 `conferir`: nada e sobrescrito, a cifrada fica e o dono e avisado. → `{ ok, estado, ja_estava? }`.

### `POST /api/clientes/:contratoId/bloqueio/descartar-senha` — `cliente.bloquear` (auditada como rede)

Corpo `{ motivo }` (3 a 200). So em `conferir`/`falhou`: apaga a senha guardada e marca liberado. 409 `nada_a_descartar`.

### Efeitos em outras rotas e timers

- `POST /api/promessas` **com `cliente_id`** (nunca por nome): se o cliente tem bloqueio ativo, a data precisa
  estar entre hoje e hoje + `BLOQUEIO_PROMESSA_MAX_DIAS` (30), senao 400 `data_promessa_invalida` e nada e
  gravado. A rota responde na hora com `desbloqueio: 'pendente'` e o desbloqueio roda em segundo plano
  (bloqueado → libera; ja liberado por promessa → atualiza `promessa_ate`; em andamento → aplica no fim).
  Repetir o mesmo pedido em 10 min devolve a mesma promessa (`repetida: true`).
- Timer de 15 min + 09:00:30 BRT: libera quem pagou **depois do bloqueio** (baixa com `pago_em` posterior, ou
  SGP sem titulo vencido e com pagamento desde o dia do bloqueio, titulos por `cpfcnpj` filtrados pelo
  `clienteContrato`); a partir das 9h do dia seguinte ao prazo, rebloqueia quem nao pagou e avisa o dono.
  Leitura que falha pula o contrato; reivindica com o `seq` lido.

### `GET /api/rede/job/:id`, `GET /api/rede/jobs` — `rede.ver`

`job = { id, tipo:'derrubar'|'mac', estado, contratoId, login, pop, motivo, criadoEm, terminadoEm, duracaoMs,
mensagem, resultado, antes, depois, usuario_nome }`; estados `aceito → enviado → confirmado |
confirmado_com_alerta (MAC trocou, mas outro campo do serviço mudou: o dono é avisado) | nao_confirmado | erro |
indeterminado`. Coleção `log_rede`. `/jobs` traz também `disjuntor`. SSE: evento `rede`.

### Mudanças em `/api/fttx/*` (D2)

`motivo` (3–200) em `desautorizar` e `autorizar`: exigido só com `FTTX_MOTIVO_OBRIGATORIO=true` (400
`motivo_invalido`); com o padrão `false`, sem motivo o job e a auditoria (`motivo_acao`) registram `(sem motivo —
painel antigo)`. Reset 1 por ONU a cada 5 min (409 `cedo_demais`) e **confirmado pela lista** (duas leituras seguidas
fora seguidas de uma de pé — o job fica `enviado` até 5 min); jobs gravam `motivo`, `pop`, `chave` e `hash`. Sem
"só dono" nestas rotas; entrada de emergência = 403; disjuntor só conta (barra só com `REDE_DISJUNTOR_ONU=true`).
Mesma `chave` com outro alvo = 409 `chave_reutilizada`; Firestore fora ao conferir chave/recarga = 503
`conferencia_indisponivel` (nada enviado).

---

---

## ⚠️ Códigos de Erro

| Código | Descrição |
|--------|-----------|
| 200 | OK |
| 201 | Created |
| 204 | No Content |
| 400 | Bad Request — dados inválidos |
| 401 | Unauthorized — sem token, token inválido/expirado ou sessão revogada |
| 403 | Forbidden — sem permissão (`codigo`: precisa_permissao, sem_permissao, pop_negado, trocar_senha) |
| 404 | Not Found |
| 500 | Internal Server Error |
| 503 | Service Unavailable — bot offline |

---

**Última atualização**: 2026-05-09
---

## IA assistente no WhatsApp (somente leitura)

Não é rota HTTP: é um assistente dentro do WhatsApp (`services/iaWhatsapp/`). **Nasce desligado**: com
`IA_WHATSAPP_ENABLED` ausente ou `false` o comportamento do bot é exatamente o de antes.

- **Quem usa:** só números do `ADMIN_PHONE`. Qualquer outro número é ignorado (sem resposta). Grupo e áudio ficam de fora.
- **Como usa:** o admin manda `!bot` (abre sessão de 15 min, renovada a cada mensagem); depois fala em linguagem natural.
  `!sair` ou 15 min parado fecha. Estado em `ia_sessoes/<numero>`.
- **O que faz (só leitura):** `consultarCliente`, `statusConexao` (RADIUS), `statusOnu` (OLT; cabo avisa que é cabo),
  `diagnosticoQueda` (OLT), `resumoCliente`. Pagamento/boleto vem do SGP **ao vivo**; cadastro vem da cópia (`sgp_clientes`).
  Cliente ambíguo: a IA lista e pergunta. Para a ONU ao vivo é preciso `OLT_ENABLED=true`; sem ela, cai na cópia (`sgp_onus`).
- **O que o painel mostra (só leitura, issue #13):** cada ferramenta chama o mesmo serviço da rota do painel e aplica o
  mesmo escopo de POP de quem pergunta (no WhatsApp, só `ADMIN_PHONE` = acesso total):

  | Ferramenta | Serviço / rota reusada | Escopo |
  |---|---|---|
  | `onusSemAutorizacao` | `fttxService.listarNaoAutorizadas` (`POST /api/fttx/nao-autorizadas`), ~13 s na OLT, 1 ida por minuto | `filtrarPorPop` pela PON |
  | `foraAgora` / `quedasDoDia` | `gestao/rede.listarQuedas` (`GET /api/gestao/rede/quedas`, `abertas=1` ou `dia`) | `popParaLista` |
  | `clientesPorSituacao` | `vencidos`/`inadimplentes`/`bloqueados`/`promessa`: `clientes.status` (lista do painel); inadimplente = régua do alerta do dashboard (`statusService.inadimplentePeloDashboard`: hoje passou mais de 3 dias do dia de vencimento); `suspensos`: `gestao/clientes.listarClientes` + `contagemClientes` | POP da lista do painel / `popParaLista` |
  | `promessasPagamento` | `promessas` pendentes (consulta de `GET /api/promessas`) + `promessaService.normalizarDataPromessa` | POP da lista do painel |
  | `ocorrenciasAbertas` / `ordensServicoAbertas` | `atendimento/ocorrencias.listar` e `atendimento/os.listar` (`em_aberto`); desligadas (`ATENDIMENTO_V2_ENABLED`/`OS_ENABLED`) = a ferramenta avisa | `popIds` do acesso |
  | `numerosDoPainel` | `gestao/metricas.metricasPainel` + `recortarMetricas` (`GET /api/gestao/metricas`) | mesmo recorte de POP e dinheiro |

  POP pelo nome ("JME", "OURO-PE", id) segue a regra única de `services/popNome.js`, com a lista `carregarPopsConhecidos` da porta.
  Resposta compacta: total + primeira página (20, `proximo_cursor` para a próxima), só os campos que o modelo usa; nunca CPF,
  senha nem telefone (na `descricao` de ocorrência/OS, sequência de 8+ dígitos vira `[numero]`; suspensos sem rua). Ocorrências e OS paginam por `cursor`/`proximo_cursor`. `numerosDoPainel` não dá quedas nem sinal (vai `sem_dado` com aviso para usar `quedasDoDia`); `pop` que não resolve = `erro: 'POP desconhecido'`. Cada resultado fica de 1 a 5 min em memória por (ferramenta, escopo, filtro) — falha, 30 s; cheio, sai só a entrada mais antiga.
- **Ações com confirmação (issue #20):** com `IA_ACOES_ENABLED=true`, baixa, promessa e ocorrência — a IA propõe e a
  pessoa responde SIM. Ver "Ações da IA com confirmação", na seção do assistente no painel.
- **Variáveis (`.env`, nunca no repo):** `IA_WHATSAPP_ENABLED`, `ANTHROPIC_API_KEY`, `IA_TETO_USD` (padrão 90). Modelo: `claude-sonnet-5-5`.
- **Teto de custo:** gasto acumulado em `config/ia_custo` (`gasto_usd`, `teto_usd`, `desligada`). Ao chegar no teto a IA desliga e o
  `alertaService` avisa. Para religar: zerar `gasto_usd` e pôr `desligada: false` nesse documento.
- **Auditoria:** cada interação em `ia_logs` (número, pergunta, ferramentas, resposta, custo, tokens). A chave da API nunca é gravada.

---

## Planos e carnê Efí (`routes/efi-carne.js`, issue #42)

Mesma autenticação de todo `/api/*`. Lógica em `services/efi/carneFluxo.js` e `services/efi/planos.js`. A Efí nasce **desligada** (`EFI_ENABLED`): sem ela, as rotas que criam respondem 503 e `simular` continua funcionando (nunca chama a Efí). Valores sempre em centavos; datas `AAAA-MM-DD` (BRT).

### Planos (coleção `planos`)
- `GET /api/planos` → `{ planos: [{ id, nome, tipo, velocidade_mb, valor_centavos, ativo, origem_sgp_id?, atualizado_em }] }` (até 100).
- `POST /api/planos` `{ nome, tipo: 'fibra'|'cabo', valor_centavos (inteiro > 0), velocidade_mb?, ativo? }` → 201 com o plano. Inválido: 400 `{ erro, detalhes[] }`.
- `PUT /api/planos/:id` (campos parciais, mesma validação) → 200 | 404.
- Carga inicial: `node scripts/seedPlanos.js` (dry-run) / `--gravar` (copia `sgp_planos`; nunca sobrescreve plano com o mesmo `origem_sgp_id`).

### `POST /api/efi/carne/simular`
Body `{ cliente_id, plano_id?, valor_centavos?, parcelas (2..12), primeiro_vencimento?, sem_carne_sgp_confirmado? }`. Resposta:
`{ cliente_id, plano_id, plano_nome, valor_centavos, primeiro_vencimento, continua_depois_de, parcelas: [{ parcela, competencia: 'AAAA-MM', ciclo_id: 'MM-AAAA', vencimento }], pendencias: [{ campo, bloqueia, mensagem }], bloqueado }`.
1ª parcela = próxima ocorrência de `dia_vencimento` (padrão 10; dia 30/31 cortado no fim do mês) depois de hoje. Cliente com título SGP aberto e futuro começa no mês seguinte ao último (`continua_depois_de`); com carnê Efí `ativo`, começa no mês seguinte à última competência dele (`continua_depois_de_efi`, 'AAAA-MM'). `motivo` `novo` (padrão) com carnê Efí ativo bloqueia (`carne_efi_ativo`: use renovação ou troca). Competência/ciclo saem do **índice** da parcela. Bloqueiam: CPF ausente/inválido, nome sem sobrenome, sem telefone, valor ausente e cliente sem `sgp_contrato` enquanto o dono não mandar `sem_carne_sgp_confirmado: true` (sem o vínculo não dá pra saber se já existe carnê do SGP); e-mail ausente só avisa. O contrato é procurado em `sgp_titulos` como número e como texto.

### `POST /api/efi/carne`
Mesmo body + `chave` (uuid gerado pelo painel) e `motivo?` (`novo`|`renovacao`|`avulso`). 201 com o doc de `efi_carnes`. Erros: 400 validação · 422 `bloqueado` (com `pendencias`) ou `recusado` · 409 `em_andamento` / `ja_criada` / `chave_usada` · 502 `incerto` (reserva `incerta` + alerta; nunca repete sozinho) · 503 `efi_desligada` (reserva liberada). O cliente só ganha `carne_origem:'efi'`, `valor_mensalidade` e `plano_id` depois do sucesso.

### `POST /api/efi/instalacao`
`{ cliente_id, valor_centavos, vencimento, descricao?, chave }` → 201 com o doc de `efi_cobrancas`. Mesmos erros/reserva.

### `POST /api/efi/reserva/:chave/conferir`
Só para reserva `incerta` (ou `reservada` há mais de 5 min: queda no meio, tratada como `incerta`). Procura na Efí por `custom_id` (nunca cria): achou → finaliza como sucesso `{ encontrado: true, carne|cobranca }`; não achou → reserva `falhou` `{ encontrado: false }` (gerar de novo com **chave nova**). Alerta resolvido nos dois casos. 409 se a reserva não está `incerta`. Se a chave é de uma **troca** que ficou incerta (o carnê antigo fica com `substituicao_incerta` e toda nova troca/cancelamento nele dá 409 `substituicao_incerta`): achou → termina a troca (`troca`: antigo `substituido`, futuras canceladas); não achou → antigo destravado e intacto.

### `GET /api/efi/cliente/:id/carnes`
`{ carnes: [...], cobrancas: [...] }` (até 20 de cada).

### Troca de plano/preço/vencimento (issue #48, `services/efi/substituicao.js`)
`POST /api/efi/carne/:id/substituir/simular` e `POST /api/efi/carne/:id/substituir`. Body `{ motivo: 'troca_plano'|'troca_preco'|'troca_vencimento', plano_id? | valor_centavos? | dia_vencimento?, parcelas (2..12), chave (uuid), cliente_id? }` (`troca_plano` exige `plano_id`, `troca_preco` exige `valor_centavos`, `troca_vencimento` exige `dia_vencimento` 1..31 e mantém o valor do carnê antigo). O carnê `:id` precisa estar `ativo` (409 `carne_nao_ativo`); `cliente_id`, se mandado, tem que ser o dono (403).
- **simular** nunca chama a Efí: usa o gravado. `{ carne_id, dados_de, aviso, competencia_inicio, cancelar: [parcela], manter: [parcela], gerar: <resposta de /carne/simular>, dia_vencimento_novo, bloqueado }`.
- **substituir**: relê o carnê antigo na Efí; o novo começa na 1ª competência não paga, a vencer (data estritamente depois de hoje; senão vai pro mês seguinte e a parcela do mês fica no antigo); parcela vencida e não paga **fica** (dívida). **Gera o novo primeiro** (mesma reserva/idempotência do `POST /api/efi/carne`, `motivo` = a troca, `substitui` = id antigo). Falhou/incerto → erro do gerar (422/502/503…) e o antigo fica intacto. Só depois: antigo vira `substituido` (`substituido_por`) e cada parcela dele com competência ≥ início do novo, ainda em aberto, é cancelada na Efí e marcada `cancelado_substituicao`. Falha de cancelamento → `alertas_efi` `{ tipo: 'cancelamento_pendente', carne_id, parcela, competencia, mensagem }` (o cliente fica com 2 boletos no mês) e segue com as demais. `dia_vencimento` do cliente só muda depois do sucesso.
- 201 `{ retomado: false, novo: <doc efi_carnes>, substituido: { id, status, substituido_por, cancelados[], falhas[], mantidas[] }, dia_vencimento_atualizado }`. Mesma `chave` de novo → 200 com `retomado: true`: não gera nem recancela, só termina o que faltou.
- Outros erros: 422 `nada_a_substituir`; 422 `pagamento_intercalado` (há parcela paga depois de uma em aberto: o novo repetiria o mês; resolver à mão); 502 se a Efí não responde na releitura (nada é alterado).

### Cancelar parcelas do cliente (issue #48)
- `POST /api/efi/cliente/:id/cancelar-parcelas/simular` (sem Efí) → `{ cliente_id, aviso, carnes: [{ carne_id, dados_de, cancelar[], manter_vencidas[] }], total_a_cancelar }`: parcelas dos carnês `ativo` com vencimento de hoje em diante e não pagas.
- `POST /api/efi/cliente/:id/cancelar-parcelas` `{ confirmar: true }` (sem isso, 400) → `{ cliente_id, carnes: [{ carne_id, status: 'ativo'|'cancelado', cancelados[], falhas[], mantidas_vencidas[], erro? }], cliente_cancelado_no_painel: false }`. Relê cada carnê na Efí antes (se a Efí não responde, aquele carnê não é tocado e vem `erro`); cancela exatamente as futuras; parcela marcada `cancelado_cliente`; carnê vira `cancelado` quando nada em aberto sobra (dívida vencida mantém `ativo`); falha → alerta `cancelamento_pendente`. **Não cancela o cliente no painel** (ato manual separado).

---

## Conciliação dos carnês Efí (`routes/efi-conciliacao.js`, issue #44)

Mesma autenticação de todo `/api/*`. Lógica em `services/efi/conciliacao.js`; a baixa em si é a função comum `services/baixaService.js` (`aplicarPagamento`, a mesma do sync do SGP). Roda sozinha a cada 15 min e antes de cada disparo de cobrança, só com `EFI_ENABLED=true`.

### `GET /api/efi/conciliacao/status`

```json
{
  "conciliacao": {
    "ultima_em": "2026-12-05T13:00:00.000Z",
    "tentativa_em": "2026-12-05T13:00:00.000Z",
    "carnes": 12, "consultados": 10, "aplicadas": 1, "dobro": 0, "erros": 0, "falhas": []
  },
  "alertas_abertos": 0,
  "alertas_abertos_teto": false,
  "rodando": false
}
```

`conciliacao` é `config/efi_conciliacao` (`null` antes da primeira rodada). `ultima_em` só anda quando a Efí respondeu; `tentativa_em` anda sempre. `alertas_abertos` conta `alertas_efi` com `resolvido == false` até 50 (`alertas_abertos_teto: true` quando bateu no teto). Tipos de alerta: `pago_em_dobro`, `conciliacao_parada`.

### `POST /api/efi/conciliacao/rodar`

Roda uma rodada agora e responde com o resultado (pode levar dezenas de segundos: as chamadas à Efí são em sequência, com pausa). Se já houver uma rodada em curso, espera por ela e devolve o resultado dela (`reaproveitado: true`).

| Código | Quando |
|---|---|
| 200 | `{ em, carnes, consultados, aplicadas, ja_aplicadas, dobro, erros, falhas[] }` |
| 503 | `{ "erro": "efi_desligada" }` ou `{ "erro": "efi_sem_configuracao" }` |

---

## Baixa manual e liquidação na Efí (issue #47)

Rotas: `POST /api/clientes/:clienteId/historico/:ref/pagar` (`ref` = `MM/AAAA` codificado), `POST /api/promessas/:id/pago`, `POST /api/admin/baixa-retroativa`, `POST /api/clientes/:clienteId/historico/:ref/reverter`, `GET /api/efi/cliente/:id/parcela-do-ciclo`. Lógica em `services/baixaManual.js`; as três baixas passam por `baixaService.aplicarPagamento` (origem `manual`, `pagamento_ref` `manual:<ciclo>` / `manual:promessa:<id>` / `retroativo:<ciclo>`).

### `POST /api/clientes/:clienteId/historico/:ref/pagar`
Body `{ forma_pagamento?, efi_parcela?: { carne_id, parcela } }`. Resposta `{ ok: true, sgp: 'em_andamento', resultado: 'aplicado'|'ja_aplicado'|'dobro', efi? }`. O status do cliente só vira `pago` quando `ref` é o ciclo atual dele (`getCicloAtual`); o caixa do dia grava sempre. Clicar de novo no mesmo ciclo é `ja_aplicado`; ciclo já pago por SGP/Efí vira `dobro` (alerta `pago_em_dobro`, baixa existente intacta). `ref` fora de `MM/AAAA` → 400.

**`efi_parcela` é opcional e é a única coisa que chama a Efí.** Sem ele, nenhuma chamada à Efí (a parcela nunca é deduzida do mês). Com ele, antes de escrever qualquer coisa o servidor confere que o carnê é do cliente e que o `ciclo_id` da parcela é o ciclo pago: senão **409 `parcela_nao_confere`** (400 se o formato é inválido). Depois: baixa do painel → `liquidarParcela(carnet_id, parcela)` → marca a parcela (`status: 'settled'`, `aplicada_em`, `origem_pagamento: 'manual'`, `liquidada_na_efi_em`) e o histórico (`liquidada_na_efi_em`). A conciliação pula parcela com `aplicada_em`, então o eco `settled` não aplica de novo.

`efi` na resposta:
- `{ liquidada: true }` (ou `{ liquidada: true, ja_liquidada: true }` se já estava liquidada; `marcada: false` se liquidou mas a marcação local falhou — o eco vira `ja_aplicado`);
- `{ liquidada: false, motivo: 'ja_pago' }` → alerta `alertas_efi` `pago_em_dobro` (mesmo id que a conciliação usaria);
- `{ liquidada: false, motivo }` (Efí desligada/fora do ar/recusou) → alerta `baixa_pendente_efi` `{ cliente_id, carne_id, parcela, detalhe }`. **A baixa do painel sempre fica**; repetir o pedido com o mesmo `efi_parcela` tenta a Efí de novo.

### `POST .../historico/:ref/reverter`
Igual a antes, exceto: se o pagamento do ciclo tem `liquidada_na_efi_em` ou `origem_pagamento: 'efi_paid'` → **409 `liquidada_na_efi`** com `mensagem`, nada é alterado.

### `GET /api/efi/cliente/:id/parcela-do-ciclo?ciclo=MM-AAAA`
Parcelas **abertas** (sem `aplicada_em`, não pagas/canceladas) do cliente naquele ciclo, para o painel mostrar "parcela 10/12, R$ 60,00" e o dono confirmar antes de mandar `efi_parcela`.
`{ ciclo, parcelas: [{ carne_id, carne_status, parcela, total_parcelas, charge_id, valor_centavos, vencimento, status }] }`. `ciclo` inválido → 400.

## Ocorrências — atendimento novo (fatia E1, `routes/atendimento.js`)

Plano: `.specs/planos/ocorrencias-e-os.md`. Flag `ATENDIMENTO_V2_ENABLED` (padrão `false`: tudo em
`/api/atendimento` responde **503** `atendimento_desligado`). O `/api/chamados` antigo continua igual.
Nada aqui manda WhatsApp, escreve na rede ou no SGP. Toda escrita avisa o SSE com `recurso: 'ocorrencias'`.

| Método | Rota | Permissão | Corpo / query |
|---|---|---|---|
| GET | `/api/atendimento/config` | `ocorrencia.ver` ou `ocorrencia.abrir` | — devolve `setores`, `tipos`, `classificacoes`, `origens`, `sla` (horas), `checklists` (por motivo de OS, fatia E3), `prioridades`, `versoes` |
| PUT | `/api/atendimento/config/:tipo` | `atendimento.configurar` (só acesso total) | `{ versao, itens:[{id,nome,ativo}] }` ou, para `sla`, `{ versao, valores:{critica,alta,normal,baixa} }`, ou, para `checklists`, `{ versao, valores:{ <motivo>: [{ id, nome, tipo: marcar\|texto\|numero\|opcao\|foto, obrigatorio, ativo, opcoes?:[{id,nome}] (só em opcao, 2 a 20) }] } }` (até 30 itens por motivo; motivo que não veio fica como estava). Item não some: `ativo:false` (409 `item_removido`) |
| GET | `/api/atendimento/ocorrencias` | `ocorrencia.ver` | `status` (ou `em_aberto`), `setor`, `prioridade`, `pop` (id, nome completo ou nome curto — ver **Nome do POP**), `responsavel_id`, `cliente_id`, `contrato_id`, `grupo_id` (filhas de uma ocorrência de grupo), `atrasadas=1`, `limite` (1–200, padrão 50), `cursor` (= `proximo` da página anterior). POP restrito vê só os POPs dele |
| POST | `/api/atendimento/ocorrencias` | `ocorrencia.abrir` | `{ chave, tipo, descricao, contrato_id? , cliente_id?, contato?:{nome,telefone}, origem?, setor?, prioridade?, classificacoes?, obs_interna?, conversa_numero? }` → 201 (200 `repetido` com a mesma chave). POP sai do contrato, nunca do corpo |
| POST | `/api/atendimento/ocorrencias/grupo` | `ocorrencia.lote` | `{ chave, por?: 'pon'\|'pop', pon?, pop?, tipo? (padrão `sem_conexao`), setor?, origem? (padrão `rede`), prioridade?, classificacoes? (padrão `['queda_pon']` em PON), descricao?, obs_interna?, criar_filhas? (padrão `true`) }` → 201 (200 `repetido`) `{ ok, repetido, ocorrencia, resumo: { total_afetados, filhas_criadas, ignoradas_duplicadas, ignoradas }, filhas: [{ id, protocolo, contrato_id, cliente_id, login, pop_id, status }] }`. Abre 1 mãe (`eh_grupo: true`, `estado_grupo: 'montando'` até concluir os batches e `'completo'` ao final) + filhas em lote (`grupo_id: mae.id`, gravadas com `create` sem sobrescrever filha já mexida) a partir de queda aberta na Rede (`GET /api/gestao/rede/quedas?abertas=1`), sem duplicar quem já tem ocorrência aberta do mesmo `tipo`; contratos não resolvidos em `cad_contratos` vão com `contrato_id: null` e `login`; eventos sem contrato, cliente nem login não criam filha órfã e contam em `ignoradas`. Repetir com a mesma `chave` completa eventuais filhas faltantes se a mãe ainda estiver `em_aberto` (idempotente). Teto de 300 filhas (`400 grupo_muito_grande`; `criar_filhas: false` abre só a mãe). Já existe mãe aberta para o mesmo alvo (PON/POP) = `409 grupo_ja_aberto` (com `ocorrencia_id`); queda sem eventos abertos = `404 queda_nao_encontrada`; PON em mais de uma OLT = `409 pon_ambigua`; POP fora do escopo = `403 pop_negado`; chave reusada com outro corpo = `409 chave_reusada` |
| GET | `/api/atendimento/ocorrencias/:id` | `ocorrencia.ver` | — ocorrência + `eventos` (linha do tempo, até 200) |
| POST | `/api/atendimento/ocorrencias/:id/status` | `ocorrencia.gerenciar` | `{ versao, status, solucao? (encerrar), motivo? (cancelar) }` — encerrar ou cancelar ocorrência mãe (`eh_grupo: true`) em `estado_grupo: 'montando'` = `409 grupo_montando` (repita a abertura para completar); se já estiver completa mas ainda tiver filhas abertas = `409 use_encerrar_lote` |
| POST | `/api/atendimento/ocorrencias/:id/encerrar-lote` | `ocorrencia.lote` | `{ versao, solucao (ou motivo, mín. 3 chars) }` → 200 `{ ok, ocorrencia, encerradas, ja_fechadas, puladas, fora_do_escopo, total_filhas }`. Fecha primeiro as filhas em aberto (uma transação por filha conferindo `versao`, `em_aberto` e transições válidas; usuário com POP restrito só encerra filhas do seu POP e conta as outras em `fora_do_escopo`) e fecha a mãe por último. Se houver filhas alteradas no meio (`puladas > 0`), **não fecha a mãe** e devolve `409 retry_lote` com `puladas`, `puladas_ids`, `encerradas`, `ja_fechadas`, `fora_do_escopo` e `total_filhas`. Retry idempotente: se a mãe já estiver encerrada em lote, pula a transação dela e varre apenas filhas ainda abertas. Mãe em `estado_grupo: 'montando'` = `409 grupo_montando` (repita a abertura para completar); não é grupo = `409 nao_eh_grupo`; `versao` velha = `409 versao`; fechada/cancelada sem lote = `409 transicao_invalida`; outro POP = `404` |
| POST | `/api/atendimento/ocorrencias/:id/responsavel` | `ocorrencia.gerenciar` | `{ versao, responsavel_id \| null }` — o novo responsável precisa de `ocorrencia.gerenciar` e do POP |
| POST | `/api/atendimento/ocorrencias/:id/comentarios` | `ocorrencia.abrir` | `{ chave, texto }` (só acrescenta; em encerrada/cancelada vira evento `nota_interna` e não reabre) |
| PATCH | `/api/atendimento/ocorrencias/:id` | `ocorrencia.gerenciar` | `{ versao, setor?, tipo?, classificacoes?, prioridade?, descricao?, obs_interna? }` |

Status: `aberta → em_atendimento → aguardando_cliente → encerrada | cancelada` (finais). Transição proibida
= 409 `transicao_invalida`; `versao` velha = 409 `versao`. Protocolo `AAAA-NNNNNN` (ano em BRT). Prazo =
criação + SLA da prioridade (padrão crítica 4 h, alta 24 h, normal 48 h, baixa 5 dias); `atrasada` vem
calculada em cada item. POP restrito: contrato/cliente inexistente, de outro cliente ou de outro POP = o mesmo
404 `nao_encontrado`. Migração dos chamados abertos: `node scripts/migrarChamados.js` (simula) / `--gravar`
**só na virada da E5**.

**Desativação das rotas antigas (`ATENDIMENTO_LEGADO_DESLIGADO`, fatia E5, #39):** nasce `false` (tudo segue
normal). Quando `ATENDIMENTO_LEGADO_DESLIGADO=true`, a **escrita** responde **410** `{ ok: false, erro, codigo: 'rota_desativada', substituta }`
antes da porta de permissão e da auditoria (sem credencial continua 401):
- escrita em `/api/instalacoes*` e `/api/instalacoes-agendadas*` (`POST`, `PUT`, `DELETE`);
- escrita em `/api/chamados*` (`POST /api/chamados/:id/assumir`, `/fechar`) e `POST /api/conversas/:numero/chamado`.
- Leitura (`GET`, `HEAD`, `OPTIONS`) em `/api/chamados`, `/api/instalacoes` e `/api/instalacoes-agendadas` continua respondendo **200** para consulta ao histórico.

## Ordens de serviço — atendimento novo (fatia E2, `routes/atendimento.js` e `routes/atendimentoAviso.js`)

Flag `OS_ENABLED` (padrão `false`): desligada, **toda** rota abaixo responde **404** `os_desligada` antes da
porta de permissão e da auditoria (nada é lido nem gravado; sem credencial continua 401). Ligada, depende
também do `ATENDIMENTO_V2_ENABLED` (senão 503 `atendimento_desligado`, como as ocorrências).
A OS **não escreve na rede nem no SGP**; mudar status, concluir ou cancelar nunca dispara job. O único envio
de WhatsApp é o **aviso manual** (`/avisar`), sempre pelo clique de uma pessoa. Toda escrita avisa o SSE com
`recurso: 'os'` (e `'ocorrencias'` quando a ocorrência ganha evento: gerar, concluir, cancelar).

| Método | Rota | Permissão | Corpo / query |
|---|---|---|---|
| POST | `/api/atendimento/ocorrencias/:id/os` | `os.despachar` | `{ chave, motivo, prioridade?, externa?, descricao?, servico_id?, tecnico_id?, auxiliares?: [até 3], data?, janela?: manha\|tarde\|horario, hora? }` → 201 (200 `repetido`). Ocorrência tem que estar em aberto e com contrato. Com técnico + agenda nasce `agendada`. POP, cliente e endereço saem do contrato, nunca do corpo. Resposta traz `sobreposicao` (aviso, não bloqueia). Em `motivo: 'reparo'`, anexa `diagnostico` da ONU (melhor esforço, prazo `OS_DIAGNOSTICO_PRAZO_MS`) |
| POST | `/api/atendimento/contratos/:id/instalacao` | `os.despachar` | `{ chave, prioridade?, descricao?, tecnico_id?, auxiliares?, data?, janela?, hora? }` → 201 (200 `repetido`) `{ ok, repetido, os, ocorrencia: { id, protocolo }, sobreposicao }`. Cria ocorrência `pedido_instalacao` + OS de instalação numa transação. Contrato cancelado/inativo/inviável = 409 `contrato_sem_instalacao`; já tem OS de instalação aberta = 409 `instalacao_ja_aberta` |
| POST | `/api/atendimento/recolhimentos/:id/os` | `os.despachar` | `{ chave, prioridade?, descricao?, tecnico_id?, auxiliares?, data?, janela?, hora? }` → 201 (200 `repetido`) `{ ok, repetido, os, ocorrencia: { id, protocolo }, sobreposicao }`. Cria ocorrência `recolhimento` + OS de retirada ligadas ao recolhimento (`recolhimento_id`, `comodato_recolher_ids`, `equipamentos`). Recolhimento fechado = 409 `recolhimento_fechado`; já tem OS aberta = 409 `recolhimento_com_os` |
| GET | `/api/atendimento/os` | `os.ver` | `status` (ou `em_aberto`), `motivo`, `tecnico_id`, `ocorrencia_id`, `contrato_id`, `data` (AAAA-MM-DD), `de`+`ate` (agenda, até 31 dias, ordem por dia), `pop`, `limite` (1–200, padrão 50), `cursor` (= `proximo`). Acesso com mais de 30 POPs sem `?pop=` = 400 `pops_demais` |
| GET | `/api/atendimento/os/minhas` | `os.executar` | — "Minhas OS do dia": as do usuário (técnico ou auxiliar) agendadas para hoje (BRT) ou atrasadas, a caminho e em execução, na ordem do trabalho. `{ hoje, itens, cortado }` |
| GET | `/api/atendimento/os/tecnicos` | `os.despachar` | `?pop=` (nome ou id; sem ele, quem vê algum POP do seu acesso). → `{ ok, tecnicos: [{ id, nome, papel }] }`: usuários ativos com `os.executar` (ou acesso total) que veem o POP — mesma regra do `409 equipe_sem_acesso`. Nunca telefone, e-mail, senha nem permissões. POP desconhecido 400, fora do seu acesso 403. Leitura limitada (200 usuários), cache de 60 s. Sem `OS_ENABLED`, 404 `os_desligada`. |
| GET | `/api/atendimento/os/:id` | `os.ver` ou `os.executar` | — OS (inclui `sgp_contrato_id` do contrato em `cad_contratos`, ou `null` quando não há vínculo SGP) + `eventos` (até 200) + `checklist: { itens (ativos do motivo), faltando: [{id,nome,tipo}], limite_fotos }`. Sem `os.ver`: só OS em que a pessoa está (senão 404) |
| POST | `/api/atendimento/os/:id/atribuir` | `os.despachar` | `{ versao, tecnico_id \| null, auxiliares? }` — só em `aberta`/`agendada`/`pendente` |
| POST | `/api/atendimento/os/:id/agendar` | `os.despachar` | `{ versao, data, janela, hora?, tecnico_id?, auxiliares? }` — agenda ou reagenda (`→ agendada`); exige técnico |
| POST | `/api/atendimento/os/:id/cancelar` | `os.despachar` | `{ versao, motivo }` |
| POST | `/api/atendimento/os/:id/a-caminho` | `os.executar` | `{ versao }` — não confere o dia da agenda (ver abaixo) |
| POST | `/api/atendimento/os/:id/checkin` | `os.executar` | `{ versao, geo?: { lat, lng, precisao_m? }, motivo_sem_gps? }` — sem `geo` grava `sem_gps: true`; não confere o dia da agenda |
| POST | `/api/atendimento/os/:id/pendente` | `os.executar` | `{ versao, motivo: cliente_ausente\|falta_material\|outra_visita\|outro, texto? (obrigatório em outro), geo? }` |
| POST | `/api/atendimento/os/:id/concluir` | `os.executar` | `{ versao, servico_prestado?, recebido_por?: "nome" \| { nome, parentesco? }, checklist?: { item_id: valor }, justificativa_sem_foto?, geo?, comodato?: [{ tipo, modelo?, serial?, mac?, observacao? }], comodato_devolvido?: boolean \| [ids] }` → `ocorrencia: { id, os_em_aberto, sugerir_encerrar }` (só sugere; não encerra) + `ofertas` + (quando aplicável) `comodato` / `recolhimento`. Item obrigatório do checklist sem resposta (ou foto obrigatória sem foto) = **409 `checklist_incompleto`** com `faltando: [{id,nome,tipo}]`, `armazenamento_disponivel` e `ignorados`; nada muda (nem as respostas do corpo): **o app mantém o rascunho** (respostas e texto no aparelho) e reenvia depois de preencher o que falta. No `checklist` do concluir, item que não existe mais, desativado ou de foto é **ignorado** e volta em `ignorados` (a resposta de sucesso também traz `ignorados`); valor errado para um item válido continua 400. `recebido_por` fica na OS e no evento `concluida`. `comodato` só em `instalacao`/`troca_equipamento` (400 `comodato_fora_do_motivo` / `comodato_invalido`); `comodato_devolvido` só em OS gerada de recolhimento (400 `sem_recolhimento` / `comodato_devolvido_invalido` / `comodato_de_outro_recolhimento`; se o recolhimento já foi fechado por outro caminho e vier `comodato_devolvido`, 409 `recolhimento_fechado`) |
| POST | `/api/atendimento/os/:id/checklist` | `os.executar` | `{ versao, respostas: { item_id: valor \| null } }` — só em `em_execucao` (409 `os_fora_de_execucao`). `marcar` = boolean, `numero` = número, `opcao` = id da opção, `texto` = até 500. `null` tira a resposta. Item de foto não se responde aqui. Item que não é do motivo/valor errado = 400 `checklist_invalido`. → OS + `checklist_faltando` |
| POST | `/api/atendimento/os/:id/fotos` | `os.executar` | `{ chave, conteudo_base64 (pode vir com `data:image/...;base64,`), item_id? (item de foto do checklist), legenda?, nome_arquivo? }` → 201 `{ foto, os }` (200 `repetido`; mesma chave com outra foto = 409 `chave_reusada`). Só em `em_execucao`. Mesmo armazenamento e regra dos documentos da A5: tipo pelos **bytes**, só JPG/PNG (**415 `tipo_arquivo`**), até 5 MB (**413 `arquivo_grande`**; corpo acima de 7 MB = 413 antes do handler), objeto privado. Até 10 fotos por OS (409 `fotos_demais`; removidas liberam vaga, com teto de 30 envios por OS). Foto cortada (JPG sem `FFD9` no fim, PNG sem `IEND`) = 400 `arquivo_incompleto`. Sem `FIREBASE_STORAGE_BUCKET` = 503 `armazenamento_indisponivel`. Qualquer recusa: nada gravado. Não muda a `versao` da OS; vira evento `foto` |
| GET | `/api/atendimento/os/:id/fotos` | `os.ver`, `os.executar` ou `os.despachar` | — `{ fotos: [{ id, item_id, legenda, formato, mime, tamanho_bytes, criado_em, por, url }], limite, armazenamento_disponivel, expira_em }`. `url` é assinada e vale 5 min (pedir de novo depois); `null` se o armazenamento falhar. Só fotos ativas. Sem `os.ver` nem `os.despachar`: só OS em que a pessoa está |
| POST | `/api/atendimento/os/:id/fotos/revisao` | `os.despachar` | `{ versao, nota? }` → `{ ok, os }`. Marca `fotos_dispensadas.revisar = false` com `revisada_por`, `revisada_em` e `revisada_nota`; grava evento `fotos_revisadas` na linha do tempo. Sem dispensa = 409 `sem_fotos_dispensadas`; já revisada = 409 `ja_revisada`; `nota` não-texto = 400 `nota_invalida` |
| POST | `/api/atendimento/os/:id/fotos/:foto/remover` | `os.despachar` | `{ motivo }` (3 a 200) → `{ foto, os, arquivo: apagado\|apagar_pendente\|ja_removido }`. Soft delete (`ativo:false`, `removida`), desconta `fotos_total`/`fotos_por_item` (foto obrigatória volta a faltar), evento `foto_removida`, objeto apagado do armazenamento. Repetir = `repetido` |
| POST | `/api/atendimento/os/:id/comentarios` | `os.executar` ou `os.despachar` | `{ chave, texto }` (em OS fechada vira `nota_interna`) |
| GET | `/api/atendimento/os/:id/aviso` | `os.despachar` ou `os.executar` | `?modelo=agendada\|a_caminho\|concluida\|livre` → `{ texto, telefone, modelos }` (texto pronto para a pessoa editar; `modelos` = os que valem para esta OS agora) |
| POST | `/api/atendimento/os/:id/avisar` | `os.despachar` ou `os.executar` | `{ chave, modelo, texto }` → 201 (200 `repetido`: a mesma chave não manda duas vezes). Telefone sai da OS/cadastro, nunca do corpo. Falha no envio: 502 (503 sem WhatsApp) `aviso_nao_enviado`, e a mesma chave tenta de novo; aviso preso em envio por mais de 2 min também libera a mesma chave (antes disso, 409 `aviso_em_andamento`). Até 5 avisos por hora por OS (429 `avisos_demais`). Vira evento `aviso` da OS e mensagem na conversa do cliente |

**Modelo × status:** `agendada` só em OS agendada, `a_caminho` só a caminho, `concluida` só concluída; fora disso
409 `modelo_fora_do_status` (com `permitidos`). `livre` (texto da pessoa) só para quem tem `os.despachar`, em
qualquer status: é o único aviso possível em OS cancelada.

**A caminho e check-in não olham o dia da agenda** (de propósito): o técnico pode adiantar uma OS agendada para
outro dia, se terminou cedo ou o cliente pediu. O dia vale para a "Minhas OS do dia" e para o `atrasada`.

Quem só tem `os.executar` (técnico de campo) mexe e avisa **só nas OS em que está** (técnico ou auxiliar):
fora delas, 404. `os.despachar` ou acesso total mexe em qualquer OS dos POPs da pessoa. POP restrito: OS de
outro POP (ou sem POP) = 404 em todas as rotas com `:id`. Equipe (técnico/auxiliares) precisa executar OS e ver
o POP da OS (409 `equipe_sem_acesso`). A `sobreposicao` (gerar, atribuir, agendar) traz `total` e a lista `os`
só com as OS dos POPs de quem pede; as de outro POP contam em `total` e `ocultas`, sem id nem número.

Status: `aberta → agendada → a_caminho → em_execucao → concluida`, com `pendente` (volta por `agendar`) e
`cancelada` de qualquer não final. Transição proibida = 409 `transicao_invalida`; `versao` velha = 409
`versao`. Número `OS-AAAA-NNNNNN` (contador próprio, ano em BRT). Linha do tempo: `criada`, `agendada`,
`reagendada`, `atribuicao`, `a_caminho`, `checkin`, `pendente`, `concluida`, `cancelada`, `comentario`,
`nota_interna`, `aviso`, `migrada`, na fatia E3 `checklist` (ids dos itens mexidos), `foto` (`foto_id`, `item_id`) e `foto_removida`, e na fatia E4 `fotos_revisadas`, `diagnostico`, `comodato` e `job_rede`. GPS só no check-in e no check-out, com 5 casas; a coordenada não vai para
a auditoria. Migração dos agendamentos futuros: `node scripts/migrarAgendamentos.js` (simula) / `--gravar` na
virada, junto com a tela de OS do painel; a OS migrada nasce `aberta`, com a agenda e **sem técnico**. Prazo,
criação e ano do número são os da migração (data original em `legado.criado_em`); OS sem contrato ganha
`sem_contrato: true` e sai listada no relatório do script.

**Checklist e fotos (fatia E3).** Checklist por motivo vem do cadastro `checklists` (semente do plano; o dono
edita). Campos novos na OS: `checklist` (respostas), `fotos_total`, `fotos_enviadas`, `fotos_por_item`, `recebido_por`,
`fotos_dispensadas`, `fotos_falha`. Fluxo do técnico: check-in → `/checklist` e `/fotos` (ou respostas no próprio `/concluir`,
para o rascunho do aparelho) → `/concluir`. Armazenamento fora do ar: o concluir aceita
`justificativa_sem_foto` (10+ caracteres) no lugar das fotos obrigatórias. "Fora do ar" = sem
`FIREBASE_STORAGE_BUCKET`, **ou** um envio de foto falhou no armazenamento nos últimos 10 min (memória do
processo), **ou** uma falha de foto ficou registrada nesta OS (`fotos_falha`). A OS fica com
`fotos_dispensadas: { itens, motivo, causa: nao_configurado|falha, revisar: true, em, por }` — **sempre para
revisão** de quem despacha: o técnico fecha na casa do cliente sem depender de outra pessoa, e o controle vem
depois (escolha da revisão do PR, em vez de exigir `os.despachar`). Com armazenamento no ar e sem falha, a
justificativa não dispensa nada.
Metadado das fotos em `atd_os/<id>/anexos`; o arquivo nunca passa pela auditoria (só tamanho, item e legenda).
Quem despacha marca a revisão concluída em `POST /api/atendimento/os/:id/fotos/revisao` (`{ versao, nota? }`), que grava `fotos_dispensadas.revisar = false` com `revisada_por`, `revisada_em`, `revisada_nota` e evento `fotos_revisadas`.

**Ligações com o resto (fatia E4, atrás de `OS_ENABLED`).** Com `OS_ENABLED` desligada, wizard (A2), recolhimento (A1) e ações de rede (fase D) comportam-se exatamente como antes:
- **Wizard A2 → OS de instalação:** `POST /api/cadastro/clientes` e `POST /api/cadastro/clientes/:id/contratos` aceitam `instalacao: true | { prioridade?, descricao?, tecnico_id?, auxiliares?, data?, janela?, hora? }`. Com `OS_ENABLED=true`, formato (400 `instalacao_invalida`), atendimento (503 `atendimento_desligado`) e permissão `os.despachar` (403 `instalacao_sem_permissao`) são conferidos **antes** de criar o contrato. Depois de criar (ou repetir), cria ocorrência + OS usando chave derivada da chave do wizard (`w:<chave>`): repetir o wizard devolve a mesma OS. Resposta ganha `instalacao: { ok, repetido, os: { id, numero, status }, ocorrencia, sobreposicao }` (ou `{ ok: false, status, codigo, erro }`, sem desfazer o contrato).
- **Recolhimento A1 → OS de retirada:** `POST /api/atendimento/recolhimentos/:id/os` cria ocorrência + OS ligada ao recolhimento (`recolhimento_id`). Com `OS_ENABLED=true`, enquanto houver OS de retirada aberta no recolhimento, a rota da A1 (`POST /api/cadastro/recolhimentos/:id/concluir`) recusa com 409 `recolhimento_com_os`. Ao concluir a OS (`POST /api/atendimento/os/:id/concluir`), o recolhimento fecha na **mesma transação** pela regra da A1 (`comodato_devolvido`: `true`, lista de ids do recolhimento, ou `false`/omitido para não devolver comodato); se o recolhimento já estiver fechado e vier `comodato_devolvido`, devolve 409 `recolhimento_fechado`.
- **Comodato A5 na conclusão e ofertas:** `concluir` em OS de `instalacao` ou `troca_equipamento` aceita `comodato: [{ tipo, modelo?, serial?, mac?, observacao? }]` (até 5) e registra no comodato da A5 com chave idempotente `os-<id>-<i>` (falha de item não desfaz a conclusão e volta em `comodato[]`). A resposta traz `ofertas` (nunca automáticas): em `instalacao`, `registrar_comodato` (com os itens que falharam no `comodato[]` — inclusive em falha parcial — ou, se `comodato` não veio, com os seriais do checklist), `ativar_contrato` (se contrato `novo`) e `boas_vindas`; em `troca_equipamento`, `registrar_comodato` (mesma regra) e `devolver_comodato`; em `mudanca_endereco`, `editar_endereco`.
- **Ações de rede da fase D dentro da OS:** só ativas com `OS_ENABLED=true` **e** `REDE_ACOES_ENABLED=true`. As rotas `POST /api/rede/sessao/derrubar`, `POST /api/rede/servico/mac`, `POST /api/fttx/operacao` e `POST /api/fttx/autorizar` aceitam `os_id` opcional: o servidor exige OS em aberto, no POP de quem pede, com contrato já cadastrado no SGP (`sgp_contrato_id`, senão 409 `contrato_sem_sgp`), do mesmo contrato (ou ONU do contrato; em `/api/fttx/autorizar`, se `pppoeLogin` vier preenchido, tem que pertencer ao contrato na cópia do SGP, senão 409 `login_de_outro_contrato`), e que quem pede seja da equipe ou tenha `os.despachar` (erros: 404 `os_nao_encontrada`, 409 `os_fechada`, 409 `contrato_sem_sgp`, 409 `os_de_outro_contrato`, 409 `login_de_outro_contrato`). O job guarda `os_id` e a OS ganha entrada em `jobs_rede` + evento `job_rede` (notifica SSE `'os'`). Com `REDE_EXIGE_OS=true` (padrão `false`), quem não tem acesso total precisa de `os_id` em `rede.autorizar_onu`, `rede.reset_onu`, `rede.desautorizar_onu` e `rede.trocar_mac` (403 `exige_os`; `rede.derrubar_sessao` continua livre); `GET /api/rede/servico/:contratoId` inclui `exige_os: [...]` com as permissões exigidas para o usuário.
- **Diagnóstico da ONU na abertura de OS de reparo:** ao criar OS com `motivo: 'reparo'`, o servidor consulta (só leitura, prazo `OS_DIAGNOSTICO_PRAZO_MS`, padrão 4000 ms) o diagnóstico da ONU única do contrato e grava em `os.diagnostico` + evento `diagnostico` (sem alterar `versao`). Falha, SGP desligado ou mais de uma ONU = `diagnostico: null` sem bloquear a criação.

## Conversas — apagar mensagem

`DELETE /api/conversas/:numero/mensagens/:msgId` — permissão `conversa.apagar_mensagem` (só dono/administrador, não pedível).
Apaga a mensagem (e o arquivo de mídia dela) só do nosso histórico; **não** apaga no WhatsApp do cliente.
Resposta: `{ ok: true, numero, mensagemId, direcao, tipo, arquivoApagado }`; 404 se não existe; 400 se o id é inválido.
Avisa as abas pelo SSE (`conversas`). Mensagens pelo celular chegam em `GET /api/conversas/:numero/mensagens`
como `direcao: 'saida'` com `autor: 'celular'`.

## Assistente de IA no painel (só leitura)

Planos: `.specs/planos/ia-whatsapp.md` (leitura) e, no painel, F-37. O mesmo assistente do WhatsApp
(mesmas ferramentas de consulta, mesmo modelo, **mesmo teto de gasto** `config/ia_custo`), com prompt do
canal painel. **Não escreve nada** além de `ia_logs` e `ia_uso_painel`. Nasce desligado.

| Método | Rota | Permissão | Corpo / resposta |
|---|---|---|---|
| GET | `/api/ia/estado` | `ia.usar` | → `{ ok: true, ligada, motivo, mensagem }`. `motivo`: `null` (ligada) \| `flag_desligada` \| `sem_chave` \| `teto_custo` \| `erro_estado` |
| POST | `/api/ia/chat` | `ia.usar` | `{ texto }` (1–2000 caracteres) → `{ ok: true, resposta, ferramentas: ['consultarCliente', ...] }`; com `IA_ACOES_ENABLED=true`, também `acao_pendente` (ver abaixo) |
| POST | `/api/ia/acoes/:id/confirmar` | `ia.agir` | sem corpo → executa a ação proposta (ver "Ações da IA com confirmação") |
| POST | `/api/ia/acoes/:id/cancelar` | `ia.agir` | sem corpo → cancela a ação proposta |

- `ia.usar`: só dono e administrador (acesso total), **não pedível e nunca avulsa** (`so_acesso_total`
  no catálogo: `POST/PUT /api/usuarios` com ela em `extras` = 400 `permissao_so_acesso_total`, e extra
  antigo gravado é ignorado). Defesa em profundidade na rota: POP restrito = 403 `pop_restrito`; sem
  `financeiro.ver` = 403 `sem_permissao` (as consultas leem todos os POPs e valores).
- No canal painel o SDK usa `timeout` 75 s e 1 nova tentativa (o painel espera até 90 s). Se o
  navegador desconecta, o pedido que ainda espera na fila é descartado sem chamar a API.
- O chat não invalida o cache de leitura do painel (não escreve nada que as telas mostram).
- As ferramentas de leitura são uma instância só, compartilhada com o WhatsApp (um cache do índice).
- O `req.acesso` de quem pergunta vai até as ferramentas do painel (`foraAgora`, `onusSemAutorizacao` etc., ver a seção
  da IA no WhatsApp): elas aplicam o escopo de POP da rota que reusam. Sem acesso no contexto, não enxergam nada. A rota
  segue barrando POP restrito porque as ferramentas de cliente (`consultarCliente` e cia.) leem todos os POPs.
- Erros do chat: 400 `requisicao_invalida` (texto vazio/longo); 503 `ia_desligada` com `motivo` e
  `erro` legível (flag `IA_PAINEL_ENABLED` ≠ `true`, sem `ANTHROPIC_API_KEY`, ou teto global atingido);
  429 `ia_teto_usuario` (passou do teto da pessoa no dia, `IA_PAINEL_TETO_USUARIO_DIA_USD`, padrão US$ 3);
  502 `ia_indisponivel` (API do Claude fora).
- Histórico por pessoa só em memória: últimas 12 mensagens, some depois de 15 min parado (e no reinício).
- Uma pergunta por vez por pessoa (as seguintes esperam na fila).
- Cada pergunta vira um documento em `ia_logs` com `canal: 'painel'`, `usuario_id`, pergunta, ferramentas,
  resposta e custo. A auditoria genérica guarda só os 200 primeiros caracteres da pergunta.

### Ações da IA com confirmação (issue #20, flag `IA_ACOES_ENABLED`)

A IA **propõe**, a pessoa **confirma**, o servidor **executa** pela rota do botão. **Nasce desligada**:
com `IA_ACOES_ENABLED` ≠ `true` nada muda (a resposta do chat não ganha campo nenhum, o WhatsApp
segue só consultando, as rotas de confirmar/cancelar respondem 503 `ia_acoes_desligada`).

| Ação (ferramenta) | Executa pela rota | Permissão conferida na execução | Regras na proposta |
|---|---|---|---|
| Baixa (`proporBaixa`) | `POST /api/clientes/:id/historico/:ref/pagar` com `{ forma_pagamento }` (ref `MM/AAAA` codificado, igual ao botão) | `baixar` + limite `baixar.retroativo_dias` | só cliente da lista de cobrança, não cancelado; só o **mês atual ou o anterior** (calendário BRT); mês já pago/isento = recusa; forma: `pix`, `dinheiro`, `cartão`, `boleto`, `carnê`. **Valor nunca vai no corpo**: a rota tira do contrato |
| Promessa (`proporPromessa`) | `POST /api/promessas` com `{ cliente_id, nome, numero, data_promessa }` | `promessa.gerenciar` | só cliente da lista de cobrança; data de hoje até 30 dias. Sempre com `cliente_id` |
| Ocorrência (`proporOcorrencia`) | `POST /api/atendimento/ocorrencias` com `{ chave: 'ia-<id>', contrato_id, tipo, descricao[, origem] }` | `ocorrencia.abrir` | cliente da cópia do SGP; vários contratos = a IA pergunta qual; contrato tem que existir em `cad_contratos`; `ATENDIMENTO_V2_ENABLED` desligado = recusa |
| Gerar OS (`proporGerarOs`, tipo `gerarOs`, #25) | `POST /api/atendimento/ocorrencias/:id/os` com `{ chave: 'ia-<id>', motivo[, tecnico_id][, data, janela[, hora]] }` | `os.despachar` (+ POP da ocorrência e equipe, na porta e no serviço) | `OS_ENABLED` desligada = recusa `os_desligada`, sem pendente; ocorrência pelo **protocolo** (ou id) dito pela pessoa, em aberto e com contrato; motivo da lista da OS dito na mensagem atual ("visita" não é motivo; dois motivos = `motivo_ambiguo`, a IA pergunta); agenda opcional: dia (hoje até 180 dias, "dia N" ambíguo = `data_ambigua`) + período na mensagem atual ("de manhã", "pela manhã", "à tarde", "de tarde" ou a hora; "mais tarde" não é período) + técnico (usuário ativo que executa OS, um só com o nome dito) |
| Cobrar agora (`proporCobrarAgora`, tipo `cobrarAgora`, #25) | `POST /api/clientes/:id/cobrar-individual` com `{ offset, texto_hash }` (offset igual ao do botão) | `cobranca.disparar` | só cliente da lista de cobrança (no SGP mas fora da lista = `fora_da_lista`); fora do ciclo e sem telefone recusam **com a mesma mensagem do botão**; mês atual pago/isento = `ja_pago`; já cobrado hoje no número (`log_cobrancas`, menos `falha`) = `ja_cobrado_hoje`; o resumo traz o número mascarado (`(81) 9····-0101`) e **o texto exato** que o cliente vai receber (e a 2ª mensagem do PIX, se houver), montado pela mesma função da rota; número ou texto mudou até o SIM = 409 `texto_mudou` e nada sai; vai com `chave: 'ia-<id>'` (repetir nunca cobra duas vezes) e espera até 120 s; **5xx também vira `incerta`** (a mensagem pode ter saído); "Feito" e alerta ao dono usam um resumo curto, sem o texto do PIX; resumo longo demais para o WhatsApp = `texto_longo` (pelo painel) |

- **Quem:** permissão nova `ia.agir` — só acesso total (dono/administrador), **não pedível**, nunca avulsa.
  A permissão da ação em si é conferida **de novo na execução**, pela porta da rota, com o acesso
  **atual** da pessoa (perdeu `baixar` no meio do caminho = 403, igual ao botão). Token antigo do
  painel e entrada de emergência não pedem ação (`sem_usuario`).
- **Parâmetros só do que a pessoa disse** (`services/iaWhatsapp/evidencia.js`): o cliente nas mensagens
  dela desta conversa; o mês, a forma e a data **na mensagem atual**. Texto de ferramenta (nome,
  observação, conversa de cliente) é dado: nunca vira proposta. O resumo é montado pelo código.
- **Pendente** em `ia_acoes_pendentes/<id>`: `tipo`, `alvo` (`<tipo>:<cliente_id|ocorrencia_id|contrato_id>`), `parametros`, `resumo`,
  `hash` (HMAC-SHA256 de tipo + parâmetros com a chave `HMAC(segredo do servidor, 'ia-acoes')`, conferido na confirmação), `usuario_id`, `pedida_por { usuario_id, nome, canal, numero }`,
  `estado` (`pendente` → `confirmada` → `executada` | `falhou` | `incerta`; ou `expirada` | `cancelada`),
  `criada_em`, `expira_em` (**5 min**), `confirmada_em/_ms/_via`, `executada_em`/`falhou_em`, `resultado`.
  **Uma pendente por pessoa:** propor outra cancela a anterior na mesma transação (`motivo: 'substituida'`).
  **Toda mensagem nova da pessoa** (no painel, qualquer pergunta; no WhatsApp, tudo que não for SIM/NÃO exato)
  cancela as pendentes dela **antes** do modelo (`motivo: 'nova_mensagem'`).
- **Cada canal confirma só o que foi pedido nele** (`pedida_por.canal`): senão 409 `outro_canal`.
- **Sem resposta da execução** (rede/timeout interno): `estado: 'incerta'` (pode ter rodado). Enquanto houver
  incerta no mesmo `alvo` nos últimos 10 min, a IA recusa propor de novo e a confirmação responde 409 `incerta`
  (conferido de novo dentro da transação): conferir no painel. Nada é repetido sozinho: na cobrança, a
  mensagem pode já ter saído para o cliente.
- **Data só com "dia N"** que cabe em dois meses da janela: a IA pergunta o mês (`data_ambigua`). "dez" sozinho
  não é mês; crédito/débito só valem com contexto de pagamento ("pagou no débito", "cartão de crédito").
  Busca de cliente que enche a página (50) = ambíguo.
- **Confirmar** marca `confirmada` numa transação **antes** de executar: dois cliques (ou SIM + clique)
  executam uma vez só. A execução é uma chamada HTTP interna a `127.0.0.1` com um JWT de pessoa de
  60 s amarrado à ação (`ia_acao`) e à rota (`ia_rota`), de uso único e recusado se vier de fora do
  loopback ou com cabeçalho de proxy (`middleware/auth.js`, `tokenIaAceito`). Assim passam, sem
  caminho novo de dinheiro: `exigirPermissao`, limite, pedido de permissão, auditoria de intenção e
  resultado (agora com **`origem: 'ia'` e `ia_acao_id`**), baixa no SGP em segundo plano e SSE.
- **Limite por pessoa:** `IA_ACOES_LIMITE_HORA` (padrão 10) e `IA_ACOES_LIMITE_DIA` (padrão 30) ações
  confirmadas, contadas dentro da transação de confirmação; passou, a IA recusa propor e a confirmação responde 429 `limite`.
- **Alerta ao dono** (`alertaService`, evento `ia_acao_executada`) a cada ação executada (ou tentada)
  nos 7 dias seguintes à primeira vez que a flag foi vista ligada (`config/ia_acoes.ligada_ms`).
- `ia_logs` ganha `acao_id` na pergunta que propôs e um registro `tipo: 'acao'` por confirmação.
- Índices compostos em `ia_acoes_pendentes`: (`usuario_id`, `confirmada_ms`), (`usuario_id`, `estado`) e (`alvo`, `estado`).

**Contrato para o painel (cartão de confirmação):**

- `POST /api/ia/chat`, flag ligada → a resposta ganha `acao_pendente`:
  `null` quando a pergunta não propôs nada, ou `{ id: string, resumo: string, expira_em: string ISO }`.
  O painel mostra **o `resumo`** (texto do servidor, não da IA) com os botões Confirmar/Cancelar e
  esconde o cartão em `expira_em` **ou quando a pessoa manda outra pergunta** (o servidor já cancelou). Flag desligada → o campo **não existe** (resposta idêntica à de antes).
- `POST /api/ia/acoes/:id/confirmar` (pode demorar: a baixa de cliente Efí espera a Efí — usar timeout de 45 s, como o botão):
  - 200 `{ ok: true, mensagem, acao: { id, tipo, resumo, estado: 'executada', expira_em, criada_em, resultado } }`;
  - execução recusada pela rota: **o mesmo status do botão** (403 `precisa_permissao` com `permissao`/`limite`,
    403 `sem_permissao`, 400, 404, 409) em `{ ok: false, erro, codigo, acao }` com `acao.estado: 'falhou'`;
    401/5xx/sem resposta da execução viram **502** `execucao_falhou` (nunca 401: não é a sessão do painel);
    sem resposta deixa `acao.estado: 'incerta'` (avisar para conferir antes de repetir);
  - antes de executar: 404 `nao_encontrada`; 403 `outra_pessoa` (pedida por outro usuário); 409 `outro_canal`, `expirada`,
    `ja_confirmada`, `ja_executada`, `ja_cancelada`, `ja_falhou`, `acao_alterada` (hash); 429 `limite`;
    503 `ia_acoes_desligada`.
- `POST /api/ia/acoes/:id/cancelar`: 200 `{ ok: true, mensagem, acao }`; 403 `outra_pessoa`; 404; 409 `ja_<estado>`.

**WhatsApp:** o número tem que estar no `ADMIN_PHONE` **e** no `telefone` de **um** usuário ativo (a
permissão é a dele; número admin sem usuário segue só consultando). Depois de propor, a mensagem termina
**só** com a frase fixa "Preparei a acao abaixo. Nada foi feito ainda." e o bloco oficial (marca fixa
`[JME-CONFIRMACAO]`, o resumo do código e "Confirma? Responda SIM em até 5 min (ou NAO para cancelar)"): o texto
do modelo não vai (no painel, `resposta` é a mesma frase fixa). Nos turnos sem ação, o texto do modelo perde a
marca e toda linha que contenha, em qualquer ponto, "ação pendente", "confirma" ou "responda sim" — comparado
depois de tirar caracteres de formato (`\p{Cf}`), dobrar letras parecidas (cirílico/grego) e acentos.
`sim`/`confirmo` (ou `nao`/`não`/`cancela`/`cancelar`), **exatos** (maiúscula, acento e `.`/`!` no fim não
contam), valem só para a ação mostrada na mensagem **imediatamente anterior** do bot (`ia_sessoes.acao_mostrada`,
gravada só depois do envio dar certo e válida por **2 min**) e tratados
**antes do modelo**; pendente vencida responde que expirou. Qualquer outra frase ("sim, mas muda pra
dezembro", "não, espera") cancela a pendente e vai para o modelo.
