// scripts/importarCadastro.js
// Importa o cadastro (cad_clientes, cad_contratos, cad_servicos, cad_motivos) a
// partir da copia `sgp_*` no Firestore. Fatia A1 do plano
// .specs/planos/cliente-e-contrato.md.
//
//   SIMULA POR PADRAO: le tudo e imprime o relatorio, sem gravar nada.
//   --gravar           grava. Idempotente (id = id do SGP; rodar de novo = zero
//                      escrita no que nao mudou). Nunca apaga. Nunca escreve na
//                      lista de cobranca (`clientes`), so aponta para ela.
//                      Fecha tambem os itens de "Aplicar no SGP" ja cumpridos.
//   --detalhe          imprime tambem as listas (divergencias, pulados, sem ligacao).
//
// Contrato de POP com registro nosso (CADASTRO_POPS_NOSSOS, padrao '1' = JME-PE)
// nunca e sobrescrito numa segunda rodada: a diferenca sai como divergencia.
//
// Na VPS: docker exec -i -w /app jme-bot node -r dotenv/config scripts/importarCadastro.js dotenv_config_path=/app/.env
'use strict';

try { require('dotenv').config(); } catch (_) { /* no container o env ja vem do --env-file */ }

const { importar } = require('../services/cadastro/importar');

(async () => {
    const gravar = process.argv.includes('--gravar');
    const detalhe = process.argv.includes('--detalhe');
    const { db } = require('../config/firebase');
    const rel = await importar(db, { gravar });
    // Com --gravar, fecha os itens de "Aplicar no SGP" que a copia ja mostra
    // feitos (o GET de divergencias nao escreve).
    if (gravar) rel.aplicar_no_sgp_fechados = await require('../services/cadastro/divergencias').fecharCumpridos(db);
    const resumo = {
        ...rel,
        divergencias: detalhe ? rel.divergencias : rel.divergencias.length,
        pulados: detalhe ? rel.pulados : rel.pulados.length,
        sumiram_da_copia: detalhe ? rel.sumiram_da_copia : rel.sumiram_da_copia.length,
    };
    console.log(JSON.stringify(resumo, null, 2));
    console.log(gravar ? '\nGRAVADO.' : '\nSIMULACAO: nada foi gravado. Rode com --gravar para gravar.');
    process.exit(0);
})().catch((e) => { console.error('importacao falhou:', e.message); process.exit(1); });
