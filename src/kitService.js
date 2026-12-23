// Kits consignados (Seção 5, "Kits, pedidos e ciclo de reposição"). Fluxo próprio,
// fora do motor genérico de propostas, porque um kit tem itens estruturados (produto +
// quantidade + preço) que não cabem bem numa mensagem de texto livre — aqui a CEO
// monta/ajusta o kit por uma tela, não por chat, o que é mais seguro e determinístico.
//
// SIMPLIFICAÇÃO DOCUMENTADA (ver RELATORIO_FINAL.md): os estados "em preparação" e
// "aguardando aprovação" existem, mas "em andamento" foi fundido com "entregue" e
// "conferido" foi fundido com o próprio ato de aprovar o fechamento.
const db = require('../db');
const { logAudit } = require('./audit');
const { getActivePricingRule } = require('./proposalService');
const { simulatePricing } = require('./pricing');
const documentService = require('./documentService');
const { weightedAverageCostCents } = require('./costCalc');
const notificationService = require('./notificationService');

function getKit(id) {
  const kit = db.prepare('SELECT * FROM kits WHERE id = ?').get(id);
  if (!kit) return null;
  const items = db
    .prepare(`SELECT ki.*, p.name as product_name FROM kit_items ki JOIN products p ON p.id = ki.product_id WHERE ki.kit_id = ?`)
    .all(id);
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(kit.reseller_id);
  return { ...kit, items, reseller };
}

function listKits({ resellerId, status } = {}) {
  // Totais por kit na mesma consulta: depois do fechamento o saldo do item (quantity_available)
  // e zerado e a devolucao fica registrada em quantity_returned — sem estas colunas o extrato
  // do kit encerrado mostra "nada para devolver" para quem olha o historico.
  let sql = `SELECT k.*, r.name as reseller_name,
      (SELECT COALESCE(SUM(ki.quantity_delivered),0) FROM kit_items ki WHERE ki.kit_id = k.id) as items_delivered,
      (SELECT COALESCE(SUM(ki.quantity_confirmed_sold),0) FROM kit_items ki WHERE ki.kit_id = k.id) as items_sold,
      (SELECT COALESCE(SUM(ki.quantity_available),0) FROM kit_items ki WHERE ki.kit_id = k.id) as items_available,
      (SELECT COALESCE(SUM(ki.quantity_pending_closure),0) FROM kit_items ki WHERE ki.kit_id = k.id) as items_pending,
      (SELECT COALESCE(SUM(ki.quantity_returned),0) FROM kit_items ki WHERE ki.kit_id = k.id) as items_returned,
      (SELECT COALESCE(SUM(ki.quantity_kept_by_reseller + ki.quantity_damaged + ki.quantity_lost),0) FROM kit_items ki WHERE ki.kit_id = k.id) as items_write_off,
      (SELECT COALESCE(SUM(ki.quantity_confirmed_sold * ki.unit_sale_price_cents),0) FROM kit_items ki WHERE ki.kit_id = k.id) as sold_value_cents,
      (SELECT COALESCE(SUM(ki.quantity_returned * ki.unit_sale_price_cents),0) FROM kit_items ki WHERE ki.kit_id = k.id) as returned_value_cents,
      (SELECT COALESCE(SUM(ki.quantity_available * ki.unit_sale_price_cents),0) FROM kit_items ki WHERE ki.kit_id = k.id) as available_value_cents,
      (SELECT COALESCE(SUM(ki.quantity_pending_closure * ki.unit_sale_price_cents),0) FROM kit_items ki WHERE ki.kit_id = k.id) as pending_value_cents,
      (SELECT COALESCE(SUM(kc.total_commission_cents),0) FROM kit_closures kc WHERE kc.kit_id = k.id) as closure_commission_cents,
      (SELECT COALESCE(SUM(kc.total_due_to_sexs_cents),0) FROM kit_closures kc WHERE kc.kit_id = k.id) as closure_due_cents,
      (SELECT COALESCE(SUM(rp.amount_cents),0) FROM receivable_payments rp WHERE rp.kit_id = k.id) as received_cents
    FROM kits k JOIN resellers r ON r.id = k.reseller_id WHERE 1=1`;
  const params = [];
  if (resellerId) { sql += ' AND k.reseller_id = ?'; params.push(resellerId); }
  if (status) { sql += ' AND k.status = ?'; params.push(status); }
  sql += ' ORDER BY k.id DESC';
  const rows = db.prepare(sql).all(...params);
  // Pagamento da comissão do kit: a tabela já existiu em dois formatos (created_at /
  // paid_at), então descobrir a coluna antes de ordenar — sem isso a listagem inteira
  // quebraria num banco recém-migrado.
  try {
    const cols = db.prepare('PRAGMA table_info(commission_payments)').all().map((c) => c.name);
    if (cols.length) {
      const dateCol = cols.includes('paid_at') ? 'paid_at' : (cols.includes('created_at') ? 'created_at' : null);
      if (dateCol) {
        const agg = {};
        db.prepare(`SELECT kit_id, SUM(amount_cents) AS paid_cents, MAX(${dateCol}) AS paid_at
                    FROM commission_payments GROUP BY kit_id`).all()
          .forEach((a) => { agg[a.kit_id] = a; });
        rows.forEach((r) => {
          r.commission_paid_cents = agg[r.id] ? agg[r.id].paid_cents : 0;
          r.commission_paid_at = agg[r.id] ? agg[r.id].paid_at : null;
        });
      }
    }
  } catch (e) { /* tabela ainda não criada: kits sem flag de pagamento */ }
  // Dinheiro que ainda está no meio do caminho, calculado aqui para a tela não ter que
  // chamar mais quatro rotas para chegar nos mesmos números.
  rows.forEach((r) => {
    r.commission_due_cents = Math.max(0, (r.closure_commission_cents || 0) - (r.commission_paid_cents || 0));
    r.receivable_open_cents = Math.max(0, (r.closure_due_cents || 0) - (r.received_cents || 0));
  });
  return rows;
}

function companyAvailableBalance(productId) {
  // Quantidades sao gravadas com sinal (entrega_kit -2, entrada_compra +5), mas o historico
  // tambem contem linhas antigas em valor absoluto. Normalizar por tipo deixa o saldo igual ao
  // exibido em Produtos/Estoque (SUM(quantity)) e evita dupla negacao em ajuste_negativo.
  const row = db.prepare(`
    SELECT COALESCE(SUM(
      CASE WHEN type IN ('entrada', 'entrada_compra', 'devolucao', 'entrada_devolucao', 'retorno_kit', 'ajuste_positivo') THEN ABS(quantity)
           WHEN type IN ('saida', 'entrega_kit', 'ajuste_negativo') THEN -ABS(quantity)
           ELSE quantity END
    ), 0) as bal 
    FROM stock_movements 
    WHERE product_id = ?
  `).get(productId);
  return row.bal;
}

function companyReservedBalance(productId) {
  // Reservado não afeta o cálculo de livre (conceito: Livre = Físico)
  return 0;
}

/** Saldo realmente livre para reservar em um NOVO kit: físico menos o que já está
 * reservado por outros kits aprovados/em preparação ainda não entregues (Correção
 * Seção 6 — evita que dois kits sejam aprovados contra o mesmo saldo físico). */
function companyFreeForReservation(productId) {
  return companyAvailableBalance(productId) - companyReservedBalance(productId);
}

/** Garante que existam `qty` unidades reservadas para (kit, produto) e devolve quanto criou.
 * Uma linha acrescentada DEPOIS da aprovação (rota administrativa de acréscimo) entrava sem
 * reserva, e a entrega conferia reserva linha por linha — o kit ficava travado em "reserva
 * inconsistente" exatamente no dia de sair, com erro que mandava falar com o suporte. Aqui a
 * reserva é criada na hora, desde que o saldo da empresa cubra; se não cobrir, o erro diz
 * quantas unidades faltam. */
function ensureStockReservation(kitId, productId, qty) {
  const ativa = db.prepare(`
    SELECT COALESCE(SUM(quantity),0) as r FROM stock_reservations
    WHERE kit_id = ? AND product_id = ? AND status = 'ativa'
  `).get(kitId, productId).r;
  const falta = (qty || 0) - ativa;
  if (falta <= 0) return 0;
  const balanco = companyAvailableBalance(productId);
  if (balanco < falta) {
    const nome = db.prepare('SELECT name FROM products WHERE id = ?').get(productId);
    throw new Error(`Estoque insuficiente de "${(nome && nome.name) || ('produto #' + productId)}": há ${balanco} un. na empresa e faltam ${falta} un. para este kit.`);
  }
  db.prepare(`INSERT INTO stock_reservations (product_id, kit_id, quantity, status) VALUES (?,?,?,'ativa')`)
    .run(productId, kitId, falta);
  return falta;
}

function lastKnownUnitCost(productId) {
  const row = db.prepare('SELECT unit_cost_cents FROM stock_lots WHERE product_id = ? ORDER BY id DESC LIMIT 1').get(productId);
  return row ? row.unit_cost_cents : null;
}

/** Diego sugere um kit: lista de {product_id, quantity}. Preço de venda é calculado pela
 * política de preço vigente a partir do último custo conhecido do produto, a menos que
 * a CEO ajuste manualmente na aprovação. */
function suggestKit({ resellerId, items, userId }) {
  const reseller = db.prepare('SELECT * FROM resellers WHERE id = ?').get(resellerId);
  if (!reseller) throw new Error('Revendedora não encontrada.');
  if (!items || items.length === 0) throw new Error('O kit precisa ter pelo menos um item.');

  const rule = getActivePricingRule();
  const cycleRow = db.prepare('SELECT COALESCE(MAX(cycle_number),0) as m FROM kits WHERE reseller_id = ?').get(resellerId);
  const cycleNumber = cycleRow.m + 1;

  const preparedItems = items.map((it) => {
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(it.product_id);
    if (!product) throw new Error(`Produto #${it.product_id} não encontrado.`);
    if (!it.quantity || it.quantity <= 0) throw new Error(`Quantidade inválida para "${product.name}".`);
    const cost = lastKnownUnitCost(it.product_id);
    if (!cost) throw new Error(`"${product.name}" ainda não tem custo registrado (nenhuma compra de estoque). Registre uma compra antes de sugerir este item.`);
    
    // Se unit_sale_price_cents foi fornecido, usar ele; senão calcular
    let unit_sale_price_cents;
    if (it.unit_sale_price_cents) {
      unit_sale_price_cents = it.unit_sale_price_cents;
    } else {
      const pricing = simulatePricing(cost, rule);
      unit_sale_price_cents = pricing.current_price_cents;
    }
    
    const free = companyFreeForReservation(it.product_id);
    return {
      product_id: it.product_id, product_name: product.name, quantity: it.quantity,
      unit_sale_price_cents: unit_sale_price_cents, available_now: free,
      sufficient_stock: free >= it.quantity,
    };
  });

  db.exec('BEGIN');
  try {
    const kitInfo = db
      .prepare('INSERT INTO kits (reseller_id, cycle_number, status, created_by) VALUES (?,?,?,?)')
      .run(resellerId, cycleNumber, 'sugerido', userId);
    const kitId = kitInfo.lastInsertRowid;
    for (const it of preparedItems) {
      db.prepare(
        `INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents) VALUES (?,?,?,?)`
      ).run(kitId, it.product_id, it.quantity, it.unit_sale_price_cents);
    }
    logAudit({ actorUserId: userId, actorLabel: 'Diego (sugestão)', action: 'kit.suggested', entityType: 'kit', entityId: kitId, details: { reseller_id: resellerId, items: preparedItems } });
    db.exec('COMMIT');
    return getKit(kitId);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function approveKit(kitId, ceoUser) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (kit.status !== 'sugerido') throw new Error(`Kit já está em status "${kit.status}".`);

  db.exec('BEGIN');
  try {
    for (const item of kit.items) {
      const free = companyFreeForReservation(item.product_id);
      if (free < item.quantity_suggested) {
        throw new Error(`Estoque insuficiente de "${item.product_name}": livre para reserva ${free} (já há reserva de outros kits), sugerido ${item.quantity_suggested}.`);
      }
    }
    for (const item of kit.items) {
      db.prepare('INSERT INTO stock_reservations (product_id, kit_id, quantity, status) VALUES (?,?,?,\'ativa\')')
        .run(item.product_id, kitId, item.quantity_suggested);
    }
    db.prepare(`UPDATE kits SET status = 'aprovado', approved_by = ?, approved_at = datetime('now') WHERE id = ?`).run(ceoUser.id, kitId);
    
    // Dar baixa automática nos pedidos pendentes da revendedora
    for (const item of kit.items) {
      let kitQuantity = item.quantity_suggested;
      
      const pendingOrders = db.prepare(`
        SELECT id, quantity_requested 
        FROM reseller_orders 
        WHERE reseller_id = ? 
          AND product_id = ? 
          AND status = 'pendente'
        ORDER BY created_at ASC
      `).all(kit.reseller_id, item.product_id);
      
      for (const order of pendingOrders) {
        if (kitQuantity <= 0) break;
        
        const quantityToFulfill = Math.min(kitQuantity, order.quantity_requested);
        const remainingQuantity = order.quantity_requested - quantityToFulfill;
        
        if (remainingQuantity === 0) {
          // Pedido totalmente atendido - marcar como atendido
          db.prepare(`
            UPDATE reseller_orders 
            SET status = 'atendido',
                updated_at = datetime('now')
            WHERE id = ?
          `).run(order.id);
        } else {
          // Pedido parcialmente atendido - reduzir quantidade pendente
          db.prepare(`
            UPDATE reseller_orders 
            SET quantity_requested = ?,
                updated_at = datetime('now')
            WHERE id = ?
          `).run(remainingQuantity, order.id);
        }
        
        kitQuantity -= quantityToFulfill;
      }
    }
    
    logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.approved', entityType: 'kit', entityId: kitId, details: { reserved: kit.items.map(i => ({ product_id: i.product_id, quantity: i.quantity_suggested })) } });
    db.exec('COMMIT');
    return getKit(kitId);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function releaseReservations(kitId, ceoUser, reason) {
  db.prepare(`UPDATE stock_reservations SET status = 'liberada', released_at = datetime('now') WHERE kit_id = ? AND status = 'ativa'`).run(kitId);
  logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.reservation_released', entityType: 'kit', entityId: kitId, details: { reason } });
}

function rejectKit(kitId, ceoUser, reason) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (kit.status !== 'sugerido') throw new Error(`Kit já está em status "${kit.status}".`);
  db.prepare(`UPDATE kits SET status = 'rejeitado' WHERE id = ?`).run(kitId);
  logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.rejected', entityType: 'kit', entityId: kitId, details: { reason } });
  return getKit(kitId);
}

/** Cancela um kit já aprovado (mas ainda não entregue), liberando a reserva de
 * estoque corretamente — sem isso, o estoque ficaria "preso" para sempre. */
function cancelApprovedKit(kitId, ceoUser, reason) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (!['aprovado', 'em_preparacao'].includes(kit.status)) throw new Error(`Só é possível cancelar um kit aprovado ainda não entregue (status atual: "${kit.status}").`);
  db.exec('BEGIN');
  try {
    releaseReservations(kitId, ceoUser, reason || 'Kit cancelado antes da entrega.');
    db.prepare(`UPDATE kits SET status = 'rejeitado' WHERE id = ?`).run(kitId);
    db.exec('COMMIT');
    return getKit(kitId);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function startPreparation(kitId, ceoUser) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (kit.status !== 'aprovado') throw new Error(`Kit já está em status "${kit.status}".`);
  db.prepare(`UPDATE kits SET status = 'em_preparacao' WHERE id = ?`).run(kitId);
  logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.preparation_started', entityType: 'kit', entityId: kitId });
  return getKit(kitId);
}

/** Confirma a entrega física: converte a reserva em saída real de estoque (a
 * reserva já garantia que este saldo não seria usado por outro kit) e credita o
 * saldo consignado no kit, tudo em uma transação. */
function confirmDelivery(kitId, ceoUser) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (!['aprovado', 'em_preparacao'].includes(kit.status)) throw new Error(`Kit já está em status "${kit.status}".`);

  db.exec('BEGIN');
  try {
    for (const item of kit.items) {
      // Linha que entrou depois da aprovação chega sem reserva; aqui ela é completada.
      // Se o saldo da empresa não cobrir, ensureStockReservation diz quantas unidades faltam.
      ensureStockReservation(kitId, item.product_id, item.quantity_suggested);
      const available = companyAvailableBalance(item.product_id);
      const newBalance = available - item.quantity_suggested;
      db.prepare(
        `INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by)
         VALUES (?, 'entrega_kit', ?, ?, ?, ?)`
      ).run(item.product_id, -item.quantity_suggested, newBalance, `Entrega do kit #${kitId}`, ceoUser.id);

      db.prepare(
        `UPDATE kit_items SET quantity_delivered = ?, quantity_available = ? WHERE id = ?`
      ).run(item.quantity_suggested, item.quantity_suggested, item.id);
    }
    db.prepare(`UPDATE stock_reservations SET status = 'convertida', released_at = datetime('now') WHERE kit_id = ? AND status = 'ativa'`).run(kitId);
    db.prepare(`UPDATE kits SET status = 'entregue', delivered_at = datetime('now') WHERE id = ?`).run(kitId);
    logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.delivered', entityType: 'kit', entityId: kitId });

    const productNames = {};
    for (const item of kit.items) productNames[item.product_id] = item.product_name;
    documentService.generateDeliveryDocument(kit, kit.reseller, kit.items, productNames, ceoUser.id);

    db.exec('COMMIT');
    return getKit(kitId);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Revendedora informa uma venda de um item do kit. Nunca deixa vender além do saldo. */
function informSale({ kitItemId, quantity, resellerUser }) {
  const item = db.prepare('SELECT * FROM kit_items WHERE id = ?').get(kitItemId);
  if (!item) throw new Error('Item de kit não encontrado.');
  const kit = getKit(item.kit_id);
  if (kit.reseller_id !== resellerUser.reseller_id) throw new Error('Este kit não pertence a você.');
  if (!['entregue', 'aguardando_fechamento'].includes(kit.status)) throw new Error(`Este kit está em status "${kit.status}" e não aceita novas vendas informadas.`);
  if (!quantity || quantity <= 0) throw new Error('Quantidade inválida.');
  if (quantity > item.quantity_available) {
    throw new Error(`Você não pode informar a venda de ${quantity} unidades: só há ${item.quantity_available} disponíveis neste item.`);
  }

  db.exec('BEGIN');
  try {
    const saleInfo = db
      .prepare('INSERT INTO kit_sales (kit_item_id, quantity, unit_price_cents, created_by) VALUES (?,?,?,?)')
      .run(kitItemId, quantity, item.unit_sale_price_cents, resellerUser.id);
    db.prepare(
      'UPDATE kit_items SET quantity_available = quantity_available - ?, quantity_pending_closure = quantity_pending_closure + ? WHERE id = ?'
    ).run(quantity, quantity, kitItemId);
    logAudit({ actorUserId: resellerUser.id, actorLabel: 'Revendedora', action: 'kit_sale.informed', entityType: 'kit_sale', entityId: saleInfo.lastInsertRowid, details: { kit_item_id: kitItemId, quantity } });
    notificationService.notify({
      recipientRole: 'ceo', type: 'kit_sale.informed', entityType: 'kit_sale', entityId: saleInfo.lastInsertRowid,
      message: `${kit.reseller.name} informou venda de ${quantity}x ${(kit.items.find(i => i.id === kitItemId) || {}).product_name || 'produto'} no kit #${kit.id}.`,
    });
    db.exec('COMMIT');
    return db.prepare('SELECT * FROM kit_sales WHERE id = ?').get(saleInfo.lastInsertRowid);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** CEO rejeita/corrige uma venda informada: devolve o saldo ao item sem duplicar nada. */
function decideSale(kitSaleId, action, ceoUser, note) {
  const sale = db.prepare('SELECT * FROM kit_sales WHERE id = ?').get(kitSaleId);
  if (!sale) throw new Error('Venda informada não encontrada.');
  if (sale.status !== 'informada') throw new Error(`Esta venda já está em status "${sale.status}".`);

  db.exec('BEGIN');
  try {
    if (action === 'rejeitar') {
      db.prepare('UPDATE kit_items SET quantity_pending_closure = quantity_pending_closure - ?, quantity_available = quantity_available + ? WHERE id = ?')
        .run(sale.quantity, sale.quantity, sale.kit_item_id);
      db.prepare(`UPDATE kit_sales SET status = 'rejeitada', decided_by = ?, decided_at = datetime('now'), note = ? WHERE id = ?`).run(ceoUser.id, note || null, kitSaleId);
      logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit_sale.rejected', entityType: 'kit_sale', entityId: kitSaleId, details: { note } });
    } else if (action === 'confirmar') {
      db.prepare('UPDATE kit_items SET quantity_pending_closure = quantity_pending_closure - ?, quantity_confirmed_sold = quantity_confirmed_sold + ? WHERE id = ?')
        .run(sale.quantity, sale.quantity, sale.kit_item_id);
      db.prepare(`UPDATE kit_sales SET status = 'confirmada', decided_by = ?, decided_at = datetime('now') WHERE id = ?`).run(ceoUser.id, kitSaleId);
      logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit_sale.confirmed', entityType: 'kit_sale', entityId: kitSaleId });
    } else {
      throw new Error('Ação inválida.');
    }
    db.exec('COMMIT');
    return db.prepare('SELECT * FROM kit_sales WHERE id = ?').get(kitSaleId);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Sugestão inicial de conferência: pré-preenche com o que já está informado no
 * sistema (ponto de partida, não decisão automática — a CEO confere fisicamente e
 * pode mudar qualquer número antes de salvar). */
function getReconciliationDraft(kitId) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  return kit.items.map((item) => {
    const existing = db.prepare('SELECT * FROM kit_item_reconciliations WHERE kit_item_id = ?').get(item.id);
    if (existing) return { ...existing, product_name: item.product_name, quantity_delivered: item.quantity_delivered };
    const alreadyAccounted = item.quantity_confirmed_sold + item.quantity_pending_closure; // confirmada + informada
    return {
      kit_item_id: item.id, product_name: item.product_name, quantity_delivered: item.quantity_delivered,
      quantity_sold_confirmed: alreadyAccounted,
      quantity_returned: item.quantity_available, // sugestão: o que sobrou no saldo informado
      quantity_kept_authorized: 0, quantity_damaged: 0, quantity_lost: 0, quantity_divergence: 0,
      note: null, finalized: 0,
    };
  });
}

/** Salva (ou atualiza) a conferência física de um item — pode ser chamada várias
 * vezes antes de finalizar. Valida a equação de fechamento (Correção Seção 5):
 * entregue = vendido + devolvido + mantido + danificado + perdido + divergência.
 * Divergência exige observação — não pode ficar "sem tratamento". */
function saveReconciliationItem({ kitId, kitItemId, values, ceoUser }) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (kit.status !== 'aguardando_fechamento') throw new Error(`Kit está em status "${kit.status}" — só é possível conferir um kit aguardando fechamento.`);
  const item = kit.items.find((i) => i.id === kitItemId);
  if (!item) throw new Error('Item não pertence a este kit.');

  const v = {
    sold: Number(values.quantity_sold_confirmed) || 0,
    returned: Number(values.quantity_returned) || 0,
    kept: Number(values.quantity_kept_authorized) || 0,
    damaged: Number(values.quantity_damaged) || 0,
    lost: Number(values.quantity_lost) || 0,
    divergence: Number(values.quantity_divergence) || 0,
  };
  const sum = v.sold + v.returned + v.kept + v.damaged + v.lost + v.divergence;
  if (sum !== item.quantity_delivered) {
    throw new Error(`A soma (${sum}) não bate com o total entregue (${item.quantity_delivered}) de "${item.product_name}". Diferença: ${item.quantity_delivered - sum}.`);
  }
  if (v.divergence > 0 && !values.note) {
    throw new Error(`Há ${v.divergence} unidade(s) em divergência de "${item.product_name}" — explique na observação antes de salvar (a divergência não pode ficar sem tratamento).`);
  }

  const existing = db.prepare('SELECT id FROM kit_item_reconciliations WHERE kit_item_id = ?').get(kitItemId);
  if (existing) {
    db.prepare(`UPDATE kit_item_reconciliations SET quantity_sold_confirmed=?, quantity_returned=?, quantity_kept_authorized=?, quantity_damaged=?, quantity_lost=?, quantity_divergence=?, note=?, updated_at=datetime('now') WHERE id=?`)
      .run(v.sold, v.returned, v.kept, v.damaged, v.lost, v.divergence, values.note || null, existing.id);
  } else {
    db.prepare(`INSERT INTO kit_item_reconciliations (kit_id, kit_item_id, quantity_sold_confirmed, quantity_returned, quantity_kept_authorized, quantity_damaged, quantity_lost, quantity_divergence, note, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(kitId, kitItemId, v.sold, v.returned, v.kept, v.damaged, v.lost, v.divergence, values.note || null, ceoUser.id);
  }
  logAudit({ actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.reconciliation_saved', entityType: 'kit_item', entityId: kitItemId, details: v });
  return getReconciliationDraft(kitId).find((r) => r.kit_item_id === kitItemId);
}

function reopenClosure(kitId, actorUser) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (kit.reseller_id !== actorUser.reseller_id) throw new Error('Este kit não pertence a você.');
  if (kit.status !== 'aguardando_fechamento') throw new Error(`Só é possível reabrir kits aguardando fechamento. Este está em "${kit.status}".`);
  // A conferência ainda é apenas um rascunho. Removê-la evita fechar com dados antigos.
  db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_id = ?').run(kitId);
  db.prepare("UPDATE kits SET status = 'entregue', closure_requested_at = NULL WHERE id = ?").run(kitId);
  logAudit({ actorUserId: actorUser.id, actorLabel: 'Revendedora', action: 'kit.closure_reopened', entityType: 'kit', entityId: kitId });
  return getKit(kitId);
}

function requestClosure(kitId, actorUser) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (kit.status !== 'entregue') throw new Error(`Kit já está em status "${kit.status}".`);
  db.prepare(`UPDATE kits SET status = 'aguardando_fechamento', closure_requested_at = datetime('now') WHERE id = ?`).run(kitId);
  logAudit({ actorUserId: actorUser.id, actorLabel: actorUser.role === 'ceo' ? 'CEO' : 'Revendedora', action: 'kit.closure_requested', entityType: 'kit', entityId: kitId });
  notificationService.notify({ recipientRole: 'ceo', type: 'kit.closure_requested', entityType: 'kit', entityId: kitId, message: `Kit #${kitId} (${kit.reseller.name}) está aguardando conferência e fechamento.` });
  return getKit(kitId);
}

/** Fechamento mensal: SÓ finaliza depois que TODO item tem uma conferência física
 * salva e balanceada (Correção Seção 5) — nunca presume que "não vendido" significa
 * "devolvido". Confirma vendas pelo número conferido fisicamente (reconciliando com
 * o que já estava informado — inclusive achando venda não informada), devolve ao
 * estoque só o que foi realmente devolvido, calcula CMV/comissão/valor devido e
 * consolida exatamente uma vez. */
function approveClosure(kitId, ceoUser) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (kit.status !== 'aguardando_fechamento') throw new Error(`Kit já está em status "${kit.status}".`);
  const already = db.prepare('SELECT id FROM kit_closures WHERE kit_id = ?').get(kitId);
  if (already) throw new Error('Este kit já foi fechado — o fechamento só pode ocorrer uma vez.');

  const reconciliations = db.prepare('SELECT * FROM kit_item_reconciliations WHERE kit_id = ?').all(kitId);
  const missing = kit.items.filter((item) => !reconciliations.some((r) => r.kit_item_id === item.id));
  if (missing.length > 0) {
    throw new Error(`Ainda falta a conferência física de: ${missing.map((i) => i.product_name).join(', ')}. Salve a conferência de cada item antes de fechar.`);
  }
  for (const item of kit.items) {
    const r = reconciliations.find((x) => x.kit_item_id === item.id);
    const sum = r.quantity_sold_confirmed + r.quantity_returned + r.quantity_kept_authorized + r.quantity_damaged + r.quantity_lost + r.quantity_divergence;
    if (sum !== item.quantity_delivered) {
      throw new Error(`Conferência de "${item.product_name}" não bate mais com o total entregue — refaça antes de fechar.`);
    }
  }

  const rule = getActivePricingRule();
  const commissionPct = kit.reseller.commission_pct != null ? kit.reseller.commission_pct : rule.commission_pct;

  db.exec('BEGIN');
  try {
    let itemsReturned = 0;
    const cogsPerItem = {};
    const writeOffPerItem = {};
    for (const item of kit.items) {
      const r = reconciliations.find((x) => x.kit_item_id === item.id);
      const alreadyAccounted = item.quantity_confirmed_sold + item.quantity_pending_closure; // confirmada + informada

      if (r.quantity_sold_confirmed < item.quantity_confirmed_sold) {
        // A CEO está reduzindo abaixo do que já foi CONFIRMADO individualmente — isso
        // exige desfazer uma confirmação específica antes, não é ajustável aqui.
        throw new Error(`Conferência de "${item.product_name}" está abaixo do que já foi confirmado (${item.quantity_confirmed_sold}). Rejeite a venda específica antes, pelo painel de vendas pendentes.`);
      }
      // Confirma todas as vendas ainda "informada" deste item.
      const pendingSales = db.prepare(`SELECT * FROM kit_sales WHERE kit_item_id = ? AND status = 'informada'`).all(item.id);
      let confirmedFromInformed = 0;
      for (const sale of pendingSales) {
        db.prepare(`UPDATE kit_sales SET status = 'confirmada', decided_by = ?, decided_at = datetime('now'), note = 'Confirmada na conferência física do fechamento.' WHERE id = ?`)
          .run(ceoUser.id, sale.id);
        confirmedFromInformed += sale.quantity;
      }
      const newConfirmedTotal = item.quantity_confirmed_sold + confirmedFromInformed;
      const extraFound = r.quantity_sold_confirmed - newConfirmedTotal; // venda encontrada na conferência, não informada antes
      if (extraFound > 0) {
        db.prepare(`INSERT INTO kit_sales (kit_item_id, quantity, unit_price_cents, status, created_by, decided_by, decided_at, note) VALUES (?,?,?,'confirmada',?,?,datetime('now'),'Venda não informada, encontrada na conferência física.')`)
          .run(item.id, extraFound, item.unit_sale_price_cents, ceoUser.id, ceoUser.id);
      }

      db.prepare(`UPDATE kit_items SET quantity_confirmed_sold = ?, quantity_pending_closure = 0, quantity_available = 0, quantity_returned = ?, quantity_kept_by_reseller = ?, quantity_damaged = ?, quantity_lost = ? WHERE id = ?`)
        .run(r.quantity_sold_confirmed, r.quantity_returned, r.quantity_kept_authorized, r.quantity_damaged, r.quantity_lost, item.id);

      if (r.quantity_returned > 0) {
        const available = companyAvailableBalance(item.product_id);
        const newBalance = available + r.quantity_returned;
        db.prepare(
          `INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by)
           VALUES (?, 'devolucao', ?, ?, ?, ?)`
        ).run(item.product_id, r.quantity_returned, newBalance, `Devolução conferida fisicamente no fechamento do kit #${kitId}`, ceoUser.id);
        itemsReturned += r.quantity_returned;
      }

      const writeOffQty = r.quantity_damaged + r.quantity_lost;
      if (writeOffQty > 0) {
        // Danificado/perdido não volta ao saldo disponível (já saiu fisicamente na
        // entrega e não retorna), mas precisa ficar auditável e pesar no resultado
        // financeiro — sem isso, o custo desaparece sem rastro (Correção, checklist 15).
        const currentBalance = companyAvailableBalance(item.product_id);
        db.prepare(
          `INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by)
           VALUES (?, 'ajuste', 0, ?, ?, ?)`
        ).run(item.product_id, currentBalance, `${r.quantity_damaged} danificada(s) + ${r.quantity_lost} perdida(s) — baixa definitiva no fechamento do kit #${kitId}`, ceoUser.id);
        writeOffPerItem[item.id] = Math.round(writeOffQty * weightedAverageCostCents(item.product_id));
      }

      cogsPerItem[item.id] = Math.round(r.quantity_sold_confirmed * weightedAverageCostCents(item.product_id));
      db.prepare('UPDATE kit_item_reconciliations SET finalized = 1 WHERE id = ?').run(r.id);
    }

    const confirmedSales = db.prepare(
      `SELECT ks.* FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id WHERE ki.kit_id = ? AND ks.status = 'confirmada'`
    ).all(kitId);
    const totalSoldCents = confirmedSales.reduce((sum, s) => sum + s.quantity * s.unit_price_cents, 0);
    const totalCommissionCents = Math.round(totalSoldCents * commissionPct);
    const totalDueCents = totalSoldCents - totalCommissionCents;
    const totalCogsCents = Object.values(cogsPerItem).reduce((s, c) => s + c, 0);
    const totalWriteOffCents = Object.values(writeOffPerItem).reduce((s, c) => s + c, 0);
    const grossProfitCents = totalSoldCents - totalCogsCents - totalCommissionCents - totalWriteOffCents;

    db.prepare(
      `INSERT INTO kit_closures (kit_id, total_sold_confirmed_cents, total_commission_cents, total_due_to_sexs_cents, cost_of_goods_sold_cents, gross_profit_cents, write_off_cost_cents, items_returned_to_stock, approved_by)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(kitId, totalSoldCents, totalCommissionCents, totalDueCents, totalCogsCents, grossProfitCents, totalWriteOffCents, itemsReturned, ceoUser.id);

    db.prepare(`UPDATE kits SET status = 'encerrado', closed_at = datetime('now') WHERE id = ?`).run(kitId);

    documentService.createDocument({
      resellerId: kit.reseller_id, type: 'fechamento', referenceId: kitId, userId: ceoUser.id,
      content: renderClosureDocument(kit, reconciliations, { totalSoldCents, totalCommissionCents, totalDueCents, totalCogsCents, grossProfitCents }),
    });

    logAudit({
      actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.closed', entityType: 'kit', entityId: kitId,
      details: { total_sold_cents: totalSoldCents, total_commission_cents: totalCommissionCents, total_due_cents: totalDueCents, cogs_cents: totalCogsCents, gross_profit_cents: grossProfitCents, items_returned: itemsReturned },
    });

    db.exec('COMMIT');
    return { kit: getKit(kitId), closure: db.prepare('SELECT * FROM kit_closures WHERE kit_id = ?').get(kitId) };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function renderClosureDocument(kit, reconciliations, totals) {
  const fmt = (c) => 'R$ ' + (c/100).toFixed(2);
  const lines = [
    `DOCUMENTO DE FECHAMENTO — KIT #${kit.id} (ciclo ${kit.cycle_number})`, ``,
    `Revendedora: ${kit.reseller.name}`,
    `Data do fechamento: ${new Date().toLocaleString('pt-BR')}`, ``,
    `Conferência física por item:`,
  ];
  for (const item of kit.items) {
    const r = reconciliations.find((x) => x.kit_item_id === item.id);
    lines.push(`- ${item.product_name}: entregue ${item.quantity_delivered} = vendido ${r.quantity_sold_confirmed} + devolvido ${r.quantity_returned} + mantido ${r.quantity_kept_authorized} + danificado ${r.quantity_damaged} + perdido ${r.quantity_lost} + divergência ${r.quantity_divergence}${r.note ? ` (obs: ${r.note})` : ''}`);
  }
  lines.push('', `Faturamento confirmado: ${fmt(totals.totalSoldCents)}`, `Custo das mercadorias vendidas: ${fmt(totals.totalCogsCents)}`,
    `Comissão gerada: ${fmt(totals.totalCommissionCents)}`, `Valor a receber da revendedora: ${fmt(totals.totalDueCents)}`,
    `Lucro bruto: ${fmt(totals.grossProfitCents)}`);
  return lines.join('\n');
}

function pendingSalesForReview({ kitId } = {}) {
  let sql = `SELECT ks.*, ki.kit_id, p.name as product_name FROM kit_sales ks
             JOIN kit_items ki ON ki.id = ks.kit_item_id JOIN products p ON p.id = ki.product_id
             WHERE ks.status = 'informada'`;
  const params = [];
  if (kitId) { sql += ' AND ki.kit_id = ?'; params.push(kitId); }
  sql += ' ORDER BY ks.id';
  return db.prepare(sql).all(...params);
}

/** CEO/Marina veem o ranking completo (todos os nomes e valores).
 * FASE 10.5 — CORREÇÃO: filtra revendedoras inativas. Antes incluía desativadas
 * no ranking, o que era inconsistente com o status "inativa" setado por Marina. */
function rankingFull() {
  return db.prepare(`
    SELECT r.id as reseller_id, r.name, COALESCE(SUM(ks.quantity * ks.unit_price_cents), 0) as total_cents
    FROM resellers r
    LEFT JOIN kits k ON k.reseller_id = r.id
    LEFT JOIN kit_items ki ON ki.kit_id = k.id
    LEFT JOIN kit_sales ks ON ks.kit_item_id = ki.id AND ks.status IN ('confirmada','informada')
    WHERE r.status = 'ativa'
    GROUP BY r.id ORDER BY total_cents DESC
  `).all();
}

/** Revendedora só enxerga a própria posição, nunca os nomes/valores das outras
 * (privacidade exigida na Seção 5). */
function rankingForReseller(resellerId) {
  const full = rankingFull();
  const idx = full.findIndex((r) => r.reseller_id === resellerId);
  if (idx === -1) return null;
  return { position: idx + 1, total_resellers: full.length, my_total_cents: full[idx].total_cents };
}

/** Acréscimo a um kit que já foi entregue (ou está aguardando fechamento): a unidade
 * sai do estoque físico da empresa e entra no saldo consignado do kit. Se o produto já
 * estiver no kit, a quantidade é somada ao item existente (mesmo preço de venda), para
 * não duplicar linha nem criar preço divergente. Nao reemite o termo de entrega (decisao da CEO
 * em 26/11) — o acrescimo entra sem exigir nova assinatura. */
function addDeliveredItem({ kitId, productId, quantity, actorUser, note }) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (!['entregue', 'aguardando_fechamento'].includes(kit.status)) {
    throw new Error(`Acrescentar unidade avulsa só faz sentido em kit já entregue. Este está "${kit.status}".`);
  }
  if (db.prepare('SELECT id FROM kit_closures WHERE kit_id = ?').get(kitId)) throw new Error('Este kit já foi fechado.');

  const qty = Math.trunc(Number(quantity));
  if (!qty || qty <= 0) throw new Error('Quantidade inválida.');
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(productId));
  if (!product) throw new Error('Produto não encontrado.');
  if (!product.active) throw new Error(`"${product.name}" está inativo no catálogo.`);

  const free = companyAvailableBalance(product.id);
  if (free < qty) throw new Error(`Estoque insuficiente de "${product.name}": há ${free} unidade(s) em mãos e o acréscimo pede ${qty}.`);

  const existing = db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(kitId, product.id);
  const priceCents = existing ? existing.unit_sale_price_cents : (product.ideal_price_cents || product.min_price_cents || 0);
  if (!priceCents) throw new Error(`"${product.name}" ainda não tem preço de venda definido — defina na aba de preços antes.`);
  const reason = `Acréscimo à entrega do kit #${kitId}${note ? ` — ${String(note).trim().slice(0, 120)}` : ''}`;

  db.exec('BEGIN');
  try {
    let kitItemId;
    if (existing) {
      db.prepare(`UPDATE kit_items SET quantity_suggested = quantity_suggested + ?, quantity_delivered = quantity_delivered + ?, quantity_available = quantity_available + ? WHERE id = ?`)
        .run(qty, qty, qty, existing.id);
      kitItemId = existing.id;
    } else {
      const info = db.prepare(`INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents, quantity_delivered, quantity_available) VALUES (?,?,?,?,?,?)`)
        .run(kitId, product.id, qty, priceCents, qty, qty);
      kitItemId = info.lastInsertRowid;
    }
    db.prepare(`INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?, 'entrega_kit', ?, ?, ?, ?)`)
      .run(product.id, -qty, free - qty, reason, actorUser.id);
    // O item novo/alterado muda a contagem: a conferência salva deste item deixa de valer.
    db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id = ?').run(kitItemId);

    logAudit({
      actorUserId: actorUser.id, actorLabel: actorUser.role === 'ceo' ? 'CEO' : (actorUser.name || 'Usuário'),
      action: 'kit.item_added_after_delivery', entityType: 'kit', entityId: kitId,
      details: { kit_item_id: kitItemId, product_id: product.id, product: product.name, quantity: qty, unit_sale_price_cents: priceCents, stock_after: free - qty, note: note || null, merged_into_existing_item: !!existing },
    });
    notificationService.notify({
      recipientRole: 'ceo', type: 'kit.item_added', entityType: 'kit', entityId: kitId,
      message: `Acréscimo no kit #${kitId} (${kit.reseller.name}): ${qty}x ${product.name}. Estoque da empresa foi baixado em ${qty} un.`,
    });

    // A CEO decidiu (26/11): acréscimo em kit entregue NÃO reemite termo de entrega —
    // a revendedora não precisa assinar para autorizar; o item entra direto. O termo do
    // ato da entrega original permanece como está. Auditoria e notificação seguem gravando.
    const refreshed = getKit(kitId);

    db.exec('COMMIT');
    const item = db.prepare('SELECT * FROM kit_items WHERE id = ?').get(kitItemId);
    return { kit: refreshed, item, added: qty, product_name: product.name, unit_sale_price_cents: priceCents, stock_balance_after: free - qty };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * 🔄 TROCA DE PRODUTO ENTRE MENINAS (CEO 23/12): "às vezes elas me avisam que trocaram
 * produto entre elas, então preciso entrar no perfil delas e transferir de uma pra outra".
 *
 * Regras que a própria CEO escolheu para esta operação:
 *  - só entre kits ABERTOS (entregue / aguardando_fechamento) — kit já fechado não encosta;
 *  - só unidade que ainda está NA MÃO dela (quantity_available): venda já lançada fica onde
 *    está, senão o fechamento para de bater com o lançamento;
 *  - a peça NÃO volta para a estante — sai do kit de uma e entra no da outra — então nenhum
 *    `stock_movements` é escrito aqui (o saldo físico da empresa não muda);
 *  - no destino vale o preço que a menina de destino pratica naquele produto (a linha que ela
 *    já tem, senão o preço ideal do catálogo), porque a comissão e o fechamento dela saem daí;
 *  - a conferência salva dos dois itens cai: com a contagem mudada, o que foi conferido antes
 *    não vale mais (mesma regra do acréscimo em kit entregue).
 */
function transferItemBetweenKits({ fromKitId, toKitId, productId, quantity, note, actorUser }) {
  const qty = Math.trunc(Number(quantity));
  if (!qty || qty <= 0) throw new Error('Quantidade inválida.');
  const from = Number(fromKitId), to = Number(toKitId);
  if (!from || !to) throw new Error('Escolha o kit de origem e o kit de destino.');
  if (from === to) throw new Error('Origem e destino são o mesmo kit.');

  const src = getKit(from), dst = getKit(to);
  if (!src) throw new Error('Kit de origem não encontrado.');
  if (!dst) throw new Error('Kit de destino não encontrado.');
  if (src.reseller_id === dst.reseller_id) {
    throw new Error(`Os dois kits são da ${((src.reseller && src.reseller.name) || 'mesma menina')} — não tem para quem transferir.`);
  }
  const OPEN = ['entregue', 'aguardando_fechamento'];
  const nome = (k) => (k.reseller && k.reseller.name) || ('menina do kit #' + k.id);
  const fechadoEm = (kitId) => (db.prepare('SELECT created_at FROM kit_closures WHERE kit_id = ?').get(kitId) || {}).created_at;
  if (!OPEN.includes(src.status)) {
    throw new Error(`O kit #${src.id} da ${nome(src)} está "${src.status}" — troca só entre kits abertos.`);
  }
  if (!OPEN.includes(dst.status)) {
    const when = fechadoEm(to);
    throw new Error(`O kit #${dst.id} da ${nome(dst)} ${when ? 'já foi fechado em ' + String(when).slice(0, 10) : 'está "' + dst.status + '"'} — não dá para receber produto num ciclo encerrado.`);
  }

  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(productId));
  if (!product) throw new Error('Produto não encontrado.');
  const srcLine = db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(from, product.id);
  if (!srcLine) throw new Error(`${nome(src)} não tem "${product.name}" no kit #${from}.`);
  if (srcLine.quantity_available < qty) {
    throw new Error(`Dá para mover no máximo ${srcLine.quantity_available} unidade(s) de "${product.name}" — as outras já foram vendidas, devolvidas ou ficaram com ela.`);
  }
  const dstLine = db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(to, product.id);
  const priceCents = dstLine ? dstLine.unit_sale_price_cents : (product.ideal_price_cents || product.min_price_cents || 0);
  if (!priceCents) throw new Error(`"${product.name}" ainda não tem preço de venda definido — ajuste na aba de preços antes de transferir.`);

  const reason = `Troca entre revendedoras (kit #${from} → #${to})` + (note ? ` — ${String(note).trim().slice(0, 140)}` : '');
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE kit_items SET quantity_suggested = quantity_suggested - ?, quantity_delivered = quantity_delivered - ?,
        quantity_available = quantity_available - ? WHERE id = ?`).run(qty, qty, qty, srcLine.id);
    const srcAfter = db.prepare('SELECT * FROM kit_items WHERE id = ?').get(srcLine.id);
    const zerada = ['quantity_suggested', 'quantity_delivered', 'quantity_available', 'quantity_pending_closure',
      'quantity_confirmed_sold', 'quantity_returned', 'quantity_kept_by_reseller', 'quantity_damaged', 'quantity_lost']
      .every((c) => (srcAfter[c] || 0) === 0);
    if (zerada) db.prepare('DELETE FROM kit_items WHERE id = ?').run(srcLine.id);

    let dstItemId;
    if (dstLine) {
      db.prepare(`UPDATE kit_items SET quantity_suggested = quantity_suggested + ?, quantity_delivered = quantity_delivered + ?,
          quantity_available = quantity_available + ? WHERE id = ?`).run(qty, qty, qty, dstLine.id);
      dstItemId = dstLine.id;
    } else {
      dstItemId = db.prepare(`INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents,
          quantity_delivered, quantity_available) VALUES (?,?,?,?,?,?)`).run(to, product.id, qty, priceCents, qty, qty).lastInsertRowid;
    }
    db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id IN (?, ?)').run(srcLine.id, dstItemId);

    logAudit({
      actorUserId: actorUser.id, actorLabel: actorUser.role === 'ceo' ? 'CEO' : (actorUser.name || 'Usuário'),
      action: 'kit.item_transferred', entityType: 'kit', entityId: from,
      details: { product_id: product.id, product: product.name, quantity: qty,
        from_kit_id: from, from_reseller: nome(src), from_item_id: srcLine.id,
        to_kit_id: to, to_reseller: nome(dst), to_item_id: dstItemId, to_price_cents: priceCents,
        estoque_fisico_alterado: false, note: note || null },
    });
    notificationService.notify({ recipientRole: 'ceo', type: 'kit.item_transferred', entityType: 'kit', entityId: to,
      message: `🔄 ${qty}x ${product.name} saiu do kit #${from} (${nome(src)}) e foi para o kit #${to} (${nome(dst)}). Estoque físico da empresa não mudou.` });

    db.exec('COMMIT');
    const movedItem = db.prepare('SELECT * FROM kit_items WHERE id = ?').get(dstItemId);
    return {
      moved: qty, product_name: product.name, from_reseller: nome(src), to_reseller: nome(dst),
      from_kit_id: from, to_kit_id: to, item: movedItem, motivo: reason,
      origem_sobra: (db.prepare('SELECT * FROM kit_items WHERE id = ?').get(srcLine.id) || { quantity_available: 0 }).quantity_available,
    };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const fmtCents = (c) => 'R$ ' + ((c || 0) / 100).toFixed(2);

/** Acerto retroativo de atribuição: a unidade saiu do depósito no kit errado e o item
 * já foi acertado com a outra revendedora, cujo kit está ENCERRADO.
 *
 * O fluxo normal não cobre isso: item avulso só entra em kit 'entregue'/
 * 'aguardando_fechamento' (addDeliveredItem) e o fechamento só é calculado uma vez
 * (approveClosure). Esta função faz a realocação numa transação só:
 *  - tira as unidades do kit aberto de origem (entregue e saldo em mãos) SEM devolver
 *    ao estoque físico, porque a peça não muda de lugar;
 *  - cria a linha no kit encerrado de destino já como vendida (kit_items + kit_sales +
 *    kit_item_reconciliations), mantendo a equação
 *    entregue = vendido + devolvido + retido + danificado + perdido;
 *  - atualiza o fechamento do kit de destino DE FORMA ADITIVA (só soma o novo vendido,
 *    a comissão sobre ele e o custo médio da unidade nova). Não refaz os totais do zero
 *    para não reescrever custo/comissão de um fechamento já aprovado se a regra mudou
 *    desde então.
 *  - grava um 'ajuste' de quantidade 0 em stock_movements como marcador auditável
 *    (saldo inalterado), registra audit_log, reemite o documento de fechamento e
 *    notifica a CEO.
 */
/** Remapeia unidades ENTRE LINHAS DO MESMO KIT quando a linha foi lancada com o produto
 * errado — o clássico do fornecedor que entrega "8 Beijável" e na caixa são 4 Beijável + 3
 * Satisfaction + 1 vendida. Move `quantity` unidades da linha de origem para a linha do
 * produto certo, junto com o que está na mão da revendedora. NAO grava movimento de estoque:
 * nenhuma caixa entrou ou saiu do depósito agora; o que muda é o rótulo e a contagem por
 * produto — por isso também recusa realocar unidade que já foi vendida. A conferência das duas
 * linhas afetadas é descartada (senão o fechamento acusaria divergência com o total novo). */
function reassignKitItemUnits({ kitId, fromProductId, toProductId, quantity, unitPriceCents, note, ceoUser }) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado.');
  if (!['entregue', 'aguardando_fechamento'].includes(kit.status)) {
    throw new Error(`Realocar unidades só faz sentido em kit ja entregue. O kit #${kit.id} está "${kit.status}".`);
  }
  const qty = Math.trunc(Number(quantity));
  if (!qty || qty <= 0) throw new Error('Quantidade inválida.');
  if (Number(fromProductId) === Number(toProductId)) throw new Error('Produto de origem e de destino são o mesmo.');

  const from = kit.items.find((i) => i.product_id === Number(fromProductId));
  if (!from) throw new Error(`Nenhuma linha deste kit aponta para o produto ${fromProductId}.`);
  const vendidas = (from.quantity_confirmed_sold || 0) + (from.quantity_pending_closure || 0);
  if (from.quantity_available < qty) {
    throw new Error(`Só há ${from.quantity_available} unidade(s) de "${from.product_name}" em mãos no kit #${kit.id} (entregues ${from.quantity_delivered}, vendidas ${vendidas}) - não dá para realocar ${qty}.`);
  }

  const to = db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(kit.id, Number(toProductId));
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(toProductId));
  if (!product) throw new Error('Produto de destino não encontrado no catalogo.');
  if (!product.active) throw new Error(`"${product.name}" está inativo no catalogo.`);
  const price = (unitPriceCents === undefined || unitPriceCents === null || unitPriceCents === '')
    ? ((to && to.unit_sale_price_cents) || product.ideal_price_cents || product.min_price_cents || 0)
    : Math.trunc(Number(unitPriceCents));
  if (!price || price <= 0) throw new Error(`"${product.name}" ainda não tem preço de venda - informe unit_price_cents ou defina na aba de preços.`);
  const label = (note && String(note).trim().slice(0, 160)) || 'realocação de unidades conferida pela CEO';

  db.exec('BEGIN');
  try {
    const deliveredAfter = from.quantity_delivered - qty;
    const availableAfter = from.quantity_available - qty;
    if (deliveredAfter <= 0 && vendidas === 0) {
      // A linha inteira era do outro produto: some com ela.
      db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id = ?').run(from.id);
      db.prepare('DELETE FROM kit_items WHERE id = ?').run(from.id);
    } else {
      db.prepare(`UPDATE kit_items SET quantity_suggested = MAX(quantity_suggested - ?, ?), quantity_delivered = ?, quantity_available = ? WHERE id = ?`)
        .run(qty, deliveredAfter, deliveredAfter, availableAfter, from.id);
      db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id = ?').run(from.id);
    }

    if (to) {
      db.prepare(`UPDATE kit_items SET quantity_suggested = quantity_suggested + ?, quantity_delivered = quantity_delivered + ?, quantity_available = quantity_available + ?, unit_sale_price_cents = ? WHERE id = ?`)
        .run(qty, qty, qty, price, to.id);
      db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id = ?').run(to.id);
    } else {
      db.prepare(`INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents, quantity_delivered, quantity_available) VALUES (?,?,?,?,?,?)`)
        .run(kit.id, product.id, qty, price, qty, qty);
    }

    logAudit({
      actorUserId: ceoUser.id, actorLabel: 'CEO', action: 'kit.item_units_reassigned', entityType: 'kit', entityId: kit.id,
      details: { from_product_id: from.product_id, to_product_id: product.id, quantity: qty, price_cents: price, note: label },
    });
    db.exec('COMMIT');
    return getKit(kitId);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function reattributeItemToClosedKit({ fromKitId, toKitId, productId, quantity, unitPriceCents, note, actorUser }) {
  const qty = Math.trunc(Number(quantity));
  if (!qty || qty <= 0) throw new Error('Quantidade inválida.');
  const label = (note && String(note).trim().slice(0, 160)) || 'realocação de item conferida pela CEO';

  const fromKit = getKit(Number(fromKitId));
  if (!fromKit) throw new Error('Kit de origem não encontrado.');
  if (!['entregue', 'aguardando_fechamento'].includes(fromKit.status)) {
    throw new Error(`O kit de origem precisa estar entregue (aberto). O kit #${fromKit.id} está "${fromKit.status}".`);
  }
  const toKit = getKit(Number(toKitId));
  if (!toKit) throw new Error('Kit de destino não encontrado.');
  if (toKit.status !== 'encerrado') throw new Error(`Lançamento retroativo só faz sentido em kit encerrado. O kit #${toKit.id} está "${toKit.status}".`);
  if (fromKit.reseller_id === toKit.reseller_id) throw new Error('Kit de origem e de destino são da mesma revendedora.');
  const closureBefore = db.prepare('SELECT * FROM kit_closures WHERE kit_id = ?').get(toKit.id);
  if (!closureBefore) throw new Error(`O kit #${toKit.id} não tem fechamento gravado — use o acréscimo normal do kit.`);

  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(productId));
  if (!product) throw new Error('Produto não encontrado.');

  const source = db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(fromKit.id, product.id);
  if (!source) throw new Error(`"${product.name}" não está no kit #${fromKit.id} (${fromKit.reseller.name}).`);
  if (source.quantity_available < qty) {
    throw new Error(`Só há ${source.quantity_available} unidade(s) em mãos no kit #${fromKit.id} (entregues ${source.quantity_delivered}, vendidas ${source.quantity_confirmed_sold}, informadas ${source.quantity_pending_closure}, devolvidas ${source.quantity_returned}). Estorne a venda antes de realocar.`);
  }
  const price = unitPriceCents === undefined || unitPriceCents === null || unitPriceCents === ''
    ? source.unit_sale_price_cents
    : Math.trunc(Number(unitPriceCents));
  if (!price || price <= 0) throw new Error('Preço unitário inválido — informe unit_price_cents ou defina o preço do produto.');

  const rule = getActivePricingRule();
  const commissionPct = toKit.reseller.commission_pct != null ? toKit.reseller.commission_pct : rule.commission_pct;
  const addedSoldCents = qty * price;
  const newSoldCents = closureBefore.total_sold_confirmed_cents + addedSoldCents;
  // Se a taxa que originou o fechamento é a mesma de hoje, a comissão é recalculada sobre
  // o total novo (é o que o portal da revendedora refaz por conta própria; somar o
  // incremento arredondado à parte daria 1 centavo de diferença). Se a taxa mudou desde
  // o fechamento, o histórico é preservado e só o incremento entra com a taxa atual.
  const impliedPct = closureBefore.total_sold_confirmed_cents
    ? closureBefore.total_commission_cents / closureBefore.total_sold_confirmed_cents : null;
  const sameRate = impliedPct !== null && Math.abs(impliedPct - commissionPct) <= 0.0001;
  const newCommissionCents = sameRate
    ? Math.round(newSoldCents * commissionPct)
    : closureBefore.total_commission_cents + Math.round(addedSoldCents * commissionPct);
  const addedCommissionCents = newCommissionCents - closureBefore.total_commission_cents;
  const addedCogsCents = Math.round(qty * weightedAverageCostCents(product.id));
  const closureAfter = {
    total_sold_confirmed_cents: newSoldCents,
    total_commission_cents: newCommissionCents,
    total_due_to_sexs_cents: newSoldCents - newCommissionCents,
    cost_of_goods_sold_cents: closureBefore.cost_of_goods_sold_cents + addedCogsCents,
    write_off_cost_cents: closureBefore.write_off_cost_cents,
  };
  closureAfter.gross_profit_cents = closureAfter.total_sold_confirmed_cents - closureAfter.cost_of_goods_sold_cents
    - closureAfter.total_commission_cents - closureAfter.write_off_cost_cents;

  const balanceNow = companyAvailableBalance(product.id);
  const reason = `Reatribuição de "${product.name}": kit #${fromKit.id} (${fromKit.reseller.name}) -> kit #${toKit.id} (${toKit.reseller.name}) — ${label}. Peça não passou pelo depósito, saldo não muda.`;

  db.exec('BEGIN');
  try {
    // 1. Origem: sai da contagem do kit aberto. Sem movimento de estoque — a unidade
    // continua fora do depósito, só que com a outra revendedora.
    const deliveredAfter = source.quantity_delivered - qty;
    if (deliveredAfter === 0 && source.quantity_confirmed_sold === 0 && source.quantity_pending_closure === 0 && source.quantity_returned === 0) {
      db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id = ?').run(source.id);
      db.prepare('DELETE FROM kit_items WHERE id = ?').run(source.id);
    } else {
      db.prepare('UPDATE kit_items SET quantity_delivered = quantity_delivered - ?, quantity_available = quantity_available - ?, quantity_suggested = MAX(quantity_suggested - ?, 0) WHERE id = ?')
        .run(qty, qty, qty, source.id);
      db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id = ?').run(source.id);
    }

    // 2. Destino: linha criada já vendida e conferida, com a venda confirmada no
    // histórico (o registro da venda é o que alimenta o fechamento e o ranking).
    const newItem = db.prepare(
      `INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents, quantity_delivered, quantity_available, quantity_pending_closure, quantity_confirmed_sold, quantity_returned)
       VALUES (?,?,?,?,?,0,0,?,0)`
    ).run(toKit.id, product.id, qty, price, qty, qty);
    const kitItemId = newItem.lastInsertRowid;
    const saleNote = `Venda realocada do kit #${fromKit.id} (${fromKit.reseller.name}) para o kit #${toKit.id} — item já acertado com a revendedora. ${label}`;
    const sale = db.prepare(
      `INSERT INTO kit_sales (kit_item_id, quantity, unit_price_cents, status, created_by, decided_by, decided_at, note)
       VALUES (?,?,?,'confirmada',?,?,datetime('now'),?)`
    ).run(kitItemId, qty, price, actorUser.id, actorUser.id, saleNote.slice(0, 300));
    db.prepare(
      `INSERT INTO kit_item_reconciliations (kit_id, kit_item_id, quantity_sold_confirmed, quantity_returned, quantity_kept_authorized, quantity_damaged, quantity_lost, quantity_divergence, note, finalized, created_by)
       VALUES (?,?,?,0,0,0,0,0,?,1,?)`
    ).run(toKit.id, kitItemId, qty, `Conferência retroativa: ${qty} vendida(s) realocada(s) do kit #${fromKit.id}. ${label}`.slice(0, 300), actorUser.id);

    // 3. Fechamento: soma o incrementos (ver comentário do topo — não refaz do zero).
    db.prepare(
      `UPDATE kit_closures SET total_sold_confirmed_cents = ?, total_commission_cents = ?, total_due_to_sexs_cents = ?,
         cost_of_goods_sold_cents = ?, gross_profit_cents = ?, items_returned_to_stock = ?, approved_by = COALESCE(?, approved_by)
       WHERE kit_id = ?`
    ).run(closureAfter.total_sold_confirmed_cents, closureAfter.total_commission_cents, closureAfter.total_due_to_sexs_cents,
      closureAfter.cost_of_goods_sold_cents, closureAfter.gross_profit_cents,
      db.prepare('SELECT COALESCE(SUM(quantity_returned),0) as n FROM kit_items WHERE kit_id = ?').get(toKit.id).n,
      actorUser.id, toKit.id);

    // 4. Marcador no histórico de estoque: quantidade 0, saldo idêntico, motivo claro.
    db.prepare(`INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?, 'ajuste', 0, ?, ?, ?)`)
      .run(product.id, balanceNow, reason.slice(0, 300), actorUser.id);

    // 5. Papelada do fechamento refeita com o número novo + trilha.
    const refreshed = getKit(toKit.id);
    const reconciliations = db.prepare('SELECT * FROM kit_item_reconciliations WHERE kit_id = ?').all(toKit.id);
    documentService.createDocument({
      resellerId: refreshed.reseller_id, type: 'fechamento', referenceId: toKit.id, userId: actorUser.id,
      content: renderClosureDocument(refreshed, reconciliations, {
        totalSoldCents: closureAfter.total_sold_confirmed_cents,
        totalCogsCents: closureAfter.cost_of_goods_sold_cents,
        totalCommissionCents: closureAfter.total_commission_cents,
        totalDueCents: closureAfter.total_due_to_sexs_cents,
        grossProfitCents: closureAfter.gross_profit_cents,
      }) + `\n\nOBSERVAÇÃO — acerto retroativo: ${qty}x ${product.name} (${fmtCents(addedSoldCents)}) saiu do kit #${fromKit.id} de ${fromKit.reseller.name} e foi lançado como venda confirmada neste fechamento já encerrado, com custo médio de ${fmtCents(addedCogsCents)}. Estoque físico não foi alterado.`,
    });

    logAudit({
      actorUserId: actorUser.id, actorLabel: actorUser.role === 'ceo' ? 'CEO' : (actorUser.name || 'Usuário'),
      action: 'kit.item_reattributed_to_closed_kit', entityType: 'kit', entityId: toKit.id,
      details: {
        from_kit_id: fromKit.id, to_kit_id: toKit.id, product_id: product.id, product: product.name, quantity: qty,
        unit_sale_price_cents: price, kit_item_id: kitItemId, kit_sale_id: sale.lastInsertRowid,
        added_sold_cents: addedSoldCents, added_commission_cents: addedCommissionCents, added_cogs_cents: addedCogsCents,
        commission_pct: commissionPct, closure_before: closureBefore, closure_after: closureAfter, note: label,
      },
    });
    notificationService.notify({
      recipientRole: 'ceo', type: 'kit.item_reattributed', entityType: 'kit', entityId: toKit.id,
      message: `Acerto retroativo no kit #${toKit.id} (${toKit.reseller.name}): ${qty}x ${product.name} lançado como venda (${fmtCents(addedSoldCents)}). Fechamento passou para ${fmtCents(closureAfter.total_sold_confirmed_cents)} vendidos e ${fmtCents(closureAfter.total_due_to_sexs_cents)} a receber. Unidade retirada do kit #${fromKit.id} (${fromKit.reseller.name}); estoque físico inalterado.`,
    });

    db.exec('COMMIT');
    return {
      message: `${qty}x ${product.name} retirado(s) do kit #${fromKit.id} e lançado(s) como venda confirmada no kit #${toKit.id} (fechamento recalculado; estoque físico inalterado).`,
      product_name: product.name, quantity: qty, unit_sale_price_cents: price,
      kit_item_id: kitItemId,
      from_kit: { id: fromKit.id, reseller: fromKit.reseller.name, item_id: source.id, delivered_after: Math.max(deliveredAfter, 0), available_after: Math.max(source.quantity_available - qty, 0), item_removed: deliveredAfter === 0 },
      to_kit: { id: toKit.id, reseller: toKit.reseller.name, items: refreshed.items.length, delivered: refreshed.items.reduce((s, i) => s + i.quantity_delivered, 0) },
      closure_before: closureBefore, closure_after: db.prepare('SELECT * FROM kit_closures WHERE kit_id = ?').get(toKit.id),
      commission_pct_used: commissionPct, stock_balance: balanceNow,
    };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Estorno de venda: as unidades voltam para o saldo do kit da revendedora.
 * Funciona para venda ainda "informada" (não conferida) e para venda já "confirmada"
 * pela CEO, desde que o kit não tenha sido fechado nem tenha pagamento registrado.
 * O registro da venda nunca é apagado: ele passa a "rejeitada" com o motivo do estorno,
 * para que o histórico continue auditável e ranking/financeiro parem de contá-la. */
function reverseSale({ kitSaleId, actorUser, note, asCeo = false }) {
  const sale = db.prepare('SELECT * FROM kit_sales WHERE id = ?').get(kitSaleId);
  if (!sale) throw new Error('Venda não encontrada.');

  const item = db.prepare(`
    SELECT ki.*, k.reseller_id, k.status AS kit_status, p.name AS product_name
    FROM kit_items ki JOIN kits k ON k.id = ki.kit_id JOIN products p ON p.id = ki.product_id
    WHERE ki.id = ?
  `).get(sale.kit_item_id);
  if (!item) throw new Error('Item do kit não encontrado.');

  // A posse vem antes de qualquer outra resposta: quem não é dona nem fica sabendo o estado da venda.
  if (!asCeo) {
    if (!actorUser.reseller_id || item.reseller_id !== actorUser.reseller_id) throw new Error('Esta venda não pertence ao seu kit.');
  }
  if (!['informada', 'confirmada'].includes(sale.status)) {
    throw new Error(`Esta venda está como "${sale.status}" e não pode ser estornada.`);
  }
  if (!['entregue', 'aguardando_fechamento'].includes(item.kit_status)) {
    throw new Error(`O kit está "${item.kit_status}" — peça o estorno à CEO.`);
  }
  if (db.prepare('SELECT id FROM kit_closures WHERE kit_id = ?').get(item.kit_id)) {
    throw new Error('Este kit já foi fechado — peça o estorno à CEO.');
  }
  const paidCount =
    db.prepare('SELECT COUNT(*) AS n FROM commission_payments WHERE kit_id = ?').get(item.kit_id).n +
    db.prepare('SELECT COUNT(*) AS n FROM receivable_payments WHERE kit_id = ?').get(item.kit_id).n;
  if (paidCount > 0) throw new Error('Este kit já tem pagamento registrado — peça o estorno à CEO.');

  const accounted = item.quantity_confirmed_sold + item.quantity_pending_closure;
  if (sale.quantity > accounted) {
    throw new Error(`Conferência divergente: só restam ${accounted} unidade(s) lançadas neste item. Fale com a CEO.`);
  }

  const reason = (note && String(note).trim()) ? `Estornado: ${String(note).trim()}`.slice(0, 200) : 'Estornado pela revendedora';
  const counter = sale.status === 'confirmada' ? 'quantity_confirmed_sold' : 'quantity_pending_closure';

  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE kit_items SET ${counter} = ${counter} - ?, quantity_available = quantity_available + ? WHERE id = ?`)
      .run(sale.quantity, sale.quantity, sale.kit_item_id);
    db.prepare(`UPDATE kit_sales SET status = 'rejeitada', decided_by = ?, decided_at = datetime('now'), note = ? WHERE id = ?`)
      .run(actorUser.id, reason, kitSaleId);
    // Os números do item mudaram: a conferência física salva deixa de ser confiável.
    db.prepare('DELETE FROM kit_item_reconciliations WHERE kit_item_id = ?').run(sale.kit_item_id);

    logAudit({
      actorUserId: actorUser.id, actorLabel: asCeo ? 'CEO' : 'Revendedora', action: 'kit_sale.reversed',
      entityType: 'kit_sale', entityId: kitSaleId,
      details: { kit_id: item.kit_id, kit_item_id: sale.kit_item_id, product: item.product_name, quantity: sale.quantity, desfeita_de: sale.status, note: reason },
    });
    const resellerName = (db.prepare('SELECT name FROM resellers WHERE id = ?').get(item.reseller_id) || {}).name || 'Revendedora';
    notificationService.notify({
      recipientRole: 'ceo', type: 'kit_sale.reversed', entityType: 'kit_sale', entityId: kitSaleId,
      message: asCeo
        ? `Estorno de ${sale.quantity}x ${item.product_name} no kit #${item.kit_id} (feito pela CEO). Unidades de volta no kit.`
        : `${resellerName} estornou ${sale.quantity}x ${item.product_name} no kit #${item.kit_id}. As unidades voltaram para o kit dela.`,
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return {
    sale: db.prepare('SELECT * FROM kit_sales WHERE id = ?').get(kitSaleId),
    item: db.prepare('SELECT * FROM kit_items WHERE id = ?').get(sale.kit_item_id),
  };
}

/** Desfaz um kit inteiro (a CEO usou quando o force-delete da rota deixou um zombie em
 * produção: sem transação, os itens morriam mas o kit ficava, porque pedidos apontavam
 * pra ele). Ordem: devolve estoque do que estava em mãos, libera reservas, DESVINCULA
 * pedidos (kit_id é nullable — o pedido continua existindo, só para de apontar pro kit
 * morto), apaga vendas/conciliações/fechamentos/itens e por fim o kit. Tudo numa
 * transação: ou faz inteiro, ou não faz nada. */
function forceDeleteKit(kitId, actor) {
  const kit = getKit(kitId);
  if (!kit) throw new Error('Kit não encontrado');
  const out = { kit_id: kitId, returned_units: 0, orders_unlinked: 0 };
  db.exec('BEGIN');
  try {
    if (['entregue', 'aguardando_fechamento', 'encerrado'].includes(kit.status)) {
      for (const item of kit.items) {
        const qty = item.quantity_delivered || item.quantity_suggested || 0;
        if (qty > 0) {
          const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(item.product_id).b;
          db.prepare(`INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by)
                      VALUES (?, 'retorno_kit', ?, ?, 'Retorno kit #' || ? || ' (desfeito pela CEO)', ?)`)
            .run(item.product_id, qty, bal + qty, kitId, actor ? actor.id : null);
          out.returned_units += qty;
        }
      }
    }
    db.prepare("UPDATE stock_reservations SET status = 'liberada' WHERE kit_id = ?").run(kitId);
    out.orders_unlinked = db.prepare(`UPDATE reseller_orders SET kit_id = NULL, updated_at = datetime('now') WHERE kit_id = ?`).run(kitId).changes;
    const itemIds = db.prepare('SELECT id FROM kit_items WHERE kit_id = ?').all(kitId).map((r) => r.id);
    if (itemIds.length) {
      const ph = itemIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM kit_sales WHERE kit_item_id IN (${ph})`).run(...itemIds);
      db.prepare(`DELETE FROM kit_item_reconciliations WHERE kit_item_id IN (${ph})`).run(...itemIds);
    }
    db.prepare('DELETE FROM kit_closures WHERE kit_id = ?').run(kitId);
    db.prepare('DELETE FROM kit_items WHERE kit_id = ?').run(kitId);
    db.prepare('DELETE FROM kits WHERE id = ?').run(kitId);
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  if (actor) logAudit({ actorUserId: actor.id, actorLabel: actor.name || 'ceo', action: 'kit_force_delete', entityType: 'kit', entityId: kitId, details: out });
  return out;
}

module.exports = {
  getKit, listKits, suggestKit, ensureStockReservation, companyAvailableBalance, approveKit, rejectKit, cancelApprovedKit, startPreparation, confirmDelivery,
  informSale, decideSale, reverseSale, addDeliveredItem, transferItemBetweenKits, reassignKitItemUnits, reattributeItemToClosedKit, requestClosure, reopenClosure, approveClosure, pendingSalesForReview,
  getReconciliationDraft, saveReconciliationItem, forceDeleteKit,
  rankingFull, rankingForReseller,
};
