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
        // Escrita minima: create, set (com merge raso ou mergeFields de 1o nivel), update, delete.
        async create(dados) {
            if (col(nome).has(id)) {
                const err = new Error(`ALREADY_EXISTS: ${nome}/${id}`);
                err.code = 6;
                throw err;
            }
            contarEscrita(nome);
            col(nome).set(id, { ...dados });
        },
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

    const LIMITE_BATCH = 500;
    const aplicarLote = async (ops) => {
        if (ops.length > LIMITE_BATCH) {
            const err = new Error(`INVALID_ARGUMENT: batch com ${ops.length} operacoes excede o limite de ${LIMITE_BATCH} do Firestore`);
            err.code = 3;
            throw err;
        }
        // Valida create/update antes de mutar (atomicidade do WriteBatch / Transaction).
        const estado = new Map();
        const existe = (nome, id) => {
            const chave = `${nome}\0${id}`;
            return estado.has(chave) ? estado.get(chave) : col(nome).has(id);
        };
        for (const op of ops) {
            const chave = `${op.ref._nome}\0${op.ref.id}`;
            if (op.tipo === 'create') {
                if (existe(op.ref._nome, op.ref.id)) {
                    const err = new Error(`ALREADY_EXISTS: ${op.ref._nome}/${op.ref.id}`);
                    err.code = 6;
                    throw err;
                }
                estado.set(chave, true);
            } else if (op.tipo === 'update') {
                if (!existe(op.ref._nome, op.ref.id)) {
                    const err = new Error(`NOT_FOUND: ${op.ref._nome}/${op.ref.id}`);
                    err.code = 5;
                    throw err;
                }
            } else if (op.tipo === 'set') {
                estado.set(chave, true);
            } else if (op.tipo === 'delete') {
                estado.set(chave, false);
            }
        }
        for (const op of ops) {
            if (op.tipo === 'create') await op.ref.create(op.d);
            else if (op.tipo === 'set') await op.ref.set(op.d, op.o);
            else if (op.tipo === 'update') await op.ref.update(op.d);
            else if (op.tipo === 'delete') await op.ref.delete();
        }
    };
    const lerTodos = (refs) => {
        leituras.idas++;
        leituras.docGets += refs.length;
        return refs.map((r) => lerDoc(r._nome, r.id));
    };

    return {
        consultas,
        leituras,
        escritas,
        collection: (nome) => colecao(nome),
        // Lote: as operacoes so valem no commit, limite real de 500 operacoes, cada uma conta como uma escrita.
        batch() {
            const ops = [];
            const b = {
                create: (ref, d) => { ops.push({ tipo: 'create', ref, d }); return b; },
                set: (ref, d, o) => { ops.push({ tipo: 'set', ref, d, o }); return b; },
                update: (ref, d) => { ops.push({ tipo: 'update', ref, d }); return b; },
                delete: (ref) => { ops.push({ tipo: 'delete', ref }); return b; },
                async commit() { await aplicarLote(ops); },
            };
            return b;
        },
        // Transacao: serializada na fila, todas as leituras antes das escritas, escritas aplicadas no commit.
        async runTransaction(fn) {
            const executar = async () => {
                const ops = [];
                const exigirAntesDeEscrever = () => {
                    if (ops.length) throw new Error('leitura depois de escrita na transacao (Firestore exige todas as leituras antes das escritas)');
                };
                const tx = {
                    async get(ref) {
                        exigirAntesDeEscrever();
                        return ref.get();
                    },
                    async getAll(...refs) {
                        exigirAntesDeEscrever();
                        return lerTodos(refs);
                    },
                    create: (ref, dados) => { ops.push({ tipo: 'create', ref, d: dados }); return tx; },
                    set: (ref, dados, opcoes) => { ops.push({ tipo: 'set', ref, d: dados, o: opcoes }); return tx; },
                    update: (ref, dados) => { ops.push({ tipo: 'update', ref, d: dados }); return tx; },
                    delete: (ref) => { ops.push({ tipo: 'delete', ref }); return tx; },
                };
                const r = await fn(tx);
                await aplicarLote(ops);
                return r;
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
            return lerTodos(refs);
        },
    };
}

module.exports = { criarFirestoreFalso };
