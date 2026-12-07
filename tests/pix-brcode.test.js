'use strict';
/**
 * BR Code do Pix de acerto — estrutura TLV, CRC e sanitização. Não fala com banco nem
 * PSP: o payload tem que ser válido por construção, então o teste confere os campos e
 * ricalcula o CRC do zero, igual o app do banco faria.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildCobranca, crc16, sanitize, tlv, cobrancaAcerto } = require('../src/pix');

function parseTlv(payload) {
  const out = {};
  let i = 0;
  while (i < payload.length - 4) { // os 4 finais são 6304+CRC
    const id = payload.slice(i, i + 2);
    const len = Number(payload.slice(i + 2, i + 4));
    out[id] = payload.slice(i + 4, i + 4 + len);
    if (id === '63') break;
    i += 4 + len;
    if (i > 512) throw new Error('payload passou de 512 caracteres');
  }
  return out;
}

test('cobrança com valor: campos obrigatórios e CRC fecham', () => {
  const code = buildCobranca({
    key: '52.841.367/0001-29', name: 'SexS LTDA', city: 'Barretos',
    amountCents: 1856, txid: 'ACERTO2', description: 'Acerto Flávia',
  });
  const f = parseTlv(code);
  assert.equal(f['00'], '01');
  assert.ok(f['26'].startsWith('0014br.gov.bcb.pix'), 'GUI do Pix brasileira');
  assert.ok(f['26'].includes('011452841367000129'), 'chave = 14 dígitos do CNPJ');
  assert.equal(f['52'], '0000');
  assert.equal(f['53'], '986');
  assert.equal(f['54'], '18.56', 'valor travado no código');
  assert.equal(f['58'], 'BR');
  assert.equal(f['59'], 'SEXS LTDA', 'nome sanitizado do recebedor');
  assert.ok(f['60'].includes('BARRETOS'));
  assert.ok(f['62'].includes('ACERTO2'), 'txid identifica o kit na conferência');
  // verificação INDEPENDENTE do CRC: reimplementado aqui, não usa a função do módulo,
  // senão o teste circularia com o próprio bug (foi assim que passou uma vez e a
  // validação externa do python pegou). Spec: CRC cobre tudo menos os 4 dígitos finais.
  const body = code.slice(0, -4);
  let crc = 0xFFFF;
  for (let k = 0; k < body.length; k++) {
    crc ^= body.charCodeAt(k) << 8;
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  assert.equal(code.slice(-4), crc.toString(16).toUpperCase().padStart(4, '0'), 'CRC confere com o corpo');
  assert.ok(/^[0-9A-Z.:*\-+\/%$ ]+$/i.test(code), 'só caracteres aceitos pelo EMV (espaço incluso)');
});

test('sem valor = cobrança aberta; txid limpo sem acento', () => {
  const code = buildCobranca({ key: '52841367000129', name: 'É Ç Â Teste', city: 'São Paulo', txid: 'Kit #31!' });
  const f = parseTlv(code);
  assert.equal(f['54'], undefined);
  assert.match(f['59'], /^[A-Z0-9 .-]+$/, 'acentos sumiram');
  assert.equal(f['62'], '0505KIT31', 'não-alfanumérico sai do txid');
});

test('chave errada é barrada antes de gerar lixo', () => {
  assert.throws(() => buildCobranca({ key: '123', name: 'X', city: 'Y', amountCents: 100 }), /CNPJ/);
});

test('sanitize respeita os tetos do spec (25/15) e tlv monta tamanho', () => {
  assert.equal(sanitize('a'.repeat(60), 25).length, 25);
  assert.equal(tlv('00', 'abc'), '0003abc');
});

test('cobrancaAcerto lê a empresa do banco e devolve null sem CNPJ', () => {
  const rows = { legal_name: 'SexS LTDA', document_id: '52.841.367/0001-29', address_city: 'Barretos' };
  const db = { prepare: () => ({ get: () => rows }) };
  const out = cobrancaAcerto(db, { resellerName: 'Flávia Souza', amountCents: 1856, txid: 'ACERTO2' });
  assert.equal(out.key_display, '52.841.367/0001-29');
  assert.match(out.code, /^000201/);
  assert.equal(parseTlv(out.code)['54'], '18.56');
  const dbVazio = { prepare: () => ({ get: () => null }) };
  assert.equal(cobrancaAcerto(dbVazio, { amountCents: 100 }), null);
  // chave Pix própria manda, mesmo com outro CNPJ jurídico cadastrado (caso da CEO: MEI ≠ conta)
  const dbDois = { prepare: () => ({ get: () => ({ legal_name: 'SexS LTDA', document_id: '52.841.367/0001-29', address_city: 'Barretos', pix_key: '68253745000104' }) }) };
  const out2 = cobrancaAcerto(dbDois, { amountCents: 500 });
  assert.equal(out2.key_display, '68.253.745/0001-04');
  assert.ok(out2.code.includes('011468253745000104'), 'chave do merchant = pix_key, não o CNPJ social');
});
