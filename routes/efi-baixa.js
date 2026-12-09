// routes/efi-baixa.js — parcela do carne Efi que corresponde a um ciclo (issue #47).
// Serve ao painel: antes de dar baixa manual, mostra "parcela 10/12, R$ 60,00" para
// o dono CONFIRMAR. O servidor nunca escolhe a parcela sozinho na baixa: quem manda
// `efi_parcela` no corpo da baixa e o painel, depois da confirmacao.
const { falhou } = require('../helpers/erroHttp');
const { cicloDaParcela } = require('../services/efi/conciliacao');
const { parcelaAberta, RE_CICLO } = require('../services/baixaManual');

module.exports = function setupEfiBaixaRoutes(app, ctx) {
    app.get('/api/efi/cliente/:id/parcela-do-ciclo', async (req, res) => {
        try {
            const ciclo = String(req.query.ciclo || '');
            if (!RE_CICLO.test(ciclo)) return res.status(400).json({ erro: 'ciclo invalido, esperado MM-AAAA' });

            const snap = await ctx.db.collection('efi_carnes')
                .where('cliente_id', '==', String(req.params.id)).limit(20).get();
            const parcelas = [];
            for (const d of snap.docs) {
                const carne = d.data();
                const lista = Array.isArray(carne.parcelas) ? carne.parcelas : [];
                for (const p of lista) {
                    if (!parcelaAberta(p) || cicloDaParcela(p).ciclo !== ciclo) continue;
                    parcelas.push({
                        carne_id: d.id,
                        carne_status: carne.status || 'ativo',
                        parcela: p.parcela,
                        total_parcelas: lista.length,
                        charge_id: p.charge_id ?? p.chargeId ?? null,
                        valor_centavos: p.valor_centavos ?? p.valorCentavos ?? null,
                        vencimento: p.vencimento ?? null,
                        status: p.status ?? null,
                    });
                }
            }
            res.json({ ciclo, parcelas });
        } catch (e) { falhou(res, e, 'efi-parcela-do-ciclo'); }
    });
};
