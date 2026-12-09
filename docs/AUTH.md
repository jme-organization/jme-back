# Acesso, permissões e auditoria (Fase C)

Plano: `.specs/planos/acesso-e-auditoria.md` (com as respostas do dono de 06/12/2026).
Código: `config/papeis.js`, `config/permissoesRotas.js`, `middleware/auth.js`,
`middleware/permissao.js`, `services/{usuarios,senha,auditoria,pedidosPermissao,ticketSse,avisoDono}.js`,
`routes/{auth,usuarios,permissoes,auditoria}.js`, `scripts/criarDono.js`, `firestore.rules`.

## Como uma requisição passa

```
CORS -> rate limit -> body -> requireAuth (JWT) -> carregarUsuario -> exigirPermissao -> auditarEscrita -> rota
```

1. **requireAuth** confere o JWT (HS256, `JWT_SECRET` ou `config/jwt_secret`) e classifica o token:
   - **pessoa** `{ tipo:'pessoa', sub:<login>, nome, papeis, pops, v, jti }`;
   - **emergência** `{ sub:'emergencia', emergencia:true, papeis:['emergencia'], jti }` (só pela `ADMIN_SENHA`);
   - **legado** `{ role:'admin', jti? }` sem `sub` — o token do painel de hoje. Vale como **dono** enquanto
     `ACEITAR_TOKEN_LEGADO` não for `false`.
   - qualquer outro formato: `401`.
2. **carregarUsuario** (só pessoa) lê `usuarios/<login>` com cache de 60 s. Inativo ou `versao_token` diferente
   do `v` do token: `401 { erro, codigo:'sessao_revogada' }`. **Permissões não vêm do token**: mudar papel vale
   em até 1 min (na hora quando a mudança passa pela API, que limpa o cache).
3. **exigirPermissao** casa método + caminho com `config/permissoesRotas.js` (mesmo casamento do Express:
   barra final opcional, maiúsculas indiferentes). **Rota sem linha = só acesso total** (fechado por padrão;
   `test/permissoes.test.js` falha se uma rota registrada ficar sem linha).
4. **auditarEscrita** grava toda escrita (não-GET). Em rota marcada `auditar:'dinheiro'|'rede'`, grava a
   **intenção antes** — se não conseguir gravar, a ação **não roda** (`503 auditoria_indisponivel`) — e o
   **resultado depois**, com a mesma `correlacao` e `antes`/`depois` dos documentos tocados.

## Papéis (presets)

| Papel | Acesso | Duração do token |
|---|---|---|
| `dono` | tudo; só nasce por `scripts/criarDono.js`; a API não o rebaixa nem desativa | 7 d |
| `administrador` | **acesso total**, menos mexer no dono | 12 h |
| `tecnico_interno` | painel, clientes, rede, atendimento; cadastrar/editar cliente; reset/autorizar/desautorizar ONU, derrubar sessão; **sem dinheiro** | 12 h |
| `tecnico_campo` | painel, clientes, rede; **baixa do dia**, cadastrar cliente, reset de ONU, derrubar sessão | 12 h |
| `socio_pop` | **só leitura de todos os POPs** (preset `pops:['*']`); **sem** `auditoria.ver` (o dono concede em `extras`) | 7 d |
| `atendente`, `recebedor` | no catálogo, não são os principais | 12 h |
| `emergencia` | tudo; só pela `ADMIN_SENHA`; auditado e avisado no WhatsApp | 7 d na transição / 12 h com o legado desligado |

**Limites:** quem não tem acesso total tem **zero** em toda exceção (`baixar.retroativo_dias`,
`desconto.max_pct`, `prorrogar.max_dias`, `prorrogar.max_vezes`). O dono pode subir por usuário (`limites{}`).
Passou do limite → pedido de permissão. Os dias retroativos saem do que o handler usa, nunca do corpo:
na baixa, do ciclo `:ref` (`MM-AAAA`) contra o ciclo atual do cliente (`getCicloAtual`; atual ou o seguinte = 0;
anterior = dias desde o vencimento dele, no mínimo 1; depois do seguinte ou ilegível = 3650, pede permissão);
na promessa, da `data_promessa` (texto `AAAA-MM-DD`, `DD/MM/AAAA`, `DD-MM-AAAA` ou Timestamp) contra hoje (BRT);
promessa com data ilegível ou sem data = 3650. Limite 0 = só o ciclo atual.

**POP da lista do painel** (`POP_LISTA_PAINEL`, padrão `JME`): vale o nome ou o id do `sgp_pops` nos `pops` do
usuário. Contam como dele, além da lista de clientes/cobrança: conversas, chamados, agenda, instalações,
cancelamentos, atendimentos, estados/métricas/logs do bot, notificações, alertas do painel, planos, aviso de rede,
`/api/sgp/confirmar|divergencias|status|cliente/` e `/api/admin/baixa-retroativa` (`403 pop_negado` para os outros).

**POP de rede** (`/api/fttx/operacao`, `/api/fttx/autorizar`, leituras de `/api/fttx` e `/api/olt`) é derivado
no servidor: ONU → `sgp_onus` (a cópia precisa ter o serial e ele tem que bater) → login → contrato; ONU
esperando → a PON (`slot ==`, `pon in`). Sem ONU com login na PON: mapa opcional `config/pon_pop`
(`{ mapa: { "<slot>/<pon>": <pop_id> } }`). `contratoId`/`pppoeLogin` do corpo nunca escolhem o POP, só
restringem. Ambíguo (login em dois POPs, consulta que bateu no teto, sem contrato nem mapa) = só quem tem todos
os POPs. A resolução das listas fica em memória até a próxima rodada do espelho do SGP. Leitura da OLT inteira (`/api/fttx/topologia`, `/api/olt/estado`, `/api/olt/alarmes`, sinal por
F-S-P-ID) = `403 pop_restrito` para quem tem POP restrito; listas (`/onus`, `/nao-autorizadas`, `/servicos`,
`/jobs`) saem filtradas; job de outra pessoa = 404.

**Por usuário:** `extras[]` concede permissão avulsa, `negadas[]` tira, `pops[]` restringe POPs (`['*']` = todos),
`limites{}` sobrepõe o zero. Acesso total ignora esses ajustes.

**Travas:** ninguém concede permissão/POP/limite que não tem; gerente limitado só gerencia quem cabe no acesso dele;
só o dono (ou emergência/token legado, que são o dono) cria ou altera conta de **acesso total**; ninguém além do
dono/emergência mexe no dono; ninguém aprova pedido de permissão que ele mesmo não tem, nem o próprio pedido.

## Respostas de recusa

```json
401 { "erro": "Não autorizado" }
401 { "erro": "Sessão encerrada. Entre de novo.", "codigo": "sessao_revogada" }
403 { "erro": "...", "codigo": "precisa_permissao", "permissao": "baixar", "alvo": "cliente_id:77",
      "parametros": { "retroativo_dias": 5 },
      "limite": { "chave": "baixar.retroativo_dias", "maximo": 0, "pedido": 5 }, "pedido_possivel": true }
403 { "erro": "Sem permissão", "codigo": "sem_permissao", "permissao": "sistema.admin", "pedido_possivel": false }
403 { "erro": "POP fora do seu acesso", "codigo": "pop_negado" }
403 { "erro": "Troque a senha temporária antes de continuar", "codigo": "trocar_senha" }
403 { "ok": false, "erro": "...", "codigo": "pop_restrito" }   (leitura da OLT inteira com POP restrito)
400 { "ok": false, "erro": "comando precisa ser texto", "codigo": "requisicao_invalida" }   (vale até para acesso total)
404 (ficha, sinal ou ONU de outro POP — não revela que existe)
503 { "erro": "Auditoria indisponível; a ação não foi executada", "codigo": "auditoria_indisponivel" }
```

O painel **não deve deslogar no 403** (só no 401). No `precisa_permissao`, abre "Pedir permissão" e manda de
volta `permissao`, `alvo` e `parametros` que vieram na recusa.

## Endpoints

### `POST /api/auth/login` (pública; 10/15 min por IP + 5 erros/15 min por login **no mesmo IP** → 429)

Erros no mesmo login vindos de qualquer IP não travam de vez: a partir do 5º, o login ganha uma "próxima
tentativa" (250 ms dobrando, teto 30 s); antes dela, `429 { codigo:'login_aguarde', espere_ms }` com `Retry-After`,
sem conferir a senha. Login fora do padrão (`[a-z0-9._-]`, 3–40) é 401 sem contar.
Emergência: 5 senhas erradas na hora **do mesmo IP**, ou 20 da mesma rede /24, travam a emergência só para essa
origem (`429 { codigo:'emergencia_travada' }`, nem com a senha certa); nunca para o mundo. Aviso no WhatsApp do
dono no 5º erro da hora (qualquer origem) e a cada 20. Com `LOGIN_EMERGENCIA=false` a resposta é a mesma da senha
errada (`401 { erro:'Senha inválida' }`).

Pessoa:
```json
{ "login": "maria", "senha": "..." }
→ 200 { "token": "<jwt>", "expiraEm": "12h", "trocar_senha": false,
        "usuario": { "id": "maria", "login": "maria", "nome": "Maria", "papeis": ["tecnico_campo"],
                     "extras": [], "negadas": [], "pops": ["*"], "limites": {}, "ativo": true,
                     "versao_token": 1, "trocar_senha": false, "telefone": null, "criado_por": "dono",
                     "criado_em": "...", "atualizado_em": null, "ultimo_login": "...",
                     "acesso_total": false, "permissoes_efetivas": ["baixar", "..."],
                     "limites_efetivos": { "baixar.retroativo_dias": 0, "desconto.max_pct": 0,
                                           "prorrogar.max_dias": 0, "prorrogar.max_vezes": 0 } } }
→ 401 { "erro": "Usuário ou senha inválidos" }   (mesma frase para inexistente/inativo/senha errada)
```
Emergência (o painel de hoje manda só isto):
```json
{ "senha": "<ADMIN_SENHA>" }
→ 200 { "token": "<jwt>", "expiraEm": "7d", "emergencia": true }
→ 401 { "erro": "Senha inválida" }
```
Cada uso da emergência grava `auditoria` com `emergencia:true` e avisa o dono no WhatsApp (números do `ADMIN_PHONE`,
com `comTimeout`) e no canal de alerta.

### `GET /api/auth/verificar` → `{ "ok": true }`

### `GET /api/auth/eu`
```json
{ "id": "maria", "nome": "Maria", "papeis": ["tecnico_campo"], "acesso_total": false, "dono": false,
  "permissoes": ["baixar", "cliente.cadastrar", "clientes.ver", "painel.ver", "rede.derrubar_sessao", "rede.reset_onu", "rede.ver"],
  "limites": { "baixar.retroativo_dias": 0, "desconto.max_pct": 0, "prorrogar.max_dias": 0, "prorrogar.max_vezes": 0 },
  "pops": ["*"], "trocar_senha": false, "emergencia": false, "legado": false,
  "flags": { "permissoes_ativas": true, "sse_publico": true, "aceitar_token_legado": true } }
```
Acesso total: `"permissoes": ["*"]`, `"limites": null`. Token legado: `id:"legado"`, `legado:true`, `dono:true`.

### `POST /api/auth/trocar-senha` (pessoa)
`{ "senha_atual": "...", "senha_nova": "..." }` → `{ "ok": true, "token": "<novo>", "expiraEm": "12h" }`.
Soma `versao_token`: os outros aparelhos da pessoa caem. Senha nova: 10 a 200 caracteres.

### `POST /api/auth/ticket-sse` → `{ "ticket": "<base64url>", "expiraEm": 60 }`
Uso único, 60 s, em memória. Abrir `GET /api/status-stream?t=<ticket>`. Ticket inválido/usado/vencido: 401.
Sem `?t=`: aceito enquanto `SSE_PUBLICO` não for `false`. Conexão aberta com ticket é fechada quando a pessoa é revogada.

### `POST /api/auth/sair-de-todos` (pessoa, qualquer papel — inclusive administrador) → `{ "ok": true }` (emergência/legado: 400 — trocar o `JWT_SECRET`)

### Usuários (`usuarios.gerenciar`)
| Rota | Corpo | Resposta |
|---|---|---|
| `GET /api/usuarios` | — | `{ "usuarios": [<usuario>] }` |
| `GET /api/usuarios/:id` | — | `{ "usuario": <usuario> }` |
| `POST /api/usuarios` | ver abaixo | `201 { "usuario": <usuario>, "senha_temporaria": "abcD3fg-H4jkLmn" \| null }` |
| `PUT /api/usuarios/:id` | mesmos campos, todos opcionais (menos `login`/`senha`) | `{ "usuario": <usuario> }` |
| `POST /api/usuarios/:id/resetar-senha` | — | `{ "usuario", "senha_temporaria" }` (mostrar uma vez; não é guardada). Quem gerencia usuários só é resetado por acesso total (`403 reset_restrito`); o reset obriga trocar a senha no próximo login e grava `senha_resetada_por`/`_em` e auditoria `usuarios.resetar_senha` ("senha resetada por X") |
| `POST /api/usuarios/:id/desativar` · `/reativar` · `/revogar-sessoes` | — | `{ "usuario": <usuario> }` |

`<usuario>` = o objeto do login acima (nunca `senha_hash`). Corpo de criação:
```json
{ "login": "pedro", "nome": "Pedro", "telefone": "8299...",
  "acesso_total": true }
```
ou limitado, com ajuste permissão por permissão:
```json
{ "login": "pedro", "nome": "Pedro", "papel": "tecnico_campo",
  "extras": ["atendimento.ver"], "negadas": ["baixar"], "pops": ["OURO"],
  "limites": { "baixar.retroativo_dias": 3 }, "senha": "opcional-10+" }
```
Sem `senha`, o servidor gera uma temporária e marca `trocar_senha:true` (até trocar, só as rotas de
"qualquer autenticado" respondem). `login`: 3–40, `[a-z0-9._-]`, é o id e não muda.
Erros: `400 { erro, codigo }` (`login_invalido`, `papel_invalido`, `permissao_invalida`, `limite_invalido`,
`senha_fraca`...), `403` (`so_dono`, `dono_intocavel`, `concessao_negada`, `reset_restrito`), `404 nao_encontrado`, `409 login_em_uso`.

### Permissões e pedidos
| Rota | Quem | Resposta |
|---|---|---|
| `GET /api/permissoes/catalogo` | autenticado | `{ "permissoes": [{ "id", "grupo", "descricao", "filtra_pop", "pedivel", "reservada", "limites" }], "papeis": [{ "id", "nome", "descricao", "acesso_total", "permissoes", "limites", "pops_padrao" }], "limites_padrao": {...} }` |
| `POST /api/permissoes/pedidos` | pessoa | `201 { "pedido": <pedido> }` + aviso no WhatsApp do dono. Pendente igual (mesma permissão + alvo): `200 { "pedido", "existente": true }`, sem novo aviso. Mais de 5 novos por hora: `429 muitos_pedidos` |
| `GET /api/permissoes/meus-pedidos` | autenticado | `{ "pedidos": [<pedido>] }` |
| `GET /api/permissoes/pedidos?status=pendente` | `permissao.aprovar` | `{ "pedidos": [<pedido>] }` |
| `POST /api/permissoes/pedidos/:id/aprovar` | `permissao.aprovar` | corpo `{ "validade": "uma_vez" \| "<ISO até 7 dias; sem alvo, até 24 h>" }` → `{ "pedido" }` |
| `POST /api/permissoes/pedidos/:id/negar` | `permissao.aprovar` | `{ "pedido" }` |
| `POST /api/permissoes/pedidos/:id/revogar` | `permissao.aprovar` | `aprovado`/`em_uso` → `revogado` (para de valer na hora; a ação já em curso termina) → `{ "pedido" }`; outro status: `409 nao_revogavel` |

Pedir: `{ "permissao": "baixar", "alvo": "cliente_id:77", "parametros": { "retroativo_dias": 5 }, "motivo": "pagou sexta" }`.
`<pedido>` = `{ id, usuario_id, nome, permissao, alvo, alcance, parametros, motivo, status, criado_em, expira_em, validade,
decidido_por, decidido_por_id, decidido_em, usado_em, usos, reservado_em }`; `status`: `pendente | aprovado | em_uso |
negado | usado | expirado | revogado` (pendente expira em 24 h). `alcance` = o alvo, ou `"sem alvo = qualquer"` (o aprovador
precisa ver isso). Permissão que só existe em rota com alvo (`estorno`, ONU…) exige `alvo` no pedido
(`400 alvo_obrigatorio`); em rota com alvo, só vale pedido com **o mesmo** alvo. Autorizar ONU: alvo
`serial:<SERIAL>|contrato:<id>`; operar ONU: `onu:<id>|serial:<SERIAL>`.
A próxima tentativa igual (mesmo usuário, permissão, alvo; parâmetro ≤ aprovado) passa. O pedido só sobe o teto
até os `parametros` aprovados — o limite é conferido sempre, inclusive quando o pedido é da permissão. `uma_vez`
fica `em_uso` durante a ação e só vira `usado` com resposta 2xx; erro (inclusive `503 auditoria_indisponivel`)
devolve para `aprovado`. A ação feita com pedido carrega `pedido_id` na auditoria.

### Auditoria (`auditoria.ver` = POPs do usuário; `auditoria.ver_tudo` = tudo)
| Rota | Resposta |
|---|---|
| `GET /api/auditoria?usuario_id=&pop=&acao=&limite=50&cursor=` (um filtro por vez) | `{ "itens": [<registro>], "proximo": "<quando>" \| null }` |
| `GET /api/auditoria/cliente/:id` | idem; `:id` pode ser o do cliente da lista do painel (`alvo.cliente_id`) **ou** o do contrato do SGP (`alvo.contrato_id`, o id da ficha): as duas consultas são juntadas por data, e o `proximo` segue valendo como cursor |
| `GET /api/auditoria/exportar?dia=AAAA-MM-DD` (só `ver_tudo`) | JSONL (`application/x-ndjson`) |

`<registro>` = `{ id, quando, fase: 'intencao'|'resultado'|'escrita'|'negado'|null, usuario_id, nome, papeis, ip,
metodo, rota, caminho, acao, alvo, pop, antes, depois, corpo, resposta, status_http, resultado, motivo,
pedido_id, correlacao, emergencia, legado }`. Corpo sem `senha`/`token`/segredos, cortado em ~2 KB.
Cópia diária fora do banco: `<DATA_PATH>/auditoria/AAAA-MM-DD.jsonl` (03:40 BRT, dia anterior), 1ª linha com o
`sha256` do arquivo anterior (corrente de hash).

`alvo` de escrita sobre cliente traz os dois ids quando se sabe: `{ cliente_id, contrato_id }` (`contrato_id` = o
`sgp_contrato` do cliente da lista, ou o `contratoId` do autorizar ONU; `null` sem ligação). Registro anterior a
esta versão não tem `contrato_id`.

**Sem `financeiro.ver`**, nenhum valor sai da ficha (`/api/gestao/cliente/:id`) nem da consulta
`/api/sgp/cliente/:id`: `financeiro`/`abertos` viram `{ oculto:true, situacao }`, campos de valor do contrato cru,
dos outros contratos e do cliente somem, e `R$ 60` dentro de texto (nome do plano) vira `R$ •••`.

## Flags (`.env`) e padrões

| Flag | Padrão | Efeito |
|---|---|---|
| `ACEITAR_TOKEN_LEGADO` | `true` | token `{role:'admin'}` do painel de hoje vale como dono. `false` = 401 (C3) |
| `PERMISSOES_ATIVAS` | `true` | `false` = só acesso total passa; pessoa limitada leva 403 (nunca vira dono) |
| `LOGIN_EMERGENCIA` | `true` | `false` desliga a entrada pela `ADMIN_SENHA` (não recomendado) |
| `SSE_PUBLICO` | `true` | `false` = `/api/status-stream` só com ticket (C3) |
| `AUDITORIA_ATIVA` | `true` | `false` = não grava auditoria |
| `POP_LISTA_PAINEL` | `JME` | POP a que pertencem as rotas da lista dos ~70 (`/api/clientes`, `/api/bases`, cobrança, carnê...) |

Com tudo no padrão, o painel que está no ar continua igual: o token que ele já tem é legado (= dono) e o
login `{senha}` vira emergência (7 d, como hoje) — a única diferença visível é o aviso no WhatsApp a cada login.

## Ligar (rollout)

1. **Deploy do back** com as flags no padrão. Conferir: painel atual segue entrando; `GET /api/auth/eu` com o
   token atual responde `legado:true`.
2. **Índices e regras:** `firebase deploy --only firestore:indexes,firestore:rules` (índices de `auditoria` e
   `pedidos_permissao`; regras negam tudo a cliente — o back usa Admin SDK).
3. **Criar o dono:** `docker exec -it <container> node scripts/criarDono.js --login <login> --nome "<Nome>"`
   (senha digitada sem eco, ou `DONO_SENHA=... ` no ambiente; nunca em argumento). Testar
   `POST /api/auth/login {login, senha}`.
4. **Front (jme-pwa)** com login Usuário+Senha, `AuthContext` lendo `/api/auth/eu`, 403 que não desloga,
   "Pedir permissão", telas de Usuários/Pedidos/Auditoria e ticket do SSE. Sobe **depois** do back.
5. **C3:** o dono cria as pessoas no painel; quando ninguém mais usa o painel antigo, `.env`:
   `ACEITAR_TOKEN_LEGADO=false` e `SSE_PUBLICO=false`; reiniciar. A emergência passa a durar 12 h.
6. **Volta:** religar as flags (`ACEITAR_TOKEN_LEGADO=true`, `SSE_PUBLICO=true`) ou `PERMISSOES_ATIVAS=false`.
   Dono trancado: entrada de emergência com a `ADMIN_SENHA` (reseta a senha do dono pela API).
