// scripts/sondarSgpEscrita.js
// Sonda de permissao do token nas rotas de escrita de rede da fase D, SEM EFEITO:
// so identificadores que nao existem (login 'zz-teste-inexistente-0001', servico
// 999999999). 403 = falta permissao no token (Administracao > Integracoes >
// Tokens no SGP); 404 = rota liberada, alvo inexistente.
//
// NUNCA trocar os identificadores por um login/servico real: as duas rotas
// derrubam cliente e trocam MAC de verdade.
//
// Na VPS: docker exec -i --env-file /opt/jme-back/.env -w /app jme-bot node scripts/sondarSgpEscrita.js
// Resultado de 06/12/2026: .specs/planos/acoes-do-tecnico.md, "D0 — medido em 06/12".
'use strict';

try { require('dotenv').config(); } catch (_) { /* no container o env ja vem do --env-file */ }

const LOGIN_INEXISTENTE = 'zz-teste-inexistente-0001';
const SERVICO_INEXISTENTE = 999999999;

// Formato da resposta sem valor nenhum (so chaves e tipos).
function forma(v, d = 0) {
    if (d > 3) return '…';
    if (Array.isArray(v)) return v.length ? [forma(v[0], d + 1), `(${v.length})`] : [];
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, forma(x, d + 1)]));
    return typeof v === 'string' ? (/token|senha|pass/i.test(v) ? '<redigido>' : v.slice(0, 80)) : v;
}

async function sonda(base, app, token, nome, caminho, corpo) {
    const t0 = Date.now();
    const r = await fetch(`${base}${caminho}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app, token, ...corpo }),
    });
    const texto = await r.text();
    let json = null;
    try { json = JSON.parse(texto); } catch (_) { /* nao e JSON */ }
    console.log(JSON.stringify({ nome, caminho, http: r.status, ms: Date.now() - t0, resposta: json ? forma(json) : '(nao JSON)' }));
}

(async () => {
    const base = String(process.env.SGP_URL || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('SGP_URL ausente (ex.: https://seu-provedor.sgp.tsmx.com.br)');
    if (!/^https:\/\/[a-z0-9.-]*sgp\.tsmx\.com\.br$/i.test(base)) throw new Error('SGP_URL fora do SGP');
    const { SGP_APP: app, SGP_TOKEN: token } = process.env;
    if (!app || !token) throw new Error('SGP_APP/SGP_TOKEN ausentes');
    await sonda(base, app, token, 'disconnect (login inexistente)', '/ws/radius/disconnect/', { login: LOGIN_INEXISTENTE });
    await sonda(base, app, token, 'service/update (id inexistente, sem action)', `/api/suporte/service/update/${SERVICO_INEXISTENTE}/`, {});
})().catch((e) => { console.error('sonda falhou:', e.message); process.exitCode = 1; });
