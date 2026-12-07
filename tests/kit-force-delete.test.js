'use strict';
/**
 * forceDeleteKit: o desmembramento de kit entregue em transação única. Nasceu do
 * acidente de 07/12 em produção: a rota antiga não era transacional e não tratava
 * reseller_orders.kit_id (FK) → deleteu os kit_items e FALHOU no kits, deixando um
 * zombie 'entregue' sem itens + estoque já devolvido (26 un). Este teste cobre o
 * cenário que quebrou: pedido apontando pro kit.
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const kit = require('../src/kitService');
const { hashPassword } = require('../src/auth');

const { hash, salt } = hashPassword('demo');
const CEO = { id: db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
  .run('CEO', 'ceo-fd', 'ceo', hash, salt).lastInsertRowid, role: 'ceo' };
const bal = (pid) => db.prepare('SELECT COALESCE(SUM(quantity),0) b FROM stock_movements WHERE product_id = ?').get(pid).b;

function setup(withOrder = true) {
  const rid = db.prepare("INSERT INTO resellers (name, status, commission_pct, phone) VALUES ('Zumbi Girl','ativa',0.3,'(16) 91111-1111')").run().lastInsertRowid;
  const pid = db.prepare("INSERT INTO products (name, category, unit, last_purchase_cost_cents, min_price_cents, ideal_price_cents, active) VALUES ('Kit Bomba','Geral','unidade',400,900,1200,1)").run().lastInsertRowid;
  db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason) VALUES (?, 'entrada', 2, 2, 'compra')").run(pid);
  const kid = db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, created_by) VALUES (?, 1, 'entregue', ?)").run(rid, CEO.id).lastInsertRowid;
  const iid = db.prepare("INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents, quantity_delivered, quantity_available) VALUES (?, ?, 2, 1200, 2, 2)").run(kid, pid).lastInsertRowid;
  db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason) VALUES (?, 'entrega_kit', -2, 0, 'kit')").run(pid);
  db.prepare("INSERT INTO stock_reservations (product_id, kit_id, quantity, status) VALUES (?, ?, 2, 'liberada')").run(pid, kid);
  if (withOrder) db.prepare("INSERT INTO reseller_orders (reseller_id, product_id, quantity_requested, status, kit_id) VALUES (?, ?, 2, 'pendente', ?)").run(rid, pid, kid);
  db.prepare("INSERT INTO kit_sales (kit_item_id, quantity, unit_price_cents, status, created_by) VALUES (?, 1, 1200, 'informada', ?)").run(iid, CEO.id);
  return { rid, pid, kid };
}

test('pedido apontando para o kit NÃO pode mais travar o delete (FK reseller_orders)', () => {
  const { kid, pid } = setup(true);
  assert.equal(bal(pid), 0, 'as 2 un estão com a menina (saldo depósito 0)');
  const out = kit.forceDeleteKit(kid, CEO);
  assert.equal(out.returned_units, 2);
  assert.equal(out.orders_unlinked, 1, 'pedido desvinculado, não apagado');
  assert.equal(bal(pid), 2, 'estoque voltou pro depósito');
  assert.ok(!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kid), 'kit sumiu');
  assert.ok(!db.prepare('SELECT 1 FROM kit_items WHERE kit_id = ?').get(kid), 'itens sumiram');
  const o = db.prepare('SELECT * FROM reseller_orders').get();
  assert.equal(o.kit_id, null, 'pedido continua existindo');
  assert.equal(o.status, 'pendente');
  assert.equal(db.prepare("SELECT status FROM stock_reservations WHERE kit_id = ?").get(kid).status, 'liberada');
});

test('transação: se algo quebrar no meio, nada acontece (sem zombie, sem estoque fantasma)', () => {
  const { kid, pid } = setup(true);
  // sabotagem sem destruir tabelas alheias: uma tabela nova com FK pra kits trava só o
  // DELETE final — depois se vai junto, deixando o banco igual para os próximos testes
  db.prepare('CREATE TABLE zombie_sabotage (kit_id INTEGER NOT NULL REFERENCES kits(id))').run();
  db.prepare('INSERT INTO zombie_sabotage (kit_id) VALUES (?)').run(kid);
  assert.throws(() => kit.forceDeleteKit(kid, CEO), /FOREIGN KEY/);
  assert.ok(!!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kid), 'kit continua vivo (rollback)');
  assert.equal(bal(pid), 0, 'nenhum retorno parcial entrou');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM stock_movements WHERE type = 'retorno_kit' AND product_id = ?").get(pid).c, 0);
  db.prepare('DELETE FROM zombie_sabotage WHERE kit_id = ?').run(kid);
  db.prepare('DROP TABLE zombie_sabotage').run();
});

test('kit zombie sem itens (herança do bug) também é deletável e não devolve nada a mais', () => {
  const { kid, pid } = setup(false);
  db.prepare('DELETE FROM kit_sales WHERE kit_item_id IN (SELECT id FROM kit_items WHERE kit_id = ?)').run(kid);
  db.prepare('DELETE FROM kit_items WHERE kit_id = ?').run(kid); // replica produção 07/12
  db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason) VALUES (?, 'retorno_kit', 2, 2, 'retorno duplo do bug')").run(pid);
  const out = kit.forceDeleteKit(kid, CEO);
  assert.equal(out.returned_units, 0, 'sem itens = nenhuma unidade devolvida de novo');
  assert.ok(!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kid), 'zombie enterrado');
  assert.equal(bal(pid), 2, 'saldo fica como está, sem inflar');
});
