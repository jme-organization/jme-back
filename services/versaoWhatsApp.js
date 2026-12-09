// services/versaoWhatsApp.js
//
// Vigia de versao do motor do WhatsApp. Antes de 04/09/2026 este arquivo cuidava
// do pin de build do WhatsApp Web (WA_WEB_VERSION) e da versao do wwebjs — as
// duas coisas sairam junto com a lib, porque o pin existia pro webVersionCache
// do Chrome embarcado e o Baileys nao tem navegador nenhum.
//
// Nao troca nada sozinho: trocar versao e decisao, nao rotina.

const NPM_BAILEYS = 'https://registry.npmjs.org/@whiskeysockets/baileys';
const TIMEOUT_MS = 20000;

async function buscarJson(url) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
        const r = await fetch(url, {
            signal: ctrl.signal,
            headers: { 'accept': 'application/json', 'user-agent': 'jme-bot-checagem-de-versao' },
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
    } finally {
        clearTimeout(t);
    }
}

// ── Baileys ───────────────────────────────────────────
// Producao entrou no 7.0.0-rc14 em 04/09/2026 por necessidade, nao por escolha:
// a 6.7.24 (dist-tag `legacy`) e anterior a migracao LID do WhatsApp e cifrava
// pra sessao errada, entregando mensagem que ninguem conseguia decifrar. Como
// nao havia 7.0.0 estavel, ficamos num release candidate — e nenhuma rotina
// avisava quando o estavel saisse. Esta funcao existe pra isso.
//
// Tambem confere se a versao instalada ainda esta publicada: pacote despublicado
// quebra o `docker build` do deploy, e isso so se descobre com o build na mao.
async function checarBaileys() {
    const resultado = {
        instalada: null,
        latest: null,
        legacy: null,
        instaladaEhPrerelease: null,
        latestEhEstavel: null,
        instaladaSumiuDoNpm: null,
        acao: false,
        erro: null,
    };

    try {
        resultado.instalada = require('@whiskeysockets/baileys/package.json').version;
    } catch (_) {}

    if (!resultado.instalada) {
        // Motor wwebjs sem o Baileys instalado — nada a vigiar.
        return resultado;
    }

    resultado.instaladaEhPrerelease = resultado.instalada.includes('-');

    try {
        const meta = await buscarJson(NPM_BAILEYS);
        resultado.latest = meta['dist-tags']?.latest || null;
        resultado.legacy = meta['dist-tags']?.legacy || null;
        resultado.latestEhEstavel = resultado.latest ? !resultado.latest.includes('-') : null;
        resultado.instaladaSumiuDoNpm = !!meta.versions && !meta.versions[resultado.instalada];
    } catch (e) {
        resultado.erro = `npm: ${e.message}`;
        return resultado;
    }

    // O que conta como "ha o que fazer":
    //  - a versao instalada saiu do npm (deploy vai quebrar no build);
    //  - estamos num release candidate e ja existe estavel publicado;
    //  - estamos num estavel e saiu estavel mais novo.
    resultado.acao = !!(
        resultado.instaladaSumiuDoNpm
        || (resultado.instaladaEhPrerelease && resultado.latestEhEstavel)
        || (!resultado.instaladaEhPrerelease && resultado.latestEhEstavel && resultado.latest !== resultado.instalada)
    );

    return resultado;
}

// Uma linha por situacao, pra caber numa notificacao de celular.
function resumirBaileys(r) {
    if (!r.instalada) return 'Baileys nao esta instalado — nada a vigiar.';
    if (r.erro) return `❔ Nao deu pra consultar o npm do Baileys (${r.erro}). Instalado: ${r.instalada}.`;
    if (r.instaladaSumiuDoNpm) {
        return `🔴 Baileys ${r.instalada} NAO esta mais publicado no npm. O deploy roda npm install no build, entao o proximo deploy quebra. latest hoje: ${r.latest}.`;
    }
    if (r.instaladaEhPrerelease && r.latestEhEstavel) {
        return `🟢 Saiu Baileys estavel (${r.latest}). Producao esta no release candidate ${r.instalada} — da pra sair do RC. Ler o changelog antes: a troca de 6.x pra 7.x exigiu apagar o authState e parear de novo.`;
    }
    if (!r.instaladaEhPrerelease && r.latestEhEstavel && r.latest !== r.instalada) {
        return `🟡 Baileys ${r.latest} publicado, instalado ${r.instalada}.`;
    }
    if (r.instaladaEhPrerelease) {
        return `✅ Baileys ${r.instalada} (release candidate). Ainda nao ha estavel: latest=${r.latest}, legacy=${r.legacy}.`;
    }
    return `✅ Baileys ${r.instalada}, na ultima publicada.`;
}

module.exports = { checarBaileys, resumirBaileys };
