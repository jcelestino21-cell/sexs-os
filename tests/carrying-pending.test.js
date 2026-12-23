'use strict';
/**
 * 🔁 PENDÊNCIA QUE PENDELA DE MÊS (CEO 08/01): "o que ficou pendente em dezembro fica pra
 * janeiro, e assim por diante". O acerto não recebido mora no mês em que o kit FECHOU
 * (faturamento/lucro nunca migram), mas a COBRANÇA tem que continuar viva no caderno dos
 * meses seguintes até dar baixa — e o dinheiro que cai depois entra no bolso do mês em que
 * caiu, não no mês do kit. Coberto aqui com HTTP + SQL reais.
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;
process.env.SEXSOS_GIRO_ANCHOR = '2026-12-01 00:00:00';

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
  const { hash, salt } = hashPassword('carrega-123');
  const id = db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
    .run('CEO Caderno', 'ceo-carry', 'ceo', hash, salt).lastInsertRowid;
  db.prepare('INSERT INTO pricing_rules (version, cost_multiplier, commission_pct, premium_multiplier, active, created_by) VALUES (1, 3.0, 0.30, 1.3, 1, ?)').run(id);
  TOKEN = (await request('POST', '/api/auth/login', { body: { username: 'ceo-carry', password: 'carrega-123' } })).body.token;
});
test.after(() => server && server.close());

function request(method, path, opts = {}) {
  return new Promise((resolve, reject) => {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const q = http.request(baseUrl + path, { method, headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) } },
      (res) => { let raw = ''; res.on('data' , c => raw += c); res.on('end', () => { let p = null; try { p = JSON.parse(raw); } catch (e) {} resolve({ status: res.statusCode, body: p }); }); });
    q.on('error', reject); if (data) q.write(data); q.end();
  });
}
const giro = async (mes) => (await request('GET', `/api/financial/cash-ledger?month=${mes}`, { token: TOKEN })).body.giro;
const story = async (mes) => (await request('GET', `/api/admin/month-story?month=${mes}`, { token: TOKEN })).body.resellers || [];

let rid, kid, FIXA_ID;
test('prepara: revendedora com kit fechado em DEZEMBRO deixando R$80,00 de acerto', () => {
  rid = db.prepare("INSERT INTO resellers (name, status, commission_pct) VALUES ('Carrega Teste', 'ativa', 0.30)").run().lastInsertRowid;
  const uid = db.prepare('INSERT INTO users (name, username, role, reseller_id) VALUES (?, ?, ?, ?)').run('Carrega Teste', 'carrega-1', 'revendedora', rid).lastInsertRowid;
  kid = db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, created_by, delivered_at) VALUES (?, 1, 'aguardando_fechamento', ?, '2026-11-20 12:00:00')").run(rid, uid).lastInsertRowid;
  db.prepare("INSERT INTO kit_closures (kit_id, total_sold_confirmed_cents, total_commission_cents, total_due_to_sexs_cents, cost_of_goods_sold_cents, gross_profit_cents, created_at) VALUES (?, 11400, 3400, 8000, 3000, 5000, '2026-12-22 18:00:00')").run(kid);
  const fx = db.prepare("INSERT INTO fixed_expenses (name, amount_cents, due_day, active) VALUES ('Render da Carrega', 2000, 5, 1)").run();
  FIXA_ID = fx.lastInsertRowid;
  assert.ok(rid && kid && FIXA_ID);
});

test('dezembro mostra a pendência e o lucro do fechamento', async () => {
  const st = await story('2026-12');
  const c = st.flatMap((r) => r.closed || []).find((x) => x.kit_id === kid);
  assert.ok(c, 'o kit fechado em dezembro aparece em dezembro');
  assert.equal(c.due_cents, 8000); assert.equal(c.paid_cents, 0); assert.equal(c.pending_cents, 8000);
  assert.equal(c.gross_profit_cents, 5000, 'lucro é do mês do fechamento');
  const g = await giro('2026-12');
  assert.equal(g.despesas_a_marcar_cents, 2000, 'a conta fixa do mês ainda sem ✓ aparece no cartão');
});

test('a COBRANÇA atravessa para janeiro e fevereiro sem mudar o mês do faturamento', async () => {
  for (const mes of ['2027-01', '2027-02']) {
    const d = (await request('GET', `/api/financial/cash-ledger?month=${mes}`, { token: TOKEN })).body;
    const set = (d.settlements || []).find((x) => x.kit_id === kid);
    assert.ok(set, `pendência do kit #${kid} continua no caderno de ${mes}`);
    assert.equal(set.open_cents, 8000);
    assert.equal(set.reseller, 'Carrega Teste');
    const st = await story(mes);
    assert.equal(st.flatMap((r) => r.closed || []).find((x) => x.kit_id === kid), undefined, `dezembro não migra para ${mes}`);
  }
  const g2 = await giro('2027-02');
  assert.equal(g2.sobrou_caixa_mes_cents, 0, 'fevereiro ainda não tem dinheiro nenhum');
  assert.equal(g2.trazido_giro_cents + g2.trazido_lucro_cents, 0, 'nada herdado: dezembro não deixou caixa');
});

test('o acerto que cai em janeiro entra no BOLSO de janeiro e abate a pendência de dezembro', async () => {
  const r = await request('POST', '/api/financial/receivable-payments', { token: TOKEN, body: { reseller_id: rid, kit_id: kid, amount_cents: 3000, paid_at: '2027-01-09', notes: 'pix de janeiro' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const g1 = await giro('2027-01');
  assert.equal(g1.recebimentos_cents, 3000, 'o dinheiro de janeiro conta em janeiro');
  assert.equal(g1.sobrou_caixa_mes_cents, 3000);
  const g2 = await giro('2027-02');
  assert.equal(g2.recebimentos_cents, 0, 'janeiro não vaza para fevereiro');
  assert.equal(g2.trazido_giro_cents, 3000, 'fevereiro herda os R$30,00 como saldo que chegou');
  assert.equal(g2.bolso_giro_cents, 3000, 'bolso de fevereiro = o que chegou + o que herda');
  const st = await story('2026-12');
  const c = st.flatMap((x) => x.closed || []).find((x) => x.kit_id === kid);
  assert.equal(c.paid_cents, 3000); assert.equal(c.pending_cents, 5000, 'a dívida de dezembro diminuiu, o mês dela não mudou');
  const d = (await request('GET', '/api/financial/cash-ledger?month=2027-02', { token: TOKEN })).body;
  assert.equal((d.settlements || []).find((x) => x.kit_id === kid).open_cents, 5000, 'a cobrança continua viva nos meses seguintes');
});

test('despesa fixa é do mês em que foi marcada paga (dezembro pago, janeiro cobra de novo)', async () => {
  const p = await request('POST', `/api/financial/fixed-expenses/${FIXA_ID}/pay`, { token: TOKEN, body: { month: '2026-12', pool: 'giro' } });
  assert.equal(p.body.paid, true);
  const gd = await giro('2026-12');
  assert.equal(gd.fixas_pagas_cents, 2000, 'saiu do caixa de dezembro');
  // identidade do cartão: bolsos = cofre + ⟲ herdado + sobra do mês
  assert.equal(gd.bolso_giro_cents + gd.bolso_lucro_cents,
    (gd.abertura_cents || 0) + gd.trazido_giro_cents + gd.trazido_lucro_cents + gd.sobrou_caixa_mes_cents,
    'bolsos = cofre + herdado + sobra');
  assert.equal(gd.sobrou_caixa_mes_cents, -2000, 'dezembro: entrou 3.000? não — só a conta de 20 paga');
  const gj = await giro('2027-01');
  assert.equal(gj.fixas_pagas_cents, 0, 'janeiro não foi pago ainda');
  assert.equal(gj.despesas_a_marcar_cents, 2000, 'e por isso janeiro avisa a conta pendente');
  const lista = (await request('GET', '/api/financial/fixed-expenses?month=2027-01', { token: TOKEN })).body;
  const row = (lista.expenses || []).find((x) => x.id === FIXA_ID);
  assert.equal(row.paid, false, 'na lista de janeiro ela aparece aberta de novo');
});
test('🤝 comissão NÃO abate o bolso: ela já ficou com a menina antes de chegar (CEO 08/01)', async () => {
  const antes = await giro('2027-01');
  const cols = db.prepare('PRAGMA table_info(commission_payments)').all().map((c) => c.name);
  const dataCol = cols.includes('paid_at') ? 'paid_at' : 'created_at';
  const args = cols.includes('paid_at')
    ? db.prepare('INSERT INTO commission_payments (reseller_id, kit_id, amount_cents, ' + dataCol + ', notes) VALUES (?,?,?,?,?)')
        .run(rid, kid, 9000, '2027-01-12 10:00:00', 'comissão segurada por elas')
    : db.prepare('INSERT INTO commission_payments (reseller_id, kit_id, amount_cents, ' + dataCol + ', notes) VALUES (?,?,?,?,?)')
        .run(rid, kid, 9000, '2027-01-12 10:00:00', 'comissão segurada por elas');
  assert.ok(args.changes === 1, 'lançamento de comissão registrado (colunas: ' + cols.join(',') + ')');
  const depois = await giro('2027-01');
  assert.equal(depois.comissoes_pagas_cents - antes.comissoes_pagas_cents, 9000, 'aparece no payload como informação');
  assert.equal(depois.sobrou_caixa_mes_cents, antes.sobrou_caixa_mes_cents, 'NÃO abate a sobra do mês');
  assert.equal(depois.bolso_giro_cents, antes.bolso_giro_cents, 'NÃO abate o bolso do giro');
  assert.equal(depois.bolso_lucro_cents, antes.bolso_lucro_cents, 'NÃO abate o bolso do lucro');
  assert.ok(depois.comissao_retida_mes_cents >= 0, 'traz a comissão retida do mês (kits que fecharam)');
  // e o mês anterior ao controle continua sem herdar saldo de dezembro
  // ⟲ herdado em fevereiro = soma das sobras controladas (dez −20 + jan +30 = +10)
  const dez = await giro('2026-12');
  assert.equal((await giro('2027-02')).trazido_giro_cents, dez.sobrou_caixa_mes_cents + depois.sobrou_caixa_mes_cents, 'herança vem das sobras dos meses, nunca das comissões');
});
