@AGENTS.md

# Exemplos das regras

```js
// Firestore: PROIBIDO
db.collection('clientes').get()
// SEMPRE com filtro e limite
db.collection('clientes').where('base_id', '==', id).limit(100).get()

// WhatsApp: SEMPRE comTimeout
const { comTimeout } = require('./services/whatsappService')
await comTimeout(client.sendMessage(numero, msg), 30000, 'sendMessage')
await comTimeout(client.getNumberId(numero), 15000, 'getNumberId')

// Tipos de cobrança: importar de services/tipoCobranca.js, nunca duplicar a lista

// Status + histórico sempre juntos
await db.collection('clientes').doc(id).update({ status: 'pago' })
await db.collection('clientes').doc(id)
  .collection('historico_pagamentos').doc(cicloRef.docId)
  .set({ status: 'pago', ... }, { merge: true })

// Datas em BRT (UTC-3)
const agoraBR = new Date(Date.now() - 3 * 60 * 60 * 1000)
const hojeStr = agoraBR.toISOString().split('T')[0]
```
