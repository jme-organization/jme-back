# Padrões de Código — JME-BOT

Siga estes padrões em qualquer código novo ou modificado.

---

## Firestore — Regras de Query

```js
// ✅ CERTO — query com filtro e limite
const snap = await db.collection('clientes')
    .where('telefones', 'array-contains', numero)
    .limit(1)
    .get();

// ✅ CERTO — busca por campo indexado
const snap = await db.collection('clientes')
    .where('cpf', '==', cpfBusca)
    .limit(1)
    .get();

// ✅ CERTO — listagem com paginação
const snap = await db.collection('clientes')
    .where('base_id', '==', baseId)
    .limit(100)
    .get();

// ❌ ERRADO — scan total, nunca fazer
const snap = await db.collection('clientes').get();

// ❌ ERRADO — loop de queries individuais (N+1)
for (const cliente of clientes) {
    const hist = await db.collection('clientes').doc(cliente.id)
        .collection('historico_pagamentos').get();
}

// ✅ CERTO — busca só o ciclo necessário
const hDoc = await db.collection('clientes').doc(cliente.id)
    .collection('historico_pagamentos').doc(cicloRef.docId).get();
```

---

## Busca de Cliente por Telefone

Sempre normalizar o número e tentar variantes.

```js
// Variantes: com/sem 55, com/sem 9º dígito
const variantes = new Set([num, '55' + num]);
if (num.length === 11) variantes.add(num.slice(0,2) + num.slice(3));
if (num.length === 10) variantes.add(num.slice(0,2) + '9' + num.slice(2));

// Tenta telefones (array) primeiro, depois telefone (string) legado
for (const v of variantes) {
    const snap = await db.collection('clientes')
        .where('telefones', 'array-contains', v).limit(1).get();
    if (!snap.empty) return { id: snap.docs[0].id, ...snap.docs[0].data() };
}
```

---

## Busca de Cliente por Nome

Usar `nome_normalizado` (lowercase, sem acentos) para busca eficiente.

```js
// Normalizar termo de busca
const termoNormalizado = termo.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Busca com range query
const snap = await db.collection('clientes')
    .where('nome_normalizado', '>=', termoNormalizado)
    .where('nome_normalizado', '<=', termoNormalizado + '\uf8ff')
    .limit(50)
    .get();
```

**Nota**: `nome_normalizado` é gerado automaticamente em create/update de clientes.

---

## Atualização de Status do Cliente

Sempre atualizar `status` E `historico_pagamentos` juntos.

```js
// ✅ CERTO — atualiza os dois
await db.collection('clientes').doc(clienteId).update({
    status: 'pago',
    atualizado_em: new Date().toISOString()
});
await db.collection('clientes').doc(clienteId)
    .collection('historico_pagamentos').doc(cicloRef.docId)
    .set({ status: 'pago', ... }, { merge: true });

// ❌ ERRADO — atualiza só o histórico
await db.collection('clientes').doc(clienteId)
    .collection('historico_pagamentos').doc(docId)
    .set({ status: 'pago' }, { merge: true });
```

---

## Timeout em Chamadas WhatsApp

SEMPRE usar `comTimeout` em todas as chamadas WhatsApp.

```js
const { comTimeout } = require('./services/whatsappService');

// ✅ CERTO
await comTimeout(client.sendMessage(numero, mensagem), 30000, 'sendMessage');
await comTimeout(client.getNumberId(numero), 15000, 'getNumberId');
await comTimeout(client.isRegisteredUser(numero), 15000, 'isRegisteredUser');

// ❌ ERRADO — sem timeout, pode travar indefinidamente
await client.sendMessage(numero, mensagem);
```

---

## Assinatura de `dispararCobrancaReal`

6 parâmetros obrigatórios:

```js
dispararCobrancaReal(client, firebaseDb, data, tipo, clientesFiltrados, ADMINISTRADORES)
```

- `data`: dia de vencimento ("10", "20", "30")
- `tipo`: "lembrete", "atraso", "atraso_final", "limite", "reconquista", "reconquista_final"
- `clientesFiltrados`: null = modo busca (busca do banco), array = modo lista (já filtrado)
- `ADMINISTRADORES`: sempre como 6º parâmetro

---

## Tratamento de Erros

```js
// Operações críticas — deixar propagar
await db.collection('clientes').doc(id).update({ status: 'pago' });

// Operações de log/SSE — silenciar erro, não são críticas
await banco.dbLogComprovante(deQuem).catch(() => {});
await banco.dbSalvarAtendimentoHumano(deQuem).catch(() => {});
sseService.broadcast();
```

---

## Queries em Batch (Promise.all)

Quando precisar buscar dados de múltiplos documentos, usar `Promise.all` para
disparar todas as queries em paralelo em vez de loop sequencial.

```js
// ❌ ERRADO — N queries sequenciais
for (const doc of clientesDocs) {
    const historicoDoc = await firebaseDb.collection('clientes').doc(doc.id)
        .collection('historico_pagamentos').doc(cicloRef.docId).get();
}

// ✅ CERTO — 1 batch de N queries em paralelo
const historicoDocs = await Promise.all(
    clientesDocs.map(doc =>
        firebaseDb.collection('clientes').doc(doc.id)
            .collection('historico_pagamentos').doc(cicloRef.docId)
            .get().catch(() => null)
    )
);
// iterar pelo índice: historicoDocs[i]
```

**Regra**: se o loop tem `await` dentro, considerar `Promise.all`.

---

## Timers com Controle de Execução

Timers que executam operações longas (ex: verificação de cobrança com
muitos clientes) precisam de flag para evitar overlap se a execução
anterior ultrapassar o intervalo do timer.

```js
// ❌ ERRADO — pode sobrepor se rodarCobrancas() durar mais de 2h
setInterval(() => { rodarCobrancas().catch(console.error); }, 2 * 60 * 60 * 1000);

// ✅ CERTO — flag impede execução sobreposta
let cobrancaRodando = false;
setInterval(async () => {
    if (cobrancaRodando) {
        console.log('⏭️ Cobrança já em execução — pulando ciclo');
        return;
    }
    cobrancaRodando = true;
    try { await rodarCobrancas(); }
    catch (e) { console.error(e); }
    finally { cobrancaRodando = false; }
}, 2 * 60 * 60 * 1000);
```

**Quando usar**: se a operação pode durar mais que o intervalo do timer.

---

## Datas e Timezone

Sempre usar UTC-3 (BRT) para comparações de dia/hora:

```js
const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
const hojeStr = agoraBR.toISOString().split('T')[0]; // "YYYY-MM-DD"
```

---

## Timers com Agendamento Preciso

Para timers que precisam disparar em horário específico (ex: 08:00 BRT), usar `setTimeout` calculado em vez de `setInterval` com verificação a cada minuto.

```js
// ❌ ERRADO — verifica a cada minuto, impreciso
setInterval(() => {
    const agora = new Date(Date.now() - 3 * 60 * 60 * 1000);
    if (agora.getHours() === 8 && agora.getMinutes() === 0) {
        // executa
    }
}, 60 * 1000);

// ✅ CERTO — calcula delay exato para 08:00 BRT
function agendarParaHorario(hora, minuto) {
    const agora = new Date();
    const agoraBR = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
    const alvoBR = new Date(agoraBR);
    alvoBR.setHours(hora, minuto, 0, 0);

    if (alvoBR <= agoraBR) {
        alvoBR.setDate(alvoBR.getDate() + 1);
    }

    const delay = alvoBR.getTime() - agoraBR.getTime();
    setTimeout(() => {
        // executa
        agendarParaHorario(hora, minuto); // agenda próximo dia
    }, delay);
}
```

---

## Frontend — Uso de status_calculado

Sempre usar o campo `status_calculado` retornado pela API, sem recalcular localmente.

```js
// ✅ CERTO — usa status_calculado da API
const status = cliente.status_calculado; // 'pago' | 'pendente' | 'inadimplente' | 'cancelado' | 'promessa'

// ❌ ERRADO — recalcula localmente sem contexto
const status = calcularStatusHistorico(cliente, mesRef); // pode estar errado se _historico não estiver disponível
```

**Motivo**: Quando o filtro de mês passado é usado (`mes_ref=MM-YYYY`), o frontend não tem acesso ao `_historico` completo do cliente. A API já calcula o status corretamente baseado no histórico do mês selecionado.

**Fluxo do filtro de mês**:
1. Frontend envia `mes_ref=MM-YYYY` na query
2. Backend busca `historico_pagamentos/{MM-YYYY}` de cada cliente
3. Backend retorna `status_calculado`: `'pago'` se registro pago/isento, `'inadimplente'` se sem registro, `'pendente'` se registro pendente
4. Frontend usa `status_calculado` diretamente — não recalcula

---

## Acesso Dinâmico ao client em Rotas

Sempre usar `ctx.client` em vez de desestruturar `client` no momento do registro das rotas.

```js
// ❌ ERRADO — captura valor inicial (undefined ou antigo)
const { client } = ctx;
app.post('/api/whatsapp/desconectar', async (req, res) => {
    await client.logout(); // pode ser undefined
});

// ✅ CERTO — acessa client atualizado via getter
app.post('/api/whatsapp/desconectar', async (req, res) => {
    if (!ctx.client) return res.status(400).json({ ok: false, erro: 'WhatsApp não está conectado' });
    await ctx.client.logout();
});
```

**Motivo**: o `client` é reatribuído a cada reconexão em `index.js`. O getter em `ctxRotas` garante acesso ao valor atual.

---

## Envio de Mensagens em Sequência

Ao enviar múltiplas mensagens para o mesmo cliente (ex: cobrança + chaves PIX), usar `await` com delay entre elas para evitar bloqueio do WhatsApp.

```js
// ✅ CERTO — await com delay
await enviarMensagemSegura(client, numero, msgTexto);
await new Promise(r => setTimeout(r, 3000)); // delay de 3s
await comTimeout(client.sendMessage(numero, formasPagamento), 30000).catch(() => {});

// ❌ ERRADO — setTimeout assíncrono, não aguarda
await enviarMensagemSegura(client, numero, msgTexto);
setTimeout(async () => {
    await client.sendMessage(numero, formasPagamento);
}, 2000); // continua para o próximo cliente antes de enviar
```

**Delay entre clientes**: usar 5 segundos para evitar bloqueio do WhatsApp.

```js
// ✅ CERTO — delay de 5s entre clientes
if (enviado) await new Promise(r => setTimeout(r, 5000));
```

---

## Calendário de Cobranças

O calendário de cobranças tem 6 tipos e lógica específica para cada dia de vencimento.

**Data 10**: dias 9, 11, 13, 15, 17, 19
**Data 20**: dias 19, 21, 23, 25, 27, 29
**Data 30**: dia 29 (mês atual), depois dias 1, 3, 4, 5, 7 (mês seguinte)

**Edge cases de meses com menos dias**: usar `ultimoDiaMesHoje` e `Math.min` para evitar datas inválidas.

```js
// Exemplo: data 30, disparo no dia 7 do mês seguinte
const mesSeg = mesHoje === 12 ? 1 : mesHoje + 1;
const anoSeg = mesHoje === 12 ? anoHoje + 1 : anoHoje;
const ultimoDiaMesSeg = new Date(anoSeg, mesSeg, 0).getUTCDate();
const diaDisparo = Math.min(7, ultimoDiaMesSeg);
```

---

## getCicloCobranca

Função centralizada para calcular o ciclo de referência de cobrança.

```js
const cicloRef = getCicloCobranca(diaVencimento, tipo, hoje);
```

- `diaVencimento`: 10, 20 ou 30
- `tipo`: "lembrete", "atraso", "atraso_final", "limite", "reconquista", "reconquista_final" ou null
- `hoje`: Date (opcional, default new Date())

**Comportamento especial para dia 30**: quando `diaHoje <= 10`, retorna mês anterior como ciclo de referência, cobrindo todos os disparos pós-vencimento até o dia 7.

---

**Última atualização**: 2026-05-09