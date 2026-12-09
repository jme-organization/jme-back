// routes/logs.js

const { falhou } = require('../helpers/erroHttp');

// Teto de linhas por pagina em todas as rotas /api/logs/*: `?limit=100000` lia
// a colecao inteira de uma vez. Valor invalido cai no padrao da rota.
const TETO_LOGS = 200;
const limiteLogs = (valor, padrao) => Math.min(Math.max(parseInt(valor) || padrao, 1), TETO_LOGS);
const contar = async (q) => (await q.count().get()).data().count;
module.exports = function setupLogsRoutes(app, ctx) {
    const { db: firebaseDb } = ctx;

    // ─────────────────────────────────────────────────────
    // LOGS
    // ─────────────────────────────────────────────────────
    app.get('/api/logs/cobrancas', async (req, res) => {
        try { res.json((await firebaseDb.collection('log_cobrancas').orderBy('enviado_em','desc').limit(limiteLogs(req.query.limit, 50)).get()).docs.map(d=>({id:d.id,...d.data()}))); }
        catch (e) { falhou(res, e, 'logs'); }
    });
    app.get('/api/logs/comprovantes', async (req, res) => {
        try { res.json((await firebaseDb.collection('log_comprovantes').orderBy('recebido_em','desc').limit(limiteLogs(req.query.limit, 50)).get()).docs.map(d=>({id:d.id,...d.data()}))); }
        catch (e) { falhou(res, e, 'logs'); }
    });
    app.get('/api/atendimentos', async (req, res) => {
        try { res.json((await firebaseDb.collection('log_atendimentos').orderBy('iniciado_em','desc').limit(parseInt(req.query.limit)||50).get()).docs.map(d=>({id:d.id,...d.data()}))); }
        catch (e) { falhou(res, e, 'logs'); }
    });
    // Paginacao por cursor. O painel mandava `offset` e o backend ignorava: a
    // pagina 2 repetia a pagina 1. Agora a pagina seguinte comeca depois do doc
    // `?cursor=<id>` (o `proximoCursor` da resposta anterior; null = acabou).
    // Campos antigos ficam como eram, pra painel velho nao mudar: `rows` e
    // `total` (= linhas desta pagina). O total da consulta inteira vem em
    // `totalGeral`, por count() (1 leitura a cada 1000 docs).
    app.get('/api/logs/bot', async (req, res) => {
        const { numero, cursor } = req.query;
        const limite = limiteLogs(req.query.limit, TETO_LOGS);
        try {
            let base = firebaseDb.collection('log_bot');
            if (numero) base = base.where('numero','==',numero);
            let q = base.orderBy('criado_em','desc');
            if (cursor) {
                const doc = await firebaseDb.collection('log_bot').doc(String(cursor)).get();
                if (!doc.exists) return res.status(400).json({ erro: 'cursor invalido' });
                q = q.startAfter(doc);
            }
            const [snap, totalGeral] = await Promise.all([
                q.limit(limite + 1).get(),
                contar(base).catch(() => null),
            ]);
            // limite+1: so ha proxima pagina se sobrou um doc alem do limite.
            const temMais = snap.size > limite;
            const docsPagina = temMais ? snap.docs.slice(0, limite) : snap.docs;
            const rows = docsPagina.map(d=>({id:d.id,...d.data()}));
            const proximoCursor = temMais ? docsPagina[docsPagina.length - 1].id : null;
            res.json({ rows, total: rows.length, totalGeral, proximoCursor });
        } catch (e) { falhou(res, e, 'logs'); }
    });
    app.get('/api/logs/correcoes', async (req, res) => {
        try { res.json((await firebaseDb.collection('log_correcoes').orderBy('criado_em','desc').limit(200).get()).docs.map(d=>({id:d.id,...d.data()}))); }
        catch (e) { falhou(res, e, 'logs'); }
    });
    app.post('/api/logs/correcoes', async (req, res) => {
        const { log_id, mensagem, classificou_como, correto_seria, tipo } = req.body;
        if (!mensagem || !correto_seria) return res.status(400).json({ erro: 'mensagem e correto_seria obrigatórios' });
        try {
            await firebaseDb.collection('log_correcoes').add({ log_id: log_id||null, mensagem, classificou_como: classificou_como||null, correto_seria, tipo: tipo==='confirmacao'?'confirmacao':'correcao', criado_em: new Date().toISOString() });
            res.json({ ok: true });
        } catch (e) { falhou(res, e, 'logs'); }
    });
    app.get('/api/logs/stats', async (req, res) => {
        const hoje = new Date().toISOString().split('T')[0];
        try {
            const seteDiasAtras = new Date(); seteDiasAtras.setDate(seteDiasAtras.getDate()-7);
            // So contagem onde so o numero importa (count); a lista de 7 dias le
            // so o campo usado.
            const [totalHoje, entradasHoje, intSnap, ultSnap, totalCorrecoes] = await Promise.all([
                contar(firebaseDb.collection('log_bot').where('criado_em','>=',hoje)),
                contar(firebaseDb.collection('log_bot').where('criado_em','>=',hoje).where('direcao','==','entrada')),
                firebaseDb.collection('log_bot').where('criado_em','>=',seteDiasAtras.toISOString().split('T')[0]).select('intencao').get(),
                firebaseDb.collection('log_bot').orderBy('criado_em','desc').limit(10).get(),
                contar(firebaseDb.collection('log_correcoes')),
            ]);
            const intMap = new Map();
            intSnap.docs.forEach(d => { const i = d.data().intencao||'OUTRO'; intMap.set(i,(intMap.get(i)||0)+1); });
            const numMap = new Map();
            ultSnap.docs.forEach(d => { const x=d.data(); if(!numMap.has(x.numero)) numMap.set(x.numero,x.criado_em); });
            res.json({ total_hoje: totalHoje, entradas_hoje: entradasHoje, intencoes: Array.from(intMap.entries()).map(([intencao,c])=>({intencao,c})).sort((a,b)=>b.c-a.c), ultimos_numeros: Array.from(numMap.entries()).map(([numero,ultimo])=>({numero,ultimo})), total_correcoes: totalCorrecoes });
        } catch (e) { falhou(res, e, 'logs'); }
    });
    app.get('/api/logs/erros', async (req, res) => {
        try { res.json((await firebaseDb.collection('log_bot').where('tipo','==','erro').orderBy('criado_em','desc').limit(limiteLogs(req.query.limit, 50)).get()).docs.map(d=>({id:d.id,...d.data()}))); }
        catch (e) { falhou(res, e, 'logs'); }
    });
    app.get('/api/metricas/fila', (req, res) => res.json({ mensagem: 'Métricas de fila disponíveis apenas em tempo real' }));
};