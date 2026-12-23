'use strict';
/**
 * 🔄 CAIXA DE GIRO — pedido da CEO (08/01): depois de dar baixa numa conta, o caixa
 * guardado tem que mostrar a sobra PRA GIRAR, separada do lucro. Regras cobertas:
 *  - abertura do cofre (rota própria, regravável);
 *  - compra de mercadoria lançada no estoque sai do giro SOZINHA (via lotes);
 *  - conta do caderno só sai do giro quando clicada em "paguei" (✓ baixa);
 *  - recebimento de acerto entra; 'receber' do caderno só entra quando baixado;
 *  - saque do lucro sai do giro mas NUNCA entra em despesas/lucro;
 *  - desfazer baixa devolve o dinheiro (toggle).
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;
process.env.SEXSOS_GIRO_ANCHOR = '2000-01-01 00:00:00'; // no teste nada é 'pré-história'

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

let TOKEN;
test('setup: login da CEO', async () => {
  const { hash, salt } = hashPassword('ceonova-123');
  const id = db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)')
    .run('CEO Nova', 'ceo-giro', 'ceo', hash, salt).lastInsertRowid;
  db.prepare('INSERT INTO pricing_rules (version, cost_multiplier, commission_pct, premium_multiplier, active, created_by) VALUES (1, 3.0, 0.30, 1.3, 1, ?)').run(id);
  const r = await request('POST', '/api/auth/login', { body: { username: 'ceo-giro', password: 'ceonova-123' } });
  TOKEN = r.body.token;
  assert.ok(TOKEN);
});

const giro = async () => (await request('GET', '/api/financial/cash-ledger', { token: TOKEN })).body.giro;
// baseline: o banco de teste nasce com seed (lotes/contas) — o que importa aqui são as
// VARIAÇÕES que cada ação da CEO provoca, não o valor absoluto do mundo seedado.
let B;
test('setup: foto inicial do giro', async () => {
  B = await giro();
  assert.equal(B.abertura_cents, 0);
  assert.equal(B.entradas_cents, 0);
});

test('abertura do cofre vale como dinheiro guardado', async () => {
  const r = await request('POST', '/api/financial/cash-ledger/opening', { token: TOKEN, body: { amount_cents: 50000 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const g = await giro();
  assert.equal(g.abertura_cents, 50000);
  assert.equal(g.saldo_cents, B.saldo_cents + 50000, 'abrir o cofre soma no saldo');
});

// CEO 08/01: "esses R$657,09 não precisa calcular, porque eles são PRODUTO, é estoque —
// não tem nada a ver com acerto de revendedora, com o giro, com o lucro, com despesa".
// Antes a compra de mercadoria abatia o bolso e a tela mostrava giro negativo num mês em
// que tinha dinheiro entrando de verdade. Agora o valor vira 🧊 estoque, não saída.
test('compra de mercadoria vira estoque e NÃO abate os bolsos', async () => {
  const r = await request('POST', '/api/admin/stock-in', { token: TOKEN, body: {
    items: [{ name: 'Bolsinha sortida', qty: 2, unit_cost_cents: 1500, create_if_missing: true }], reason: 'compra atacadão',
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const g = await giro();
  assert.equal(g.compras_meradoria_cents - B.compras_meradoria_cents, 3000, '2 × R$15 viraram produto');
  assert.equal(g.virou_produto_cents - B.virou_produto_cents, 3000, 'aparece como produto, não como despesa');
  assert.equal(g.saldo_cents, B.saldo_cents + 50000, 'estoque não mexe no bolso do dinheiro');
  assert.equal(g.bolso_giro_cents, B.bolso_giro_cents + 50000, 'giro intacto: o caixa só virou 🧊 produto');
  assert.ok(g.parado_total_cents >= 3000, 'as 2 bolsinhas aparecem como giro parado');
  assert.ok(g.em_deposito_cents - B.em_deposito_cents === 3000 || g.em_bolsas_cents > 0, 'custo médio (R$15/un) atribuído a bolsa ou depósito');
});

test('conta do caderno só sai do caixa quando eu clico em "paguei"', async () => {
  const c = await request('POST', '/api/financial/cash-ledger', { token: TOKEN, body: { direction: 'pagar', description: 'Render', amount_cents: 14500 } });
  assert.equal(c.status, 200);
  let g = await giro();
  assert.equal(g.contas_pagas_cents, B.contas_pagas_cents, 'aberto não mexe no caixa');
  assert.equal(g.saldo_cents, B.saldo_cents + 50000, 'aberto ainda não saiu do bolso');
  const s = await request('POST', `/api/financial/cash-ledger/${c.body.id}/settle`, { token: TOKEN, body: {} });
  assert.equal(s.body.status, 'pago');
  g = await giro();
  assert.equal(g.contas_pagas_cents - B.contas_pagas_cents, 14500);
  assert.equal(g.saldo_cents, B.saldo_cents + 50000 - 14500, '500 − 145 = 355 (estoque não abateu)');
  // toggle: desfazer devolve
  await request('POST', `/api/financial/cash-ledger/${c.body.id}/settle`, { token: TOKEN, body: {} });
  g = await giro();
  assert.equal(g.saldo_cents, B.saldo_cents + 50000, 'reativar devolve o dinheiro ao giro');
  await request('POST', `/api/financial/cash-ledger/${c.body.id}/settle`, { token: TOKEN, body: {} });
});

test('saque do lucro sai do giro mas NÃO vira despesa (lucro intocado)', async () => {
  const C = await giro();
  // cofre +500 − render 145 = +355 (a render fica paga de propósito aqui). Os R$30 de
  // estoque NÃO entram: produto é 🧊 ativo, não saída de caixa (CEO 08/01).
  assert.equal(C.saldo_cents, B.saldo_cents + 50000 - 14500, 'checkpoint: render fica paga ao fim do teste anterior');
  const before = (await request('GET', '/api/financial/summary', { token: TOKEN })).body.summary;
  const c = await request('POST', '/api/financial/cash-ledger', { token: TOKEN, body: { direction: 'saque', description: 'meu lucro de dezembro', amount_cents: 10000 } });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  await request('POST', `/api/financial/cash-ledger/${c.body.id}/settle`, { token: TOKEN, body: {} });
  const g = await giro();
  assert.equal(g.saques_cents - C.saques_cents, 10000);
  assert.equal(g.contas_pagas_cents, C.contas_pagas_cents, 'saque NÃO entrou em "contas pagas"');
  assert.equal(g.saldo_cents, C.saldo_cents - 10000, 'saiu do giro');
  const after = (await request('GET', '/api/financial/summary', { token: TOKEN })).body.summary;
  assert.equal(after.despesas_operacionais_cents, before.despesas_operacionais_cents, 'saque não é despesa');
  assert.equal(after.saidas_caixa_cents, before.saidas_caixa_cents, 'saque não contamina o caixa antigo');
});

test('recebimento de acerto e "receber" baixado entram no giro', async () => {
  const C = await giro();
  // cria revendedora + kit + fechamento pra poder registrar recebimento real
  const rid = db.prepare("INSERT INTO resellers (name, status, commission_pct) VALUES ('Giro Teste', 'ativa', 0.30)").run().lastInsertRowid;
  const uid = db.prepare('INSERT INTO users (name, username, role, reseller_id) VALUES (?, ?, ?, ?)').run('Giro Teste', 'giroteste-1', 'revendedora', rid).lastInsertRowid;
  const koid = db.prepare("INSERT INTO kits (reseller_id, cycle_number, status, created_by) VALUES (?, 1, 'entregue', ?)").run(rid, uid).lastInsertRowid;
  db.prepare('INSERT INTO kit_closures (kit_id, total_sold_confirmed_cents, total_commission_cents, total_due_to_sexs_cents, cost_of_goods_sold_cents, gross_profit_cents) VALUES (?, 10000, 2000, 8000, 2000, 8000)').run(koid);
  const r = await request('POST', '/api/financial/receivable-payments', { token: TOKEN, body: { reseller_id: rid, kit_id: koid, amount_cents: 8000, notes: 'pix acerto' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rec = await request('POST', '/api/financial/cash-ledger', { token: TOKEN, body: { direction: 'receber', description: 'vaquinha brinde', amount_cents: 5000 } });
  await request('POST', `/api/financial/cash-ledger/${rec.body.id}/settle`, { token: TOKEN, body: {} });
  const g = await giro();
  assert.equal(g.recebimentos_cents - C.recebimentos_cents, 8000);
  assert.equal(g.outros_entradas_cents - C.outros_entradas_cents, 5000);
  assert.equal(g.saldo_cents, C.saldo_cents + 8000 + 5000, 'tudo somado bate');
});

test('✓ paguei da LISTA de fixas desconta do giro (bug de 08/01: pagava e não abatia)', async () => {
  const C = await giro();
  const fx = await request('POST', '/api/financial/fixed-expenses', { token: TOKEN, body: { name: 'Render do teste', amount_cents: 3500, due_day: 5 } });
  assert.equal(fx.status, 200, JSON.stringify(fx.body));
  let g = await giro();
  assert.equal(g.fixas_pagas_cents, C.fixas_pagas_cents, 'cadastro de fixa não mexe no caixa');
  assert.equal(g.saldo_cents, C.saldo_cents);
  const p = await request('POST', `/api/financial/fixed-expenses/${fx.body.expense.id}/pay`, { token: TOKEN, body: {} });
  assert.equal(p.body.paid, true);
  g = await giro();
  assert.equal(g.fixas_pagas_cents - C.fixas_pagas_cents, 3500, 'marcou ✓ → saiu do giro');
  assert.equal(g.saldo_cents, C.saldo_cents - 3500);
  // caderno não pode cobrar a mesma conta de novo (dupla contagem)
  const dup = await request('POST', '/api/financial/cash-ledger', { token: TOKEN, body: { direction: 'pagar', description: 'pagar a render do teste', amount_cents: 3500 } });
  assert.equal(dup.status, 400, 'gêmea de fixa é barrada: ' + JSON.stringify(dup.body));
  assert.match(dup.body.error, /duas vezes/);
  // desfazer o ✓ devolve
  await request('POST', `/api/financial/fixed-expenses/${fx.body.expense.id}/pay`, { token: TOKEN, body: {} });
  g = await giro();
  assert.equal(g.saldo_cents, C.saldo_cents, 'desfez a marca → dinheiro volta ao giro');
});

test('DOIS BOLSOS: conta marcada "📈 do lucro" não encosta no bolso do giro (CEO 08/01)', async () => {
  const C = await giro();
  const r = await request('POST', '/api/financial/cash-ledger', { token: TOKEN, body: { direction: 'pagar', description: 'mala pra viagem', amount_cents: 5000, source_pool: 'lucro' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await request('POST', `/api/financial/cash-ledger/${r.body.id}/settle`, { token: TOKEN, body: {} });
  let g = await giro();
  assert.equal(g.contas_do_lucro_cents - C.contas_do_lucro_cents, 5000);
  assert.equal(g.contas_pagas_cents, C.contas_pagas_cents, 'giro não foi tocado');
  assert.equal(g.bolso_lucro_cents - C.bolso_lucro_cents, -5000, 'saiu do bolso do lucro');
  assert.equal(g.bolso_giro_cents, C.bolso_giro_cents, 'bolso do giro intacto');
  // saque vai todo pro bolso do lucro
  assert.ok(g.bolso_lucro_cents <= -10000 - 5000, 'saque anterior também mora no lucro');
  // e o kit aberto sabe em que mês vai fechar (entrega + 30)
  const cf = await request('GET', '/api/admin/cycle-forecast', { token: TOKEN });
  assert.equal(cf.status, 200);
  const comKit = (cf.body.kits || []).find((x) => x.fechar_em);
  if (comKit) assert.match(comKit.fechar_em, /^\d{4}-\d{2}$/, 'fechar_em é um mês YYYY-MM');
});
