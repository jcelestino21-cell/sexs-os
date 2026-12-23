'use strict';
/**
 * Render-exec smoke do SPA (a tela é um string-concat gigante; grep nenhum pega
 * ReferenceError de ordem de variável — foi assim que 'kitsTxt' (card do acerto) e
 * 'lojaTot' (tela de Revendedoras) quebraram em produção passando em todo o resto).
 * Estes testes EXTRAEM a função do HTML real e a EXECUTAM com stubs: se jogar
 * exceção ou sumir com um dado, cai aqui antes de subir.
 */
process.env.SEXSOS_DB_PATH = ':memory:';
process.env.PORT = 0;

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
function extract(name) {
  const m = html.match(new RegExp(`async function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(m, `função ${name} sumiu do index.html (renomeada? moveram pra outro arquivo?)`);
  return m[0];
}

function sandbox(extra) {
  const els = {};
  const $ = (sel) => (els[sel] = els[sel] || { innerHTML: '' });
  const api = (url) => {
    const data = extra.apiMap[url] !== undefined ? extra.apiMap[url] : {};
    const p = Promise.resolve(JSON.parse(JSON.stringify(data)));
    p.catch = () => p; // permite o padrão `api(...).catch(f)` do SPA
    return p;
  };
  const sb = {
    window: {}, console, $, api,
    S: { token: 'stub', user: { name: 'Teste' } }, // sessão global do SPA (login existe na página de verdade)
    esc: (s) => String(s == null ? '' : s),
    toast: () => {},
    document: { getElementById: $, addEventListener(){}, removeEventListener(){}, createElement: () => ({ style: {}, select(){}, remove(){}, value: '' }),
      body: { appendChilded: [], appendChild(c) { (this.appendChilded = this.appendChilded || []).push(c); }, removeChild(){} } },
    navigator: {}, location: { origin: 'https://x.test' },
    els,
  };
  vm.createContext(sb);
  return sb;
}

test('tela de Revendedoras renderiza sem exceção, com lojinha + contador (mesmo zerado)', async () => {
  const sb = sandbox({
    apiMap: {
      '/api/resellers': { resellers: [
        { id: 1, name: 'Flávia', status: 'ativa', commission_pct: 0.3, phone: '(16) 9…', store_slug: 'flavia', portal_username: 'flavia' },
        { id: 2, name: 'Sem Loja', status: 'inativa', commission_pct: 0.25, phone: null, store_slug: null },
      ] },
      '/api/kits': { kits: [{ id: 39, status: 'entregue' }] },
      '/api/store/stats': { stats: [{ id: 1, views14: 2, pedidos14: 1 }] },
    },
  });
  vm.runInContext(extract('renderResellers') + '\nrenderResellers();', sb);
  await new Promise((r) => setTimeout(r, 40));
  const out = sb.els['#v-resellers'].innerHTML;
  assert.ok(!out.includes('Cannot read properties'), 'a tela caiu no catch: ' + out.slice(0, 140));
  assert.ok(out.includes('👁 2 · 💬 1'), 'contador da Flávia visível');
  assert.ok(out.includes('lojinhas nos últimos 14 dias: 2'), 'total no cabeçalho');
  assert.ok(out.includes('/loja/flavia'), 'link da lojinha com slug do servidor');
  assert.ok(!out.includes('/loja/Sem'), 'inativa sem lojinha não ganha link');
});

test('tela de Revendedoras não quebra com lista VAZIA (ramo do empty-state)', async () => {
  const sb = sandbox({ apiMap: { '/api/resellers': { resellers: [] }, '/api/kits': { kits: [] }, '/api/store/stats': { stats: [] } } });
  vm.runInContext(extract('renderResellers') + '\nrenderResellers();', sb);
  await new Promise((r) => setTimeout(r, 40));
  const out = sb.els['#v-resellers'].innerHTML;
  assert.ok(out.includes('Nenhuma revendedora'), 'empty-state renderizado');
  assert.ok(!out.includes('Cannot read properties'), 'sem exceção no ramo vazio: ' + out.slice(0, 140));
});

test('card de acerto do portal renderiza (kits, valor e botão Pix) — o bug do kitsTxt nunca mais', async () => {
  const sb = sandbox({
    apiMap: {
      '/api/portal/acerto': {
        open_cents: 1856,
        items: [{ kit_id: 31, cycle_number: 3, open_cents: 1856, pix: { code: '000201fake', key_display: '68.253.745/0001-04' } }],
        pix: { code: '000201fakeTotal', key_display: '68.253.745/0001-04' },
      },
    },
  });
  vm.runInContext(extract('loadPortalAcerto') + '\nloadPortalAcerto();', sb);
  await new Promise((r) => setTimeout(r, 40));
  const out = sb.els['#portal-acerto'].innerHTML;
  assert.ok(out.includes('Kit #31'), 'linha do kit');
  assert.ok(out.includes('R$ 18,56'), 'valor formatado');
  assert.ok(out.includes('💸 Pix'), 'botão de cópia por kit');
  assert.ok(out.includes('Pix do total'), 'botão do total');
});

test('portal com zero pendência limpa o card (menina sem dívida não vê cobrança)', async () => {
  const sb = sandbox({ apiMap: { '/api/portal/acerto': { open_cents: 0, items: [], pix: null } } });
  sb.els['#portal-acerto'] = { innerHTML: '<resíduo/>' };
  vm.runInContext(extract('loadPortalAcerto') + '\nloadPortalAcerto();', sb);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sb.els['#portal-acerto'].innerHTML, '');
});

test('página da lojinha pinta grade + botão "pedir no zap" a partir do payload real da rota', async () => {
  // o <script> do loja.html é uma IIFE que chama fetch(); stubamos fetch e document.
  const loja = fs.readFileSync(path.join(__dirname, '..', 'public', 'loja.html'), 'utf8');
  const script = loja.match(/<script>([\s\S]*?)<\/script>/)[1];
  const payload = {
    ok: true, enabled: true, brand: 'SexS',
    generated_at: new Date().toISOString(),
    reseller: { id: 1, name: 'Flávia Silva', greeting: 'Flávia', whatsapp: '5516994181014', slug: 'flavia' },
    categories: ['Géis'], products: [
      { id: 12, name: 'Kuloko Gel Excitante 15g', category: 'Géis', description: 'quentinho', photo_url: '/api/product-image/12', censored: false },
      { id: 23, name: 'Pênis Aromático 14cm', category: 'Géis', description: '', photo_url: '', censored: true },
      { id: 123, name: 'Blendy Uva', category: 'Géis', description: '', photo_url: '', censored: false },
    ],
    contact: { whatsapp: '5516988638987', work_with_us_message: 'Quer revender?' },
  };
  const els = {};
  const $ = (id) => (els['#' + id] = els['#' + id] || { textContent: '', innerHTML: '', hidden: false, addEventListener: () => {}, querySelectorAll: () => [] });
  const json = (v) => { const p = Promise.resolve(v); p.catch = () => p; return p; };
  const sb = {
    window: {}, console, Date, encodeURIComponent, JSON, String, Number, Boolean, Array, Object, RegExp, Math, Promise,
    document: { title: '', getElementById: (id) => $(id), createElement: () => ({ style: {}, select(){}, value:'' }), body: { appendChild(){} } },
    navigator: {}, location: { href: 'https://x.test/loja/flavia' },
    setTimeout: (f) => 0,
    fetch: (u) => (String(u).includes('hit') ? json({}) : json({ status: 200, json: async () => payload })),
  };
  vm.createContext(sb);
  vm.runInContext(script.replace('__SLUG__', 'flavia'), sb);
  await new Promise((r) => setTimeout(r, 60));
  const grid = els['#grid'].innerHTML;
  assert.ok(grid.includes('Kuloko Gel Excitante 15g'), 'produto com foto da menina na grade');
  assert.ok(grid.includes('wa.me/5516994181014'), 'pedido cai no WhatsApp DELA');
  assert.ok(grid.includes('foto discreta'), 'censurada mantém o cartão discreto na lojinha');
  assert.ok(grid.includes('foto em breve'), 'sem foto = cartãozinho na lojinha também');
  assert.ok(els['#h1'].innerHTML.includes('Flávia'), 'título com o nome dela');
});

test('vitrine da CEO (renderCentral) pinta cards + histórico + grade sem exceção', async () => {
  const sb = sandbox({
    apiMap: {
      '/api/central/catalog': { products: [
        { id: 1, name: 'Kuloko Central', category: 'Géis Excitantes', photo_url: '', unit: 'unidade', cost_cents: 500, ideal_price_cents: 1500, min_price_cents: 1200, promo_price_cents: null, depot_qty: 3 },
      ] },
      '/api/central/sales': { month: '2026-12', today: '2026-12-07', rows: [
        { id: 9, day: '2026-12-07', product_name: 'Kuloko Central', quantity: 1, unit_sale_price_cents: 1500 },
      ], totals: { qty: 1, receita_cents: 1500, custo_cents: 500, lucro_bruto_cents: 1000, ref_comissao_cents: 375, ref_sobra_cents: 1125 } },
    },
  });
  vm.runInContext(extract('renderCentral') + '\nrenderCentral();', sb);
  await new Promise((r) => setTimeout(r, 50));
  const out = sb.els['#v-central'].innerHTML;
  assert.ok(!out.includes('carregando'), 'a tela travou no loading');
  assert.ok(out.includes('Kuloko Central'), 'card da vitrine presente');
  assert.ok(out.includes('foto em breve'), 'sem foto = cartãozinho igualzinho ao das lojinhas');
  assert.ok(out.includes('desfazer'), 'venda de hoje com botão desfazer');
  assert.ok(out.includes('R$ 15,00') && out.includes('R$ 10,00'), 'receita e lucro formatados');
  assert.ok(out.includes('25%'), 'régua comparativa visível');
});

test('photoState do /catalogo: os três estados com as frases irmãs das lojinhas', () => {
  const cat = fs.readFileSync(path.join(__dirname, '..', 'public', 'catalogo.html'), 'utf8');
  const fn = cat.match(/function photoState\(p\) \{[\s\S]*?\n\}/)[0];
  const sb = { esc: (s) => String(s), window: {} };
  vm.createContext(sb);
  vm.runInContext(fn, sb);
  const cens = sb.photoState({ censored: true, photo_url: '', name: 'X' });
  assert.ok(cens.html.includes('foto discreta') && cens.html.includes('peça no zap'), 'censurada suave');
  assert.ok(cens.cls.includes('censurada'));
  const vazio = sb.photoState({ censored: false, photo_url: '', name: 'Y' });
  assert.match(vazio.html, /foto(?:<br \/\>)?em breve/, 'sem foto = em breve');
  const real = sb.photoState({ censored: false, photo_url: '/api/product-image/9', name: 'Z' });
  assert.ok(real.html.includes('<img') && real.cls === '', 'com foto = img normal');
});

test('modal "Registrar compra": produto novo aparece na hora e o botão ➕ dispara o cadastro', async () => {
  // DOM de mentira minimalista: o modal só usa createElement/innerHTML/querySelector(id)/events.
  function fakeEl(id) {
    const listeners = {};
    return {
      id, innerHTML: '', value: '', checked: true, disabled: false, textContent: '',
      style: { cssText: '' }, dataset: {}, children: [], hidden: false,
      appendChild(c) { this.children.push(c); return c; }, remove() {}, focus() {}, select() {},
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      dispatchEvent(ev) { (listeners[ev.type] || []).forEach((fn) => fn(ev)); return true; },
      querySelector(sel) { return this._kids[sel] = this._kids[sel] || fakeEl(sel); },
      _kids: {},
      onclick: null,
    };
  }
  const sb = sandbox({ apiMap: { '/api/products': { products: [
    { id: 1, name: 'Kuloko Gel', category: 'Géis', last_purchase_cost_cents: 500, available_balance: 4, reserved: 0, active: 1 },
  ] } } });
  sb.Event = function (type) { this.type = type; };
  sb.SI_IN = null; // global do SPA (modal aberto); sem o stub o `if (SI_IN)` da função nasceria ReferenceError
  sb.siNorm = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
  sb.document.createElement = (t) => fakeEl(t);
  let toasts = [];
  sb.toast = (m) => toasts.push(String(m));
  const posted = [];
  sb.api = (url, opt) => {
    if (url === '/api/admin/stock-in') posted.push(JSON.parse(opt.body));
    const p = Promise.resolve({ products: sb.__prods }); p.catch = () => p; return p;
  };
  sb.__prods = [{ id: 1, name: 'Kuloko Gel', category: 'Géis', last_purchase_cost_cents: 500, available_balance: 4, reserved: 0, active: 1 }];
  vm.runInContext(extract('openStockInModal') + '\nopenStockInModal();', sb);
  await new Promise((r) => setTimeout(r, 60));
  // document.body recebeu o overlay (véu); o conteúdo é o FILHO dele, o modal de verdade
  const added = sb.document.body.appendChilded;
  const overlayEl = (added || []).slice(-1)[0];
  assert.ok(overlayEl, 'overlay montado');
  const modal = overlayEl.children[0];
  assert.ok(modal, 'modal montado sem exceção');
  assert.ok(modal.innerHTML.includes('➕ produto novo'), 'botão de produto novo visível');
  assert.ok(modal.innerHTML.includes('cadastro na hora') || modal.innerHTML.includes('cadastro na hora'), 'subtítulo explica o fluxo');
  const elProd = modal.querySelector('#si-prod');
  elProd.value = 'Blendy Novíssimo Uva';
  elProd.dispatchEvent({ type: 'input' });
  const elNew = modal.querySelector('#si-new');
  assert.equal(elNew.style.display, 'block', 'bloco de cadastro novo abriu com nome desconhecido');
  // lançar: 1º clique = pedir confirmação, 2º = POST com create_if_missing
  const ok = modal.querySelector('#si-ok');
  ok.dataset = {};
  elProd.value = 'Blendy Novíssimo Uva';
  modal.querySelector('#si-qty').value = '3';
  modal.querySelector('#si-cost').value = '10,00';
  modal.querySelector('#si-cat').value = 'Géis';
  modal.querySelector('#si-code').value = 'NX-1';
  await ok.onclick();
  assert.equal(posted.length, 0, 'sem confirmar nada é enviado');
  assert.ok(ok.textContent.includes('Cadastrar'), 'botão mudou pedindo confirmação');
  await ok.onclick();
  assert.equal(posted.length, 1, 'segundo clique lançou');
  const item = posted[0].items[0];
  assert.equal(item.create_if_missing, true);
  assert.equal(item.unit_cost_cents, 1000);
  assert.equal(item.category, 'Géis');
});
// ───────────── 📆 tabela do CICLO: rodapé tem que ser a soma das linhas ─────────────
/** O bloco da tabela do ciclo não é uma função isolada no SPA — extraímos por âncoras e
 *  fechamos as chaves que ficam abertas (o bloco cai no meio de um if/else). */
function cycleBlock() {
  const start = html.indexOf("    var cf = cfData || { kits: [], totals: {} };");
  assert.ok(start > -1, 'âncora do bloco do ciclo sumiu do index.html');
  const endMark = "'</table></div>';";
  const end = html.indexOf(endMark, start);
  assert.ok(end > -1, 'fim da tabela do ciclo sumiu do index.html');
  let b = html.slice(start, end + endMark.length);
  b += '\n' + '}'.repeat(Math.max(0, (b.match(/\{/g) || []).length - (b.match(/\}/g) || []).length));
  return b + '\nreturn cycleHtml;\n';
}

function renderCycle(cfData, storyData, mes) {
  const sb = {
    window: {}, console, Date, JSON, Math, String, Number, Array, Object, RegExp,
    finPeriod: mes, ledgerMonth: mes, cfData, storyData,
    f: (c) => 'R$' + ((c || 0) / 100).toFixed(2).replace('.', ','),
    esc: (x) => String(x == null ? '' : x),
  };
  vm.createContext(sb);
  return vm.runInContext('(function(){' + cycleBlock() + '\n})()', sb, { filename: 'ciclo' });
}
const reais = (h) => [...h.matchAll(/R\$([\d.]+,\d{2})/g)].map((m) => parseFloat(m[1].replace(/\./g, '').replace(',', '.')));

test('📆 rodapé TOTAL do ciclo é a soma das linhas mostradas — kit de outro mês não entra', () => {
  // Dois kits abertos: um fecha em dezembro, o outro em janeiro (caso real: Maira trocou
  // de kit dia 22/12 e o #47 só fecha em janeiro). O endpoint devolve os dois com um
  // `totals` único — se o rodapé usar cf.totals, dezembro mostra dinheiro de janeiro.
  const cfData = {
    kits: [
      { kit_id: 40, reseller: 'Tainá', reseller_id: 4, status: 'entregue', commission_pct: 0.25, fechar_em: '2026-12',
        qty_sold: 2, sold_informada_cents: 2382, sold_confirmada_cents: 0, giro_informado_cents: 790, giro_confirmado_cents: 0,
        due_forecast_cents: 1787, due_confirmed_cents: 0, lucro_forecast_cents: 997, paid_cents: 0, pending_confirmed_cents: 0 },
      { kit_id: 47, reseller: 'Maira', reseller_id: 8, status: 'entregue', commission_pct: 0.25, fechar_em: '2027-01',
        qty_sold: 10, sold_informada_cents: 13989, sold_confirmada_cents: 2475, giro_informado_cents: 4654, giro_confirmado_cents: 825,
        due_forecast_cents: 12348, due_confirmed_cents: 1856, lucro_forecast_cents: 6869, paid_cents: 0, pending_confirmed_cents: 1856 },
    ],
    totals: { sold_cents: 18846, due_forecast_cents: 14135, giro_cents: 6269, lucro_forecast_cents: 7866, paid_cents: 0, pending_cents: 1856 },
  };
  const story = { month: '2026-12', resellers: [] };

  const dez = renderCycle(JSON.parse(JSON.stringify(cfData)), JSON.parse(JSON.stringify(story)), '2026-12');
  const jan = renderCycle(JSON.parse(JSON.stringify(cfData)), JSON.parse(JSON.stringify(story)), '2027-01');
  assert.ok(dez.includes('Kit') && dez.includes('#40'), 'dezembro lista o kit que fecha em dezembro');
  assert.ok(!dez.includes('#47'), 'dezembro NÃO lista o kit que fecha em janeiro: ' + dez.slice(0, 120));
  const td = reais(dez.split('TOTAL')[1] || '');
  const tj = reais(jan.split('TOTAL')[1] || '');
  assert.equal(td[0], 23.82, `rodapé de dezembro = R$23,82 (a linha mostrada), veio ${td[0]}`);
  assert.equal(tj[0], 164.64, `rodapé de janeiro = R$164,64, veio ${tj[0]}`);
  assert.equal(Math.round((td[0] + tj[0]) * 100), cfData.totals.sold_cents, 'os dois meses juntos dão o total do endpoint — nada se perdeu no filtro');
});

test('📆 menina com REAL no mês não aparece 2×: o kit novo fica só no mês dele, e o rodapé idem', () => {
  // caso real de dezembro: Gizelle fechou o #35 (REAL) e o kit novo #44 fecha em janeiro.
  const kit44 = { kit_id: 44, reseller: 'Gizelle', reseller_id: 6, status: 'entregue', commission_pct: 0.25, fechar_em: '2027-01',
    qty_sold: 2, sold_informada_cents: 5000, sold_confirmada_cents: 0, giro_informado_cents: 1600, giro_confirmado_cents: 0,
    due_forecast_cents: 3750, due_confirmed_cents: 0, lucro_forecast_cents: 3400, paid_cents: 0, pending_confirmed_cents: 0 };
  const cfData = { kits: [JSON.parse(JSON.stringify(kit44))], totals: { sold_cents: 5000, due_forecast_cents: 3750, giro_cents: 1600, lucro_forecast_cents: 3400 } };
  const story = () => ({ month: '2026-12', resellers: [{ reseller_id: 6, reseller: 'Gizelle', renovada: true, next: { kit_id: 44, fecha_em: '2027-01' },
    closed: [{ kit_id: 35, closed_at: '2026-12-22 18:10:31', revenue_cents: 12925, commission_cents: 3231, due_cents: 9694, cogs_cents: 3834, gross_profit_cents: 5860, paid_cents: 9694, pending_cents: 0 }] }] });

  const dez = renderCycle(JSON.parse(JSON.stringify(cfData)), story(), '2026-12');
  assert.ok(dez.includes('Gizelle') && dez.includes('REAL'), 'a linha REAL dela aparece');
  assert.ok(dez.includes('🔁 renovada — kit #44 fecha 01/2027'), 'renovação diz o mês do kit novo');
  assert.equal((dez.match(/Gizelle/g) || []).length, 1, 'a menina aparece UMA vez em dezembro: ' + (dez.match(/Gizelle/g) || []).length);
  assert.equal(Math.round(reais(dez.split('TOTAL')[1])[0] * 100), 12925, 'rodapé de dezembro = só o REAL dela');

  const jan = renderCycle(JSON.parse(JSON.stringify(cfData)), story(), '2027-01');
  assert.ok(jan.includes('#44'), 'em janeiro o kit novo aparece como previsão');
  assert.ok(!jan.includes('REAL — ') && !jan.includes('fechou 2026-12-22'), 'o fechamento de dezembro não migra pra janeiro');
  assert.equal(Math.round(reais(jan.split('TOTAL')[1])[0] * 100), 5000, 'rodapé de janeiro = os R$50,00 do kit #44');
});
