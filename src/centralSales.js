'use strict';
/**
 * Vitrine da Central — a CEO vende direto do estoque dela, sem portal e sem kit.
 * "Catálogo dela" = produtos ativos com saldo POSITIVO no depósito físico. O saldo já é
 * líquido por construção (as somas de movimentos descontam a saída de cada kit — mesma
 * régua do resto do sistema), então "estar com revendedora" automaticamente tira o item
 * daqui. Se uma menina devolver unidade, o ajuste de estoque devolve o saldo e o item
 * volta sozinho pra vitrine.
 *
 * 25% é Só uma régua comparativa: gravada em cada venda como referência, NÃO entra em
 * dívida, NÃO gera contas a receber, NÃO toca o caderno. A ideia é responder
 * "se essa venda tivesse sido de uma menina, quanto seria dela / quanto sobria".
 */
const storeLink = require('./storeLink');

const COMISSAO_REF = 0.25;

function depotBalance(db, productId) {
  return db.prepare('SELECT COALESCE(SUM(quantity), 0) AS b FROM stock_movements WHERE product_id = ?').get(productId).b;
}

function catalog(db) {
  return db.prepare(`
    SELECT p.id, p.name, p.category, p.photo_url, p.unit,
           p.last_purchase_cost_cents AS cost_cents,
           p.ideal_price_cents, p.min_price_cents, p.promo_price_cents,
           COALESCE((SELECT SUM(m.quantity) FROM stock_movements m WHERE m.product_id = p.id), 0) AS depot_qty
      FROM products p
     WHERE p.active = 1
     ORDER BY p.category IS NULL, p.category, p.name
  `).all().filter((r) => r.depot_qty > 0);
}

/** Preço padrão de venda: promoção → ideal → mínimo → custo×3 de último recurso. */
function defaultPrice(p) {
  const promo = Number(p.promo_price_cents) || 0;
  const ideal = Number(p.ideal_price_cents) || 0;
  const min = Number(p.min_price_cents) || 0;
  const cost = Number(p.last_purchase_cost_cents) || 0;
  return promo || ideal || min || Math.round(cost * 3);
}

function sell(db, { productId, quantity, unitPriceCents, actor }) {
  const qty = Math.trunc(Number(quantity));
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('quantidade precisa ser um número inteiro maior que zero');
  const p = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(productId);
  if (!p) throw new Error('produto não encontrado (ou inativo)');
  const bal = depotBalance(db, productId);
  if (qty > bal) throw new Error(`só há ${bal} un em mãos na central — o resto está com as revendedoras ou em falta`);
  let price = unitPriceCents == null ? defaultPrice(p) : Math.round(Number(unitPriceCents));
  if (!Number.isFinite(price) || price <= 0) throw new Error('preço inválido');
  // transação manual (BEGIN/COMMIT): o Render roda node:sqlite, que não tem o helper
  // .transaction() do better-sqlite3 — mesmo padrão usado no resto inteiro do sistema.
  let sale;
  db.exec('BEGIN');
  try {
    const info = db.prepare(`INSERT INTO direct_sales (day, product_id, product_name, quantity, unit_sale_price_cents, unit_cost_cents, commission_ref_pct, created_by)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(storeLink.todayBr(), productId, p.name, qty, price, p.last_purchase_cost_cents, COMISSAO_REF, actor ? actor.id : null);
    db.prepare(`INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by)
                VALUES (?, 'saida_venda_central', ?, ?, 'Venda direta da central', ?)`)
      .run(productId, -qty, bal - qty, actor ? actor.id : null);
    sale = db.prepare('SELECT * FROM direct_sales WHERE id = ?').get(Number(info.lastInsertRowid));
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  return { sale, balance_after: bal - qty, below_min: price < (Number(p.min_price_cents) || 0) };
}

/** Vendas do mês (YYYY-MM civil BR) + totais com a régua dos 25%. */
function monthView(db, month) {
  const m = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : storeLink.todayBr().slice(0, 7);
  const rows = db.prepare('SELECT * FROM direct_sales WHERE day LIKE ? ORDER BY id DESC').all(`${m}%`);
  const totals = rows.reduce((a, r) => {
    const total = r.quantity * r.unit_sale_price_cents;
    const custo = r.quantity * (r.unit_cost_cents || 0);
    a.qty += r.quantity;
    a.receita_cents += total;
    a.custo_cents += custo;
    return a;
  }, { qty: 0, receita_cents: 0, custo_cents: 0 });
  totals.lucro_bruto_cents = totals.receita_cents - totals.custo_cents;
  totals.ref_comissao_cents = Math.round(totals.receita_cents * COMISSAO_REF);
  totals.ref_sobra_cents = totals.receita_cents - totals.ref_comissao_cents;
  return { month: m, today: storeLink.todayBr(), rows, totals, commission_ref_pct: COMISSAO_REF };
}

/** Só a venda do MESMO dia civil pode ser desfeita (espelha o botão estornar dos kits). */
function voidSale(db, saleId, actor) {
  const sale = db.prepare('SELECT * FROM direct_sales WHERE id = ?').get(saleId);
  if (!sale) throw new Error('venda não encontrada');
  if (sale.day !== storeLink.todayBr()) throw new Error('só dá pra desfazer venda de hoje — pras outras, use Ajuste no Estoque');
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM direct_sales WHERE id = ?').run(saleId);
    const bal = depotBalance(db, sale.product_id);
    db.prepare(`INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by)
                VALUES (?, 'ajuste', ?, ?, 'Estorno de venda direta da central #' || ?, ?)`)
      .run(sale.product_id, sale.quantity, bal + sale.quantity, saleId, actor ? actor.id : null);
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  return { ok: true, restored: sale.quantity, product_id: sale.product_id };
}

module.exports = { catalog, sell, monthView, voidSale, defaultPrice, COMISSAO_REF };
