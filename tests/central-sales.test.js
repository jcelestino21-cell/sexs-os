'use strict';
/**
 * Vitrine da Central: o catálogo da CEO é exatamente "saldo do depósito > 0" (unidades
 * em kit aberto já saíram do saldo pelos movimentos — não se cadastra 'com quem está'),
 * a venda debita estoque, e o estorno só vale no mesmo dia civil e devolve a unidade.
 * O 25% é régua comparativa: não cria dívida nem mexe no caderno.
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const central = require('../src/centralSales');
const { hashPassword } = require('../src/auth');

const { hash, salt } = hashPassword('demo');
const CEO = { id: db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
  .run('CEO', 'ceo-central', 'ceo', hash, salt).lastInsertRowid, role: 'ceo' };

function produto(nome, { custo = 500, ideal = 1500, min = 1200, promo = null, entrada = 0 }) {
  const id = db.prepare('INSERT INTO products (name, category, unit, last_purchase_cost_cents, ideal_price_cents, min_price_cents, promo_price_cents, active) VALUES (?, ?, \'unidade\', ?, ?, ?, ?, 1)')
    .run(nome, 'Geral', custo, ideal, min, promo).lastInsertRowid;
  if (entrada) db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?, 'entrada', ?, ?, 'compra', ?)")
    .run(id, entrada, entrada, CEO.id);
  return db.prepare('SELECT * FROM products WHERE id = ?').get(id);
}
const bal = (pid) => db.prepare('SELECT COALESCE(SUM(quantity),0) b FROM stock_movements WHERE product_id = ?').get(pid).b;

test('vitrine = só saldo positivo do depósito; unidade em kit some sozinha', () => {
  const a = produto('Vitry A', { entrada: 5 });
  const b = produto('Vitry B', { entrada: 0 });
  db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?, 'entrega_kit', -2, 3, 'kit 40', ?)").run(a.id, CEO.id);
  const ids = central.catalog(db).map((p) => p.id);
  assert.ok(ids.includes(a.id), 'A com 3 em mãos entra');
  assert.ok(!ids.includes(b.id), 'B sem estoque não aparece');
  assert.equal(central.catalog(db).find((p) => p.id === a.id).depot_qty, 3, 'desconta o que está com a menina');
});

test('vender: padrão de preço é promo→ideal→min; débito imediato; piso sinalizado; oversell barrado', () => {
  const p = produto('Blendy Teste', { custo: 700, ideal: 2100, min: 1500, promo: 1875, entrada: 2 });
  const r = central.sell(db, { productId: p.id, quantity: 1, actor: CEO });
  assert.equal(r.sale.unit_sale_price_cents, 1875, 'promo tem prioridade');
  assert.equal(bal(p.id), 1, 'estoque debitado na hora');
  assert.equal(r.balance_after, 1);
  assert.equal(r.below_min, false);
  const r2 = central.sell(db, { productId: p.id, quantity: 1, unitPriceCents: 1000, actor: CEO });
  assert.equal(r2.below_min, true, 'vender abaixo do piso avisa (sem proibir — é o dinheiro dela)');
  assert.throws(() => central.sell(db, { productId: p.id, quantity: 1, actor: CEO }), /só há 0 un/, 'não vende o que não tem');
  assert.throws(() => central.sell(db, { productId: p.id, quantity: 0.5, actor: CEO }), /inteiro/);
});

test('mês: receita/custo/lucro e a régua dos 25% (que NÃO cria conta nenhuma)', () => {
  const p = produto('Bolinha Medida', { custo: 450, ideal: 1350, entrada: 10 });
  const antes = central.monthView(db).totals; // outros testes já venderam neste banco compartilhado
  central.sell(db, { productId: p.id, quantity: 2, unitPriceCents: 1350, actor: CEO });
  const v = central.monthView(db);
  const d = (k) => v.totals[k] - (antes[k] || 0);
  assert.equal(d('qty'), 2);
  assert.equal(d('receita_cents'), 2700);
  assert.equal(d('custo_cents'), 900);
  assert.equal(d('lucro_bruto_cents'), 1800);
  assert.ok(Math.abs(v.totals.receita_cents * 0.25 - v.totals.ref_comissao_cents) <= 0.5, 'a régua é 25% do total do mês (com o arredondamento de centavo)');
  assert.equal(v.totals.ref_sobra_cents, v.totals.receita_cents - v.totals.ref_comissao_cents);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM receivable_payments').get().c, 0, 'nenhuma baixa/conta gerada');
});

test('desfazer: só hoje, e a unidade volta pro estoque (estorno vira movimento, nada é apagado do histórico)', () => {
  const p = produto('Sache Desfazível', { entrada: 4 });
  const { sale } = central.sell(db, { productId: p.id, quantity: 3, unitPriceCents: 900, actor: CEO });
  assert.equal(bal(p.id), 1);
  db.prepare("UPDATE direct_sales SET day = '2000-01-01' WHERE id = ?").run(sale.id);
  assert.throws(() => central.voidSale(db, sale.id, CEO), /só dá pra desfazer venda de hoje/, 'ontem não se apaga por aqui');
  db.prepare('UPDATE direct_sales SET day = ? WHERE id = ?').run(require('../src/storeLink').todayBr(), sale.id);
  const r = central.voidSale(db, sale.id, CEO);
  assert.equal(r.restored, 3);
  assert.equal(bal(p.id), 4, 'estoque inteiro de volta');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM direct_sales WHERE id = ?').get(sale.id).c, 0);
});
