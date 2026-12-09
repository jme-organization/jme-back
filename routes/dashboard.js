// routes/dashboard.js
const { getCicloAtual, foraDoCiclo } = require('../services/statusService');
const atendimentoService = require('../services/atendimentoService');
const cacheLeituras = require('../services/cacheLeituras');

// Agregacao count(): o Firestore cobra 1 leitura a cada 1000 documentos contados,
// contra 1 leitura POR documento num get().
const contar = async (q) => (await q.count().get()).data().count;

module.exports = function setupDashboardRoutes(app, ctx) {
    const { db: firebaseDb, banco } = ctx;

    // ─────────────────────────────────────────────────────
    // DASHBOARD
    // ─────────────────────────────────────────────────────
    // Contagem por status de cada base. Antes lia TODOS os clientes da base so
    // pra contar; agora sao agregacoes count() (1 leitura por ate 1000 docs) e o
    // resultado fica 60s em cache (invalidado em toda escrita: ver
    // services/cacheLeituras.js). A conta e a mesma de antes:
    //   bloqueado -> bloqueados; cancelado -> fora; pago|isento|em_dia -> pagos;
    //   promessa -> promessas; QUALQUER outro valor (ou sem status) -> pendentes.
    // Por isso pendentes = total - bloqueados - cancelados - pagos - promessas.
    // 'em_dia' e status legado, fora da lista do AGENTS.md, e existe em clientes
    // reais: conta como pago na tela (antes caia no else e virava pendente).
    // Bloqueado sai das contas do mes junto com o cancelado, mas volta contado a
    // parte: o dono precisa ver quantos estao "na banheira".
    app.get('/api/dashboard/resumo-bases', async (req, res) => {
        try {
            res.json(await cacheLeituras.lembrar('dashboard:resumo-bases', 60000, async () => {
                const basesSnap = await firebaseDb.collection('bases').get();

                let totalPendentes = 0, totalPromessas = 0;
                const result = await Promise.all(basesSnap.docs.map(async baseDoc => {
                    const daBase = firebaseDb.collection('clientes').where('base_id', '==', parseInt(baseDoc.id));
                    const comStatus = (st) => contar(daBase.where('status', '==', st));
                    const [total, bloq, canc, pago, isento, emDia, prom] = await Promise.all([
                        contar(daBase), comStatus('bloqueado'), comStatus('cancelado'),
                        comStatus('pago'), comStatus('isento'), comStatus('em_dia'), comStatus('promessa'),
                    ]);
                    const pagos = pago + isento + emDia;
                    const pend = total - bloq - canc - pagos - prom;

                    totalPendentes += pend;
                    totalPromessas += prom;

                    const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
                    const refCiclo = getCicloAtual(10, agoraBR);
                    return {
                        id: baseDoc.id,
                        nome: baseDoc.data().nome,
                        // Cancelado fica fora do total (o painel soma total
                        // como "ativos") e volta contado a parte, como o
                        // DonutClientes ja espera (b.cancelados).
                        total: total - canc,
                        pagos,
                        pendentes: pend,
                        promessas: prom,
                        bloqueados: bloq,
                        cancelados: canc,
                        mes_referencia: refCiclo.chave,
                    };
                }));

                return { bases: result, totalPendentes, totalPromessas };
            }));
        } catch { res.json({ bases:[], totalPendentes:0, totalPromessas:0 }); }
    });

    app.get('/api/dashboard/caixa-hoje', async (req, res) => {
        try {
            const hoje = new Date(Date.now()-3*60*60*1000).toISOString().split('T')[0];
            const snap = await firebaseDb.collection('pagamentos_hoje').where('data','==',hoje).get();
            const rows = snap.docs.map(d=>d.data()).sort((a,b)=>(b.pago_em||'').localeCompare(a.pago_em||''));
            res.json(rows);
        } catch { res.json([]); }
    });

    // O painel rebusca isto a cada evento SSE de clientes/chamados/cancelamentos/
    // conversas, entao o resultado fica 30s em cache (invalidado em toda escrita).
    // promessasAmanha so precisa do numero: count(). Os demais precisam de campo
    // do documento (detalhe da promessa, aberto_em, dia_vencimento) e leem so o
    // campo usado (select). As datas continuam como sempre foram (hojeStr em UTC).
    app.get('/api/dashboard/alertas', async (req, res) => {
        try {
            res.json(await cacheLeituras.lembrar('dashboard:alertas', 30000, async () => {
                const hojeStr   = new Date().toISOString().split('T')[0];
                const amanhaStr = new Date(Date.now()+86400000).toISOString().split('T')[0];
                const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);

                const [phSnap, promessasAmanha, chamSnap] = await Promise.all([
                    firebaseDb.collection('promessas').where('status','==','pendente').where('data_promessa','==',hojeStr).get(),
                    contar(firebaseDb.collection('promessas').where('status','==','pendente').where('data_promessa','==',amanhaStr)),
                    firebaseDb.collection('chamados').where('status','==','aberto').select('aberto_em').get(),
                ]);

                const inadSnap = await firebaseDb.collection('clientes')
                    .where('status', '==', 'pendente').select('dia_vencimento').get();
                const hoje = agoraBR.getUTCDate();
                let inadimplentes = 0;
                inadSnap.docs.forEach(doc => {
                    const c = doc.data();
                    const diaVenc = parseInt(c.dia_vencimento) || 10;
                    if (hoje > diaVenc + 3) inadimplentes++;
                });

                const umDiaAtras = Date.now()-86400000;

                // Conversa sem resposta e alerta como qualquer outro: cliente que
                // escreveu e ficou esperando some do radar se nao aparecer aqui.
                const conversasNaoLidas = await atendimentoService.contarNaoLidas(firebaseDb).catch(() => 0);

                return {
                    promessasHoje: phSnap.size,
                    promessasAmanha,
                    promessasHojeDetalhe: phSnap.docs.map(d=>({nome:d.data().nome,numero:d.data().numero,data_promessa:d.data().data_promessa})),
                    inadimplentes,
                    chamadosAbertos: chamSnap.docs.filter(d=>d.data().aberto_em<umDiaAtras).length,
                    conversasNaoLidas,
                };
            }));
        } catch { res.json({ promessasHoje:0, promessasAmanha:0, promessasHojeDetalhe:[], inadimplentes:0, chamadosAbertos:0, conversasNaoLidas:0 }); }
    });

    // Antes: 6 consultas, duas delas repetidas (novos_clientes e cancelamentos
    // iam duas vezes cada) e a base inteira de clientes lida so pra contar ativos
    // e cancelados. Agora: uma leitura de cada lista (so o campo de data) e
    // count() pros totais; 60s de cache, invalidado em toda escrita.
    // totalAtivos = status 'pago' ou 'isento' (igual antes: o filtro != cancelado
    // ja incluia os dois).
    app.get('/api/dashboard/fluxo-clientes', async (req, res) => {
        res.json(await cacheLeituras.lembrar('dashboard:fluxo-clientes', 60000, async () => {
            const hoje = new Date(); const ma=hoje.getMonth()+1, aa=hoje.getFullYear(), ms=String(ma).padStart(2,'0');

            const [novSnap, csnSnap, totalAtivos, totalCancelados] = await Promise.all([
                firebaseDb.collection('novos_clientes').where('status','in',['confirmado','finalizado']).select('finalizado_em').get(),
                firebaseDb.collection('cancelamentos').where('status','==','confirmado').select('confirmado_em').get(),
                contar(firebaseDb.collection('clientes').where('status','in',['pago','isento'])),
                contar(firebaseDb.collection('clientes').where('status','==','cancelado')),
            ]);

            const ent = novSnap.docs.filter(d=>{const x=d.data().finalizado_em; return x&&x.startsWith(`${aa}-${ms}`);}).length;
            const sai = csnSnap.docs.filter(d=>{const x=d.data().confirmado_em; return x&&x.startsWith(`${aa}-${ms}`);}).length;

            const historico = [];
            for(let i=5;i>=0;i--){
                const d=new Date(aa,ma-1-i,1);
                const m=String(d.getMonth()+1).padStart(2,'0');
                const a=d.getFullYear();
                const pf=`${a}-${m}`;
                historico.push({
                    label: d.toLocaleDateString('pt-BR',{month:'short',year:'2-digit'}),
                    entradas: novSnap.docs.filter(d=>d.data().finalizado_em?.startsWith(pf)).length,
                    saidas: csnSnap.docs.filter(d=>d.data().confirmado_em?.startsWith(pf)).length,
                });
            }

            return { mes:{entradas:ent,saidas:sai}, totalAtivos, totalCancelados, historico };
        }));
    });
};