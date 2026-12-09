// scripts/seed-config-jme.js
// Popula a config da base JME no Firestore com os valores atuais hardcoded
// Rodar UMA VEZ: node scripts/seed-config-jme.js

require('dotenv').config();
const { db } = require('../config/firebase');

const BASE_ID = '1'; // ID da base JME no Firestore

const config = {
    cobranca: {
        lembrete:          { ativo: true, offset: -1 },
        atraso:            { ativo: true, offset:  1 },
        atraso_final:      { ativo: true, offset:  3 },
        limite:            { ativo: true, offset:  5 },
        reconquista:       { ativo: true, offset:  7 },
        reconquista_final: { ativo: true, offset:  9 },
    },
    pagamento: {
        chaves: [
            { tipo: 'email',    valor: 'jmetelecomnt@gmail.com' },
            { tipo: 'telefone', valor: '+55 81 98750-0456' },
        ]
    },
    mensagens: {
        lembrete:
            `🤖 *JMENET TELECOM* 🤖\n\n` +
            `🔔 *LEMBRETE DE VENCIMENTO* 🔔\n\n` +
            `Olá {nome}, tudo bem?\n\n` +
            `Amanhã vence sua mensalidade da JMENET TELECOM.\n\n` +
            `📅 *Vencimento:* {vencimento}\n\n` +
            `Para evitar bloqueios, mantenha seu pagamento em dia.\n\n` +
            `Assim que pagar, envie o comprovante aqui mesmo para confirmarmos. 😊\n\n` +
            `📱 Dúvidas? Responda esta mensagem.`,

        atraso:
            `🤖 *JMENET TELECOM* 🤖\n\n` +
            `⚠️ *PAGAMENTO ATRASADO* ⚠️\n\n` +
            `Olá {nome},\n\n` +
            `Identificamos que sua mensalidade da JMENET TELECOM está atrasada.\n\n` +
            `📅 *Vencimento:* {vencimento}\n` +
            `📆 *Dias em atraso:* 1\n\n` +
            `Seu sinal pode ser reduzido a qualquer momento.\n\n` +
            `Caso já tenha realizado o pagamento, envie o comprovante aqui para regularizarmos! ✅\n\n` +
            `📱 Dúvidas? Responda esta mensagem.`,

        atraso_final:
            `🤖 *JMENET TELECOM* 🤖\n\n` +
            `🔴 *PAGAMENTO ATRASADO* 🔴\n\n` +
            `Olá {nome},\n\n` +
            `Sua mensalidade da JMENET TELECOM está com 3 dias de atraso!\n\n` +
            `📅 *Vencimento:* {vencimento}\n` +
            `📆 *Dias em atraso:* 3\n\n` +
            `⚠️ *Seu serviço pode ser BLOQUEADO a qualquer momento!*\n\n` +
            `Se já efetuou o pagamento, envie o comprovante imediatamente para evitar o bloqueio! ✅\n` +
            `Caso ainda não tenha pago, regularize agora! 🚨\n\n` +
            `📱 Dúvidas? Responda esta mensagem.`,

        limite:
            `🤖 *JMENET TELECOM* 🤖\n\n` +
            `⛔ *ÚLTIMO DIA ANTES DA SUSPENSÃO* ⛔\n\n` +
            `Olá {nome},\n\n` +
            `Sua mensalidade da JMENET TELECOM venceu em {vencimento} e ainda não foi paga.\n\n` +
            `📅 *Vencimento:* {vencimento}\n` +
            `📆 *Dias em atraso:* 5\n\n` +
            `⚠️ *Seu serviço será SUSPENSO HOJE se não houver pagamento!*\n\n` +
            `Se já realizou o pagamento, envie o comprovante AGORA para cancelarmos a suspensão! ⚡\n` +
            `Caso ainda não tenha pago, realize agora para evitar a suspensão!\n\n` +
            `📱 Dúvidas? Responda esta mensagem.`,

        reconquista:
            `🤖 *JMENET TELECOM* 🤖\n\n` +
            `🔴 *SERVIÇO SUSPENSO* 🔴\n\n` +
            `Olá {nome},\n\n` +
            `Identificamos uma suspensão no seu serviço da JMENET TELECOM.\n\n` +
            `Houve algum problema com seu pagamento? 🤔\n\n` +
            `📅 *Vencimento:* {vencimento}\n\n` +
            `Se já efetuou o pagamento e não recebeu a reativação, envie o comprovante aqui! ✅\n\n` +
            `Regularize agora e envie o comprovante que reativamos em até 1 hora! 😊\n\n` +
            `📱 Dúvidas? Responda esta mensagem.`,

        reconquista_final:
            `🤖 *JMENET TELECOM* 🤖\n\n` +
            `⚠️ *AVISO FINAL* ⚠️\n\n` +
            `Olá {nome},\n\n` +
            `Seu serviço da JMENET TELECOM continua suspenso e esta é nossa *última tentativa* de contato.\n\n` +
            `📅 *Vencimento:* {vencimento}\n\n` +
            `Se já realizou o pagamento, envie o comprovante agora e reativamos imediatamente! ✅\n\n` +
            `Caso não haja regularização, o contrato será *encerrado* e uma nova instalação será necessária.\n\n` +
            `Ainda dá tempo! Envie o comprovante e retomamos o serviço imediatamente. 🙏\n\n` +
            `📱 Dúvidas? Responda esta mensagem.`,
    }
};

async function seed() {
    try {
        const ref = db.collection('bases').doc(BASE_ID).collection('config').doc('principal');
        await ref.set(config, { merge: true });
        console.log('✅ Config da base JME salva com sucesso!');
        console.log('📋 Estrutura salva em: bases/1/config/principal');
        process.exit(0);
    } catch (e) {
        console.error('❌ Erro ao salvar config:', e.message);
        process.exit(1);
    }
}

seed();