'use strict';
/**
 * 🔎 "ELA LANÇOU E NÃO APARECEU — FOI ERRO DELA OU DO DEPLOY?" (CEO 23/12)
 *
 * A Flávia disse que tinha lançado, mas a tela mostrava zerado. Para não responder no
 * achismo, este arquivo exercita o CAMINHO REAL do portal (HTTP de verdade, rota real):
 *   1. a revendedora loga no portal dela e aperta "Vender" (POST /api/portal/kit-items/:id/inform-sale)
 *   2. a venda cai no kit dela, no mês em que o kit FECHA (entrega + 30 dias)
 *   3. o estoque do item abaixa e ela não consegue vender o que não tem
 *   4. lançamento errado tem desfazer, e o valor sai da previsão
 *   5. e os dois casos em que o sistema RECUSA o lançamento — que é o que faz a menina
 *      jurar que lançou enquanto não tem nada no banco: kit de outra pessoa (transferido)
 *      e kit já encerrado.
 * Se este arquivo passa, o portal está funcionando e o problema é lançamento que não chegou.
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;
process.env.SEXSOS_GIRO_ANCHOR = '2026-12-01 00:00:00';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const db = require('../db');
const { hashPassword } = require('../src/auth');

let server, baseUrl, CEO;
test.before(async () => {
  server = require('../server.js');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { hash, salt } = hashPassword('lanca-123');
  const uid = db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
    .run('CEO Lançamento', 'ceo-lanca', 'ceo', hash, salt).lastInsertRowid;
  db.prepare('INSERT INTO pricing_rules (version, cost_multiplier, commission_pct, premium_multiplier, active, created_by) VALUES (1, 3.0, 0.30, 1.3, 1, ?)').run(uid);
  CEO = (await request('POST', '/api/auth/login', { body: { username: 'ceo-lanca', password: 'lanca-123' } })).body.token;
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

function girl(username, name, pct = 0.25) {
  const rid = db.prepare('INSERT INTO resellers (name, status, commission_pct) VALUES (?,\'ativa\',?)').run(name, pct).lastInsertRowid;
  const { hash, salt } = hashPassword('portal-123');
  const uid = db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt, reseller_id) VALUES (?,?,?,?,?,?)')
    .run(name, username, 'revendedora', hash, salt, rid).lastInsertRowid;
  return { rid, uid };
}

/** Kit entregue em `date` com 3 unidades de R$25,00 (custo R$8,00). */
function kitWithStock(resellerId, date) {
  const pid = db.prepare(`INSERT INTO products (name, unit, active, last_purchase_cost_cents) VALUES ('Gel Teste Portal','un',1,800)`).run().lastInsertRowid;
  const kitId = db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, created_by, delivered_at, created_at) VALUES (?, 1, 'entregue', NULL, ?, ?)")
    .run(resellerId, date, date).lastInsertRowid;
  const itemId = db.prepare(`INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents,
      quantity_delivered, quantity_available, quantity_confirmed_sold, quantity_pending_closure) VALUES (?, ?, 3, 2500, 3, 3, 0, 0)`)
    .run(kitId, pid).lastInsertRowid;
  return { kitId, itemId, pid };
}
async function login(username) { return (await request('POST', '/api/auth/login', { body: { username, password: 'portal-123' } })).body.token; }
const forecast = async (mes) => (await request('GET', `/api/admin/cycle-forecast?month=${mes}`, { token: CEO })).body;
const giro = async (mes) => (await request('GET', `/api/financial/cash-ledger?month=${mes}`, { token: CEO })).body.giro;
const kitRow = (fc, kitId) => (fc.kits || []).find((k) => k.kit_id === kitId);

test('🛒 ela aperta "Vender" no portal → a venda entra no kit dela', async () => {
  const g = girl('flavia-lanca', 'Flavia Lanca');
  const k = kitWithStock(g.rid, '2026-11-20 18:00:00');
  const tok = await login('flavia-lanca');
  assert.ok(tok, 'portal dela loga');

  const r = await request('POST', `/api/portal/kit-items/${k.itemId}/inform-sale`, { token: tok, body: { quantity: 2 } });
  assert.equal(r.status, 200, 'rota de lançamento responde 200: ' + JSON.stringify(r.body));
  assert.equal(r.body.sale.status, 'informada', 'entra como informada, esperando você conferir');
  assert.equal(r.body.sale.quantity, 2);
  assert.equal(r.body.sale.unit_price_cents, 2500, 'usa o preço do kit, não um preço digitado');

  const kit = (await request('GET', `/api/portal/kits/${k.kitId}`, { token: tok })).body.kit;
  const item = kit.items.find((i) => i.id === k.itemId);
  assert.equal(item.quantity_available, 1, 'saiu de 3 para 1 no que ela tem em mãos');
  assert.equal(item.quantity_pending_closure, 2, 'as 2 foram para "a conferir"');
});

test('📆 kit entregue em 22/12 fecha em JANEIRO — o lançamento dela não infla dezembro', async () => {
  const g = girl('maira-lanca', 'Maira Lanca');
  const k = kitWithStock(g.rid, '2026-12-22 18:32:00'); // caso real: Maira trocou de kit dia 22/12
  const tok = await login('maira-lanca');
  await request('POST', `/api/portal/kit-items/${k.itemId}/inform-sale`, { token: tok, body: { quantity: 2 } });

  const jan = kitRow(await forecast('2027-01'), k.kitId);
  const dez = kitRow(await forecast('2026-12'), k.kitId);
  assert.ok(jan, 'o kit aparece na previsão de janeiro');
  assert.equal(jan.fechar_em, '2027-01', 'fechamento = entrega + 30 dias');
  assert.equal(jan.sold_informada_cents, 5000, 'os R$50,00 lançados estão na previsão de janeiro');
  // O endpoint devolve todos os kits abertos em qualquer mês pedido — quem decide a tabela é o
  // `fechar_em` (a SPA filtra por ele, coberto em spa-render.test.js). O que tem que valer
  // aqui: o mês do fechamento NÃO muda conforme o mês consultado, e lançamento no portal
  // nunca vira dinheiro REAL em dezembro.
  assert.equal(dez && dez.fechar_em, '2027-01', 'o fechar_em é o mesmo pedindo dezembro ou janeiro');
  assert.equal((await giro('2026-12')).recebimentos_cents, 0, 'nada do kit #novo entra como recebido real em dezembro');
});

test('✋ ela não consegue vender mais do que tem no kit', async () => {
  const g = girl('estoque-lanca', 'Estoque Lanca');
  const k = kitWithStock(g.rid, '2026-12-10 10:00:00');
  const tok = await login('estoque-lanca');
  await request('POST', `/api/portal/kit-items/${k.itemId}/inform-sale`, { token: tok, body: { quantity: 3 } });
  const r = await request('POST', `/api/portal/kit-items/${k.itemId}/inform-sale`, { token: tok, body: { quantity: 1 } });
  assert.equal(r.status, 400, 'a quarta unidade é recusada');
  assert.match(r.body.error, /só há 0 disponíveis/i, 'a mensagem diz o motivo com o saldo real');
});

test('↩️ lançamento errado tem desfazer e o valor sai da previsão', async () => {
  const g = girl('undo-lanca', 'Undo Lanca');
  const k = kitWithStock(g.rid, '2026-12-05 09:00:00');
  const tok = await login('undo-lanca');
  const sale = (await request('POST', `/api/portal/kit-items/${k.itemId}/inform-sale`, { token: tok, body: { quantity: 1 } })).body.sale;
  assert.equal(kitRow(await forecast('2027-01'), k.kitId).sold_informada_cents, 2500);

  const back = await request('POST', `/api/portal/sales/${sale.id}/reverse`, { token: tok, body: { note: 'lancei sem querer' } });
  assert.equal(back.status, 200, 'desfazer responde: ' + JSON.stringify(back.body));
  const fc = kitRow(await forecast('2027-01'), k.kitId);
  assert.equal(fc.sold_informada_cents, 0, 'a previsão volta a zero');
  const item = (await request('GET', `/api/portal/kits/${k.kitId}`, { token: tok })).body.kit.items.find((i) => i.id === k.itemId);
  assert.equal(item.quantity_available, 3, 'e o produto volta para a mão dela');
});

test('🚫 os dois jeitos de "lancei e não apareceu": kit de outra menina e kit encerrado', async () => {
  const a = girl('dona-lanca', 'Dona Kit');
  const b = girl('outra-lanca', 'Outra Menina');
  const kA = kitWithStock(a.rid, '2026-12-22 18:28:00');
  const tokB = await login('outra-lanca');

  // (1) o kit foi sugerido para uma menina e TRANSFERIDO para outra: se a primeira tentar
  // lançar na tela antiga, o sistema recusa — nada é gravado, nada aparece pra CEO.
  const rTransfer = await request('POST', `/api/portal/kit-items/${kA.itemId}/inform-sale`, { token: tokB, body: { quantity: 1 } });
  assert.equal(rTransfer.status, 400, 'menina sem o kit não lança nele');
  assert.match(rTransfer.body.error, /não pertence a você/i);
  assert.equal(kitRow(await forecast('2027-01'), kA.kitId).sold_informada_cents, 0, 'não entrou dinheiro nenhum');

  // (2) kit do ciclo ANTERIOR, já encerrado: a menina lança no kit velho e a tela nova fica zerada.
  const kitVelho = db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, created_by, delivered_at, closed_at) VALUES (?, 1, 'encerrado', NULL, '2026-09-01 10:00:00', '2026-10-01 10:00:00')").run(a.rid).lastInsertRowid;
  const itemVelho = db.prepare(`INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents, quantity_delivered, quantity_available)
    VALUES (?, (SELECT id FROM products WHERE name='Gel Teste Portal'), 3, 2500, 3, 3)`).run(kitVelho).lastInsertRowid;
  const tokA = await login('dona-lanca');
  const rOld = await request('POST', `/api/portal/kit-items/${itemVelho}/inform-sale`, { token: tokA, body: { quantity: 1 } });
  assert.equal(rOld.status, 400, 'kit encerrado recusa lançamento');
  assert.match(rOld.body.error, /não aceita novas vendas informadas/i);
});
