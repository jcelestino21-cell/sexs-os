'use strict';
/**
 * Registrar compra de estoque criando PRODUTO NOVO — o caminho que a CEO pediu pra
 * habilitar (07/12): chegar mercadoria de um produto que ainda não tem cadastro e
 * lançar a compra direto na aba Estoque. A rota já fazia isso (create_if_missing), mas
 * não tinha UM teste sequer — e sem teste a funcionalidade é boato. Testa em HTTP real:
 * cria produto + lote + saldo, deriva preço pela regra ativa, exige custo, e respeita a
 * regra permanente de 26/11 (custo de compra nunca DIMINUI sem force).
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const db = require('../db');
const { hashPassword } = require('../src/auth');

let server, baseUrl;
test.before(async () => {
  server = require('../server.js');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server && server.close());

function request(method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const q = http.request(baseUrl + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } },
      (res) => { let raw = ''; res.on('data', (c) => raw += c); res.on('end', () => { let parsed = null; try { parsed = JSON.parse(raw); } catch (e) {} resolve({ status: res.statusCode, body: parsed }); }); });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
}

let seq = 0;
function ceo() {
  seq += 1;
  const { hash, salt } = hashPassword('ceonova-123');
  const id = db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
    .run('CEO Nova', `ceo-nova-${seq}`, 'ceo', hash, salt).lastInsertRowid;
  db.prepare('INSERT INTO pricing_rules (version, cost_multiplier, commission_pct, premium_multiplier, active, created_by) VALUES (1, 3.0, 0.30, 1.3, 1, ?)').run(id);
  return id;
}
let TOKEN;
test('setup: login da CEO', async () => {
  ceo();
  const r = await request('POST', '/api/auth/login', { body: { username: 'ceo-nova-1', password: 'ceonova-123' } });
  TOKEN = r.body.token;
  assert.ok(TOKEN);
});

test('produto inexistente + create_if_missing: cadastra, calcula preço pela regra e lança o estoque', async () => {
  const r = await request('POST', '/api/admin/stock-in', { token: TOKEN, body: {
    items: [{ name: 'Blendy Novíssimo Uva', qty: 3, unit_cost_cents: 1000, create_if_missing: true, category: 'Géis', internal_code: 'NX-1' }],
    reason: 'pedido 487 do Atacadão',
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const first = r.body.results[0];
  assert.equal(first.created, true, 'flag de produto recém-criado');
  assert.equal(first.qty, 3);
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(first.product_id);
  assert.equal(p.name, 'Blendy Novíssimo Uva');
  assert.equal(p.category, 'Géis');
  assert.equal(p.last_purchase_cost_cents, 1000);
  assert.equal(p.ideal_price_cents, 3000, 'regra ativa (3×) derivou o preço na criação');
  assert.ok(p.min_price_cents > 1000, 'mínimo sem prejuízo acima do custo');
  const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) b FROM stock_movements WHERE product_id = ?').get(p.id).b;
  assert.equal(bal, 3, 'as 3 un entraram no depósito');
});

test('sem custo é barrado (não cria produto "órfão de preço")', async () => {
  const r = await request('POST', '/api/admin/stock-in', { token: TOKEN, body: {
    items: [{ name: 'Nome Incompleto', qty: 2, create_if_missing: true }], reason: 'x',
  } });
  assert.equal(r.status, 200);
  assert.match(r.body.results[0].error, /custo unitário obrigatório/);
  assert.ok(!db.prepare("SELECT 1 FROM products WHERE name = 'Nome Incompleto'").get(), 'nada foi criado no catálogo');
});

test('produto EXISTENTE com custo menor: regra de 26/11 — cadastro não diminui (clamp), mas o lote entra', async () => {
  const r1 = await request('POST', '/api/admin/stock-in', { token: TOKEN, body: {
    items: [{ name: 'Blendy Novíssimo Uva', qty: 1, unit_cost_cents: 1000 }], reason: 'recompra',
  } });
  assert.equal(r1.body.results[0].created, undefined ?? false, 'agora é achado pelo nome, não recriado');
  const r2 = await request('POST', '/api/admin/stock-in', { token: TOKEN, body: {
    items: [{ name: 'Blendy Novíssimo Uva', qty: 2, unit_cost_cents: 700 }], reason: 'promo do fornecedor',
  } });
  const res = r2.body.results[0];
  assert.equal(res.custo_clampado, true, 'tentativa de baixar o custo foi seguradada');
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(res.product_id);
  assert.equal(p.last_purchase_cost_cents, 1000, 'custo do cadastro permanece 10,00');
  const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) b FROM stock_movements WHERE product_id = ?').get(p.id).b;
  assert.equal(bal, 6, 'as 2 unidades da "promo" entraram no estoque mesmo assim');
});

test('rota é da CEO: sem token = 401', async () => {
  const r = await request('POST', '/api/admin/stock-in', { body: { items: [{ name: 'Qualquer', qty: 1, unit_cost_cents: 100, create_if_missing: true }] } });
  assert.equal(r.status, 401);
});
