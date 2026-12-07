'use strict';
/**
 * Lojinha por revendedora (/loja/<slug>): a regra do link é o primeiro nome sem acento
 * (igual ao login do portal), colisão ganha sufixo numérico, e a vitrine mostra SÓ o que
 * a menina tem em mãos (kit aberto, revendedora ativa) — inclusive a censura de foto que
 * vale para toda a vitrine pública. Contadores de view/pedido somam por dia e menina.
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const store = require('../src/storeLink');
const { hashPassword } = require('../src/auth');
const catalog = require('../src/catalogService');

let n = 0;
const uid = () => `s${++n}`;

function reseller(name, active = true) {
  return db.prepare('INSERT INTO resellers (name, status, commission_pct, phone) VALUES (?, ?, 0.25, ?)')
    .run(name, active ? 'ativa' : 'inativa', '(16) 99000-0000').lastInsertRowid;
}
function product(name) {
  return db.prepare(`INSERT INTO products (name, category, unit, ideal_price_cents, min_price_cents, last_purchase_cost_cents, active)
                     VALUES (?, 'Geral', 'unidade', 3000, 1800, 1000, 1)`)
    .run(name).lastInsertRowid;
}
/** entrega 1 unidade do produto p/ menina (kit entregue com quantity_available = "em mãos", como na vitrine) */
function hand(resellerId, productId) {
  const kit = db.prepare(`INSERT INTO kits (reseller_id, status, cycle_number) VALUES (?, 'entregue', 1)`)
    .run(resellerId).lastInsertRowid;
  db.prepare('INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents, quantity_available) VALUES (?, ?, 1, 3000, 1)')
    .run(kit, productId);
  return kit;
}

test('slug = primeiro nome sem acento, minúsculo; colisão ganha sufixo', () => {
  assert.equal(store.slugifyName('Flávia Souza'), 'flavia');
  assert.equal(store.slugifyName('Tainá'), 'taina');
  assert.equal(store.slugifyName('  Maria da Glória  '), 'maria');
  const map = store.assignSlugs([{ id: 1, name: 'Maria A' }, { id: 2, name: 'Maria B' }, { id: 3, name: 'Ana' }]);
  assert.deepEqual([map.get(1), map.get(2), map.get(3)], ['maria', 'maria2', 'ana'], 'ordem de chegada (id) define quem fica com o nome limpo');
});

test('vitrine da lojinha: só produtos em mãos dela; inativa some; foto censurada respeita a regra global', () => {
  const id1 = reseller('Yasmin Prime');
  const id2 = reseller('Gizelle Segunda');
  const off = reseller('Luana Inativa', false);
  const dela = product('Gel Dela');
  const dasduas = product('Lubrificante Comum');
  const dela2 = product('Prótese Dela');
  hand(id1, dela); hand(id1, dasduas); hand(id1, dela2); hand(id2, dasduas); hand(off, product('Coisa da Luana'));
  db.prepare(`UPDATE products SET category = 'Próteses' WHERE name = 'Prótese Dela'`).run();

  const out = catalog.publicPayload();
  const y = store.build(out, 'yasmin');
  assert.ok(y, 'yasmin tem loja');
  assert.deepEqual(y.products.map((p) => p.name).sort(), ['Gel Dela', 'Lubrificante Comum', 'Prótese Dela']);
  assert.equal(y.reseller.whatsapp, '5516990000000');
  const cens = y.products.find((p) => p.name === 'Prótese Dela');
  assert.equal(cens.censored, true, 'a lojinha não afrouxa a censura da vitrine');

  const g = store.build(out, 'gizelle');
  assert.deepEqual(g.products.map((p) => p.name), ['Lubrificante Comum'], 'cada uma vê só o que tem em mãos');

  assert.equal(store.build(out, 'luana'), null, 'inativa não tem lojinha');
  assert.equal(store.build(out, 'ninguem'), null);
});

test('contador: view e pedido somam por dia/menina/produto; stats trazem os números', () => {
  const id1 = reseller('Flaviola Test');
  const p1 = product('Kuloko Teste');
  hand(id1, p1);
  store.recordHit(db, { resellerId: id1, kind: 'view' });
  store.recordHit(db, { resellerId: id1, kind: 'view' });
  store.recordHit(db, { resellerId: id1, kind: 'pedido', productId: p1 });
  const s = store.stats(db).find((x) => x.id === id1);
  assert.equal(s.views14, 2, 'visitas somam no mesmo dia');
  assert.equal(s.pedidos14, 1);
  assert.equal(s.hits_all, 3);
  assert.equal(s.slug, 'flaviola', 'stats devolvem o link pra CEO copiar');
  const row = db.prepare('SELECT day FROM store_hits LIMIT 1').get();
  assert.match(row.day, /^\d{4}-\d{2}-\d{2}$/, 'dia gravado');
  assert.equal(row.day, store.todayBr(), 'dia é o civil de São Paulo, não o UTC (21h-23h59 contaria ontem)');
});

test('slug aparece no payload público (a /bio usa para o card da lojinha)', () => {
  const id = reseller('Pollyana Link');
  const out = catalog.publicPayload();
  const r = out.resellers.find((x) => x.id === id);
  assert.equal(r.slug, 'pollyana');
});

test('/loja/central — vitrine da CEO = estoque do depósito (fora dos kits), WhatsApp central', () => {
  const y = reseller('Yasmin Central');
  const naPrateleira = product('Blendy Central');
  db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason) VALUES (?, 'entrada', 2, 2, 'compra')").run(naPrateleira);
  const soComMenina = product('Kuloko Só da Menina');
  hand(y, soComMenina); // kit entregue com 1 un → depósito fica 0 e o item NÃO é da central
  catalog.saveSettings({ contact_whatsapp: '(16) 98863-8987' });
  const c = store.build(catalog.publicPayload(), 'central');
  assert.ok(c, 'central existe');
  assert.ok(c.products.some((p) => p.name === 'Blendy Central'), 'o que está no depósito aparece');
  assert.ok(!c.products.some((p) => p.name === 'Kuloko Só da Menina'), 'o que está no kit de menina NÃO entra na vitrine da central');
  assert.equal(c.reseller.whatsapp, '5516988638987', 'pedido da central cai no zap da CEO');
  store.recordHit(db, { resellerId: 0, kind: 'view' });
  const st = store.stats(db).find((x) => x.id === 0);
  assert.equal(st.views14, 1, 'visita da central conta');
  assert.equal(st.slug, 'central');
});
