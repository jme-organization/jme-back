// routes/relatorios.js
const { getCicloAtual, calcularStatusCliente, foraDoCiclo, estaCancelado } = require('../services/statusService');

const { falhou } = require('../helpers/erroHttp');
const cacheLeituras = require('../services/cacheLeituras');
module.exports = function setupRelatoriosRoutes(app, ctx) {
    const { db: firebaseDb, banco } = ctx;

    // ─────────────────────────────────────────────────────
    // RELATÓRIOS
    // ─────────────────────────────────────────────────────
    app.get('/api/relatorio', async (req, res) => {
        try { res.json(await banco.dbRelatorio()); } catch(e) { falhou(res, e, 'relatorios'); }
    });

    app.get('/api/relatorio/inadimplentes', async (req, res) => {
        const dias = parseInt(req.query.dias)||5;
        try {
            const agoraBR = new Date(Date.now()-3*60*60*1000);
            const diaHoje = agoraBR.getUTCDate();

            const [snap, basesSnap] = await Promise.all([
                firebaseDb.collection('clientes').where('status', '==', 'pendente').get(),
                firebaseDb.collection('bases').get(),
            ]);

            const baseMap = {};
            basesSnap.docs.forEach(d => { baseMap[d.id] = d.data().nome; });

            const lista = [];
            snap.docs.forEach(doc => {
                const c = doc.data();
                if (foraDoCiclo(c)) return;

                const diaVenc = parseInt(c.dia_vencimento) || 10;
                let atraso = diaHoje >= diaVenc
                    ? diaHoje - diaVenc
                    : 30 - diaVenc + diaHoje;

                if (atraso < dias) return;

                lista.push({
                    id: doc.id,
                    nome: c.nome,
                    telefone: Array.isArray(c.telefones) ? c.telefones[0] : c.telefone,
                    plano: c.plano,
                    dia_vencimento: diaVenc,
                    base_nome: baseMap[String(c.base_id)] || null,
                    dias_pendente: atraso,
                });
            });

            lista.sort((a,b) => b.dias_pendente - a.dias_pendente);
            res.json(lista);
        } catch { res.json([]); }
    });

    app.get('/api/graficos/atendimentos', async (req, res) => {
        try {
            const seteDiasAtras = new Date(); seteDiasAtras.setDate(seteDiasAtras.getDate()-7);
            const snap = await firebaseDb.collection('log_atendimentos').where('iniciado_em','>=',seteDiasAtras.toISOString()).get();
            const m = new Map(); snap.docs.forEach(d=>{const x=d.data().iniciado_em?.split('T')[0]; if(x) m.set(x,(m.get(x)||0)+1);});
            res.json(Array.from(m.entries()).sort((a,b)=>a[0].localeCompare(b[0])).map(([dia,total])=>({dia,total})));
        } catch (e) { falhou(res, e, 'relatorios'); }
    });

    // Le so o campo de data (select) e guarda 60s: o dashboard pede isto a cada
    // abertura e o grafico de 7 dias nao muda a cada segundo.
    app.get('/api/graficos/cobrancas', async (req, res) => {
        try {
            res.json(await cacheLeituras.lembrar('graficos:cobrancas', 60000, async () => {
                const seteDiasAtras = new Date(); seteDiasAtras.setDate(seteDiasAtras.getDate()-7);
                const snap = await firebaseDb.collection('log_cobrancas').where('enviado_em','>=',seteDiasAtras.toISOString()).select('enviado_em').get();
                const m = new Map(); snap.docs.forEach(d=>{const x=d.data().enviado_em?.split('T')[0]; if(x) m.set(x,(m.get(x)||0)+1);});
                return Array.from(m.entries()).sort((a,b)=>a[0].localeCompare(b[0])).map(([dia,total])=>({dia,total}));
            }));
        } catch (e) { falhou(res, e, 'relatorios'); }
    });

    // Exportacao da base inteira. Este e o unico lugar do projeto onde ler
    // TODOS os clientes e o proposito, e nao um descuido — mas ler tudo num
    // `get()` so nao tem teto nenhum: cresce com a base, sem limite de memoria e
    // sem limite de custo, e a rota nao tem nem paginacao pra quem chamar em
    // laco. Passa a ler em paginas por `__name__` (a chave do documento, sempre
    // indexada, sem indice composto) e com um teto duro. O painel usa isto pra
    // gerar a planilha em VisualizadorBase.jsx.
    const PAGINA_EXPORT = 300;
    const TETO_EXPORT = 5000;

    app.get('/api/exportar/clientes', async (req, res) => {
        try {
            const docs = [];
            let ultimo = null;
            while (docs.length < TETO_EXPORT) {
                let q = firebaseDb.collection('clientes').orderBy('__name__').limit(PAGINA_EXPORT);
                if (ultimo) q = q.startAfter(ultimo);
                const pagina = await q.get();
                if (pagina.empty) break;
                docs.push(...pagina.docs);
                ultimo = pagina.docs[pagina.docs.length - 1];
                if (pagina.size < PAGINA_EXPORT) break;
            }
            if (docs.length >= TETO_EXPORT) {
                console.warn(`⚠️ /api/exportar/clientes atingiu o teto de ${TETO_EXPORT} documentos — a base cresceu e a exportacao precisa de paginacao de verdade.`);
            }
            const snap = { docs };
            const clientes = await Promise.all(snap.docs.map(async doc => {
                const c={id:doc.id,...doc.data()};
                let base_nome=null;
                if (c.base_id) { const b=await firebaseDb.collection('bases').doc(String(c.base_id)).get(); if(b.exists) base_nome=b.data().nome; }
                const ciclo = getCicloAtual(parseInt(c.dia_vencimento)||10);
                let hist = {};
                try {
                    const hDoc = await firebaseDb.collection('clientes').doc(c.id)
                        .collection('historico_pagamentos').doc(ciclo.docId).get().catch(()=>null);
                    if (hDoc?.exists) hist[ciclo.docId] = hDoc.data();
                } catch(_) {}
                return { status:calcularStatusCliente(c, hist), mes_referencia:ciclo.chave, nome:c.nome, cpf:c.cpf, telefone:Array.isArray(c.telefones) ? c.telefones[0] : c.telefone, endereco:c.endereco, numero_casa:c.numero, plano:c.plano, forma_pagamento:c.forma_pagamento, observacao:c.observacao, pppoe:c.senha, dia_vencimento:c.dia_vencimento, base:base_nome, criado_em:c.criado_em };
            }));
            clientes.sort((a,b)=>{ if(a.base!==b.base) return (a.base||'').localeCompare(b.base||''); return (a.nome||'').localeCompare(b.nome||''); });
            res.json(clientes);
        } catch(e) { falhou(res, e, 'relatorios'); }
    });

    // Resumo das 3 abas (dia 10/20/30). O "pago" vem do historico do CICLO, nao
    // do campo status do cliente — e isso fica: a semantica e a mesma de sempre.
    // O que mudou e o custo:
    //  - o historico de todos os clientes da aba vem num getAll() (uma ida ao
    //    Firestore por lote de 100) em vez de uma ida por cliente;
    //  - cada aba fica 60s em cache por (dia, ciclo), e o cache e apagado em toda
    //    baixa/reversao/mudanca de status (services/cacheLeituras.js).
    // Se o getAll falhar, cai no caminho antigo (um get por cliente, erro de um
    // doc = "nao pago"), pra nunca mostrar numero diferente do que mostrava.
    const LOTE_GETALL = 100;
    async function lerHistoricos(refs) {
        try {
            const docs = [];
            for (let i = 0; i < refs.length; i += LOTE_GETALL) {
                docs.push(...await firebaseDb.getAll(...refs.slice(i, i + LOTE_GETALL)));
            }
            return docs;
        } catch (_) {
            return Promise.all(refs.map(r => r.get().catch(() => null)));
        }
    }

    async function resumoDaAba(dia, agoraBR) {
        const cicloRef = getCicloAtual(parseInt(dia), agoraBR);
        return cacheLeituras.lembrar(`planilha:${dia}:${cicloRef.docId}`, 60000, async () => {
            const snap = await firebaseDb.collection('clientes').where('dia_vencimento','==',parseInt(dia)).get();

            const refs = snap.docs.map(doc => firebaseDb.collection('clientes').doc(doc.id)
                .collection('historico_pagamentos').doc(cicloRef.docId));
            const hDocs = refs.length ? await lerHistoricos(refs) : [];

            const pagosNoCiclo = new Set();
            snap.docs.forEach((doc, i) => {
                const hDoc = hDocs[i];
                const reg = hDoc?.exists ? hDoc.data() : null;
                if (reg && (reg.status === 'pago' || reg.status === 'isento')) pagosNoCiclo.add(doc.id);
            });

            // Fora do ciclo (bloqueado e, desde 08/12/2026, o cancelado que
            // agora fica na base) nao conta nos totais da aba: nao e cobrado.
            // Continua na lista, marcado pelo status. `cancelados` vem a parte.
            const noCiclo = snap.docs.filter(d => !foraDoCiclo(d.data()));
            const pagos = noCiclo.filter(d => pagosNoCiclo.has(d.id)).length;
            return {
                pagos,
                pendentes: noCiclo.length - pagos,
                total: noCiclo.length,
                fora_do_ciclo: snap.size - noCiclo.length,
                cancelados: snap.docs.filter(d => estaCancelado(d.data())).length,
                mes_referencia: cicloRef.chave,
                clientes: snap.docs.map(d => {
                    const x = d.data();
                    const pago = pagosNoCiclo.has(d.id) && !foraDoCiclo(x);
                    return {
                        nome: x.nome,
                        telefone: Array.isArray(x.telefones) ? x.telefones[0] : x.telefone,
                        status: pago ? 'pago' : x.status,
                        forma_pagamento: x.forma_pagamento,
                        baixa_sgp: x.baixa_sgp || 0,
                    };
                }).sort((a,b) => (a.nome||'').localeCompare(b.nome||'')),
            };
        });
    }

    app.get('/api/planilha/resumo', async (req, res) => {
        try {
            const result = {};
            const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000);
            for (const dia of ['10','20','30']) {
                result[dia] = await resumoDaAba(dia, agoraBR);
            }
            res.json(result);
        } catch(e) { falhou(res, e, 'relatorios'); }
    });
};