# ADR 0001 — Registrar decisões de arquitetura

- **Status:** aceita
- **Data:** 05/12/2026

## Contexto

Decisões difíceis de desfazer (banco, hospedagem, autenticação, formato de dado) se perdem entre sessões, pessoas
e modelos de IA diferentes. Quem chega depois refaz a discussão ou desfaz a decisão sem saber o motivo.

## Decisão

Cada decisão dessas vira um arquivo `docs/adr/NNNN-titulo.md` com contexto, decisão, alternativas descartadas e
consequências. ADR não se edita depois de aceita: uma decisão nova substitui a antiga e aponta para ela.

## Alternativas descartadas

- Registrar só no README: mistura "como usar" com "por que é assim".

## Consequências

- Uma sessão nova (pessoa ou IA) lê `docs/adr/` e entende o porquê sem refazer a pesquisa.
