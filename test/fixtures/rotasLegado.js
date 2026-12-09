// test/fixtures/rotasLegado.js
// Copia LITERAL dos handlers GET como estavam antes do PR de leituras
// (perf/paginacao-leituras). Existe so pra o teste leiturasPainel.test.js rodar
// o codigo antigo e o novo sobre o MESMO Firestore falso e provar que a resposta
// e a mesma e que o novo le menos. Nao editar: e o "antes" congelado.
'use strict';
const { getCicloAtual } = require('../../services/statusService');
const atendimentoService = require('../../services/atendimentoService');
const { falhou } = require('../../helpers/erroHttp');

module.exports = function montarLegado(app, ctx) {
    const { db: firebaseDb } = ctx;

    app.get('/api/dashboard/resumo-bases', async (req, res) => {
        try {
            const basesSnap = await firebaseDb.collection('bases').get();

            let totalPendentes = 0, totalPromessas = 0;
            const result = await Promise.all(basesSnap.docs.map(async baseDoc => {
                const cliSnap = await firebaseDb.collection('clientes')
                    .where('base_id', '==', parseInt(baseDoc.id)).get();

                let pagos = 0, pend = 0, prom = 0, bloq = 0;
                cliSnap.docs.forEach(doc => {
                    const c = doc.data();
                    // Bloqueado sai das contas do mes junto com o cancelado, mas
                    // volta contado a parte: o dono precisa ver quantos estao "na
                    // banheira" sem que eles inchem a inadimplencia.
                    if (c.status === 'bloqueado') { bloq++; return; }
                    if (c.status === 'cancelado') return;
                    // 'em_dia' e status legado, fora da lista do AGENTS.md, e existe
                    // em 4 clientes reais da base. Caia no else, virava "pendente" no
                    // painel: o dono via cobranca a fazer que nao existia. Quem decide
                    // quem e cobrado e deveSerCobrado(), pelo ciclo — isto aqui e so a
                    // contagem da tela.
                    if (c.status === 'pago' || c.status === 'isento' || c.status === 'em_dia') pagos++;
                    else if (c.status === 'promessa') prom++;
                    else pend++;
                });

                totalPendentes += pend;
                totalPromessas += prom;

                const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
                const refCiclo = getCicloAtual(10, agoraBR);
                return {
                    id: baseDoc.id,
                    nome: baseDoc.data().nome,
                    total: cliSnap.size,
                    pagos,
                    pendentes: pend,
                    promessas: prom,
                    bloqueados: bloq,
                    mes_referencia: refCiclo.chave,
                };
            }));

            res.json({ bases: result, totalPendentes, totalPromessas });
        } catch(e) { res.json({ bases:[], totalPendentes:0, totalPromessas:0 }); }
    });

    app.get('/api/dashboard/alertas', async (req, res) => {
        try {
            const hojeStr   = new Date().toISOString().split('T')[0];
            const amanhaStr = new Date(Date.now()+86400000).toISOString().split('T')[0];
            const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);

            const [phSnap, paSnap, chamSnap] = await Promise.all([
                firebaseDb.collection('promessas').where('status','==','pendente').where('data_promessa','==',hojeStr).get(),
                firebaseDb.collection('promessas').where('status','==','pendente').where('data_promessa','==',amanhaStr).get(),
                firebaseDb.collection('chamados').where('status','==','aberto').get(),
            ]);

            const inadSnap = await firebaseDb.collection('clientes')
                .where('status', '==', 'pendente').get();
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

            res.json({
                promessasHoje: phSnap.size,
                promessasAmanha: paSnap.size,
                promessasHojeDetalhe: phSnap.docs.map(d=>({nome:d.data().nome,numero:d.data().numero,data_promessa:d.data().data_promessa})),
                inadimplentes,
                chamadosAbertos: chamSnap.docs.filter(d=>d.data().aberto_em<umDiaAtras).length,
                conversasNaoLidas,
            });
        } catch { res.json({ promessasHoje:0, promessasAmanha:0, promessasHojeDetalhe:[], inadimplentes:0, chamadosAbertos:0, conversasNaoLidas:0 }); }
    });

    app.get('/api/dashboard/fluxo-clientes', async (req, res) => {
        const hoje = new Date(); const ma=hoje.getMonth()+1, aa=hoje.getFullYear(), ms=String(ma).padStart(2,'0');
        const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);

        const [entSnap,saiSnap,allCliSnap,canSnap,novSnap,csnSnap] = await Promise.all([
            firebaseDb.collection('novos_clientes').where('status','in',['confirmado','finalizado']).get(),
            firebaseDb.collection('cancelamentos').where('status','==','confirmado').get(),
            firebaseDb.collection('clientes').where('status','!=','cancelado').get(),
            firebaseDb.collection('clientes').where('status','==','cancelado').get(),
            firebaseDb.collection('novos_clientes').where('status','in',['confirmado','finalizado']).get(),
            firebaseDb.collection('cancelamentos').where('status','==','confirmado').get(),
        ]);

        const ent = entSnap.docs.filter(d=>{const x=d.data().finalizado_em; return x&&x.startsWith(`${aa}-${ms}`);}).length;
        const sai = saiSnap.docs.filter(d=>{const x=d.data().confirmado_em; return x&&x.startsWith(`${aa}-${ms}`);}).length;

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

        const ativosReais = allCliSnap.docs.filter(doc => {
            const c = doc.data();
            return c.status === 'pago' || c.status === 'isento';
        }).length;

        res.json({ mes:{entradas:ent,saidas:sai}, totalAtivos:ativosReais, totalCancelados:canSnap.size, historico });
    });

    app.get('/api/bases', async (req, res) => {
        try {
            const snap = await firebaseDb.collection('bases').orderBy('criado_em', 'asc').get();

            const result = await Promise.all(snap.docs.map(async baseDoc => {
                const base = { id: baseDoc.id, ...baseDoc.data() };

                // Busca dias e clientes em paralelo — sem N+1 de histórico
                const [diasSnap, clientesSnap] = await Promise.all([
                    firebaseDb.collection('bases').doc(baseDoc.id)
                        .collection('datas_base').orderBy('dia', 'asc').get(),
                    firebaseDb.collection('clientes')
                        .where('base_id', '==', parseInt(baseDoc.id)).get(),
                ]);

                const dias = diasSnap.docs.map(d => d.data().dia);

                // Conta status a partir do campo direto — evita 1 leitura de historico por cliente
                let pagos = 0, bloqueados = 0;
                clientesSnap.docs.forEach(doc => {
                    const c = doc.data();
                    if (c.status === 'bloqueado') { bloqueados++; return; }
                    if (c.status === 'cancelado') return;
                    if (c.status === 'pago' || c.status === 'isento') pagos++;
                });

                const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
                const mesRef = getCicloAtual(dias[0] || 10, agoraBR).chave;
                return { ...base, dias, total: clientesSnap.size, pagos, bloqueados, mes_referencia: mesRef };
            }));

            res.json(result);
        } catch (e) { falhou(res, e, 'clientes'); }
    });

    app.get('/api/graficos/cobrancas', async (req, res) => {
        try {
            const seteDiasAtras = new Date(); seteDiasAtras.setDate(seteDiasAtras.getDate()-7);
            const snap = await firebaseDb.collection('log_cobrancas').where('enviado_em','>=',seteDiasAtras.toISOString()).get();
            const m = new Map(); snap.docs.forEach(d=>{const x=d.data().enviado_em?.split('T')[0]; if(x) m.set(x,(m.get(x)||0)+1);});
            res.json(Array.from(m.entries()).sort((a,b)=>a[0].localeCompare(b[0])).map(([dia,total])=>({dia,total})));
        } catch (e) { falhou(res, e, 'relatorios'); }
    });

    app.get('/api/planilha/resumo', async (req, res) => {
        try {
            const result = {};
            const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
            for (const dia of ['10','20','30']) {
                const snap = await firebaseDb.collection('clientes').where('dia_vencimento','==',parseInt(dia)).get();
                const cicloRef = getCicloAtual(parseInt(dia), agoraBR);

                const pagosNoCiclo = new Set();
                await Promise.all(snap.docs.map(async doc => {
                    const hDoc = await firebaseDb.collection('clientes').doc(doc.id)
                        .collection('historico_pagamentos').doc(cicloRef.docId).get().catch(() => null);
                    const reg = hDoc?.exists ? hDoc.data() : null;
                    if (reg && (reg.status === 'pago' || reg.status === 'isento')) pagosNoCiclo.add(doc.id);
                }));

                const pagos = pagosNoCiclo.size;
                result[dia] = {
                    pagos,
                    pendentes: snap.size - pagos,
                    total: snap.size,
                    mes_referencia: cicloRef.chave,
                    clientes: snap.docs.map(d => {
                        const x = d.data();
                        const pago = pagosNoCiclo.has(d.id);
                        return {
                            nome: x.nome,
                            telefone: Array.isArray(x.telefones) ? x.telefones[0] : x.telefone,
                            status: pago ? 'pago' : x.status,
                            forma_pagamento: x.forma_pagamento,
                            baixa_sgp: x.baixa_sgp || 0,
                        };
                    }).sort((a,b) => (a.nome||'').localeCompare(b.nome||'')),
                };
            }
            res.json(result);
        } catch(e) { falhou(res, e, 'relatorios'); }
    });

    app.get('/api/logs/bot', async (req, res) => {
        const { numero, limit = 200 } = req.query;
        try {
            let q = firebaseDb.collection('log_bot');
            if (numero) q = q.where('numero','==',numero);
            const snap = await q.orderBy('criado_em','desc').limit(parseInt(limit)).get();
            res.json({ rows: snap.docs.map(d=>({id:d.id,...d.data()})), total: snap.size });
        } catch (e) { falhou(res, e, 'logs'); }
    });

    app.get('/api/cancelamentos', async (req, res) => {
        try {
            let q = firebaseDb.collection('cancelamentos');
            if (req.query.status) q = q.where('status','==',req.query.status);
            res.json((await q.orderBy('solicitado_em','desc').get()).docs.map(d=>({id:d.id,...d.data()})));
        } catch (e) { falhou(res, e, 'cancelamentos'); }
    });

    app.get('/api/instalacoes', async (req, res) => {
        try {
            let q = firebaseDb.collection('novos_clientes');
            if (req.query.status) q = q.where('status','==',req.query.status);
            res.json((await q.orderBy('cadastrado_em','desc').get()).docs.map(d=>({id:d.id,...d.data()})));
        } catch (e) { falhou(res, e, 'instalacoes'); }
    });

    app.get('/api/instalacoes-agendadas', async (req, res) => {
        try {
            const { status } = req.query;
            let query = firebaseDb.collection('instalacoes_agendadas');
            
            if (status && status !== 'todos') {
                query = query.where('status', '==', status);
            }
            
            // Sem orderBy — evita índice composto no Firestore, ordena em memória
            const snapshot = await query.get();
            
            const instalacoes = snapshot.docs
                .map(doc => ({ id: doc.id, ...doc.data() }))
                .sort((a, b) => {
                    if (a.data < b.data) return -1;
                    if (a.data > b.data) return 1;
                    return (b.criado_em || '').localeCompare(a.criado_em || '');
                });
            
            res.json(instalacoes);
        } catch (error) {
            console.error('Erro ao listar instalações:', error);
            falhou(res, error, 'instalacoes-agendadas');
        }
    });

    app.get('/api/carne', async (req, res) => {
        try {
            let q = firebaseDb.collection('carne_solicitacoes');
            if (req.query.status) q = q.where('status','==',req.query.status);
            const snap = await q.orderBy('solicitado_em','desc').get();
            const sols = await Promise.all(snap.docs.map(async d => {
                const s = { id:d.id,...d.data() };
                if (s.cliente_id) { const c=await firebaseDb.collection('clientes').doc(s.cliente_id).get(); if(c.exists){const cd=c.data();s.dia_vencimento=cd.dia_vencimento;s.plano=cd.plano;s.telefone_cadastro=Array.isArray(cd.telefones) ? cd.telefones[0] : cd.telefone;} }
                return s;
            }));
            res.json(sols);
        } catch (e) { falhou(res, e, 'cobranca'); }
    });
};
