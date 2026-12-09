// scripts/sondarSgpStatus.js
// Sonda D0 do plano `.specs/planos/cliente-e-contrato.md` (fatia A1), SEM EFEITO:
// so identificadores que nao existem (contrato/cliente 999999999, login
// 'zz-teste-inexistente-0001') e rotas de leitura. Confirma que o token alcanca
// a ponte de status (`ura/contrato/status/edit`), a lista de motivos e o formato
// da leitura de volta.
//
// NUNCA trocar os identificadores por um contrato/cliente real: `status/edit`
// suspende, reativa e cancela de verdade. PROIBIDO acrescentar aqui:
// crm/cliente/F|J, crm/cliente/{id}/contratos, precadastro de cadastro,
// mensalidade/avulsa, titulo/avulso, acordopagamento, liberacaopromessa,
// banco/titulo/* (criam boleto ou mexem em cadastro).
//
// Na VPS: docker exec -i --env-file /opt/jme-back/.env -w /app jme-bot node scripts/sondarSgpStatus.js
'use strict';

try { require('dotenv').config(); } catch (_) { /* no container o env ja vem do --env-file */ }

const INEXISTENTE = 999999999;
const LOGIN_INEXISTENTE = 'zz-teste-inexistente-0001';

// Formato da resposta: chaves, tipos e no maximo 3 itens por lista. Nada de token/senha.
function forma(v, d = 0) {
    if (d > 4) return '…';
    if (Array.isArray(v)) return v.length ? [...v.slice(0, 3).map((x) => forma(x, d + 1)), `(${v.length})`] : [];
    if (v && typeof v === 'object') {
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /token|senha|pass|secret/i.test(k) ? '<redigido>' : forma(x, d + 1)]));
    }
    return typeof v === 'string' ? (/token|senha|pass/i.test(v) ? '<redigido>' : v.slice(0, 80)) : v;
}

async function sonda(base, app, token, nome, metodo, caminho, corpo = {}) {
    const t0 = Date.now();
    let r;
    if (metodo === 'GET') {
        const q = new URLSearchParams({ app, token, ...corpo });
        r = await fetch(`${base}${caminho}?${q}`, { method: 'GET' });
    } else {
        r = await fetch(`${base}${caminho}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ app, token, ...corpo }),
        });
    }
    const texto = await r.text();
    let json = null;
    try { json = JSON.parse(texto); } catch (_) { /* nao e JSON */ }
    console.log(JSON.stringify({ nome, metodo, caminho, http: r.status, ms: Date.now() - t0, resposta: json ? forma(json) : `(nao JSON, ${texto.length} bytes)` }));
}

(async () => {
    const base = String(process.env.SGP_URL || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error('SGP_URL ausente (ex.: https://seu-provedor.sgp.tsmx.com.br)');
    if (!/^https:\/\/[a-z0-9.-]*sgp\.tsmx\.com\.br$/i.test(base)) throw new Error('SGP_URL fora do SGP');
    const { SGP_APP: app, SGP_TOKEN: token } = process.env;
    if (!app || !token) throw new Error('SGP_APP/SGP_TOKEN ausentes');
    await sonda(base, app, token, 'status/edit (contrato inexistente)', 'POST', '/api/ura/contrato/status/edit/', { contrato: INEXISTENTE, status: 4 });
    await sonda(base, app, token, 'status/motivos (leitura)', 'POST', '/api/ura/contrato/status/motivos/');
    await sonda(base, app, token, 'ura/clientes (contrato inexistente)', 'POST', '/api/ura/clientes/', { contrato: INEXISTENTE, omitir_titulos: 1, omitir_contatos: 1 });
    await sonda(base, app, token, 'consultaplano (leitura)', 'GET', '/api/ura/consultaplano/');
    await sonda(base, app, token, 'precadastro/vencimento/list (leitura)', 'POST', '/api/precadastro/vencimento/list');
    await sonda(base, app, token, 'radcheck/list (login inexistente)', 'POST', '/ws/radius/radcheck/list/', { username: LOGIN_INEXISTENTE });
    await sonda(base, app, token, 'crm/cliente (id inexistente)', 'GET', `/api/crm/cliente/${INEXISTENTE}/`);
})().catch((e) => { console.error('sonda falhou:', e.message); process.exitCode = 1; });
