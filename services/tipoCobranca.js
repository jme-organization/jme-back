// services/tipoCobranca.js
// Fonte única dos tipos de cobrança e seus labels — usado por
// adminService, cobrancaService e routes/cobranca. Evita o tipo de bug
// onde um tipo novo (ex: 'limite') é esquecido em alguns lugares e não
// em outros.

const TIPOS_VALIDOS = ['lembrete', 'atraso', 'atraso_final', 'limite', 'reconquista', 'reconquista_final'];

const TIPO_LABEL = {
    lembrete:          '📅 Lembrete (D-1)',
    atraso:            '⚠️ Atraso (D+1)',
    atraso_final:      '🔴 Atraso Final (D+3)',
    limite:            '🚨 Limite (D+5, pré-cancelamento)',
    reconquista:       '💙 Reconquista (D+7)',
    reconquista_final: '💔 Última Chance (D+9)',
};

module.exports = { TIPOS_VALIDOS, TIPO_LABEL };
