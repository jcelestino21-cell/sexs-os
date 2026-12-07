'use strict';
/**
 * Pix copia-e-cola (BR Code / EMV-MPM) para cobranças do acerto.
 * Não usa PSP externo: gera o payload estático com valor embutido, que qualquer app
 * de banco lê. A chave é o CNPJ da empresa (company_settings.document_id), igual a
 * qualquer conta Pix registrada com CNPJ no banco.
 */

function tlv(id, value) {
  const v = String(value);
  return id + String(v.length).padStart(2, '0') + v;
}

// CRC16-CCITT (0xFFFF), o único aceito pelo Bacen no campo 63.
function crc16(payload) {
  let crc = 0xFFFF;
  const s = payload + '6304';
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// O spec proíbe acento/caractere especial nos campos de texto do recebedor.
function sanitize(s, max) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 .\-]/g, ' ')
    .replace(/\s+/g, ' ').trim().toUpperCase().slice(0, max);
}

/**
 * opts: { key, name, city, amountCents, txid, description }
 * Retorna o payload completo (string). amountCents ausente/0 = valor livre.
 */
function buildCobranca(opts) {
  const digits = String(opts.key || '').replace(/\D/g, '');
  if (digits.length !== 14) throw new Error('chave CNPJ inválida para o Pix');
  const merchant = tlv('00', 'br.gov.bcb.pix')
    + tlv('01', digits)
    + (opts.description ? tlv('02', sanitize(opts.description, 40)) : '');
  const txid = (sanitize(opts.txid || '', 25) || '***').replace(/[^A-Z0-9]/g, '') || '***';
  let p = tlv('00', '01') + tlv('26', merchant) + tlv('52', '0000') + tlv('53', '986');
  const cents = Number(opts.amountCents);
  if (cents > 0) p += tlv('54', (cents / 100).toFixed(2));
  p += tlv('58', 'BR')
    + tlv('59', sanitize(opts.name, 25) || 'SEXSHOP')
    + tlv('60', sanitize(opts.city, 15) || 'BARRETOS')
    + tlv('62', tlv('05', txid.slice(0, 25)));
  // O CRC cobre tudo até o fim do corpo + o próprio cabeçalho '6304' (crc16 anexa).
  return p + '6304' + crc16(p);
}

/** Data para montar a cobrança a partir do banco: quem recebe, quanto, por quê.
 * A chave Pix vem de company_settings.pix_key (chave declarada da conta); se não houver,
 * cai no document_id da empresa — sempre como 14 dígitos de CNPJ, formato do Bacen. */
function cobrancaAcerto(db, { resellerName, amountCents, txid }) {
  const co = db.prepare('SELECT legal_name, document_id, address_city, pix_key FROM company_settings WHERE id = 1').get() || {};
  const digits = String(co.pix_key || co.document_id || '').replace(/\D/g, '');
  if (digits.length !== 14) return null; // CNPJ não cadastrado — chamador mostra só o valor
  return {
    key_display: digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5'),
    code: buildCobranca({
      key: digits,
      name: co.legal_name || 'SexS',
      city: co.address_city || 'BARRETOS',
      amountCents,
      txid: txid || 'ACERTO',
      description: resellerName ? 'Acerto ' + String(resellerName).split(' ')[0] : 'Acerto SexS',
    }),
  };
}

module.exports = { buildCobranca, crc16, sanitize, tlv, cobrancaAcerto };
