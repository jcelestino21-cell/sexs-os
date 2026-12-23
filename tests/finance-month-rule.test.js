'use strict';
/**
 * 📆 REGRA DO MÊS (CEO 08/01): "kit fechado em janeiro não mexe no faturamento de
 * dezembro; o que é de dezembro são os kits ENCERRADOS em dezembro — e continuam
 * aparecendo lá mesmo depois de pagos". Faturamento/lucro = mês do FECHAMENTO
 * (kit_closures.created_at). O pagamento que cai depois é dinheiro no bolso, não
 * faturamento de outro mês. Usa HTTP + SQL reais no banco de teste.
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;
process.env.SEXSOS_GIRO_ANCHOR = '2000-01-01 00:00:00';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const db = require('../db');
const { hashPassword } = require('../src/auth');

let server, baseUrl, TOKEN;
test.before(async () => {
  server = require('../server.js');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { hash, salt } = hashPassword('ceonova-123');
  const id = db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
    .run('CEO Nova', 'ceo-mes', 'ceo', hash, salt).lastInsertRowid;
  db.prepare('INSERT INTO pricing_rules (version, cost_multiplier, commission_pct, premium_multiplier, active, created_by) VALUES (1, 3.0, 0.30, 1.3, 1, ?)').run(id);
  TOKEN = (await request('POST', '/api/auth/login', { body: { username: 'ceo-mes', password: 'ceonova-123' } })).body.token;
});
test.after(() => server && server.close());

function request(method, path, opts = {}) {
  return new Promise((resolve, reject) => {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const q = http.request(baseUrl + path, { method, headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) } },
      (res) => { let raw = ''; res.on('data', (c) => raw += c); res.on('end', () => { let p = null; try { p = JSON.parse(raw); } catch (e) {} resolve({ status: res.statusCode, body: p }); }); });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
}

test('fechado em novembro: faturamento vive em NOVEMBRO, e dezembro só vê o dinheiro que entrou', async () => {
  const rid = db.prepare("INSERT INTO resellers (name, status, commission_pct) VALUES ('Novembro Teste', 'ativa', 0.30)").run().lastInsertRowid;
  const uid = db.prepare("INSERT INTO users (name, username, role, reseller_id) VALUES ('nov', 'nov-teste-1', 'revendedora', ?)").run(rid).lastInsertRowid;
  const kid = db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, created_by) VALUES (?, 1, 'encerrado', ?)").run(rid, uid).lastInsertRowid;
  db.prepare(`INSERT INTO kit_closures (kit_id, total_sold_confirmed_cents, total_commission_cents, total_due_to_sexs_cents, cost_of_goods_sold_cents, gross_profit_cents, created_at)
              VALUES (?, 50000, 15000, 35000, 20000, 15000, '2026-11-20 10:00:00')`).run(kid);
  db.prepare(`INSERT INTO receivable_payments (reseller_id, kit_id, amount_cents, notes, created_at)
              VALUES (?, ?, 35000, 'acerto pago em dezembro', '2026-12-05 10:00:00')`).run(rid, kid);

  const nov = (await request('GET', '/api/financial/summary?month=2026-11', { token: TOKEN })).body.summary;
  const dez = (await request('GET', '/api/financial/summary?month=2026-12', { token: TOKEN })).body.summary;
  assert.equal(nov.faturamento_confirmado_cents, 50000, 'novembro carrega o que fechou em novembro');
  assert.equal(nov.lucro_bruto_cents, 15000);
  assert.equal(nov.valor_recebido_cents, 0, 'em novembro ainda não tinha recebido');
  assert.equal(dez.valor_recebido_cents, 35000, 'dezembro vê o DINHEIRO que entrou');
  assert.ok(!(dez.faturamento_confirmado_cents >= 50000), 'dezembro NÃO herdou o faturamento de um kit de novembro: ' + dez.faturamento_confirmado_cents);
});
