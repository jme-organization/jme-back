# Efi — cliente da API de Cobrancas (carne/boleto)

Codigo: `services/efi/cliente.js` (reexportado por `services/efi/index.js`). Sem SDK, `fetch` nativo.
Testes: `test/efiCliente.test.js` (fetch falso; nunca chama a Efi real).

## Variaveis de ambiente (so no `.env` da VPS)
| Variavel | Valor |
|---|---|
| `EFI_ENABLED` | `true` liga; qualquer outra coisa desliga (padrao). Desligado = nenhuma chamada de rede. |
| `EFI_AMBIENTE` | `homologacao` (padrao) ou `producao` |
| `EFI_CLIENT_ID` / `EFI_CLIENT_SECRET` | credenciais da aplicacao Efi com "API de Emissao de cobrancas" ativa. Sem certificado (o certificado e so da API PIX). |

## Homologacao x producao
- Producao: `https://cobrancas.api.efipay.com.br`
- Homologacao: `https://cobrancas-h.api.efipay.com.br`
- Cada ambiente tem suas proprias credenciais. O token (600 s) fica em memoria e e renovado ~60 s antes de vencer.

## Regras de erro (`ErroEfi.codigo`)
`efi_desligada`, `efi_sem_configuracao`, `validacao` (antes de qualquer rede), `auth_falhou`, `rede`,
`efi_indisponivel` (5xx fora de criacao), `recusado` (4xx), `ja_pago` (baixa de algo ja pago),
`incerto` (criacao sem resposta confiavel: timeout, rede ou 5xx).

A Efi nao tem chave de idempotencia: `criarCarne`/`criarCobranca` **nunca** repetem sozinhas. Em `incerto`,
conferir com `buscarPorCustomId` (ou no painel da Efi) antes de tentar de novo.

## Divergencia do pedido original
A doc manda baixar parcela de carne por `PUT /v1/carnet/:id/parcel/:parcel/settle`; `PUT /v1/charge/:id/settle`
e para boleto avulso. Por isso: `liquidarParcela(carnetId, parcela)` e `liquidarCobranca(chargeId)`.

## Conferido na homologacao (07/12/2026)
Carne de 3 parcelas, boleto avulso e consultas reais em `cobrancas-h`, credenciais proprias da JME.

1. **PIX (Bolix):** vem sozinho. Carne e boleto avulso devolvem `pix` (qrcode + imagem) sem campo nenhum no pedido.
2. **`customer`:** nome + cpf + telefone bastam; sem e-mail passa. Boleto avulso **nao** exige endereco.
3. **Multa/juros:** a Efi guarda `fine: 200`, `interest: 33`, `interest_type: daily` e `days_to_write_off: 90`
   em cada parcela, igual a doc (2 casas implicitas: 2% e 0,033% ao dia). O valor cobrado so aparece em atraso.
4. **Baixa de item ja baixado:** HTTP **500**, `code 3500038` `charge_is_not_waiting_nor_unpaid`. Tratado como
   `ja_pago`. Carne finalizado/cancelado responde `code 3500083` `carnet_is_finished` e segue como erro.
5. **`GET /v1/charges`:** `charge_type` aceita `carnet` e `billet` (`banking_billet` = 400). `custom_id` filtra por igualdade.
6. **Formato:** `data[]` com `id`, `carnet_id`, `total`, `status`, `custom_id`, `customer`, `payment`; o vencimento
   fica em `payment.<carnet|banking_billet>.expire_at`.
7. **`message`:** a Efi aceitou 81 caracteres no carne. O limite de 80 do cliente fica (mais restrito, inofensivo).
8. **`GET /v1/carnet/:id`:** vem embrulhado em `{ code, data }`; `configurations` fica em cada `charges[]`, nao na raiz.
9. **CNPJ alfanumerico:** a Efi aceitou `juridical_person.cnpj` com letra (`12ABC34501DE35`). O bloqueio
   `documento_alfanumerico_efi_nao_confirmado` continua porque o cliente so monta `customer` com CPF;
   liberar = implementar pessoa juridica no `montarCliente`.

Falta: ver a parcela paga cair sozinha no painel (conciliacao) — so da com o app apontado para a homologacao.
