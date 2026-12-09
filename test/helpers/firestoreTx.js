// test/helpers/firestoreTx.js
// Firestore de mentira com SUBCOLECAO e TRANSACAO de verdade (escritas so
// valem no commit; leitura depois de escrita na transacao e erro, como no
// Firestore). Usado pela baixa comum e pela conciliacao Efi (#44).
// `db.falharProximoCommit = true` simula queda no meio: a transacao lanca e
// nada do que ela escreveu fica.
'use strict';

function criarFirestoreTx(dados = {}) {
    const docs = new Map();   // 'col/id/sub/id' -> objeto
    for (const [caminho, valor] of Object.entries(dados)) docs.set(caminho, structuredClone(valor));
    const consultas = [];
    let seq = 0;

    const aplicarValor = (atual, v) => {
        if (v && v.__marca === 'arrayUnion') {
            const base = Array.isArray(atual) ? [...atual] : [];
            for (const x of v.args) if (!base.includes(x)) base.push(x);
            return base;
        }
        return v;
    };
    const mesclar = (atual, novo) => {
        const out = { ...(atual || {}) };
        for (const [k, v] of Object.entries(novo)) out[k] = aplicarValor(out[k], v);
        return out;
    };

    function escrever(op) {
        const atual = docs.get(op.caminho);
        if (op.tipo === 'set') docs.set(op.caminho, op.merge ? mesclar(atual, op.dados) : mesclar(undefined, op.dados));
        else if (op.tipo === 'update') {
            if (!atual) throw new Error(`NOT_FOUND: ${op.caminho}`);
            docs.set(op.caminho, mesclar(atual, op.dados));
        } else if (op.tipo === 'create') {
            if (atual) throw new Error(`ALREADY_EXISTS: ${op.caminho}`);
            docs.set(op.caminho, mesclar(undefined, op.dados));
        } else if (op.tipo === 'delete') docs.delete(op.caminho);
    }

    const snapDoc = (caminho) => {
        const d = docs.get(caminho);
        return { exists: d !== undefined, id: caminho.split('/').pop(), ref: docRef(caminho), data: () => (d === undefined ? undefined : structuredClone(d)) };
    };

    function docRef(caminho) {
        return {
            id: caminho.split('/').pop(),
            path: caminho,
            collection: (sub) => colRef(`${caminho}/${sub}`),
            async get() { return snapDoc(caminho); },
            async set(d, o) { escrever({ tipo: 'set', caminho, dados: d, merge: Boolean(o?.merge) }); },
            async update(d) { escrever({ tipo: 'update', caminho, dados: d }); },
            async delete() { escrever({ tipo: 'delete', caminho }); },
        };
    }

    function consulta(col, est = { filtros: [], limite: null, depois: null }) {
        const outro = (m) => consulta(col, { ...est, ...m });
        return {
            _consulta: true,
            where: (c, op, v) => outro({ filtros: [...est.filtros, [c, op, v]] }),
            orderBy: () => outro({}),
            startAfter: (c) => outro({ depois: c }),
            limit: (n) => outro({ limite: n }),
            async get() {
                consultas.push({ colecao: col, limite: est.limite, filtros: est.filtros });
                const prefixo = `${col}/`;
                let ids = [...docs.keys()]
                    .filter((k) => k.startsWith(prefixo) && !k.slice(prefixo.length).includes('/'))
                    .map((k) => k.slice(prefixo.length)).sort();
                for (const [c, op, v] of est.filtros) {
                    ids = ids.filter((id) => {
                        const x = docs.get(prefixo + id)[c];
                        if (op === '==') return x === v;
                        if (op === 'in') return v.includes(x);
                        // Como no Firestore: '!=' nao devolve doc sem o campo.
                        if (op === '!=') return x !== undefined && x !== v;
                        throw new Error(`operador nao suportado: ${op}`);
                    });
                }
                if (est.depois) ids = ids.filter((i) => i > est.depois);
                if (est.limite) ids = ids.slice(0, est.limite);
                const lista = ids.map((id) => snapDoc(prefixo + id));
                return { empty: !lista.length, size: lista.length, docs: lista };
            },
        };
    }

    function colRef(col) {
        return {
            ...consulta(col),
            doc: (id) => docRef(`${col}/${id ?? `auto${++seq}`}`),
            async add(d) { const id = `auto${++seq}`; escrever({ tipo: 'set', caminho: `${col}/${id}`, dados: d }); return docRef(`${col}/${id}`); },
        };
    }

    const db = {
        consultas,
        transacoes: 0,
        falharProximoCommit: false,
        collection: (n) => colRef(n),
        doc: (caminho) => docRef(caminho),
        ler: (caminho) => (docs.has(caminho) ? structuredClone(docs.get(caminho)) : undefined),
        caminhos: (prefixo) => [...docs.keys()].filter((k) => k.startsWith(prefixo)),
        async runTransaction(fn) {
            db.transacoes++;
            const ops = [];
            const tx = {
                async get(alvo) {
                    if (ops.length) throw new Error('leitura depois de escrita na transacao');
                    return alvo._consulta ? alvo.get() : snapDoc(alvo.path);
                },
                set: (ref, d, o) => { ops.push({ tipo: 'set', caminho: ref.path, dados: d, merge: Boolean(o?.merge) }); return tx; },
                update: (ref, d) => { ops.push({ tipo: 'update', caminho: ref.path, dados: d }); return tx; },
                create: (ref, d) => { ops.push({ tipo: 'create', caminho: ref.path, dados: d }); return tx; },
                delete: (ref) => { ops.push({ tipo: 'delete', caminho: ref.path }); return tx; },
            };
            const r = await fn(tx);
            if (db.falharProximoCommit) { db.falharProximoCommit = false; throw new Error('queda simulada antes do commit'); }
            // Commit atomico: valida tudo numa copia antes de aplicar.
            const copia = new Map(docs);
            try { for (const op of ops) escrever(op); } catch (e) { docs.clear(); for (const [k, v] of copia) docs.set(k, v); throw e; }
            return r;
        },
    };
    return db;
}

module.exports = { criarFirestoreTx };
