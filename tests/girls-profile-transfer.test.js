'use strict';
/**
 * 👥 ABA "PERFIL & TROCAS" (pedido da CEO em 23/12): "preciso entrar no perfil delas como
 * administradora e transferir o produto de uma pra outra, porque às vezes elas me avisam que
 * trocaram produto entre elas". Regras que ela escolheu e que este arquivo trava:
 *  - perfil mostra o que cada menina tem NA MÃO (kit aberto) e o que ela deve de acerto;
 *  - troca só entre kits ABERTOS; kit fechado (próprio ou de destino) é recusado;
 *  - só unidade não vendida (quantity_available);
 *  - o estoque físico da empresa NÃO muda (nenhum stock_movement escrito) e o dinheiro dos
 *    meses não se mexe — produto trocando de mão não é despesa nem receita;
 *  - o cadastro dela é editável pela CEO (nome, telefone, bairro, endereço, comissão, status).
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
const get = (p, t) => request('GET', p, { token: t });
test.before(async () => {
  server = require('../server.js');
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { hash, salt } = hashPassword('perfil-123');
  const uid = db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
    .run('CEO Perfil', 'ceo-perfil', 'ceo', hash, salt).lastInsertRowid;
  db.prepare('INSERT INTO pricing_rules (version, cost_multiplier, commission_pct, premium_multiplier, active, created_by) VALUES (1, 3.0, 0.30, 1.3, 1, ?)').run(uid);
  CEO = (await request('POST', '/api/auth/login', { body: { username: 'ceo-perfil', password: 'perfil-123' } })).body.token;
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
  const rid = db.prepare("INSERT INTO resellers (name, status, commission_pct, phone) VALUES (?,'ativa',?,?)").run(name, pct, '(16) 90000-0000').lastInsertRowid;
  if (username) {
    const { hash, salt } = hashPassword('portal-123');
    db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt, reseller_id) VALUES (?,?,?,?,?,?)').run(name, username, 'revendedora', hash, salt, rid);
  }
  return rid;
}
function product(name, ideal, cost) {
  return db.prepare("INSERT INTO products (name, unit, active, last_purchase_cost_cents, ideal_price_cents, min_price_cents) VALUES (?,'un',1,?,?,?)").run(name, cost, ideal, Math.round(ideal * 0.5)).lastInsertRowid;
}
function openKit(rid, delivered) {
  return db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, delivered_at, created_at) VALUES (?, 1, 'entregue', ?, ?)").run(rid, delivered, delivered).lastInsertRowid;
}
function line(kitId, pid, qty, price) {
  return db.prepare(`INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents, quantity_delivered, quantity_available)
    VALUES (?,?,?,?,?,?)`).run(kitId, pid, qty, price, qty, qty).lastInsertRowid;
}
const stockRows = (pid) => db.prepare('SELECT COUNT(*) n FROM stock_movements WHERE product_id = ?').get(pid).n;
const itemRow = (kitId, pid) => db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(kitId, pid) || null;

const A = { rid: girl(null, 'Ana Gestora'), pid: product('Gel Troca', 2500, 800) };
let kitA, kitB, itemA;

test('perfil da lista: quem tem kit aberto, quantas unidades na mão e o mês do fechamento', async () => {
  A.rid2 = girl('bia-perfil', 'Bia Receptora');
  kitA = openKit(A.rid, '2026-11-25 10:00:00');
  kitB = openKit(A.rid2, '2026-12-22 18:32:00');
  itemA = line(kitA, A.pid, 3, 2500);
  line(kitB, A.pid, 1, 2200); // a Bia cobra mais barato no mesmo produto
  // 1 venda lançada pela Ana e ainda sem a conferência da CEO: o card tem que mostrar isso
  // como "lançado", senão a tela de perfil discorda da tabela do ciclo (2 números, mesma coisa)
  db.prepare('UPDATE kit_items SET quantity_available = 2, quantity_pending_closure = 1 WHERE id = ?').run(itemA);
  db.prepare("INSERT INTO kit_sales (kit_item_id, quantity, unit_price_cents, status, created_at) VALUES (?, 1, 2500, 'informada', '2026-12-22 20:00:00')").run(itemA);

  const r = await get('/api/admin/reseller-profiles', CEO);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ana = r.body.profiles.find((p) => p.reseller_id === A.rid);
  assert.equal(ana.kit_id, kitA, 'o kit aberto dela aparece');
  assert.equal(ana.units_in_hand, 2, '2 na mão: das 3 entregues, 1 ela já lançou');
  assert.equal(ana.value_in_hand_cents, 5000, '50,00 de produto ainda na mão dela');
  assert.equal(ana.informed_in_kit_cents, 2500, 'o que ela lançou e você ainda não conferiu aparece como lançado');
  assert.equal(ana.last_sale_at, '2026-12-22 20:00:00', 'a data do último lançamento aparece');
  assert.equal(ana.kit_fecha_em, '2026-12', 'fechamento = entrega + 30 dias');
  assert.notEqual(ana.last_sale_at, null, 'o lançamento dela aparece na lista');

  const p = await get(`/api/admin/reseller-profile/${A.rid}`, CEO);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.items.length, 1, 'uma linha de produto no kit dela');
  assert.equal(p.body.items[0].quantity_available, 2);
  assert.equal(p.body.items[0].quantity_pending_closure, 1, 'a linha mostra o que está a conferir');
  assert.equal(p.body.open_kit.summary.value_cents, 5000);
  assert.equal(p.body.open_kit.summary.informed_cents, 2500, 'o valor lançado bate com a tabela do ciclo');
  assert.ok(p.body.candidates.some((c) => c.kit_id === kitB), 'lista quem pode receber');
  assert.equal(p.body.history.length, 0, 'sem ciclos fechados');
});

test('🔄 transferir 1 unidade: sai de uma, entra na outra, estoque físico não é tocado', async () => {
  const movAntes = stockRows(A.pid);
  const r = await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitA, to_kit_id: kitB, product_id: A.pid, quantity: 1, note: 'elas trocaram entre si' } });
  assert.equal(r.status, 200, 'transferência aceita: ' + JSON.stringify(r.body));
  assert.equal(itemRow(kitA, A.pid).quantity_available, 1, 'Ana fica com 1 na mão');
  assert.equal(itemRow(kitA, A.pid).quantity_delivered, 2, 'e o total entregue dela abaixa junto');
  assert.equal(itemRow(kitA, A.pid).quantity_pending_closure, 1, 'o lançamento que ela fez fica onde está');
  assert.equal(itemRow(kitB, A.pid).quantity_available, 2, 'Bia recebe a unidade');
  assert.equal(itemRow(kitB, A.pid).unit_sale_price_cents, 2200, 'no destino vale o preço da Bia, não o da Ana');
  assert.equal(stockRows(A.pid), movAntes, 'NENHUM movimento de estoque: a peça não voltou pra estante');

  const aud = (await get('/api/audit-log', CEO)).body.audit_log.find((x) => x.action === 'kit.item_transferred');
  assert.ok(aud, 'a auditoria guarda a troca');
  assert.equal(aud.details.quantity, 1);
  assert.equal(aud.details.from_reseller, 'Ana Gestora');
  assert.equal(aud.details.to_reseller, 'Bia Receptora');
  assert.equal(aud.details.estoque_fisico_alterado, false);
  assert.match(aud.details.note, /trocaram entre si/);
  const notes = (await get('/api/notifications', CEO)).body.notifications.map((n) => n.message);
  assert.ok(notes.some((m) => /saiu do kit #\d+ .* foi para o kit/.test(m) && /Estoque físico da empresa não mudou/.test(m)), 'notificação explica o que houve');
});

test('transferir tudo que ela tem apaga a linha do kit de origem (não deixa fantasma)', async () => {
  // deixa a linha da Ana só com unidade na mão: o lançamento a conferir volta para a estante
  // dela mesma? não — aqui a CEO desfez o lançamento dela, então a linha fica limpa.
  db.prepare('DELETE FROM kit_sales WHERE kit_item_id = ?').run(itemA);
  db.prepare('UPDATE kit_items SET quantity_pending_closure = 0, quantity_available = 2 WHERE id = ?').run(itemA);
  const r = await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitA, to_kit_id: kitB, product_id: A.pid, quantity: 2 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(itemRow(kitA, A.pid), null, 'a linha da Ana sumiu (zerada)');
  assert.equal(itemRow(kitB, A.pid).quantity_available, 4, 'a Bia ficou com 4: 1 dela + 1 do teste anterior + 2 agora');
});

test('os NÃOs que ela precisa entender na hora', async () => {
  // nada vendido sai do lugar: a linha da Ana foi toda embora no teste anterior, então
  // recrio uma linha com 2 unidades JÁ VENDIDAS + 1 na mão — mover tem que dar só 1.
  const linha = line(kitA, A.pid, 3, 2500);
  assert.equal(db.prepare('UPDATE kit_items SET quantity_confirmed_sold = 2, quantity_available = 1 WHERE id = ?').run(linha).changes, 1);
  const maisQueTem = await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitA, to_kit_id: kitB, product_id: A.pid, quantity: 5 } });
  assert.equal(maisQueTem.status, 400, 'não deixa mover o que já foi vendido');
  assert.match(maisQueTem.body.error, /no máximo 1 unidade/, 'a mensagem diz o limite: ' + maisQueTem.body.error);

  // kit de destino já fechado
  const kitCerrado = openKit(A.rid2, '2026-09-01 10:00:00');
  db.prepare("UPDATE kits SET status='encerrado', closed_at='2026-10-01 10:00:00' WHERE id = ?").run(kitCerrado);
  db.prepare(`INSERT INTO kit_closures (kit_id, total_sold_confirmed_cents, total_commission_cents, total_due_to_sexs_cents,
      cost_of_goods_sold_cents, gross_profit_cents, created_at) VALUES (?,?,?,?,?,?,datetime('2026-10-01 10:00:00'))`)
    .run(kitCerrado, 50000, 12500, 37500, 16000, 34000);
  const noFechado = await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitA, to_kit_id: kitCerrado, product_id: A.pid, quantity: 1 } });
  assert.equal(noFechado.status, 400, 'kit fechado não recebe produto');
  assert.match(noFechado.body.error, /já foi fechado em 2026-10-01/, 'diz quando fechou: ' + noFechado.body.error);

  // kit de origem fechado (de uma TERCEIRA menina, senão a reclamação justa que vem antes
  // é "os dois kits são da mesma menina")
  const cid = girl(null, 'Caiu Fora');
  const kitCerradoC = openKit(cid, '2026-08-01 10:00:00');
  const linhaC = line(kitCerradoC, A.pid, 4, 2500);
  db.prepare("UPDATE kits SET status='encerrado', closed_at='2026-09-01 10:00:00' WHERE id = ?").run(kitCerradoC);
  db.prepare(`INSERT INTO kit_closures (kit_id, total_sold_confirmed_cents, total_commission_cents, total_due_to_sexs_cents,
      cost_of_goods_sold_cents, gross_profit_cents, created_at) VALUES (?,?,?,?,?,?,datetime('2026-09-01 10:00:00'))`)
    .run(kitCerradoC, 40000, 10000, 30000, 12000, 28000);
  const noDeFechado = await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitCerradoC, to_kit_id: kitB, product_id: A.pid, quantity: 1 } });
  assert.equal(noDeFechado.status, 400, 'não tira de kit fechado');
  assert.match(noDeFechado.body.error, /está "encerrado"/, 'diz o estado do kit de origem: ' + noDeFechado.body.error);
  assert.ok(itemRow(kitCerradoC, A.pid) && itemRow(kitCerradoC, A.pid).quantity_available === 4, 'e não mexeu em nada do kit fechado');
  void linhaC;

  // mesma menina (dois kits dela) e produto que ela não tem
  const kitAna2 = openKit(A.rid, '2026-12-10 10:00:00');
  const mesma = await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitA, to_kit_id: kitAna2, product_id: A.pid, quantity: 1 } });
  assert.equal(mesma.status, 400, 'origem e destino da mesma menina não é troca');
  assert.match(mesma.body.error, /mesma menina|não tem para quem/i);
  const outroProd = product('Creme Que Ela Não Tem', 1800, 500);
  const semLinha = await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitA, to_kit_id: kitB, product_id: outroProd, quantity: 1 } });
  assert.equal(semLinha.status, 400, 'não move produto que ela não tem');
  assert.match(semLinha.body.error, /não tem "Creme Que Ela Não Tem"/);

  // e a revendedora não pode mexer no perfil das colegas
  const tokB = (await request('POST', '/api/auth/login', { body: { username: 'bia-perfil', password: 'portal-123' } })).body.token;
  assert.ok(tokB, 'Bia loga no portal dela');
  assert.equal((await get('/api/admin/reseller-profiles', tokB)).status, 403, 'menina não vê a tela de perfil');
  assert.equal((await request('POST', '/api/admin/transfer-item', { token: tokB, body: { from_kit_id: kitB, to_kit_id: kitA, product_id: A.pid, quantity: 1 } })).status, 403, 'menina não transfere sozinha');
});

test('💰 trocar produto entre meninas não mexe no dinheiro de mês nenhum', async () => {
  const antesA = (await get('/api/financial/cash-ledger?month=2026-12', CEO)).body.giro;
  const antesB = (await get('/api/financial/cash-ledger?month=2027-01', CEO)).body.giro;
  const fcAntes = (await get('/api/admin/cycle-forecast?month=2027-01', CEO)).body.kits;
  await request('POST', '/api/admin/transfer-item', { token: CEO, body: { from_kit_id: kitB, to_kit_id: kitA, product_id: A.pid, quantity: 1 } });
  const depoisA = (await get('/api/financial/cash-ledger?month=2026-12', CEO)).body.giro;
  const depoisB = (await get('/api/financial/cash-ledger?month=2027-01', CEO)).body.giro;
  const fcDepois = (await get('/api/admin/cycle-forecast?month=2027-01', CEO)).body.kits;
  assert.equal(depoisA.recebimentos_cents, antesA.recebimentos_cents, 'recebido não muda');
  assert.equal(depoisA.sobrou_caixa_mes_cents, antesA.sobrou_caixa_mes_cents, 'sobra não muda');
  assert.equal(depoisB.sobrou_caixa_mes_cents, antesB.sobrou_caixa_mes_cents, 'sobra de janeiro não muda');
  assert.equal(JSON.stringify(fcDepois.map((k) => [k.kit_id, k.sold_informada_cents, k.sold_confirmada_cents])),
    JSON.stringify(fcAntes.map((k) => [k.kit_id, k.sold_informada_cents, k.sold_confirmada_cents])), 'a previsão de vendas não muda com produto na mão');
});

test('✏️ a CEO corrige o cadastro dela (nome, telefone, bairro, comissão, status)', async () => {
  const r = await request('PUT', `/api/resellers/${A.rid}`, { token: CEO, body: { name: 'Ana Gestora Silva', phone: '(16) 91111-2222', bairro: 'Centro', commission_pct: 0.3, status: 'ativa' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const g = db.prepare('SELECT * FROM resellers WHERE id = ?').get(A.rid);
  assert.equal(g.name, 'Ana Gestora Silva', 'nome salvo');
  assert.equal(g.phone, '(16) 91111-2222');
  assert.equal(g.bairro, 'Centro');
  assert.equal(g.commission_pct, 0.3);
  const p = await get(`/api/admin/reseller-profile/${A.rid}`, CEO);
  assert.equal(p.body.reseller.name, 'Ana Gestora Silva', 'o perfil mostra o nome novo');
  const branco = await request('PUT', `/api/resellers/${A.rid}`, { token: CEO, body: { name: '   ' } });
  assert.equal(branco.status, 400, 'não deixa apagar o nome');
});
test('➕ acrescentar produto num kit JÁ EM ANDAMENTO: baixa da minha estante, entra na mão dela', async () => {
  const cid = girl(null, 'Cida Reposição');
  const kit = openKit(cid, '2026-12-01 10:00:00');
  const pid = product('Bolinha Reposição', 1900, 600);
  db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?, 'entrada_compra', 4, 4, 'compra', NULL)").run(pid);
  line(kit, pid, 2, 1900);

  const r = await request('POST', `/api/kits/${kit}/add-item`, { token: CEO, body: { product_id: pid, quantity: 2, note: 'veio buscar hoje' } });
  assert.equal(r.status, 200, 'rota de acréscimo aceita: ' + JSON.stringify(r.body));
  const it = itemRow(kit, pid);
  assert.equal(it.quantity_available, 4, 'ela tinha 2 na mão, ficou com 4');
  assert.equal(it.quantity_delivered, 4, 'o total entregue do kit sobe junto');
  assert.equal(db.prepare('SELECT COALESCE(SUM(quantity),0) b FROM stock_movements WHERE product_id = ?').get(pid).b, 2, 'a estante da empresa baixou de 4 para 2');
  const mv = db.prepare("SELECT * FROM stock_movements WHERE product_id = ? AND type = 'entrega_kit' ORDER BY id DESC").get(pid);
  assert.ok(mv, 'movimento de saída registrado');
  assert.equal(mv.quantity, -2);
  assert.match(mv.reason, /Acréscimo à entrega do kit #\d+ — veio buscar hoje/);

  const prof = (await get(`/api/admin/reseller-profile/${cid}`, CEO)).body;
  assert.equal(prof.open_kit.summary.un, 4, 'o perfil mostra as 4 unidades na mão dela');
  assert.equal(prof.open_kit.summary.value_cents, 7600, 'valor na mão = 4 x R$19,00');

  // e não deixa acrescentar o que eu não tenho
  const mais = await request('POST', `/api/kits/${kit}/add-item`, { token: CEO, body: { product_id: pid, quantity: 5 } });
  assert.equal(mais.status, 400, 'sem estoque não entra');
  assert.match(mais.body.error, /Estoque insuficiente/, 'diz que falta estoque: ' + mais.body.error);
});

test('🗑 cobrança que a CEO DISPENSOU não volta a aparecer como dívida (o erro dos R$116,03)', async () => {
  const rid = girl(null, 'Devedora Exemplo');
  const kit = openKit(rid, '2026-12-10 10:00:00');
  const pid = product('Gel Dispensado', 3000, 1000);
  const old = db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, delivered_at, closed_at, created_at) VALUES (?, 1, 'encerrado', '2026-09-01 10:00:00', '2026-10-01 10:00:00', '2026-09-01 10:00:00')").run(rid).lastInsertRowid;
  db.prepare(`INSERT INTO kit_closures (kit_id, total_sold_confirmed_cents, total_commission_cents, total_due_to_sexs_cents,
      cost_of_goods_sold_cents, gross_profit_cents, created_at) VALUES (?,?,?,?,?,?,datetime('2026-10-01 10:00:00'))`)
    .run(old, 40000, 10000, 30000, 12000, 28000);

  const antes = (await get('/api/admin/reseller-profiles', CEO)).body.profiles.find((p) => p.reseller_id === rid);
  assert.equal(antes.due_open_cents, 30000, 'enquanto ninguém decide, a dívida aparece');

  const dis = await request('POST', '/api/financial/cash-ledger/settlements/dismiss', { token: CEO, body: { kit_id: old, reason: 'ciclo anterior — controle recomeça em dezembro' } });
  assert.equal(dis.status, 200, JSON.stringify(dis.body));

  const depois = (await get('/api/admin/reseller-profiles', CEO)).body.profiles.find((p) => p.reseller_id === rid);
  assert.equal(depois.due_open_cents, 0, 'dispensou → sumiu do "em aberto" do perfil');
  assert.equal(depois.dismissed_cents, 30000, 'mas continua visível como dispensado (não é dinheiro esquecido)');
  assert.equal(depois.dismissed_n, 1);
  const det = (await get(`/api/admin/reseller-profile/${rid}`, CEO)).body;
  assert.equal(det.history[0].open_cents, 0, 'no histórico a linha não é mais dívida');
  assert.match(det.history[0].dismissed_reason, /controle recomeça em dezembro/, 'o motivo fica guardado com a linha');

  // e se ela desistir da dispensa, a dívida volta a ser cobrada nos dois lugares
  await request('POST', '/api/financial/cash-ledger/settlements/undismiss', { token: CEO, body: { kit_id: old } });
  const deVolta = (await get('/api/admin/reseller-profiles', CEO)).body.profiles.find((p) => p.reseller_id === rid);
  assert.equal(deVolta.due_open_cents, 30000, 'desfeita a dispensa, a cobrança volta');
});
