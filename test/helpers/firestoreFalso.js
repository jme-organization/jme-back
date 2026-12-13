// test/helpers/firestoreFalso.js
// Firestore de mentira, em memoria, so com o que a camada de gestao usa:
// doc().get(), doc().collection() (subcolecao: chave 'pai/id/sub' nos dados), getAll,
// where(==|in|<|<=|>|>=), orderBy('__name__' ou campo, asc|desc), select (no-op),
// startAfter (id em string OU snapshot de doc, respeitando o orderBy), limit, count(), batch().
// Registra cada consulta (`consultas`, com filtros e orderBy) pra o teste provar que nenhuma roda sem limit;
// com `{ exigirLimit: true }` a consulta sem limit LANCA. `escritas.total` conta
// documentos gravados/apagados (set, update, delete, add e cada operacao de batch).
// `leituras` conta o que o Firestore cobraria: `docs` (docs devolvidos em consultas),
// `docGets` (doc().get() e cada ref do getAll — doc inexistente tambem e cobrado),
// `agregacoes` (count(): 1 leitura a cada 1000 docs contados, minimo 1) e `idas`
// (round trips: cada get de consulta, doc().get(), getAll e count() conta 1).
// `vazias`: consulta que nao devolve nada custa 1 leitura mesmo assim.
// `leituras.total` e a soma cobravel: docs + docGets + agregacoes + vazias.
'use strict';

// Campo com ponto ('alvo.cliente_id') entra no objeto, como no Firestore.
const campoDe = (doc, campo) => String(campo).split('.').reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), doc);

function criarFirestoreFalso(dados = {}, { exigirLimit = false } = {}) {
    const colecoes = new Map(Object.entries(dados).map(([n, docs]) => [n, new Map(Object.entries(docs))]));
    const consultas = [];          // { colecao, limite, filtros }
    const leituras = {
        docs: 0, docGets: 0, agregacoes: 0, idas: 0, vazias: 0,
        get total() { return this.docs + this.docGets + this.agregacoes + this.vazias; },
    };
    const escritas = { total: 0, porColecao: {} };
    const col = (n) => { if (!colecoes.has(n)) colecoes.set(n, new Map()); return colecoes.get(n); };
    const contarEscrita = (nome) => {
        escritas.total++;
        escritas.porColecao[nome] = (escritas.porColecao[nome] || 0) + 1;
    };
    const docRef = (nome, id) => ({
        id,
        _nome: nome,
        async get() {
            leituras.docGets++;
            leituras.idas++;
            return lerDoc(nome, id);
        },
        collection: (sub) => colecao(`${nome}/${id}/${sub}`),
        // Escrita minima: set (com merge raso ou mergeFields de 1o nivel), update, delete.
        async set(dados, opcoes) {
            contarEscrita(nome);
            const atual = col(nome).get(id);
            if (opcoes && Array.isArray(opcoes.mergeFields)) {
                const novo = { ...(atual || {}) };
                for (const k of opcoes.mergeFields) novo[k] = dados[k];
                col(nome).set(id, novo);
                return;
            }
            col(nome).set(id, opcoes && opcoes.merge && atual ? { ...atual, ...dados } : { ...dados });
        },
        async update(dados) {
            const atual = col(nome).get(id);
            if (!atual) throw new Error(`NOT_FOUND: ${nome}/${id}`);
            contarEscrita(nome);
            col(nome).set(id, { ...atual, ...dados });
        },
        async delete() { contarEscrita(nome); col(nome).delete(id); },
    });
    let seqAuto = 0;
    let filaTx = Promise.resolve();
    const lerDoc = (nome, id) => {
        const d = col(nome).get(id);
        return { exists: d !== undefined, id, ref: docRef(nome, id), data: () => d };
    };

    function consulta(nome, estado = { filtros: [], limite: null, depois: null, ordem: null }) {
        const outro = (mudanca) => consulta(nome, { ...estado, ...mudanca });
        const filtrar = () => {
            let ids = [...col(nome).keys()].sort();
            for (const [campo, op, valor] of estado.filtros) {
                ids = ids.filter((id) => {
                    const v = campoDe(col(nome).get(id), campo);
                    if (op === '==') return v === valor;
                    if (op === 'in') return valor.includes(v);
                    if (op === '!=') return v !== undefined && v !== valor;
                    if (op === 'array-contains') return Array.isArray(v) && v.includes(valor);
                    if (op === 'array-contains-any') return Array.isArray(v) && v.some((x) => valor.includes(x));
                    if (v === undefined || v === null) return false;
                    if (op === '>=') return v >= valor;
                    if (op === '>') return v > valor;
                    if (op === '<') return v < valor;
                    if (op === '<=') return v <= valor;
                    throw new Error(`operador nao suportado no falso: ${op}`);
                });
            }
            if (estado.ordem) {
                const [campo, dir] = estado.ordem;
                const sinal = dir === 'desc' ? -1 : 1;
                ids = ids.filter((id) => col(nome).get(id)[campo] !== undefined);
                ids.sort((a, b) => {
                    const va = col(nome).get(a)[campo];
                    const vb = col(nome).get(b)[campo];
                    return (va < vb ? -1 : va > vb ? 1 : 0) * sinal || (a < b ? -1 : 1);
                });
            }
            return ids;
        };
        return {
            where: (campo, op, valor) => outro({ filtros: [...estado.filtros, [campo, op, valor]] }),
            orderBy: (campo, dir) => (typeof campo === 'string' && campo !== '__name__' ? outro({ ordem: [campo, dir || 'asc'] }) : outro({})),
            select: () => outro({}),
            startAfter: (c) => outro({ depois: c }),
            limit: (n) => outro({ limite: n }),
            count: () => ({ get: async () => {
                const n = filtrar().length;
                leituras.agregacoes += Math.max(1, Math.ceil(n / 1000));
                leituras.idas++;
                return { data: () => ({ count: n }) };
            } }),
            async get() {
                consultas.push({ colecao: nome, limite: estado.limite, filtros: estado.filtros, ordem: estado.ordem });
                if (exigirLimit && !estado.limite) throw new Error(`consulta sem limit em ${nome}`);
                let ids = filtrar();
                const dep = estado.depois;
                if (dep && typeof dep === 'object' && dep.id !== undefined) {
                    // Cursor por snapshot: comeca depois da POSICAO dele na ordem da consulta.
                    if (estado.ordem) {
                        const [campo, dir] = estado.ordem;
                        const sinal = dir === 'desc' ? -1 : 1;
                        const vd = (typeof dep.data === 'function' ? dep.data() : {})?.[campo];
                        ids = ids.filter((i) => {
                            const vi = col(nome).get(i)[campo];
                            const c = (vi < vd ? -1 : vi > vd ? 1 : 0) * sinal;
                            return c > 0 || (c === 0 && i > dep.id);
                        });
                    } else {
                        ids = ids.filter((i) => i > dep.id);
                    }
                } else if (dep && estado.ordem) {
                    // Cursor por valor: e o valor do campo do orderBy, como no Firestore.
                    const [campo, dir] = estado.ordem;
                    ids = ids.filter((i) => {
                        const vi = campoDe(col(nome).get(i), campo);
                        return dir === 'desc' ? vi < dep : vi > dep;
                    });
                } else if (dep) {
                    ids = ids.filter((i) => i > dep);
                }
                if (estado.limite) ids = ids.slice(0, estado.limite);
                leituras.docs += ids.length;
                if (ids.length === 0) leituras.vazias++;   // consulta vazia custa 1 leitura
                leituras.idas++;
                const docs = ids.map((id) => ({ id, ref: docRef(nome, id), data: () => col(nome).get(id) }));
                return { empty: docs.length === 0, size: docs.length, docs };
            },
        };
    }

    function colecao(nome) {
        return {
            doc: (id) => docRef(nome, id),
            async add(dados) {
                const id = `auto${++seqAuto}`;
                contarEscrita(nome);
                col(nome).set(id, { ...dados });
                return docRef(nome, id);
            },
            ...consulta(nome),
        };
    }

    return {
        consultas,
        leituras,
        escritas,
        collection: (nome) => colecao(nome),
        // Lote: as operacoes so valem no commit, cada uma conta como uma escrita.
        batch() {
            const ops = [];
            const b = {
                set: (ref, d, o) => { ops.push(() => ref.set(d, o)); return b; },
                update: (ref, d) => { ops.push(() => ref.update(d)); return b; },
                delete: (ref) => { ops.push(() => ref.delete()); return b; },
                async commit() { for (const op of ops) await op(); },
            };
            return b;
        },
        // Transacao simplificada: serializada na fila para simular atomicidade em testes concorrentes.
        async runTransaction(fn) {
            const executar = () => {
                const tx = {
                    get: (ref) => ref.get(),
                    set: (ref, dados, opcoes) => ref.set(dados, opcoes),
                    update: (ref, dados) => ref.update(dados),
                    delete: (ref) => ref.delete(),
                };
                return fn(tx);
            };
            const p = filaTx.then(executar, executar);
            filaTx = p.catch(() => {});
            return p;
        },
        // Leitura direta pra o teste conferir o que foi gravado.
        _doc: (nome, id) => col(nome).get(id),
        _docs: (nome) => [...col(nome).entries()],
        // Uma ida so, uma leitura por ref (existindo ou nao), como no Firestore.
        async getAll(...refs) {
            leituras.idas++;
            leituras.docGets += refs.length;
            return refs.map((r) => lerDoc(r._nome, r.id));
        },
    };
}

module.exports = { criarFirestoreFalso };
