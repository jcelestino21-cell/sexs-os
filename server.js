// SexS OS — servidor (fundação do projeto, Seção 12 item 1).
// Sem dependências externas (ambiente sem acesso à rede para `npm install`).
// Usa apenas módulos nativos do Node 22: http, node:sqlite, node:crypto.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

loadEnv();

// FASE 10.5 — Backup automático: restaurar banco antes de qualquer coisa
const backupService = require('./src/backupService');
const pix = require('./src/pix');
const storeLink = require('./src/storeLink');
const centralSales = require('./src/centralSales');

const db = require('./db');
// 🔄 Caixa de giro (08/01): saldo inicial do dinheiro guardado da empresa — migration
// idempotente; NULL = ainda não definido (a CEO lança na tela Financeiro).
try { db.prepare('ALTER TABLE company_settings ADD COLUMN giro_opening_cents INTEGER').run(); } catch (e) {}
// bolso de origem ('giro' | 'lucro') de cada saída do caderno — CEO 08/01: "quero saber
// DE ONDE saiu o dinheiro"
// (o ALTER real acontece dentro da rota: db.js cria cash_ledger num bootstrap tardio)
try { db.prepare("ALTER TABLE fixed_expense_payments ADD COLUMN pool TEXT NOT NULL DEFAULT 'giro'").run(); } catch (e) {}
// 📅 data REAL do recebimento do acerto. A CEO viu o dinheiro entrar no dia 22 mas o
// lançamento nascia com created_at = hoje: ia para o mês errado e sumia do bolso (caso
// Maira R$212,20, 08/01). Idempotente; em banco novo a coluna já vem do schema.sql.
try { db.prepare('ALTER TABLE receivable_payments ADD COLUMN paid_at TEXT').run(); } catch (e) {}
const Router = require('./src/router');
const auth = require('./src/auth');
const { logAudit } = require('./src/audit');
const proposalService = require('./src/proposalService');
require('./src/stockIntents');       // registra o fluxo de compra de estoque (Diego)
const resellerService = require('./src/resellerService');
const kitService = require('./src/kitService');
const catalogService = require('./src/catalogService');
const financeService = require('./src/financeService');
const dashboardService = require('./src/dashboardService');
const commercialService = require('./src/commercialService');
const marketingService = require('./src/marketingService');
const advisorService = require('./src/advisorService');
require('./src/anaService');          // registra resumo e roteamento (Ana)
const councilService = require('./src/councilService');
const conversationalBrain = require('./src/conversationalBrain');
const documentService = require('./src/documentService');
const companyService = require('./src/companyService');
const docxGenerator = require('./src/docxGenerator');
const ordersService = require('./src/ordersService');
const kitPlanService = require('./src/kitPlanService');
const purchasePlanService = require('./src/purchasePlanService');
const { hasCapability, capabilitiesFor } = require('./src/authorization');
const notificationService = require('./src/notificationService');

// Despesas fixas recorrentes cadastradas pela CEO.
// 🖼️ Imagens próprias do catálogo: o cadastro só guardava photo_url (link quente do
// fornecedor — que quebra quando o site deles muda) e o Render apaga o disco a cada deploy.
// Os arquivos enviados pela CEO (fotos de Instagram da equipe de marketing, fotos reais)
// vivem aqui, em base64 no SQLite, e são servidos por GET /api/product-image/:id.
db.exec(`CREATE TABLE IF NOT EXISTS product_images (
  product_id INTEGER PRIMARY KEY REFERENCES products(id),
  mime TEXT NOT NULL, data_base64 TEXT NOT NULL, bytes INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// 📒 Caderno do mês (CEO): pagamentos que ela lança (imposto, brindes…) e pendências
// que carregam para o mês atual até dar baixa. Simples de propósito — sem conta corrente,
// sem partida dupla: é a listinha do "tenho que pagar / tenho que receber".
db.exec(`CREATE TABLE IF NOT EXISTS cash_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL CHECK(direction IN ('pagar','receber')),
  description TEXT NOT NULL, amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
  due_month TEXT, -- YYYY-MM; NULL = "deste mês"
  status TEXT NOT NULL DEFAULT 'aberto' CHECK(status IN ('aberto','pago')),
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT
)`);
// Pendências de acerto que a CEO decide não perseguir mais (ciclos antigos). O settlement
// continua no histórico do kit — só sai do caderno. Reversível por design.
db.exec(`CREATE TABLE IF NOT EXISTS settlement_dismissals (
  kit_id INTEGER PRIMARY KEY REFERENCES kits(id),
  reason TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// Cliques do link-da-bio (sexo? não: página /bio). Upsert por (dia, link) — leve, sem rows por clique.
db.exec(`CREATE TABLE IF NOT EXISTS bio_clicks (
  day TEXT NOT NULL,
  link TEXT NOT NULL,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, link)
)`);
// Baixa de despesa fixa por mês (✓ paguei). UNIQUE evita marcar a mesma conta duas vezes.
db.exec(`CREATE TABLE IF NOT EXISTS fixed_expense_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fixed_expense_id INTEGER NOT NULL REFERENCES fixed_expenses(id),
  month TEXT NOT NULL,
  paid_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id),
  -- bolso de origem do pagamento (giro|lucro): CEO 08/01 "esse 145 tem que sair de algum bolso"
  pool TEXT NOT NULL DEFAULT 'giro',
  UNIQUE(fixed_expense_id, month)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS fixed_expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  due_day INTEGER NOT NULL CHECK(due_day BETWEEN 1 AND 31), active INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// 🗺️ Abrangência: onde cada revendedora está. A coluna address já existia (e já era
// usada nos documentos de contratação!) — o que faltava era persistir o ponto que a CEO
// confirma no mapa (auto ou arrastado) e o bairro para agrupar mesmo quando o geocode falha.
try {
  const colsRes = new Set(db.prepare('PRAGMA table_info(resellers)').all().map((c) => c.name));
  for (const [name, def] of [['lat','REAL'],['lng','REAL'],['bairro','TEXT'],['geo_source','TEXT'],['geo_at','TEXT']]) {
    if (!colsRes.has(name)) db.exec(`ALTER TABLE resellers ADD COLUMN ${name} ${def}`);
  }
} catch (e) { console.log('[Migration] colunas geo em resellers:', e.message); }
// 👤 Backfill do portal automático: toda revendedora ATIVA sem conta ganha login com a senha
// padrão (mesma regra do cadastro novo); contas órfãs sem senha (legado do primeiro-acesso)
// são ativadas. Roda a cada boot e é idempotente — depois que todos têm conta, não faz nada.
try {
  const semConta = db.prepare(`SELECT r.* FROM resellers r WHERE r.status = 'ativa'
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.reseller_id = r.id AND u.role = 'revendedora')`).all();
  const semSenha = db.prepare(`SELECT r.* FROM users u JOIN resellers r ON r.id = u.reseller_id
    WHERE u.role = 'revendedora' AND u.password_hash IS NULL`).all();
  let feitos = 0;
  for (const r of semConta) { resellerService.ensurePortalUser(r, null); feitos += 1; }
  for (const r of semSenha) { resellerService.ensurePortalUser(r, null); feitos += 1; }
  if (feitos) console.log(`[Migration] portal automático: ${feitos} revendedora(s) providas`);
} catch (e) { console.log('[Migration] portal automático:', e.message); }
// Vínculo produto ↔ fornecedor. Nascido da necessidade da CEO de saber ONDE comprar cada
// item: o cadastro guarda um internal_code solto, mas não guarda de qual fornecedor ele é,
// nem o link, nem o preço que o fornecedor praticava quando o vínculo foi confirmado. Aqui
// vive isso — e a aba de Inteligência de Compra só compara preço entre fornecedores quando
// a linha tem vínculo confirmado por ela (linked_by) ou referência batendo com o site.
db.exec(`CREATE TABLE IF NOT EXISTS product_supplier_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id),
  supplier TEXT NOT NULL,
  supplier_ref TEXT,
  supplier_url TEXT,
  sku_id TEXT,
  observed_cost_cents INTEGER,
  supplier_stock INTEGER,
  note TEXT,
  linked_by INTEGER REFERENCES users(id),
  observed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(product_id, supplier)
)`);

// Cadastros iniciais solicitados pela CEO (idempotente).
const ceo = db.prepare("SELECT id FROM users WHERE username='ceo'").get();
if (ceo) {
  db.prepare("INSERT INTO fixed_expenses (name, amount_cents, due_day, created_by) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM fixed_expenses WHERE name = ?)").run('MEI',8000,20,ceo.id,'MEI');
  db.prepare("INSERT INTO fixed_expenses (name, amount_cents, due_day, created_by) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM fixed_expenses WHERE name = ?)").run('Render',3500,5,ceo.id,'Render');
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// -----------------------------------------------------------------------------
// MIGRAÇÃO: Reset de senhas conhecidas (correção de login 2026-08-12)
// Executa uma única vez para garantir que CEO e revendedoras tenham as senhas corretas.
// Usa flag no banco para não re-executar em restarts futuros.
// -----------------------------------------------------------------------------
(function resetKnownPasswords() {
  try {
    // Criar tabela kv_store se não existir
    db.exec("CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT)");

    // Verificar se já foi executado
    const flag = db.prepare("SELECT value FROM kv_store WHERE key = 'passwords_reset_20260812'").get();
    if (flag) return;

    const { hashPassword } = auth;

    // CEO
    const ceoHash = hashPassword('SexS2026@Jessica');
    db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE username = ?')
      .run(ceoHash.hash, ceoHash.salt, 'ceo');

    // Revendedoras
    const resellers = ['yasmin', 'flavia', 'larissa', 'taina', 'luana', 'gizelle'];
    for (const username of resellers) {
      const h = hashPassword('@Sexs2026');
      db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE username = ?')
        .run(h.hash, h.salt, username);
    }

    // Marcar flag para não rodar novamente
    db.prepare("INSERT INTO kv_store (key, value) VALUES ('passwords_reset_20260812', 'done')").run();

    console.log('[Migration] Senhas do CEO e revendedoras resetadas com sucesso.');
  } catch(e) {
    console.error('[Migration] Erro ao resetar senhas:', e.message);
  }
})();

// -----------------------------------------------------------------------------
// FASE 10.5 — CORREÇÃO: loadEnv() trata valores com aspas corretamente
// Antes: KEY="value" salvava "value" com aspas incluídas.
// Agora: remove aspas simples e duplas ao redor do valor.
// -----------------------------------------------------------------------------
function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      let value = m[2].trim();
      // Remove aspas ao redor do valor: "value" ou 'value'
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[m[1]] = value;
    }
  }
}

// -----------------------------------------------------------------------------
// FASE 10.5 — CORREÇÃO: IS_DEMO_MODE agora é fail-safe (opt-in, não opt-out).
//
// Antes: qualquer ambiente que não tivesse NODE_ENV=production explicitamente
// setado devolvia tokens de recuperação de senha na resposta HTTP. Isso é
// fail-open: esquecer de setar a variável = vazar credenciais.
//
// Agora: o token de demonstração SÓ é devolvido se SEXSOS_ENABLE_DEMO_TOKEN
// estiver explicitamente setado como "true". Esquecer de setar qualquer variável
// resulta no comportamento seguro (sem token na resposta).
// -----------------------------------------------------------------------------
const IS_DEMO_MODE = process.env.SEXSOS_ENABLE_DEMO_TOKEN === 'true';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

/**
 * Compara o If-None-Match do cliente com o ETag que nós geraríamos.
 * Aceita '*' e lista separada por vírgula, e ignora o prefixo 'W/' (validador fraco) —
 * sem isso o navegador ecoa exatamente o ETag fraco que recebeu e o servidor nunca devolve
 * 304, ou seja, a vitrine pagaria 25 KB de JSON a cada conferência.
 */
function etagMatches(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === '*') return true;
  const norm = (v) => String(v).trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1');
  const wanted = norm(etag);
  return raw.split(',').some((candidate) => candidate.trim() && norm(candidate) === wanted);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);

  // FASE 10.5 — JSONP: se res._jsonpCallback existe, responde como JavaScript
  if (res._jsonpCallback) {
    const safe = res._jsonpCallback.replace(/[^a-zA-Z0-9_$]/g, '');
    const jsonpBody = safe + '(' + body + ')';
    const buf = Buffer.from(jsonpBody, 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Length': buf.length,
    });
    res.end(buf);
    return;
  }

  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
  });
  res.end(buf);
}

// -----------------------------------------------------------------------------
// FASE 10.5 — CORREÇÃO: readJsonBody trata req.destroy() corretamente.
// Antes: quando data.length > 1e6, chamava req.destroy() mas não rejeitava a
// Promise, causando hang da requisição.
// Agora: rejeita com erro 413 (Payload Too Large).
// -----------------------------------------------------------------------------
function readJsonBody(req, maxLength = 1e6) {
  // FASE 10.5 — Se o body foi simulado a partir de query params (GET fallback para POST),
  // retorna diretamente sem tentar ler o stream do request.
  if (req._simulatedBody) {
    try { return Promise.resolve(JSON.parse(req._simulatedBody)); }
    catch(e) { return Promise.resolve({}); }
  }
  return new Promise((resolve, reject) => {
    let data = '';
    let destroyed = false;
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > maxLength && !destroyed) {
        destroyed = true;
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (destroyed) return;
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('JSON inválido no corpo da requisição.')); }
    });
    req.on('error', (err) => { if (!destroyed) reject(err); });
  });
}

function getAuthUser(req) {
  // FASE 10.5 — Suporta token tanto no header Authorization quanto na query string ?token=
  // O proxy do Arena bloqueia POST e headers customizados (405), então o token
  // pode vir como query parameter para funcionar como GET "simple request".
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) return auth.getUserBySessionToken(token);
  // Fallback: token na query string (para contornar proxy restritivo)
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const queryToken = urlObj.searchParams.get('token');
    if (queryToken) return auth.getUserBySessionToken(queryToken);
  } catch(e) {}
  return null;
}

function requireAuth(handler, { roles } = {}) {
  return async (req, res, params) => {
    const user = getAuthUser(req);
    if (!user) return sendJson(res, 401, { error: 'Não autenticado. Faça login novamente.' });
    if (roles && !roles.includes(user.role)) return sendJson(res, 403, { error: 'Sem permissão para esta ação.' });
    req.user = user;
    return handler(req, res, params);
  };
}

function requireCapability(capability, handler) {
  return requireAuth((req, res, params) => {
    if (!hasCapability(req.user, capability)) {
      return sendJson(res, 403, { error: 'Sem permissão para esta ação — fora da sua área.' });
    }
    return handler(req, res, params);
  });
}

// Migração: Adicionar coluna updated_at na tabela reseller_orders
try {
  db.exec(`ALTER TABLE reseller_orders ADD COLUMN updated_at TEXT`);
  console.log('[Migration] Coluna updated_at adicionada à tabela reseller_orders');
} catch (e) {
  // Coluna já existe, ignorar
}


// Migração: Adicionar novos status e colunas para sistema de separação
try {
  db.exec(`ALTER TABLE reseller_orders ADD COLUMN quantity_separated INTEGER DEFAULT 0`);
  console.log('[Migration] Coluna quantity_separated adicionada');
} catch (e) {
  // Coluna já existe
}

try {
  db.exec(`ALTER TABLE reseller_orders ADD COLUMN kit_id INTEGER`);
  console.log('[Migration] Coluna kit_id adicionada');
} catch (e) {
  // Coluna já existe
}

try {
  console.log('[Migration] Status separados configurados');
} catch (e) {
  console.log('[Migration] Erro ao configurar status:', e.message);
}



// Migração: Adicionar status 'em_aberto' à tabela kits
try {
  // SQLite não permite alterar CHECK constraint diretamente
  // Precisamos recriar a tabela com a nova constraint
  
  // Verificar se já tem kits com status 'em_aberto'
  const hasEmAberto = db.prepare("SELECT COUNT(*) as count FROM kits WHERE status = 'em_aberto'").get();
  
  if (hasEmAberto.count === 0) {
    // Criar tabela temporária com nova constraint
    db.exec(`
      CREATE TABLE IF NOT EXISTS kits_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reseller_id INTEGER NOT NULL,
        cycle_number INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'sugerido' CHECK(status IN ('sugerido','aprovado','em_preparacao','entregue','aguardando_fechamento','encerrado','rejeitado','em_aberto')),
        created_by INTEGER,
        approved_by INTEGER,
        approved_at TEXT,
        delivered_at TEXT,
        closure_requested_at TEXT,
        closed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT,
        FOREIGN KEY (reseller_id) REFERENCES resellers(id),
        FOREIGN KEY (created_by) REFERENCES users(id),
        FOREIGN KEY (approved_by) REFERENCES users(id)
      )
    `);
    
    // Copiar dados da tabela antiga
    db.exec(`
      INSERT INTO kits_new 
      SELECT * FROM kits
    `);
    
    // Dropar tabela antiga
    db.exec(`DROP TABLE kits`);
    
    // Renomear tabela nova
    db.exec(`ALTER TABLE kits_new RENAME TO kits`);
    
    console.log('[Migration] Status em_aberto adicionado à tabela kits');
  } else {
    console.log('[Migration] Status em_aberto já existe');
  }
} catch (e) {
  console.log('[Migration] Erro ao adicionar status em_aberto:', e.message);
}



// Migração: reseller_orders precisa das colunas de atendimento e de aceitar o status
// 'separado'. Antes a decisão era "existe alguma linha com separado?", o que (1) refazia
// a tabela inteira (DROP + RENAME, perdendo os índices) em todo boot de banco limpo e
// (2) quebrava no `INSERT INTO ... SELECT *`, porque a tabela nova tem mais colunas que a
// antiga — era o "[Migration] Erro ao adicionar status separado" do log, que deixava um
// banco novo SEM a coluna quantity_fulfilled (e qualquer leitura de pedido caía em
// "no such column"). Agora: acrescenta por ALTER o que falta e só reconstrói se o CHECK
// realmente não aceita 'separado', copiando por nome de coluna.
try {
  const colsRO = new Set(db.prepare('PRAGMA table_info(reseller_orders)').all().map((c) => c.name));
  for (const [name, def] of [['updated_at', 'TEXT'], ['quantity_fulfilled', 'INTEGER DEFAULT 0'],
    ['quantity_separated', 'INTEGER DEFAULT 0'], ['kit_id', 'INTEGER']]) {
    if (!colsRO.has(name)) { db.exec(`ALTER TABLE reseller_orders ADD COLUMN ${name} ${def}`); colsRO.add(name); }
  }
  const ddlRO = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='reseller_orders'").get() || {}).sql || '';
  if (!/'separado'/.test(ddlRO)) {
    db.exec('PRAGMA foreign_keys=off');
    db.exec(`
      CREATE TABLE reseller_orders_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reseller_id INTEGER NOT NULL REFERENCES resellers(id),
        product_id INTEGER NOT NULL REFERENCES products(id),
        quantity_requested INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pendente' CHECK(status IN ('pendente','atendido','cancelado','separado')),
        note TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT,
        quantity_fulfilled INTEGER DEFAULT 0,
        quantity_separated INTEGER DEFAULT 0,
        kit_id INTEGER REFERENCES kits(id)
      )
    `);
    db.exec(`
      INSERT INTO reseller_orders_new (id, reseller_id, product_id, quantity_requested, status, note,
                                       created_at, updated_at, quantity_fulfilled, quantity_separated, kit_id)
      SELECT id, reseller_id, product_id, quantity_requested, status, note,
             created_at, updated_at, quantity_fulfilled, quantity_separated, kit_id
      FROM reseller_orders
    `);
    db.exec('DROP TABLE reseller_orders');
    db.exec('ALTER TABLE reseller_orders_new RENAME TO reseller_orders');
    db.exec('CREATE INDEX IF NOT EXISTS idx_reseller_orders_reseller ON reseller_orders(reseller_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_reseller_orders_status ON reseller_orders(status)');
    db.exec('PRAGMA foreign_keys=on');
    console.log('[Migration] reseller_orders reconstruída para aceitar o status separado');
  }
} catch (e) {
  console.log('[Migration] reseller_orders:', e.message);
}


const router = new Router();

// =============================================================================
// FASE 10.5 — CORREÇÃO: Rate limiting geral (não só login)
// =============================================================================
const rateLimitMap = new Map(); // key -> { count, windowStart }
const RATE_LIMIT_WINDOW_MS = 60000; // 1 minuto
const RATE_LIMIT_MAX = 120; // 120 requisições por minuto por IP

function checkGeneralRateLimit(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
  const key = `rl:${ip}`;
  const now = Date.now();
  const entry = rateLimitMap.get(key);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(key, { count: 1, windowStart: now });
    return null;
  }
  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX) {
    return Math.ceil((entry.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000);
  }
  return null;
}

// Limpeza periódica do rate limit map (evita vazamento de memória)
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitMap) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS * 2) rateLimitMap.delete(key);
  }
}, 60000).unref();

// FASE 10.5 — Login via form GET nativo (funciona com qualquer proxy)
// O form faz GET para /login?username=xxx&password=xxx
// O servidor valida e redireciona para /#token=xxx
router.get('/login', async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const username = (urlObj.searchParams.get('username') || '').trim();
    const password = urlObj.searchParams.get('password') || '';

    const blockedSeconds = checkLoginRateLimit(username);
    if (blockedSeconds) {
      res.writeHead(302, { Location: '/#error=Muitas tentativas. Tente em ' + blockedSeconds + 's.' });
      return res.end();
    }

    const result = auth.login(username, password);
    if (!result) {
      registerLoginFailure(username);
      res.writeHead(302, { Location: '/#error=Usuário ou senha inválidos.' });
      return res.end();
    }
    if (result.pendingFirstAccess) {
      res.writeHead(302, { Location: '/#error=Primeiro acesso pendente.' });
      return res.end();
    }
    clearLoginFailures(username);
    logAudit({ actorUserId: result.user.id, actorLabel: result.user.name, action: 'auth.login' });
    
    // SSR: Renderizar o app completo com os dados do usuário embutidos
    const fs = require('fs');
    const path = require('path');
    let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    
    // Injetar dados do usuário
    const token = result.token;
    const user = result.user;
    const capabilities = capabilitiesFor(user);
    
    const injectScript = `<script>window.SEXS_TOKEN='${token}';window.SEXS_USER=${JSON.stringify(user)};window.SEXS_CAPS=${JSON.stringify(capabilities)};</script>`;
    
    // Inserir antes do </head>
    html = html.replace('</head>', injectScript + '</head>');
    
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch(e) {
    res.writeHead(302, { Location: '/#error=Erro interno.' });
    res.end();
  }
});

// Logout via navegação
router.get('/logout', async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const token = urlObj.searchParams.get('token') || '';
    if (token) auth.invalidateSession(token);
  } catch(e) {}
  res.writeHead(302, { Location: '/' });
  res.end();
});

// ---- Auth ----
router.post('/api/auth/login', async (req, res) => {
  const body = await readJsonBody(req);
  const username = (body.username || '').trim();

  const blockedSeconds = checkLoginRateLimit(username);
  if (blockedSeconds) {
    return sendJson(res, 429, { error: `Muitas tentativas com este usuário. Tente novamente em ${blockedSeconds}s.` });
  }

  const result = auth.login(username, body.password);
  if (!result) {
    registerLoginFailure(username);
    return sendJson(res, 401, { error: 'Usuário ou senha inválidos.' });
  }
  if (result.pendingFirstAccess) {
    return sendJson(res, 403, { error: 'Esta conta ainda não concluiu o primeiro acesso. Use o link que a CEO/Marina te enviou para criar sua senha.' });
  }
  clearLoginFailures(username);
  logAudit({ actorUserId: result.user.id, actorLabel: result.user.name, action: 'auth.login' });
  sendJson(res, 200, { ...result, capabilities: capabilitiesFor(result.user) });
});

router.post('/api/auth/logout', requireAuth(async (req, res) => {
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (token) auth.invalidateSession(token);
  logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'auth.logout' });
  sendJson(res, 200, { ok: true });
}));

// ---- Primeiro acesso e recuperação de senha ----
router.post('/api/first-access/:token/set-password', async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const user = auth.setPasswordViaToken(params.token, 'primeiro_acesso', body.password);
    logAudit({ actorUserId: user.id, actorLabel: user.name, action: 'auth.first_access_completed' });
    // Retornar username para mostrar na tela de sucesso
    sendJson(res, 200, { ok: true, username: user.username, name: user.name });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
});

router.get('/api/config', async (req, res) => {
  sendJson(res, 200, { demo_mode: IS_DEMO_MODE });
});

// ---- Limite de tentativas de login (Correção Seção 14) ----
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_BLOCK_MS = 5 * 60 * 1000;

function checkLoginRateLimit(username) {
  const entry = loginAttempts.get(username);
  if (!entry) return null;
  if (entry.blockedUntil && entry.blockedUntil > Date.now()) {
    return Math.ceil((entry.blockedUntil - Date.now()) / 1000);
  }
  return null;
}
function registerLoginFailure(username) {
  const entry = loginAttempts.get(username) || { count: 0, blockedUntil: null };
  entry.count += 1;
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    entry.blockedUntil = Date.now() + LOGIN_BLOCK_MS;
    entry.count = 0;
  }
  loginAttempts.set(username, entry);
}
function clearLoginFailures(username) { loginAttempts.delete(username); }

router.post('/api/auth/forgot-password', async (req, res) => {
  const body = await readJsonBody(req);
  const user = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(body.username);
  if (!user) {
    return sendJson(res, 200, { ok: true, note: 'Se o usuário existir, um link de recuperação foi gerado.' });
  }
  const token = auth.issueAccessToken(user.id, 'recuperacao_senha');
  logAudit({ actorUserId: user.id, actorLabel: user.name, action: 'auth.password_reset_requested' });
  // FASE 10.5 — CORREÇÃO: token NUNCA volta na resposta a menos que
  // SEXSOS_ENABLE_DEMO_TOKEN=true explicitamente. Fail-safe, não fail-open.
  const payload = { ok: true };
  if (IS_DEMO_MODE) payload.dev_only_token = token;
  sendJson(res, 200, payload);
});

router.post('/api/auth/reset-password/:token', async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const user = auth.setPasswordViaToken(params.token, 'recuperacao_senha', body.password);
    logAudit({ actorUserId: user.id, actorLabel: user.name, action: 'auth.password_reset_completed' });
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
});

router.get('/api/me', requireAuth((req, res) => {
  sendJson(res, 200, { user: auth.publicUser(req.user), capabilities: capabilitiesFor(req.user) });
}));

// ---- Conversas ----
router.get('/api/conversations/:thread', requireAuth((req, res, params) => {
  const rows = db
    .prepare('SELECT * FROM conversation_messages WHERE user_id = ? AND thread = ? ORDER BY id ASC')
    .all(req.user.id, params.thread);
  sendJson(res, 200, { messages: rows });
}, { roles: ['ceo'] }));

router.post('/api/messages', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  const { thread, text } = body;
  if (!thread || !text) return sendJson(res, 400, { error: 'thread e text são obrigatórios.' });
  if (typeof text !== 'string' || text.length > 2000) return sendJson(res, 400, { error: 'Mensagem inválida ou longa demais.' });

  const mention = conversationalBrain.extractMention(text);
  const effectiveThread = mention.thread || thread;
  const effectiveText = mention.thread ? mention.text : text;

  db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body) VALUES (?,?,?,?)').run(req.user.id, effectiveThread, 'ceo', text);

  let result;
  try {
    result = await proposalService.handleDirectorMessage({ thread: effectiveThread, text: effectiveText, userId: req.user.id });
  } catch (e) {
    return sendJson(res, 500, { error: `Falhou ao processar mensagem: ${e.message}` });
  }

  db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body, proposal_id) VALUES (?,?,?,?,?)').run(
    req.user.id, effectiveThread, 'agente', result.reply, result.proposal ? result.proposal.id : null
  );

  sendJson(res, 200, { ...result, routed_to: effectiveThread });
}, { roles: ['ceo'] }));

router.post('/api/brain/message', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  const { text } = body;
  if (!text) return sendJson(res, 400, { error: 'text é obrigatório.' });
  if (typeof text !== 'string' || text.length > 2000) return sendJson(res, 400, { error: 'Mensagem inválida ou longa demais.' });

  let result;
  try {
    result = await conversationalBrain.routeMessage({ text, userId: req.user.id });
  } catch (e) {
    return sendJson(res, 500, { error: `Falhou ao processar mensagem: ${e.message}` });
  }

  db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body) VALUES (?,?,?,?)').run(req.user.id, result.routed_to, 'ceo', text);
  db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body, proposal_id) VALUES (?,?,?,?,?)').run(
    req.user.id, result.routed_to, 'agente', result.reply, result.proposal ? result.proposal.id : null
  );

  if (result.routed_to !== 'ana') {
    const label = conversationalBrain.DIRECTOR_LABEL[result.routed_to] || result.routed_to;
    db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body) VALUES (?,?,?,?)').run(req.user.id, 'ana', 'ceo', text);
    db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body) VALUES (?,?,?,?)').run(
      req.user.id, 'ana', 'agente', `Encaminhei para ${label}. ${label} respondeu: ${result.reply}`
    );
  }

  sendJson(res, 200, result);
}, { roles: ['ceo'] }));

// FASE 10.5 — Actions via GET com redirect (funciona com qualquer proxy)
router.get('/api/messages', requireAuth(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const thread = urlObj.searchParams.get('thread') || 'ana';
  const text = urlObj.searchParams.get('text') || '';
  const redirect = urlObj.searchParams.get('redirect') || ('/app?token=' + (urlObj.searchParams.get('token') || ''));
  if (text) {
    try {
      db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body) VALUES (?,?,?,?)').run(req.user.id, thread, 'ceo', text);
      const result = await proposalService.handleDirectorMessage({ thread, text, userId: req.user.id });
      db.prepare('INSERT INTO conversation_messages (user_id, thread, sender, body, proposal_id) VALUES (?,?,?,?,?)').run(req.user.id, thread, 'agente', result.reply, result.proposal ? result.proposal.id : null);
    } catch(e) {}
  }
  res.writeHead(302, { Location: redirect });
  res.end();
}, { roles: ['ceo'] }));

router.get('/api/proposals/:id/approve', requireAuth((req, res, params) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const redirect = urlObj.searchParams.get('redirect') || ('/app?token=' + (urlObj.searchParams.get('token') || ''));
  try { proposalService.approveAndExecute(Number(params.id), req.user); } catch(e) {}
  res.writeHead(302, { Location: redirect });
  res.end();
}, { roles: ['ceo'] }));

router.get('/api/proposals/:id/reject', requireAuth((req, res, params) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const redirect = urlObj.searchParams.get('redirect') || ('/app?token=' + (urlObj.searchParams.get('token') || ''));
  try { proposalService.reject(Number(params.id), req.user, null); } catch(e) {}
  res.writeHead(302, { Location: redirect });
  res.end();
}, { roles: ['ceo'] }));

// ---- Propostas ----
router.get('/api/proposals', requireAuth((req, res) => {
  // FASE 10.5 — CORREÇÃO: url.parse substituído por new URL()
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  const status = urlObj.searchParams.get('status');
  sendJson(res, 200, { proposals: proposalService.listProposals({ status }) });
}, { roles: ['ceo'] }));

router.post('/api/proposals/:id/approve', requireAuth((req, res, params) => {
  try {
    const proposal = proposalService.approveAndExecute(Number(params.id), req.user);
    sendJson(res, 200, { proposal });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/proposals/:id/reject', requireAuth(async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const proposal = proposalService.reject(Number(params.id), req.user, body.reason);
    sendJson(res, 200, { proposal });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ---- Produtos / Estoque (Diego) ----
// FASE 10.5 — CORREÇÃO: N+1 query resolvida com query única agregada
router.get('/api/products', requireCapability('stock:read', (req, res) => {
  const products = db.prepare('SELECT * FROM products ORDER BY name').all();
  // Saldo: physical = estoque real (movimentos), reserved = itens com revendedoras, available = physical
  const balances = db.prepare(`
    SELECT p.id,
           COALESCE((SELECT SUM(quantity) FROM stock_movements WHERE product_id = p.id), 0) as physical_balance,
           COALESCE((SELECT SUM(ki.quantity_delivered - ki.quantity_confirmed_sold - ki.quantity_returned)
                     FROM kit_items ki JOIN kits k ON k.id = ki.kit_id
                     WHERE ki.product_id = p.id AND k.status IN ('entregue','aguardando_fechamento')
                       AND ki.quantity_delivered > 0), 0) as reserved
    FROM products p
  `).all();
  const balanceMap = new Map(balances.map(b => [b.id, b]));
  const withBalance = products.map((p) => {
    const bal = balanceMap.get(p.id) || { physical_balance: 0, reserved: 0 };
    return { ...p, physical_balance: bal.physical_balance, reserved: bal.reserved, available_balance: bal.physical_balance };
  });
  sendJson(res, 200, { products: withBalance });
}));

router.get('/api/stock-movements', requireCapability('stock:read', (req, res) => {
  const rows = db.prepare(
    `SELECT m.*, p.name as product_name FROM stock_movements m JOIN products p ON p.id = m.product_id ORDER BY m.id DESC LIMIT 200`
  ).all();
  sendJson(res, 200, { movements: rows });
}));

router.get('/api/resellers/basic', requireCapability('resellers:basic', (req, res) => {
  const rows = db.prepare('SELECT id, name, status FROM resellers ORDER BY name').all();
  sendJson(res, 200, { resellers: rows });
}));

// ---- Auditoria ----
router.get('/api/audit-log', requireAuth((req, res) => {
  // details_json e details eram o MESMO objeto enviado duas vezes; a tela lê só `details`.
  const rows = db.prepare('SELECT id, actor_label, action, entity_type, entity_id, created_at, details_json FROM audit_log ORDER BY id DESC LIMIT 200').all();
  sendJson(res, 200, {
    audit_log: rows.map((r) => {
      const { details_json, ...resto } = r;
      let details = null;
      try { details = details_json ? JSON.parse(details_json) : null; } catch (e) { details = null; }
      return { ...resto, details };
    }),
  });
}, { roles: ['ceo'] }));

// ---- Regra de precificação ----
router.get('/api/pricing-rule', requireCapability('pricing:read', (req, res) => {
  sendJson(res, 200, { rule: proposalService.getActivePricingRule() });
}));

// ---- Revendedoras ----
router.get('/api/resellers', requireCapability('resellers:read', (req, res) => {
  const list = resellerService.listResellers();
  // store_slug = o link da lojinha que a menina cola na bio (regra do primeiro nome)
  const slugs = storeLink.assignSlugs(list.filter((r) => r.status === 'ativa').sort((a, b) => a.id - b.id));
  sendJson(res, 200, { resellers: list.map((r) => ({ ...r, store_slug: slugs.get(r.id) || null })) });
}));

router.post('/api/resellers', requireCapability('resellers:write', async (req, res) => {
  const body = await readJsonBody(req);
  try {
    const { name, phone, address, commission_pct } = body;
    if (!name) throw new Error('Nome é obrigatório');
    
    const result = db.prepare(`
      INSERT INTO resellers (name, phone, address, commission_pct, status, created_by)
      VALUES (?, ?, ?, ?, 'ativa', ?)
    `).run(name, phone || null, address || null, commission_pct || 0.25, req.user.id);
    
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'reseller.create', entityType: 'reseller', entity_id: result.lastInsertRowid });
    // 👤 Portal automático (regra CEO 03/12): login = primeiro nome minúsculo, senha padrão da equipe.
    const newRow = db.prepare('SELECT * FROM resellers WHERE id = ?').get(result.lastInsertRowid);
    const portal = resellerService.ensurePortalUser(newRow, req.user);
    sendJson(res, 200, { id: result.lastInsertRowid, ok: true, portal });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}));

router.put('/api/resellers/:id', requireCapability('resellers:write', async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const { status, phone, address, commission_pct } = body;
    const updates = [];
    const values = [];
    
    if (status) { updates.push('status = ?'); values.push(status); }
    if (body.name !== undefined) {
      const nm = String(body.name || '').trim();
      if (!nm) throw new Error('O nome não pode ficar em branco.');
      updates.push('name = ?'); values.push(nm.slice(0, 60));
    }
    if (phone !== undefined) { updates.push('phone = ?'); values.push(phone); }
    if (address !== undefined) { updates.push('address = ?'); values.push(address); }
    if (commission_pct !== undefined) { updates.push('commission_pct = ?'); values.push(commission_pct); }
    if (body.bairro !== undefined) { updates.push('bairro = ?'); values.push(String(body.bairro || '').trim() || null); }
    // Ponto no mapa: lat/lng vêm SEMPRE juntos (os dois números, ou null+null para limpar).
    if (body.lat !== undefined || body.lng !== undefined) {
      if (body.lat === null && body.lng === null && body.lat !== undefined && body.lng !== undefined) {
        updates.push('lat = NULL', 'lng = NULL', "geo_at = datetime('now')");
      } else {
        const la = Number(body.lat), ln = Number(body.lng);
        if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
          throw new Error('lat/lng inválidos — mande os dois números, ou null nos dois para limpar');
        }
        updates.push('lat = ?', 'lng = ?'); values.push(la, ln);
        updates.push("geo_at = datetime('now')");
        const src = ['nominatim','viacep+nominatim','manual'].includes(body.geo_source) ? body.geo_source : 'manual';
        updates.push('geo_source = ?'); values.push(src);
      }
    }
    if (updates.length === 0) throw new Error('Nenhum campo para atualizar');
    
    values.push(params.id);
    db.prepare(`UPDATE resellers SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'reseller.update', entityType: 'reseller', entity_id: params.id });
    
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}));

router.post('/api/resellers/:id/regenerate-access', requireCapability('resellers:write', (req, res, params) => {
  try {
    const result = resellerService.regenerateFirstAccess(Number(params.id), req.user);
    sendJson(res, 200, result);
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));



// ---- 🗺️ Abrangência (CEO): onde estão as revendedoras, o giro de cada uma e os buracos ----
// Geocodificação usa serviços públicos sem chave: ViaCEP (CEP → rua/bairro/cidade) e o
// Nominatim do OpenStreetMap (endereço → coordenada). Nenhum dado é gravado por leitura
// de terceiros: o ponto só é salvo pela CEO (auto confirmado, ou arrastado no mapa).
// O viewbox amarra a busca em Sertãozinho-SP para uma rua homônima de outro estado não
// "vencer" por acidente.
const GEO_UA = { 'User-Agent': 'SexS-OS/1.0 (portal interno da SexS; uso: pino de mapa)', 'Accept': 'application/json' };
const GEO_VIEWBOX = '-48.13,-20.99,-47.85,-21.27'; // left,top,right,bottom (lon,lat) — raio folgado da cidade
async function httpJsonShort(url, headers, ms = 9000) {
  const ctrl = new AbortController();
  const tmo = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal });
    if (!r.ok) return { ok: false, status: r.status };
    return { ok: true, data: await r.json() };
  } catch (e) {
    return { ok: false, erro: e.name === 'AbortError' ? 'tempo esgotado no serviço de mapa' : String(e.message || e) };
  } finally { clearTimeout(tmo); }
}
async function geocodeEndereco({ cep, address }) {
  let q = String(address || '').trim();
  let bairro = null, viaLogradouro = null, viaCidade = null;
  const cepDigits = String(cep || '').replace(/\D/g, '');
  if (cepDigits.length === 8) {
    const v = await httpJsonShort('https://viacep.com.br/ws/' + cepDigits + '/json/', { Accept: 'application/json' });
    if (v.ok && v.data && !v.data.erro) {
      bairro = v.data.bairro || null;
      viaLogradouro = String(v.data.logradouro || '').trim() || null;
      viaCidade = [v.data.localidade, v.data.uf].filter(Boolean).join(' - ');
      if (!q) q = [v.data.logradouro, v.data.complemento, v.data.bairro, v.data.localidade + ' - ' + v.data.uf].filter(Boolean).join(', ');
    }
  }
  if (!q) return { ok: false, erro: 'informe CEP ou endereço' };
  // Escada de tentativas: cidade pequena no OSM costuma gravar rua sem número e às vezes
  // sem acento — um único Q "exato" perderia por bobagem. Ordem: como está (preso na
  // cidade), sem número, e por fim logradouro puro do ViaCEP + cidade.
  const limpo = (s) => String(s).replace(/\b(n[ºo]?\.?\s*\d+[a-z0-9-]*)\b/ig, '').replace(/\s*[–-]\s*CEP.*$/i, '').replace(/\s{2,}/g, ' ').trim();
  const variants = [q];
  const s1 = limpo(q);
  if (s1 && s1 !== q) variants.push(s1);
  if (viaLogradouro && viaCidade && limpo(viaLogradouro + ', ' + viaCidade) !== s1) variants.push(limpo(viaLogradouro + ', ' + viaCidade));
  for (let i = 0; i < variants.length; i++) {
    const params = { format: 'jsonv2', limit: '1', countrycodes: 'br', 'accept-language': 'pt-BR', q: variants[i], viewbox: GEO_VIEWBOX };
    if (i === 0) params.bounded = '1';
    const u = new URL('https://nominatim.openstreetmap.org/search');
    u.search = new URLSearchParams(params);
    const r = await httpJsonShort(u.toString(), GEO_UA, 7000);
    if (r.ok && Array.isArray(r.data) && r.data.length) {
      const hit = r.data[0]; const d = hit.address || {};
      return { ok: true, lat: +hit.lat, lng: +hit.lon,
        bairro: d.suburb || d.city_district || d.neighbourhood || bairro || null,
        endereco_formatado: hit.display_name, tentativa: i + 1,
        exato: !!d.house_number || hit.addresstype === 'road',
        source: cepDigits.length === 8 ? 'viacep+nominatim' : 'nominatim' };
    }
  }
  return { ok: false, erro: 'o mapa não achou esse endereço — posicione o pino arrastando', bairro };
}

router.post('/api/admin/coverage/locate', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const rid = Number(body.reseller_id);
    const r0 = db.prepare('SELECT * FROM resellers WHERE id = ?').get(rid);
    if (!r0) return sendJson(res, 404, { error: 'Revendedora não encontrada' });
    const addrText = String(body.address || '').trim() || r0.address;
    const g = await geocodeEndereco({ cep: body.cep, address: addrText });
    if (!g.ok) return sendJson(res, 422, { error: g.erro, bairro: g.bairro || null });
    db.prepare(`UPDATE resellers SET lat = ?, lng = ?, geo_source = ?, geo_at = datetime('now'),
                bairro = COALESCE(?, bairro), address = COALESCE(?, address) WHERE id = ?`)
      .run(g.lat, g.lng, g.source, g.bairro || null, String(body.address || '').trim() || null, rid);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'reseller.geocoded',
      entityType: 'reseller', entityId: rid, details: { lat: g.lat, lng: g.lng, bairro: g.bairro, exato: g.exato } });
    sendJson(res, 200, { ok: true, lat: g.lat, lng: g.lng, bairro: g.bairro, exato: g.exato, endereco_formatado: g.endereco_formatado });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/api/admin/coverage', requireAuth((req, res) => {
  const resellers = db.prepare(`SELECT id, name, status, phone, address, bairro, lat, lng, geo_source, geo_at, commission_pct
                                FROM resellers ORDER BY name`).all();
  const giro = db.prepare(`
    SELECT k.reseller_id, COALESCE(SUM(ks.quantity * ks.unit_price_cents), 0) AS cents_30d,
           COALESCE(SUM(CASE WHEN ks.status = 'confirmada' THEN ks.quantity ELSE 0 END), 0) AS un_30d
    FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id JOIN kits k ON k.id = ki.kit_id
    WHERE ks.created_at >= datetime('now','-30 days') AND ks.status IN ('confirmada','informada')
    GROUP BY k.reseller_id`).all();
  const gmap = new Map(giro.map((g) => [g.reseller_id, g]));
  const linhas = resellers.map((r) => ({ ...r,
    cents_30d: (gmap.get(r.id) || {}).cents_30d || 0,
    un_30d: (gmap.get(r.id) || {}).un_30d || 0 }));
  sendJson(res, 200, {
    resellers: linhas,
    totais: {
      ativas: resellers.filter((r) => r.status === 'ativa').length,
      posicionadas: resellers.filter((r) => r.lat != null && r.lng != null).length,
      ativas_sem_posicao: resellers.filter((r) => r.status === 'ativa' && r.lat == null).length,
      cents_30d: linhas.filter((r) => r.status === 'ativa').reduce((s, r) => s + r.cents_30d, 0),
    },
  });
}, { roles: ['ceo'] }));
router.get('/api/ranking', requireCapability('ranking:read', (req, res) => {
  sendJson(res, 200, { ranking: kitService.rankingFull() });
}));

// ---- Kits consignados ----
router.get('/api/kits', requireCapability('kits:read', (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  sendJson(res, 200, { kits: kitService.listKits({ resellerId: urlObj.searchParams.get('reseller_id') ? Number(urlObj.searchParams.get('reseller_id')) : undefined, status: urlObj.searchParams.get('status') }) });
}));

// CEO: Produtos nos kits das revendedoras + estoque reservado (DEVE vir antes de /kits/:id)
router.get('/api/kits/products-summary', requireAuth((req, res) => {
  const items = db.prepare(`
    SELECT ki.product_id, p.name as product_name, ki.quantity_suggested, ki.quantity_delivered,
           ki.quantity_confirmed_sold, ki.quantity_returned, ki.unit_sale_price_cents,
           k.id as kit_id, k.status as kit_status, k.reseller_id, r.name as reseller_name
    FROM kit_items ki
    JOIN products p ON p.id = ki.product_id
    JOIN kits k ON k.id = ki.kit_id
    JOIN resellers r ON r.id = k.reseller_id
    WHERE k.status IN ('entregue', 'aguardando_fechamento', 'aprovado')
    ORDER BY r.name, p.name
  `).all();
  // Estoque reservado = itens entregues em kits ativos que ainda não foram vendidos/devolvidos
  const reserved = db.prepare(`
    SELECT ki.product_id, p.name as product_name,
           SUM(ki.quantity_delivered - ki.quantity_confirmed_sold - ki.quantity_returned) as total_reserved
    FROM kit_items ki
    JOIN products p ON p.id = ki.product_id
    JOIN kits k ON k.id = ki.kit_id
    WHERE k.status IN ('entregue', 'aguardando_fechamento')
      AND ki.quantity_delivered > 0
    GROUP BY ki.product_id
    HAVING total_reserved > 0
    ORDER BY p.name
  `).all();
  sendJson(res, 200, { kit_items: items, reserved_stock: reserved });
}));

router.get('/api/kits/:id', requireCapability('kits:read', (req, res, params) => {
  const kit = kitService.getKit(Number(params.id));
  if (!kit) return sendJson(res, 404, { error: 'Kit não encontrado.' });
  // closure so e exposta nesta rota interna da CEO (margem/CMV nao vao para o portal da revendedora)
  const closure = db.prepare('SELECT * FROM kit_closures WHERE kit_id = ?').get(kit.id) || null;
  sendJson(res, 200, { kit: { ...kit, closure } });
}));

router.post('/api/kits/suggest', requireCapability('kits:manage', async (req, res) => {
  const body = await readJsonBody(req);
  try {
    const kit = kitService.suggestKit({ resellerId: body.reseller_id, items: body.items, userId: req.user.id });
    sendJson(res, 200, { kit });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/kits/:id/approve', requireAuth((req, res, params) => {
  try { sendJson(res, 200, { kit: kitService.approveKit(Number(params.id), req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/reject', requireAuth(async (req, res, params) => {
  const body = await readJsonBody(req);
  try { sendJson(res, 200, { kit: kitService.rejectKit(Number(params.id), req.user, body.reason) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/cancel', requireAuth(async (req, res, params) => {
  const body = await readJsonBody(req);
  try { sendJson(res, 200, { kit: kitService.cancelApprovedKit(Number(params.id), req.user, body.reason) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/start-preparation', requireAuth((req, res, params) => {
  try { sendJson(res, 200, { kit: kitService.startPreparation(Number(params.id), req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/confirm-delivery', requireAuth((req, res, params) => {
  try { sendJson(res, 200, { kit: kitService.confirmDelivery(Number(params.id), req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/request-closure', requireAuth((req, res, params) => {
  try { sendJson(res, 200, { kit: kitService.requestClosure(Number(params.id), req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/api/kits/:id/reconciliation', requireAuth((req, res, params) => {
  try { sendJson(res, 200, { items: kitService.getReconciliationDraft(Number(params.id)) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/reconciliation/:itemId', requireAuth(async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const saved = kitService.saveReconciliationItem({ kitId: Number(params.id), kitItemId: Number(params.itemId), values: body, ceoUser: req.user });
    sendJson(res, 200, { item: saved });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Force delete a kit (remove all related data)
router.post('/api/kits/:id/force-delete', requireAuth((req, res, params) => {
  // regra de 26/11: finalizar/pagar e afins só com autorização dela — o botão da tela
  // pede confirmação; a lógica mora em kitService.forceDeleteKit (transacional, testada).
  try {
    sendJson(res, 200, { ok: true, ...kitService.forceDeleteKit(Number(params.id), req.user) });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Force close kit (skip reconciliation check)
router.post('/api/kits/:id/force-close', requireAuth(async (req, res, params) => {
  try {
    const kitId = Number(params.id);
    const kit = kitService.getKit(kitId);
    if (!kit) return sendJson(res, 404, { error: 'Kit não encontrado' });
    if (kit.status !== 'aguardando_fechamento') return sendJson(res, 400, { error: 'Kit não está aguardando fechamento' });
    
    const CEO_ID = req.user.id;
    
    // Confirm all pending sales (via kit_items)
    const pendingSales = db.prepare("SELECT ks.id FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id WHERE ki.kit_id = ? AND ks.status = 'informada'").all(kitId);
    for (const sale of pendingSales) {
      // 'confirmar' e a acao valida de decideSale — com outro nome ela lancava excecao e o
      // catch engolia, deixando a venda pendente sem decidir antes do fechamento.
      try { kitService.decideSale(sale.id, 'confirmar', req.user); } catch(e) {}
    }
    
    // Create/finalize ALL reconciliation items for this kit
    // Use pending_closure as sold (what reseller reported) and available as returned
    const kitItems = db.prepare("SELECT * FROM kit_items WHERE kit_id = ?").all(kitId);
    for (const ki of kitItems) {
      const soldQty = ki.quantity_pending_closure + ki.quantity_confirmed_sold;
      const returnedQty = ki.quantity_available;
      const existing = db.prepare("SELECT * FROM kit_item_reconciliations WHERE kit_item_id = ?").get(ki.id);
      if (existing) {
        db.prepare("UPDATE kit_item_reconciliations SET quantity_sold_confirmed = ?, quantity_returned = ?, finalized = 1, updated_at = datetime('now') WHERE id = ?")
          .run(soldQty, returnedQty, existing.id);
      } else {
        db.prepare("INSERT INTO kit_item_reconciliations (kit_id, kit_item_id, quantity_sold_confirmed, quantity_returned, finalized, created_by) VALUES (?,?,?,?,1,?)")
          .run(kitId, ki.id, soldQty, returnedQty, CEO_ID);
      }
    }
    
    // Force approve closure
    const closure = kitService.approveClosure(kitId, req.user);
    sendJson(res, 200, { ok: true, kit: kitService.getKit(kitId), closure });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/approve-closure', requireAuth((req, res, params) => {
  try { sendJson(res, 200, kitService.approveClosure(Number(params.id), req.user)); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/api/kits/:id/pending-sales', requireAuth((req, res, params) => {
  sendJson(res, 200, { sales: kitService.pendingSalesForReview({ kitId: Number(params.id) }) });
}, { roles: ['ceo'] }));

router.post('/api/kit-sales/:id/decide', requireAuth(async (req, res, params) => {
  const body = await readJsonBody(req);
  try { sendJson(res, 200, { sale: kitService.decideSale(Number(params.id), body.action, req.user, body.note) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// CEO também pode desfazer uma venda (inclusive uma já confirmada) devolvendo as unidades ao kit.
router.post('/api/kit-sales/:id/reverse', requireAuth(async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const out = kitService.reverseSale({ kitSaleId: Number(params.id), actorUser: req.user, note: body.note, asCeo: true });
    sendJson(res, 200, out);
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ---- Portal da revendedora ----
function requireReseller(handler) {
  return requireAuth((req, res, params) => {
    if (req.user.role !== 'revendedora' || !req.user.reseller_id) {
      return sendJson(res, 403, { error: 'Esta área é exclusiva do portal da revendedora.' });
    }
    return handler(req, res, params);
  });
}

router.get('/api/portal/me', requireReseller((req, res) => {
  const reseller = resellerService.getResellerByUserId(req.user.id);
  let store_slug = null;
  try {
    const rows = db.prepare(`SELECT id, name FROM resellers WHERE status = 'ativa' ORDER BY id`).all();
    store_slug = storeLink.assignSlugs(rows).get(reseller && reseller.id) || null;
  } catch (e) {}
  sendJson(res, 200, { reseller: reseller ? { ...reseller, store_slug } : null });
}));

router.get('/api/portal/kits', requireReseller((req, res) => {
  const allKits = kitService.listKits({ resellerId: req.user.reseller_id });
  // Esconder kits rejeitados da revendedora
  const visibleKits = allKits.filter(k => k.status !== 'rejeitado');
  // Lembrete derivado do banco (antes era uma string fixa por reseller_id === 2, que ficou
  // contando pendência de um kit já encerrado). Só avisa se houver venda informada e não confirmada.
  let reminder = null;
  try {
    const pend = db.prepare(`
      SELECT k.id, k.cycle_number,
             (SELECT COUNT(*) FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id
               WHERE ki.kit_id = k.id AND ks.status = 'informada') AS vendas_a_confirmar
      FROM kits k
      WHERE k.reseller_id = ? AND k.status IN ('entregue','aguardando_fechamento')
        AND NOT EXISTS (SELECT 1 FROM kit_closures kc WHERE kc.kit_id = k.id)
      ORDER BY k.id DESC`).all(req.user.reseller_id).filter((p) => p.vendas_a_confirmar > 0);
    if (pend.length === 1) {
      reminder = `Kit #${pend[0].id} (ciclo ${pend[0].cycle_number}) tem ${pend[0].vendas_a_confirmar} venda(s) esperando a conferência da CEO.`;
    } else if (pend.length > 1) {
      reminder = `Você tem ${pend.length} kits com venda lançada esperando conferência (${pend.map((p) => '#' + p.id).join(', ')}). Lance e acompanhe por kit — não tudo junto.`;
    }
  } catch (e) { reminder = null; }
  sendJson(res, 200, { kits: visibleKits, settlement_reminder: reminder });
}));

router.get('/api/portal/kits/:id', requireReseller((req, res, params) => {
  const kit = kitService.getKit(Number(params.id));
  if (!kit || kit.reseller_id !== req.user.reseller_id) return sendJson(res, 404, { error: 'Kit não encontrado.' });
  // Filtrar dados: revendedora só vê nome, quantidade e preço de venda
  const filteredKit = {
    ...kit,
    // Valor total do kit (tudo que foi entregue, nao so o que segue em maos): calculado aqui
    // com as linhas completas para nao precisar expor quantity_delivered ao portal.
    total_value_cents: kit.items.reduce((s, i) => s + (i.unit_sale_price_cents || 0) * (i.quantity_delivered || 0), 0),
    items: kit.items.map(item => ({
      id: item.id,
      product_name: item.product_name,
      quantity_available: item.quantity_available,
      quantity_suggested: item.quantity_suggested,
      quantity_confirmed_sold: item.quantity_confirmed_sold,
      quantity_pending_closure: item.quantity_pending_closure,
      quantity_returned: item.quantity_returned,
      unit_sale_price_cents: item.unit_sale_price_cents,
    })),
    // Não enviar dados sensíveis
    reseller: { name: kit.reseller?.name },
  };
  // Remover campos internos
  delete filteredKit.reseller_id;
  delete filteredKit.created_by;
  delete filteredKit.approved_by;
  sendJson(res, 200, { kit: filteredKit });
}));

router.post('/api/portal/kit-items/:id/inform-sale', requireReseller(async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const sale = kitService.informSale({ kitItemId: Number(params.id), quantity: body.quantity, resellerUser: req.user });
    sendJson(res, 200, { sale });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/portal/kits/:id/request-closure', requireReseller((req, res, params) => {
  try { sendJson(res, 200, { kit: kitService.requestClosure(Number(params.id), req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// A revendedora pode reabrir enquanto a CEO ainda não confirmou o fechamento.
router.post('/api/portal/kits/:id/reopen', requireReseller((req, res, params) => {
  try { sendJson(res, 200, { kit: kitService.reopenClosure(Number(params.id), req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/portal/ranking', requireReseller((req, res) => {
  sendJson(res, 200, { ranking: kitService.rankingForReseller(req.user.reseller_id) });
}));

router.get('/api/portal/tips', requireReseller((req, res) => {
  sendJson(res, 200, { tips: ordersService.listActiveTips() });
}));

router.get('/api/portal/orders', requireReseller((req, res) => {
  sendJson(res, 200, { orders: ordersService.listOrdersForReseller(req.user.reseller_id) });
}));

router.post('/api/portal/orders', requireReseller(async (req, res) => {
  const body = await readJsonBody(req);
  try {
    const order = ordersService.createOrder({ resellerId: req.user.reseller_id, productId: Number(body.product_id), quantity: Number(body.quantity), note: body.note });
    sendJson(res, 200, { order });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// Editar pedido (apenas se ainda pendente)
router.put('/api/portal/orders/:id', requireReseller(async (req, res, params) => {
  const body = await readJsonBody(req);
  const orderId = Number(params.id);
  try {
    const order = db.prepare('SELECT * FROM reseller_orders WHERE id = ? AND reseller_id = ?').get(orderId, req.user.reseller_id);
    if (!order) {
      return sendJson(res, 404, { error: 'Pedido não encontrado' });
    }
    if (order.status !== 'pendente') {
      return sendJson(res, 400, { error: 'Só é possível editar pedidos pendentes' });
    }
    
    db.prepare("UPDATE reseller_orders SET quantity_requested = ?, note = ?, updated_at = datetime('now') WHERE id = ?")
      .run(Number(body.quantity), body.note || null, orderId);
    
    const updatedOrder = db.prepare('SELECT ro.*, p.name as product_name FROM reseller_orders ro JOIN products p ON p.id = ro.product_id WHERE ro.id = ?').get(orderId);
    sendJson(res, 200, { order: updatedOrder });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// Cancelar pedido (apenas se ainda pendente)
router.delete('/api/portal/orders/:id', requireReseller(async (req, res, params) => {
  const orderId = Number(params.id);
  try {
    const order = db.prepare('SELECT * FROM reseller_orders WHERE id = ? AND reseller_id = ?').get(orderId, req.user.reseller_id);
    if (!order) {
      return sendJson(res, 404, { error: 'Pedido não encontrado' });
    }
    if (order.status !== 'pendente') {
      return sendJson(res, 400, { error: 'Só é possível cancelar pedidos pendentes' });
    }
    
    db.prepare("UPDATE reseller_orders SET status = 'cancelado', updated_at = datetime('now') WHERE id = ?").run(orderId);
    
    sendJson(res, 200, { message: 'Pedido cancelado com sucesso' });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/portal/products', requireReseller((req, res) => {
  const rows = db.prepare('SELECT id, name FROM products WHERE active = 1 ORDER BY name').all();
  sendJson(res, 200, { products: rows });
}));

// ---- Portal: Minhas Vendas (histórico da revendedora) ----
// Estorno pela revendedora: as unidades voltam para o kit dela (venda sai do ranking/financeiro).
router.post('/api/portal/sales/:id/reverse', requireReseller(async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const out = kitService.reverseSale({ kitSaleId: Number(params.id), actorUser: req.user, note: body.note });
    sendJson(res, 200, out);
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/portal/sales', requireReseller((req, res) => {
  const resellerId = req.user.reseller_id;
  const sales = db.prepare(`
    SELECT ks.id, ks.quantity, ks.unit_price_cents, ks.status, ks.created_at, ks.note, ks.kit_item_id,
           p.name as product_name, ki.kit_id, k.status as kit_status,
           CASE WHEN ks.status IN ('informada','confirmada')
                     AND k.status IN ('entregue','aguardando_fechamento')
                     AND NOT EXISTS (SELECT 1 FROM kit_closures kc WHERE kc.kit_id = k.id)
                     AND NOT EXISTS (SELECT 1 FROM commission_payments cp WHERE cp.kit_id = k.id)
                     AND NOT EXISTS (SELECT 1 FROM receivable_payments rp WHERE rp.kit_id = k.id)
                THEN 1 ELSE 0 END as reversible
    FROM kit_sales ks
    JOIN kit_items ki ON ki.id = ks.kit_item_id
    JOIN products p ON p.id = ki.product_id
    JOIN kits k ON k.id = ki.kit_id
    WHERE k.reseller_id = ?
    ORDER BY ks.created_at DESC
  `).all(resellerId);

  const totalSold = sales.filter(s => s.status === 'confirmada' || s.status === 'informada')
    .reduce((sum, s) => sum + s.quantity * s.unit_price_cents, 0);
  const totalConfirmed = sales.filter(s => s.status === 'confirmada')
    .reduce((sum, s) => sum + s.quantity * s.unit_price_cents, 0);
  const commissionPct = db.prepare('SELECT commission_pct FROM resellers WHERE id = ?').get(resellerId)?.commission_pct || 0.30;
  const commissionEarned = Math.round(totalConfirmed * commissionPct);

  // Duas telas arredondando de jeitos diferentes geram divergência de centavo, e foi
  // exatamente o que aconteceu hoje: a Gizelle via "a receber R$36,63" (25% arredondado
  // uma vez sobre a soma das vendas dela) enquanto o fechamento oficial do kit 27 diz
  // R$36,64 (arredondado por kit). O número da menina passa a nascer da MESMA régua da
  // CEO — o documento de fechamento — com o cálculo antigo mantido como salvaguarda.
  let commissionBilled = null, commissionPaid = null, commissionOpen = null;
  try {
    const kitsDel = kitService.listKits({ resellerId });
    commissionBilled = kitsDel.reduce((s, k) => s + (k.closure_commission_cents || 0), 0);
    commissionPaid = kitsDel.reduce((s, k) => s + (k.commission_paid_cents || 0), 0);
    commissionOpen = kitsDel.reduce((s, k) => s + (k.commission_due_cents || 0), 0);
  } catch (e) { /* card continua com a base antiga se listKits falhar */ }

  sendJson(res, 200, {
    sales,
    summary: {
      total_sold_cents: totalSold,
      total_confirmed_cents: totalConfirmed,
      commission_pct: commissionPct,
      commission_earned_cents: commissionEarned,
      commission_billed_cents: commissionBilled,
      commission_paid_cents: commissionPaid,
      commission_open_cents: commissionOpen,
      items_sold: sales.filter(s => s.status === 'confirmada' || s.status === 'informada').reduce((sum, s) => sum + s.quantity, 0),
    }
  });
}));

// ---- Portal: Recados da revendedora para CEO ----
router.get('/api/portal/messages', requireReseller((req, res) => {
  const msgs = db.prepare(`
    SELECT id, message, read_at, created_at
    FROM reseller_messages
    WHERE reseller_id = ?
    ORDER BY created_at DESC LIMIT 50
  `).all(req.user.reseller_id);
  sendJson(res, 200, { messages: msgs });
}));

router.post('/api/portal/messages', requireReseller(async (req, res) => {
  const body = await readJsonBody(req);
  if (!body.message || !body.message.trim()) return sendJson(res, 400, { error: 'Mensagem vazia.' });
  const info = db.prepare('INSERT INTO reseller_messages (reseller_id, message) VALUES (?, ?)')
    .run(req.user.reseller_id, body.message.trim());
  sendJson(res, 200, { ok: true, id: info.lastInsertRowid });
}));

// ---- CEO: Recados das revendedoras ----
router.get('/api/reseller-messages', requireAuth((req, res) => {
  const msgs = db.prepare(`
    SELECT rm.id, rm.message, rm.read_at, rm.created_at,
           r.name as reseller_name, r.id as reseller_id
    FROM reseller_messages rm
    JOIN resellers r ON r.id = rm.reseller_id
    ORDER BY rm.created_at DESC LIMIT 100
  `).all();
  const unread = msgs.filter(m => !m.read_at).length;
  sendJson(res, 200, { messages: msgs, unread });
}));

router.post('/api/reseller-messages/:id/read', requireAuth((req, res) => {
  db.prepare("UPDATE reseller_messages SET read_at = datetime('now') WHERE id = ?").run(Number(req.params.id));
  sendJson(res, 200, { ok: true });
}));



// ---- Ricardo (comercial) ----
router.get('/api/commercial/performance', requireCapability('commercial:read', (req, res) => {
  sendJson(res, 200, { performance: commercialService.performanceSnapshot() });
}));

// ---- Theo (marketing) ----
router.get('/api/marketing/campaigns', requireCapability('marketing:read', (req, res) => {
  sendJson(res, 200, { campaigns: marketingService.listCampaigns() });
}));

// ---- Arthur (conselheiro) ----
router.get('/api/advisory/synthesis', requireCapability('advisory:read', (req, res) => {
  sendJson(res, 200, { synthesis: advisorService.synthesize() });
}));

// ---- Dados legais da empresa ----
router.get('/api/company', requireAuth((req, res) => {
  sendJson(res, 200, { company: companyService.getCompanyInfo() });
}, { roles: ['ceo'] }));

router.post('/api/company', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  try { sendJson(res, 200, { company: companyService.setCompanyInfo(body, req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ---- Conselho Executivo ----
router.post('/api/council/convene', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  try {
    const briefing = await councilService.runDebate({ topic: body.topic, ceoUser: req.user });
    sendJson(res, 200, { briefing });
  } catch (e) {
    sendJson(res, 500, { error: `Falha ao convocar o conselho: ${e.message}` });
  }
}, { roles: ['ceo'] }));

router.get('/api/council/decisions', requireAuth((req, res) => {
  sendJson(res, 200, { decisions: councilService.listDecisions() });
}, { roles: ['ceo', 'diretor'] }));

router.post('/api/council/decisions', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  if (!body.description) return sendJson(res, 400, { error: 'Descrição é obrigatória.' });
  const decision = councilService.createDecision({ topic: body.topic, description: body.description, assignedTo: body.assigned_to, dueDate: body.due_date, ceoUser: req.user });
  sendJson(res, 200, { decision });
}, { roles: ['ceo'] }));

router.post('/api/council/decisions/:id/complete', requireAuth((req, res, params) => {
  try { sendJson(res, 200, { decision: councilService.completeDecision(Number(params.id), req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ---- Documentos ----
router.get('/api/resellers/:id/documents', requireCapability('documents:read', (req, res, params) => {
  sendJson(res, 200, { documents: documentService.listDocumentsForReseller(Number(params.id)) });
}));

router.post('/api/documents/:id/status', requireCapability('documents:write', async (req, res, params) => {
  const body = await readJsonBody(req);
  try { sendJson(res, 200, { document: documentService.updateDocumentStatus(Number(params.id), body.status, req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/documents/:id/download', requireCapability('documents:read', async (req, res, params) => {
  const document = documentService.getDocumentById(Number(params.id));
  if (!document) return sendJson(res, 404, { error: 'Documento não encontrado.' });
  try {
    const buffer = await docxGenerator.generateDocx(document);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${document.type}-${document.id}.docx"`,
      'Content-Length': buffer.length,
    });
    res.end(buffer);
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: 'Falha ao gerar o documento.' });
  }
}));

// ADMIN: Baixar pedidos atendidos parcialmente ou totalmente pelo kit entregue.
router.post('/api/admin/reconcile-order', requireAuth(async (req,res) => {
  try { const b=await readJsonBody(req), id=Number(b.order_id), remaining=Number(b.remaining_quantity); const o=db.prepare('SELECT * FROM reseller_orders WHERE id=?').get(id); if(!o) return sendJson(res,404,{error:'Pedido não encontrado'}); if(remaining<=0){db.prepare("UPDATE reseller_orders SET quantity_fulfilled=quantity_requested,status='atendido',updated_at=datetime('now') WHERE id=?").run(id);} else {db.prepare("UPDATE reseller_orders SET quantity_requested=?,quantity_fulfilled=0,status='pendente',updated_at=datetime('now') WHERE id=?").run(remaining,id);} sendJson(res,200,{ok:true,order:db.prepare('SELECT * FROM reseller_orders WHERE id=?').get(id)}); } catch(e){sendJson(res,400,{error:e.message});}
},{roles:['ceo']}));

router.get('/api/mentor/reseller-portals', requireCapability('resellers:read', (req,res) => {
  if (req.user.director_key !== 'mentor_analise') return sendJson(res,403,{error:'Acesso restrito'});
  const resellers=db.prepare("SELECT id,name,commission_pct FROM resellers WHERE status='ativa' ORDER BY name").all();
  const kits=db.prepare("SELECT k.id,k.reseller_id,k.cycle_number,k.status,k.created_at,r.name reseller_name FROM kits k JOIN resellers r ON r.id=k.reseller_id WHERE k.status NOT IN ('rejeitado') ORDER BY k.id DESC").all();
  const sales=db.prepare("SELECT ks.id,ks.kit_item_id,ks.quantity,ks.unit_price_cents,ks.status,ks.created_at,k.id kit_id,k.reseller_id,r.name reseller_name,p.name product_name FROM kit_sales ks JOIN kit_items ki ON ki.id=ks.kit_item_id JOIN kits k ON k.id=ki.kit_id JOIN resellers r ON r.id=k.reseller_id JOIN products p ON p.id=ki.product_id WHERE k.status NOT IN ('rejeitado') ORDER BY ks.created_at DESC").all();
  const orders=db.prepare("SELECT o.*,r.name reseller_name,p.name product_name FROM reseller_orders o JOIN resellers r ON r.id=o.reseller_id JOIN products p ON p.id=o.product_id ORDER BY o.id DESC").all();
  const ranking=db.prepare("SELECT r.name,COALESCE(SUM(ks.quantity*ks.unit_price_cents),0) total_cents FROM resellers r LEFT JOIN kits k ON k.reseller_id=r.id LEFT JOIN kit_items ki ON ki.kit_id=k.id LEFT JOIN kit_sales ks ON ks.kit_item_id=ki.id AND ks.status IN ('confirmada','informada') WHERE r.status='ativa' GROUP BY r.id ORDER BY total_cents DESC").all();
  sendJson(res,200,{resellers,kits,sales,orders,ranking});
}));

// ---- Pedidos consolidados (Diego) ----
router.get('/api/orders/consolidated', requireCapability('orders:read', (req, res) => {
  sendJson(res, 200, { demand: ordersService.consolidatedDemand() });
}));

// ADMIN: simulador de kit — plano por revendedora ativa (só leitura: não reserva,
// não baixa, não cria nada). O que "tem que comprar" fica fora do kit de propósito:
// approveKit() trava o kit inteiro se faltar estoque de uma linha.
router.get('/api/admin/kit-plan', requireAuth((req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const plano = kitPlanService.buildPlan({
      fill: urlObj.searchParams.get('fill') !== '0',
      maxValueCents: Number(urlObj.searchParams.get('max_value_cents') || 0) || 0,
    });
    sendJson(res, 200, plano);
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: transformar o plano de UMA revendedora em kit 'sugerido' com o que já está
// no armazém. A CEO aprova e entrega depois, como sempre.
router.post('/api/admin/kit-plan/apply', requireAuth(async (req, res) => {
  try {
    const b = await readJsonBody(req);
    const out = kitPlanService.applyPlan({
      resellerId: b.reseller_id,
      userId: req.user.id,
      includeFill: b.include_fill !== false,
      force: !!b.force,
      maxValueCents: Number(b.max_value_cents || 0) || 0,
    });
    logAudit({
      actorUserId: req.user.id, actorLabel: 'CEO', action: 'kit.plan_applied',
      entityType: 'kit', entityId: out.kit ? out.kit.id : null,
      details: {
        reseller_id: Number(b.reseller_id), linhas: out.kit ? out.kit.itens : 0,
        falta_comprar: (out.left_to_buy || []).length, force: !!b.force,
      },
    });
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ---- Dicas rápidas ----
router.get('/api/tips', requireCapability('tips:write', (req, res) => {
  sendJson(res, 200, { tips: ordersService.listActiveTips() });
}));

router.post('/api/tips', requireCapability('tips:write', async (req, res) => {
  const body = await readJsonBody(req);
  try { sendJson(res, 200, { tip: ordersService.createTip(body.text, req.user) }); }
  catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/tips/:id/deactivate', requireCapability('tips:write', (req, res, params) => {
  ordersService.deactivateTip(Number(params.id), req.user);
  sendJson(res, 200, { ok: true });
}));

// ---- Comissão individual ----
router.post('/api/resellers/:id/commission', requireAuth(async (req, res, params) => {
  const body = await readJsonBody(req);
  try {
    const pct = body.commission_pct === null || body.commission_pct === '' ? null : Number(body.commission_pct);
    sendJson(res, 200, { reseller: resellerService.setCommission(Number(params.id), pct, req.user) });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ---- Notificações ----
router.get('/api/notifications', requireAuth((req, res) => {
  sendJson(res, 200, { notifications: notificationService.listForRole(req.user.role === 'ceo' ? 'ceo' : req.user.role) });
}, { roles: ['ceo'] }));

router.post('/api/notifications/:id/read', requireAuth((req, res, params) => {
  notificationService.markRead(Number(params.id));
  sendJson(res, 200, { ok: true });
}, { roles: ['ceo'] }));

router.post('/api/notifications/read-all', requireAuth((req, res) => {
  notificationService.markAllRead('ceo');
  sendJson(res, 200, { ok: true });
}, { roles: ['ceo'] }));

// ---- Painel consolidado ----
router.get('/api/dashboard', requireAuth((req, res) => {
  sendJson(res, 200, { dashboard: dashboardService.getDashboard() });
}, { roles: ['ceo'] }));

// ---- Dashboard Charts (dados para gráficos) ----
router.get('/api/dashboard/charts', requireAuth((req, res) => {
  try {
    const kitService = require('./src/kitService');
    
    // 1. Vendas por revendedora (ranking)
    const ranking = kitService.rankingFull();
    const salesByReseller = ranking.map(r => ({
      name: r.name,
      total_cents: r.total_cents,
      kits_closed: r.kits_closed || 0
    }));
    
    // 2. Tendência de vendas (últimos 6 meses)
    const salesTrend = db.prepare(`
      SELECT 
        strftime('%Y-%m', closed_at) as month,
        SUM(kc.total_sold_confirmed_cents) as total_cents,
        COUNT(DISTINCT k.id) as kits_count
      FROM kits k
      JOIN kit_closures kc ON kc.kit_id = k.id
      WHERE k.status = 'encerrado' AND k.closed_at IS NOT NULL
      GROUP BY month
      ORDER BY month DESC
      LIMIT 6
    `).all().reverse();
    
    // 3. Top produtos vendidos
    const topProducts = db.prepare(`
      SELECT p.name, SUM(ks.quantity) as units_sold, SUM(ks.quantity * ks.unit_price_cents) as revenue_cents
      FROM kit_sales ks
      JOIN kit_items ki ON ki.id = ks.kit_item_id
      JOIN products p ON p.id = ki.product_id
      WHERE ks.status = 'confirmada'
      GROUP BY p.id
      ORDER BY units_sold DESC
      LIMIT 10
    `).all();
    
    // 4. Produto mais vendido por revendedora
    const topProductByReseller = db.prepare(`
      SELECT reseller_name, product_name, units_sold, revenue_cents FROM (
        SELECT r.name as reseller_name, p.name as product_name,
               SUM(ks.quantity) as units_sold,
               SUM(ks.quantity * ks.unit_price_cents) as revenue_cents,
               ROW_NUMBER() OVER (PARTITION BY r.id ORDER BY SUM(ks.quantity) DESC, SUM(ks.quantity * ks.unit_price_cents) DESC) as pos
        FROM kit_sales ks
        JOIN kit_items ki ON ki.id = ks.kit_item_id
        JOIN kits k ON k.id = ki.kit_id
        JOIN resellers r ON r.id = k.reseller_id
        JOIN products p ON p.id = ki.product_id
        WHERE ks.status IN ('confirmada','informada')
        GROUP BY r.id, p.id
      ) WHERE pos = 1 ORDER BY units_sold DESC
    `).all();

    // 5. Status dos kits
    const kitsByStatus = db.prepare('SELECT status, COUNT(*) as count FROM kits GROUP BY status').all();
    
    // 5. Alertas
    const alerts = [];
    
    // Kits que vão fechar em breve (próximos 7 dias)
    const kitsToExpire = db.prepare(`
      SELECT k.id, r.name as reseller_name, k.created_at,
             julianday('now') - julianday(k.created_at) as days_old
      FROM kits k
      JOIN resellers r ON r.id = k.reseller_id
      WHERE k.status IN ('entregue', 'aguardando_fechamento')
        AND julianday('now') - julianday(k.created_at) > 23
      ORDER BY days_old DESC
      LIMIT 5
    `).all();
    
    kitsToExpire.forEach(k => {
      const daysLeft = Math.max(0, 30 - Math.floor(k.days_old));
      alerts.push({
        type: 'warning',
        message: `Kit da ${k.reseller_name} fecha em ${daysLeft} dias`,
        icon: '⏰'
      });
    });
    
    // Estoque baixo
    const lowStock = db.prepare(`
      SELECT p.name, 
             COALESCE((SELECT SUM(quantity) FROM stock_movements m WHERE m.product_id = p.id), 0)
             - COALESCE((SELECT SUM(quantity) FROM stock_reservations WHERE product_id = p.id AND status = 'ativa'), 0) as available,
             p.low_stock_threshold
      FROM products p
      WHERE p.active = 1
        AND (COALESCE((SELECT SUM(quantity) FROM stock_movements m WHERE m.product_id = p.id), 0)
             - COALESCE((SELECT SUM(quantity) FROM stock_reservations WHERE product_id = p.id AND status = 'ativa'), 0)) <= p.low_stock_threshold
      ORDER BY available ASC
      LIMIT 5
    `).all();
    
    lowStock.forEach(p => {
      alerts.push({
        type: 'danger',
        message: `${p.name}: apenas ${p.available} unidades (mínimo: ${p.low_stock_threshold})`,
        icon: '⚠️'
      });
    });
    
    sendJson(res, 200, {
      charts: {
        sales_by_reseller: salesByReseller,
        sales_trend: salesTrend,
        top_products: topProducts,
        top_product_by_reseller: topProductByReseller,
        kits_by_status: kitsByStatus
      },
      alerts: alerts
    });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/financial/manual-expenses', requireCapability('financial:write', async (req,res) => {
  try { const b=await readJsonBody(req), items=b.items||[]; const out=[]; for(const x of items){const amount=Math.round(Number(x.amount_cents)); if(!amount||!x.description) continue; const r=db.prepare("INSERT INTO expenses (category,description,amount_cents,created_by,created_at) VALUES (?,?,?,?,datetime('now'))").run(x.category||'Outros',x.description,amount,req.user.id); out.push({id:r.lastInsertRowid,description:x.description,amount_cents:amount});} sendJson(res,200,{ok:true,expenses:out}); } catch(e){sendJson(res,400,{error:e.message});}
}));

router.post('/api/admin/reminder-flavia', requireAuth((req,res) => { try { db.prepare("DELETE FROM notifications WHERE type='kit.settlement_pending' AND entity_id=26").run(); const n=notificationService.notify({recipientRole:'revendedora',type:'kit.settlement_pending',entityType:'kit',entityId:26,message:'Kit #26 — Flavia (ciclo 2) está pendente de acerto.'}); sendJson(res,200,{ok:true,notification:n}); } catch(e){sendJson(res,400,{error:e.message});} }, {roles:['ceo']}));
router.post('/api/admin/clear-reminder-flavia', requireAuth((req,res) => { if(req.user.role!=='ceo') return sendJson(res,403,{error:'Acesso negado'}); db.prepare("DELETE FROM notifications WHERE type='kit.settlement_pending' AND entity_id=26").run(); sendJson(res,200,{ok:true}); }));

// ---- Financeiro ----
router.get('/api/financial/summary', requireCapability('financial:read', (req, res) => {
  sendJson(res, 200, { summary: financeService.financialSummary(new URL(req.url, 'http://local').searchParams.get('month')) });
}));

// 📆 Ciclo em aberto (CEO): previsão VIVA por kit ativo. Usa o MESMO custo médio ponderado
// do fechamento (src/costCalc), o mesmo % de comissão do cadastro de cada revendedora e os
// mesmos repassamentos de "a receber" — assim, no dia do encerramento, o número bate.
router.get('/api/admin/cycle-forecast', requireAuth((req, res) => {
  try {
    const { weightedAverageCostCents } = require('./src/costCalc');
    const kits = db.prepare(`
      SELECT k.id, k.status, k.created_at, k.delivered_at, r.name AS reseller, r.id AS reseller_id,
             COALESCE(r.commission_pct, 0.30) AS commission_pct
      FROM kits k JOIN resellers r ON r.id = k.reseller_id
      WHERE k.status IN ('entregue','aguardando_fechamento')
      ORDER BY r.name, k.id`).all();
    const salesQ = db.prepare(`
      SELECT ks.status, ks.quantity, ks.unit_price_cents, ki.product_id
      FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id
      WHERE ki.kit_id = ? AND ks.status IN ('informada','confirmada')`);
    const paidQ = db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS paid FROM receivable_payments WHERE kit_id = ?');
    const wacCache = {};
    const wac = (pid) => { if (!(pid in wacCache)) wacCache[pid] = weightedAverageCostCents(pid); return wacCache[pid]; };
    const rows = kits.map(k => {
      let soldI = 0, soldC = 0, giroI = 0, giroC = 0, qty = 0;
      for (const sale of salesQ.all(k.id)) {
        const valor = sale.quantity * sale.unit_price_cents;
        const giro = Math.round(sale.quantity * wac(sale.product_id));
        if (sale.status === 'confirmada') { soldC += valor; giroC += giro; } else { soldI += valor; giroI += giro; }
        qty += sale.quantity;
      }
      const dueC = Math.round(soldC * (1 - k.commission_pct));
      const dueAll = Math.round((soldC + soldI) * (1 - k.commission_pct));
      const paid = paidQ.get(k.id).paid;
      return { kit_id: k.id, status: k.status, started_at: k.created_at, reseller: k.reseller, reseller_id: k.reseller_id,
        commission_pct: k.commission_pct, qty_sold: qty,
        sold_informada_cents: soldI, sold_confirmada_cents: soldC,
        giro_informado_cents: giroI, giro_confirmado_cents: giroC,
        // 👉 kit aberto depois do fechamento 'mora' no mês seguinte (entrega + 30 dias):
        // kit entregue em 20/12 fecha ~20/01 e conta como faturamento de JANEIRO (CEO 08/01)
        fechar_em: fecharEmMes(k.delivered_at || k.created_at),
        due_confirmed_cents: dueC, due_forecast_cents: dueAll,
        lucro_forecast_cents: dueAll - giroI - giroC,
        paid_cents: paid, pending_confirmed_cents: Math.max(0, dueC - paid) };
    });
    const tot = (fn) => rows.reduce((a, r) => a + fn(r), 0);
    sendJson(res, 200, { kits: rows, totals: {
      sold_cents: tot(r => r.sold_confirmada_cents + r.sold_informada_cents),
      due_forecast_cents: tot(r => r.due_forecast_cents),
      giro_cents: tot(r => r.giro_confirmado_cents + r.giro_informado_cents),
      lucro_forecast_cents: tot(r => r.lucro_forecast_cents),
      paid_cents: tot(r => r.paid_cents),
      pending_cents: tot(r => r.pending_confirmed_cents),
    }});
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/financial/cash-ledger/settlements/dismiss', requireCapability('financial:write', async (req, res) => {
  try {
    const b = await readJsonBody(req);
    const ids = (Array.isArray(b.kit_ids) ? b.kit_ids : [b.kit_id]).map(Number).filter(Boolean);
    if (!ids.length) return sendJson(res, 400, { error: 'informe kit_id ou kit_ids' });
    const reason = String(b.reason || '').trim().slice(0, 160) || 'sem motivo';
    const st = db.prepare("INSERT OR REPLACE INTO settlement_dismissals (kit_id, reason, created_by, created_at) VALUES (?,?,?,datetime('now'))");
    for (const kid of ids) st.run(kid, reason, req.user.id);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'settlement.dismissed', entityType: 'settlement', entityId: ids[0], details: { kit_ids: ids, reason } });
    sendJson(res, 200, { ok: true, dismissed: ids });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/financial/cash-ledger/settlements/undismiss', requireCapability('financial:write', async (req, res) => {
  try {
    const b = await readJsonBody(req);
    const kid = Number(b.kit_id);
    if (!kid) return sendJson(res, 400, { error: 'kit_id é obrigatório' });
    const info = db.prepare('DELETE FROM settlement_dismissals WHERE kit_id = ?').run(kid);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'settlement.undismissed', entityType: 'settlement', entityId: kid, details: { restored: info.changes > 0 } });
    sendJson(res, 200, { ok: true, restored: info.changes > 0 });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// Apagar um repassamento lançado (correção de erro — audita o conteúdo antes de sumir)
router.post('/api/financial/receivable-payments/:id/delete', requireCapability('financial:write', (req, res, params) => {
  try {
    const id = Number((params || {}).id);
    const row = db.prepare('SELECT * FROM receivable_payments WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: 'lançamento não encontrado' });
    db.prepare('DELETE FROM receivable_payments WHERE id = ?').run(id);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'receivable_payment.deleted', entityType: 'receivable_payment', entityId: id,
               details: { amount_cents: row.amount_cents, kit_id: row.kit_id, reseller_id: row.reseller_id, notes: row.notes, lançado_em: row.created_at } });
    sendJson(res, 200, { ok: true });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// 📒 GET: o que está aberto para este mês (pendências de meses anteriores continuam aqui
// até a CEO dar baixa) + o que foi baixado dentro do próprio mês. E as pendências reais de
// acerto dos kits encerrados (o devido do fechamento − repassamentos lançados), que o
// sistema calcula sozinho — ex.: "Flávia ainda não me passou o valor do mês anterior".
// 📖 HISTÓRIA DO MÊS por revendedora (CEO 08/01): cada menina em UMA linha contando
// 'fechou aqui → valor REAL → renovou → previsão do kit novo'. Fechou em dezembro? Vive
// em dezembro pra sempre, com o definitivo; o kit renovado (entrega+30) já nasce como
// previsão do mês em que vai fechar. Nada de mês somando com mês.
router.get('/api/admin/month-story', requireAuth((req, res) => {
  try {
    const { weightedAverageCostCents } = require('./src/costCalc');
    const url = new URL(req.url, 'http://local');
    let m = String(url.searchParams.get('month') || '').trim();
    if (!/^\d{4}-\d{2}$/.test(m)) m = new Date().toISOString().slice(0, 7);
    const closeMonth = (iso) => { if (!iso) return m; const d = new Date(String(iso).replace(' ', 'T') + 'Z'); d.setDate(d.getDate() + 30); return d.toISOString().slice(0, 7); };
    const salesQ = db.prepare(`SELECT ks.status, ks.quantity, ks.unit_price_cents, ki.product_id FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id WHERE ki.kit_id = ? AND ks.status IN ('informada','confirmada')`);
    const paidQ = db.prepare('SELECT COALESCE(SUM(amount_cents),0) AS paid FROM receivable_payments WHERE kit_id = ?');
    const forecast = (kitId, commissionPct) => {
      let soldI = 0, soldC = 0, giro = 0, qty = 0;
      for (const sale of salesQ.all(kitId)) {
        const valor = sale.quantity * sale.unit_price_cents;
        giro += Math.round(sale.quantity * weightedAverageCostCents(sale.product_id));
        if (sale.status === 'confirmada') soldC += valor; else soldI += valor;
        qty += sale.quantity;
      }
      const dueAll = Math.round((soldC + soldI) * (1 - commissionPct));
      return { kit_id: kitId, qty_sold: qty, sold_informada_cents: soldI, sold_confirmada_cents: soldC, giro_cents: giro, due_forecast_cents: dueAll, lucro_forecast_cents: dueAll - giro };
    };
    const closures = db.prepare(`SELECT kc.*, k.reseller_id, k.id AS kit_id FROM kit_closures kc JOIN kits k ON k.id = kc.kit_id WHERE strftime('%Y-%m', kc.created_at) = ? ORDER BY k.reseller_id`).all(m);
    const openKits = db.prepare(`SELECT k.id, k.reseller_id, k.status, k.delivered_at, k.created_at, COALESCE(r.commission_pct, 0.30) AS commission_pct FROM kits k JOIN resellers r ON r.id = k.reseller_id WHERE k.status IN ('entregue','aguardando_fechamento') ORDER BY k.id DESC`).all();
    const byReseller = new Map();
    const ensure = (rid, name) => { if (!byReseller.has(rid)) byReseller.set(rid, { reseller_id: rid, reseller: name, closed: [], next: null, next_status: null }); return byReseller.get(rid); };
    for (const c of closures) {
      const rn = db.prepare('SELECT name FROM resellers WHERE id = ?').get(c.reseller_id);
      const row = ensure(c.reseller_id, rn ? rn.name : null);
      const paid = paidQ.get(c.kit_id).paid;
      row.closed.push({ kit_id: c.kit_id, closed_at: c.created_at, revenue_cents: c.total_sold_confirmed_cents, commission_cents: c.total_commission_cents, due_cents: c.total_due_to_sexs_cents, cogs_cents: c.cost_of_goods_sold_cents, gross_profit_cents: c.gross_profit_cents, paid_cents: paid, pending_cents: Math.max(0, c.total_due_to_sexs_cents - paid) });
    }
    for (const k of openKits) {
      const rn = db.prepare('SELECT name FROM resellers WHERE id = ?').get(k.reseller_id);
      const row = ensure(k.reseller_id, rn ? rn.name : null);
      if (row.next) continue; // o kit mais novo já ficou por cima
      const fm = closeMonth(k.delivered_at || k.created_at);
      const fc = forecast(k.id, k.commission_pct);
      row.next = Object.assign(fc, { fecha_em: fm, status: k.status });
      row.next_status = k.status;
    }
    // meninas que fecharam mês passado mas ainda não renovaram aparecem só com o real
    const rowsOut = Array.from(byReseller.values()).filter(r => r.closed.length || r.next).map(r => {
      if (r.next && r.closed.length) r.renovada = true; // 👉 no mês do fechamento dela já existe kit novo na rua
      return r;
    }).sort((a, b) => String(a.reseller || '').localeCompare(String(b.reseller || '')));
    sendJson(res, 200, { month: m, resellers: rowsOut });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/api/financial/cash-ledger', requireCapability('financial:read', (req, res) => {
  try {
    try { db.prepare("ALTER TABLE cash_ledger ADD COLUMN source_pool TEXT NOT NULL DEFAULT 'giro'").run(); } catch (e) {}
    try { db.prepare('ALTER TABLE company_settings ADD COLUMN giro_anchor_at TEXT').run(); } catch (e) {}
    const url = new URL(req.url, 'http://local');
    let m = String(url.searchParams.get('month') || '').trim();
    if (!/^\d{4}-\d{2}$/.test(m)) m = new Date().toISOString().slice(0, 7);
    const items = db.prepare(`
      SELECT * FROM cash_ledger
      WHERE (status = 'aberto' AND (due_month IS NULL OR due_month <= ?))
           OR (status = 'pago' AND strftime('%Y-%m', COALESCE(paid_at, created_at)) = ?)
      ORDER BY (status = 'pago'), due_month, id`).all(m, m);
    const settlements = db.prepare(`
      SELECT kc.kit_id, k.reseller_id, r.name AS reseller,
             kc.total_due_to_sexs_cents AS due_cents,
             COALESCE((SELECT SUM(amount_cents) FROM receivable_payments rp WHERE rp.kit_id = kc.kit_id), 0) AS paid_cents
      FROM kit_closures kc
      JOIN kits k ON k.id = kc.kit_id
      JOIN resellers r ON r.id = k.reseller_id
      WHERE kc.total_due_to_sexs_cents > COALESCE((SELECT SUM(amount_cents) FROM receivable_payments rp2 WHERE rp2.kit_id = kc.kit_id), 0)
        AND kc.kit_id NOT IN (SELECT kit_id FROM settlement_dismissals)
      ORDER BY kc.id DESC`).all().map(r => ({ ...r, open_cents: r.due_cents - r.paid_cents }));
    const ignored = db.prepare(`
      SELECT kc.kit_id, r.name AS reseller, kc.total_due_to_sexs_cents AS due_cents,
             COALESCE((SELECT SUM(amount_cents) FROM receivable_payments rp4 WHERE rp4.kit_id = kc.kit_id), 0) AS paid_cents,
             d.reason
      FROM settlement_dismissals d
      JOIN kit_closures kc ON kc.kit_id = d.kit_id
      JOIN kits k ON k.id = kc.kit_id
      JOIN resellers r ON r.id = k.reseller_id
      ORDER BY d.created_at DESC`).all();
    // 🔄 CAIXA DE GIRO (pedido da CEO 08/01): "depois que eu pago a conta, quanto sobrou
    // do dinheiro guardado pra girar?" — dinheiro QUE JA SE MOVEU DE FATOS:
    //   + cofre inicial + recebimentos de acertos + 'receber' baixados no caderno
    //   − compras de mercadoria (totais dos lotes, desde sempre) − 'pagar' baixados (inclusive saque)
    // Nunca usa valor calculado/previsto — só caixa real. Lucro fica em OUTRO cartão.
    // 🕐 âncora: o bolso do giro só conta dinheiro que SE MOVEU DEPOIS que a CEO começou a
    // alimentar o sistema. Compras/acertos anteriores já viraram o 'giro parado' (estoque)
    // — contar a despesa deles sem contar o dinheiro com que foram pagos criava um negativo
    // que não existia (o '−2000 e pouco' que a CEO viu em 08/01).
    let cs = {};
    try { cs = db.prepare('SELECT giro_opening_cents AS g, giro_anchor_at AS a FROM company_settings WHERE id = 1').get() || {}; }
    catch (e) { try { cs = db.prepare('SELECT giro_opening_cents AS g FROM company_settings WHERE id = 1').get() || {}; } catch (e2) {} }
    const opening = cs.g || 0;
    // 🗓️ A janela do bolso é o MÊS, não o dia do clique (CEO 08/01): os três acertos de
    // dezembro são do dia 22 e a âncora de 23/12 deixava R$358,80 recebidos de fora,
    // mostrando '−145' num mês em que o dinheiro entrou. Antes do mês da âncora continua
    // tudo de fora (era exatamente isso que a âncora existia para impedir).
    const anchRaw = cs.a || process.env.SEXSOS_GIRO_ANCHOR || '2026-12-23 00:00:00';
    // 🗝️ CEO 08/01: "o mês conta inteiro, do dia primeiro até o último dia — tudo que
    // aconteceu dentro daquele mês tem que aparecer no financeiro". A âncora deixou de ser
    // um dia de corte e passou a ser o PRIMEIRO MÊS controlado: o bolso mostra o mês que
    // está na tela, sem somar meses anteriores e sem o mês seguinte vazar para dentro.
    const mesAncora = String(anchRaw).slice(0, 7);
    // ⚠ NÃO clampar: se a CEO pede 11/2026 ela tem que ver 11/2026. Antes, 'mesCaixa <
    // mesAncora → mesAncora' fazia novembro mostrar o recebido e as contas de dezembro.
    let mesCaixa = /^\d{4}-\d{2}$/.test(m) ? m : mesAncora;
    const mesSeguinte = (iso) => { const p = iso.split('-').map(Number); return p[1] === 12 ? (p[0] + 1) + '-01' : p[0] + '-' + String(p[1] + 1).padStart(2, '0'); };
    const de = mesCaixa + '-01 00:00:00';
    const ate = mesSeguinte(mesCaixa) + '-01 00:00:00';
    let rpCols = [];
    try { rpCols = db.prepare('PRAGMA table_info(receivable_payments)').all().map((c) => c.name); } catch (e) {}
    // 🩹 A data de cada tabela é o que EXISTE nela — no banco de produção a
    // commission_payments tem paid_at e NÃO tem created_at (migrada à mão); em banco novo é
    // o contrário. Assumir os dois quebrava o Financeiro inteiro com 'no such column'.
    const colData = (cols) => (cols.indexOf('paid_at') >= 0 && cols.indexOf('created_at') >= 0)
      ? 'COALESCE(paid_at, created_at)' : cols.indexOf('paid_at') >= 0 ? 'paid_at' : 'created_at';
    const rpDate = colData(rpCols);
    let cpCols = [];
    try { cpCols = db.prepare('PRAGMA table_info(commission_payments)').all().map((c) => c.name); } catch (e) {}
    const cpDate = colData(cpCols);
    // UMA função para todas as somas da janela — assim nenhuma query esquece o teto do mês
    const janela = (a, b) => ({
      inLedger:   db.prepare("SELECT COALESCE(SUM(amount_cents),0) t FROM cash_ledger WHERE direction = 'receber' AND status = 'pago' AND COALESCE(paid_at, created_at) >= ? AND COALESCE(paid_at, created_at) < ?").get(a, b).t,
      received:   db.prepare('SELECT COALESCE(SUM(amount_cents),0) t FROM receivable_payments WHERE ' + rpDate + ' >= ? AND ' + rpDate + ' < ?').get(a, b).t,
      outLedger:  db.prepare("SELECT COALESCE(SUM(amount_cents),0) t FROM cash_ledger WHERE direction = 'pagar' AND status = 'pago' AND description NOT LIKE '💸%' AND source_pool = 'giro' AND COALESCE(paid_at, created_at) >= ? AND COALESCE(paid_at, created_at) < ?").get(a, b).t,
      outLucro:   db.prepare("SELECT COALESCE(SUM(amount_cents),0) t FROM cash_ledger WHERE direction = 'pagar' AND status = 'pago' AND description NOT LIKE '💸%' AND source_pool = 'lucro' AND COALESCE(paid_at, created_at) >= ? AND COALESCE(paid_at, created_at) < ?").get(a, b).t,
      saque:      db.prepare("SELECT COALESCE(SUM(amount_cents),0) t FROM cash_ledger WHERE direction = 'pagar' AND status = 'pago' AND description LIKE '💸%' AND COALESCE(paid_at, created_at) >= ? AND COALESCE(paid_at, created_at) < ?").get(a, b).t,
      merch:      db.prepare('SELECT COALESCE(SUM(quantity_purchased * unit_cost_cents),0) t FROM stock_lots WHERE created_at >= ? AND created_at < ?').get(a, b).t,
      fixas:      db.prepare('SELECT COALESCE(SUM(e.amount_cents),0) t FROM fixed_expense_payments p JOIN fixed_expenses e ON e.id = p.fixed_expense_id WHERE p.paid_at >= ? AND p.paid_at < ?').get(a, b).t,
      fixasLucro: db.prepare("SELECT COALESCE(SUM(e.amount_cents),0) t FROM fixed_expense_payments p JOIN fixed_expenses e ON e.id = p.fixed_expense_id WHERE p.pool = 'lucro' AND p.paid_at >= ? AND p.paid_at < ?").get(a, b).t,
      // 🤝 comissão PAGA de fato às meninas (dinheiro que saiu pelo Pix). Antes isso não
      // entrava em bolso nenhum: a tela dizia 'sobra' um dinheiro que já tinha ido embora.
      comissoes: db.prepare('SELECT COALESCE(SUM(amount_cents),0) t FROM commission_payments WHERE ' + cpDate + ' >= ? AND ' + cpDate + ' < ?').get(a, b).t,
    });
    const J = janela(de, ate);
    const { inLedger, received, outLedger, outLucro, saque, merch, fixas, fixasLucro, comissoes } = J;
    const merchHist = db.prepare('SELECT COALESCE(SUM(quantity_purchased * unit_cost_cents),0) t FROM stock_lots').get().t;
    // 🧊 o que veio dos meses anteriores (dentro do período controlado) é saldo que CHEGA,
    // não mês somado dentro do movimento: aparece numa linha separada do card.
    // ⟲ só carregamos saldo a partir do mês da âncora (o que a CEO controla). Meses
    // anteriores a dezembro mostram o que aconteceu NELES, mas não herdam saldo — não
    // sabemos quanto tinha no Pix antes do sistema existir.
    const antesDoControle = mesCaixa < mesAncora;
    const J0 = (mesCaixa <= mesAncora) ? null : janela(mesAncora + '-01 00:00:00', de);
    // 🛒 compra de MERCADORIA não sai dos bolsos (CEO 08/01: "esses 657,09 não precisa
    // calcular, eles são produto, é estoque — não tem nada a ver com acerto, giro, lucro
    // nem despesa"). O dinheiro vira 🧊 estoque e aparece no cartão do giro parado.
    const trazidoGiro  = J0 ? (J0.inLedger + J0.received - J0.outLedger - (J0.fixas - J0.fixasLucro)) : 0;
    const trazidoLucro = J0 ? (-(J0.outLucro + J0.saque + J0.fixasLucro)) : 0;
    const money_in  = inLedger + received;
    const fixasGiro = fixas - fixasLucro;
    // 🤝 A comissão NÃO sai do caixa (CEO 08/01: "elas já seguram o valor delas e me mandam
    // o que me devem") — o recebido já chega líquido. Então a comissão não abate bolso nem
    // sobra nenhuma; aparece no cartão só como informação.
    const money_out = outLedger + outLucro + saque + fixas;
    // 🧮 UM CARTÃO SÓ (CEO 08/01): "o cálculo é básico — as comissões que recebemos no mês
    // dos kits fechados, as comissões que pagamos, o lucro, o giro e as despesas mensais".
    // sobra = entrou − comissões pagas − despesas − saque; e a sobra se divide em
    // 🔄 o custo do produto que saiu (tem que voltar em estoque) + 📈 o que é dela.
    const custoSaida = db.prepare("SELECT COALESCE(SUM(cost_of_goods_sold_cents),0) t FROM kit_closures WHERE strftime('%Y-%m', created_at) = ?").get(mesCaixa).t;
    const perdasMes  = db.prepare("SELECT COALESCE(SUM(write_off_cost_cents),0) t FROM kit_closures WHERE strftime('%Y-%m', created_at) = ?").get(mesCaixa).t;
    const despesasMes = fixas + outLedger + outLucro;
    // 🤝 o que as meninas ficaram com elas nos kits que fecharam neste mês (retido na fonte)
    const comissaoRetida = db.prepare("SELECT COALESCE(SUM(total_commission_cents),0) t FROM kit_closures WHERE strftime('%Y-%m', created_at) = ?").get(mesCaixa).t;
    // contas do mês que ela ainda não marcou como pagas (aparecem como aviso no cartão —
    // senão janeiro diz 'despesas R$0,00' e parece que as contas sumiram)
    let aMarcar = 0, aMarcarN = 0;
    try {
      const am = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) t FROM fixed_expenses WHERE active = 1 AND id NOT IN (SELECT fixed_expense_id FROM fixed_expense_payments WHERE month = ?)').get(mesCaixa);
      aMarcar = am.t; aMarcarN = am.n;
    } catch (e) {}
    const sobraMes = money_in - despesasMes - saque;
    const giro = {
      abertura_cents: opening, entradas_cents: money_in, saidas_cents: money_out,
      compras_meradoria_cents: merch, contas_pagas_cents: outLedger, fixas_pagas_cents: fixas, fixas_do_lucro_cents: fixasLucro, saques_cents: saque,
      recebimentos_cents: received, outros_entradas_cents: inLedger, fixas_do_giro_cents: fixasGiro,
      virou_produto_cents: merch,
      comissoes_pagas_cents: comissoes, comissao_retida_mes_cents: comissaoRetida,
      despesas_do_mes_cents: despesasMes,
      despesas_a_marcar_cents: aMarcar, despesas_a_marcar_n: aMarcarN,
      antes_do_controle: antesDoControle,
      sobrou_caixa_mes_cents: sobraMes, custo_produto_saiu_cents: custoSaida, perdas_mes_cents: perdasMes,
      divisao_giro_cents: custoSaida, divisao_lucro_cents: sobraMes - custoSaida,
      saldo_cents: opening + trazidoGiro + trazidoLucro + money_in - money_out,
      periodo_mes: mesCaixa, janela_de: de, janela_ate: ate,
      trazido_giro_cents: trazidoGiro, trazido_lucro_cents: trazidoLucro,
      contas_do_lucro_cents: outLucro, anchor: de, compras_historico_cents: merchHist,
    };
    // 🎒 DOIS BOLSOS (visão da CEO 08/01): GIRO = dinheiro da empresa que tem que voltar
    // em produto; LUCRO = o que é dela. Cada saída declara de onde saiu. Compra de
    // mercadoria não CONSOME o giro — ela TRANSFORMA caixa em produto (o valor volta a
    // existir como 'giro parado', mais abaixo). Assim o número para de mentir sobre
    // dinheiro que saiu antes de o sistema existir.
    giro.bolso_giro_cents  = opening + trazidoGiro + money_in - outLedger - fixasGiro;
    giro.bolso_lucro_cents = trazidoLucro - (outLucro + saque + fixasLucro);
    // 🧊 GIRO PARADO (pedido da CEO 08/01: "o que existe é faturamento, lucro e giro") —
    // as mercadorias que ainda não viraram dinheiro, a PREÇO DE CUSTO (mesma média
    // ponderada do fechamento): unidades nas bolsas (disponíveis) + depósito. É o valor
    // que na ponta do mês tem que voltar em caixa ou em produto.
    const { weightedAverageCostCents } = require('./src/costCalc');
    let emBolsas = 0, unidadesBolsas = 0;
    for (const it of db.prepare(`SELECT ki.product_id, SUM(ki.quantity_available) q FROM kit_items ki JOIN kits k ON k.id = ki.kit_id WHERE k.status IN ('entregue','aguardando_fechamento') GROUP BY ki.product_id`).all()) {
      const v = Math.round((it.q || 0) * weightedAverageCostCents(it.product_id));
      if (v > 0) { emBolsas += v; unidadesBolsas += (it.q || 0); }
    }
    let emDeposito = 0, unidadesDeposito = 0;
    for (const st of db.prepare('SELECT product_id, SUM(quantity) q FROM stock_movements GROUP BY product_id HAVING q > 0').all()) {
      const v = Math.round(st.q * weightedAverageCostCents(st.product_id));
      if (v > 0) { emDeposito += v; unidadesDeposito += st.q; }
    }
    giro.em_bolsas_cents = emBolsas; giro.unidades_bolsas = unidadesBolsas;
    giro.em_deposito_cents = emDeposito; giro.unidades_deposito = unidadesDeposito;
    giro.parado_total_cents = emBolsas + emDeposito;
    sendJson(res, 200, { month: m, items, settlements, ignored, giro });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/financial/cash-ledger', requireCapability('financial:write', async (req, res) => {
  try {
    try { db.prepare("ALTER TABLE cash_ledger ADD COLUMN source_pool TEXT NOT NULL DEFAULT 'giro'").run(); } catch (e) {}
    const b = await readJsonBody(req);
    const dirRaw = String(b.direction || '');
    // 'saque' respeita o CHECK antigo da tabela (só pagar/receber): vira um 'pagar'
    // prefixado com 💸 — o giro separa os dois pelo prefixo, sem migração arriscada.
    const isSaque = dirRaw === 'saque';
    const direction = dirRaw === 'receber' ? 'receber' : 'pagar';
    let description = String(b.description || '').trim().slice(0, 120);
    if (isSaque && !description.startsWith('💸')) description = ('💸 ' + description).slice(0, 120);
    // dupla contagem: se a conta tem o nome de uma fixa cadastrada, o ✓ da lista já
    // desconta do giro — lançar também no caderno debitaria 2×. Barrado na entrada.
    if (!isSaque && direction === 'pagar') {
      const dkey = description.toLowerCase().trim();
      const gêmea = db.prepare('SELECT name FROM fixed_expenses WHERE active = 1').all().find((f) => {
        const n = String(f.name || '').toLowerCase().trim();
        return n && (dkey === n || dkey.includes(n) || n.includes(dkey));
      });
      if (gêmea) return sendJson(res, 400, { error: `Essa despesa é uma conta fixa cadastrada — use o "✓ paguei" dela na própria lista, senão o caixa desconta duas vezes.` });
    }
    const amount = Math.round(Number(b.amount_cents));
    const dueRaw = String(b.due_month || '').trim();
    const dueMonth = /^\d{4}-\d{2}$/.test(dueRaw) ? dueRaw : new Date().toISOString().slice(0, 7);
    if (!description) return sendJson(res, 400, { error: 'descrição é obrigatória' });
    if (!(amount > 0)) return sendJson(res, 400, { error: 'informe um valor em centavos maior que zero' });
    const pool = isSaque ? 'lucro' : (String(b.source_pool || '') === 'lucro' ? 'lucro' : 'giro');
    const info = db.prepare('INSERT INTO cash_ledger (direction, description, amount_cents, due_month, note, created_by, source_pool) VALUES (?,?,?,?,?,?,?)')
      .run(direction, description, amount, dueMonth, String(b.note || '').trim().slice(0, 200) || null, req.user.id, pool);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'cash_ledger.create', entityType: 'cash_ledger', entityId: Number(info.lastInsertRowid),
               details: { direction, description, amount_cents: amount, due_month: dueMonth, source_pool: pool } });
    sendJson(res, 200, { ok: true, id: Number(info.lastInsertRowid) });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// baixa (e reabertura, se clicar de novo) — idempotente por toggle
router.post('/api/financial/cash-ledger/:id/settle', requireCapability('financial:write', (req, res, params) => {
  try {
    const id = Number((params || {}).id);
    const row = db.prepare('SELECT * FROM cash_ledger WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: 'lançamento não encontrado' });
    db.prepare(`UPDATE cash_ledger SET status = CASE WHEN status = 'aberto' THEN 'pago' ELSE 'aberto' END,
                paid_at = CASE WHEN status = 'aberto' THEN datetime('now') ELSE NULL END WHERE id = ?`).run(id);
    const after = db.prepare('SELECT status FROM cash_ledger WHERE id = ?').get(id);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'cash_ledger.settle', entityType: 'cash_ledger', entityId: id, details: { status: after.status } });
    sendJson(res, 200, { ok: true, status: after.status });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/financial/cash-ledger/:id/delete', requireCapability('financial:write', (req, res, params) => {
  try {
    const id = Number((params || {}).id);
    const row = db.prepare('SELECT * FROM cash_ledger WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: 'lançamento não encontrado' });
    db.prepare('DELETE FROM cash_ledger WHERE id = ?').run(id);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'cash_ledger.delete', entityType: 'cash_ledger', entityId: id,
               details: { description: row.description, amount_cents: row.amount_cents } });
    sendJson(res, 200, { ok: true });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// Define (ou corrige) o dinheiro que já estava guardado da empresa ANTES do sistema.
router.post('/api/financial/cash-ledger/opening', requireCapability('financial:write', async (req, res) => {
  try {
    try { db.prepare('ALTER TABLE company_settings ADD COLUMN giro_anchor_at TEXT').run(); } catch (e) {}
    const b = await readJsonBody(req);
    if (b.amount_cents === undefined || b.amount_cents === null || String(b.amount_cents).trim() === '') return sendJson(res, 400, { error: 'informe o valor (use 0 para zerar a abertura)' });
    const cents = Math.round(Number(b.amount_cents));
    if (!Number.isFinite(cents) || cents < 0) return sendJson(res, 400, { error: 'valor inválido' });
    db.prepare('INSERT INTO company_settings (id, giro_opening_cents) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET giro_opening_cents = excluded.giro_opening_cents').run(cents);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'cash_ledger.opening_set', entityType: 'company_settings', entityId: 1, details: { giro_opening_cents: cents } });
    sendJson(res, 200, { ok: true, abertura_cents: cents });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/financial/expenses', requireCapability('financial:read', (req, res) => {
  sendJson(res, 200, { expenses: financeService.listExpenses() });
}));
router.get('/api/financial/fixed-expenses', requireCapability('financial:read', (req,res) => {
  try {
    const url = new URL(req.url, 'http://local');
    let m = String(url.searchParams.get('month') || '').trim();
    if (!/^\d{4}-\d{2}$/.test(m)) m = new Date().toISOString().slice(0, 7);
    const expenses = db.prepare(`
      SELECT e.*, (SELECT p.paid_at FROM fixed_expense_payments p WHERE p.fixed_expense_id = e.id AND p.month = ?) AS paid_at,
             (SELECT p.pool   FROM fixed_expense_payments p WHERE p.fixed_expense_id = e.id AND p.month = ?) AS paid_pool
      FROM fixed_expenses e WHERE e.active = 1 ORDER BY e.due_day, e.name`).all(m, m);
    sendJson(res, 200, { month: m, expenses: expenses.map(e => ({ ...e, paid: !!e.paid_at })) });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));
router.post('/api/financial/fixed-expenses', requireCapability('financial:write', async (req,res) => {
  try { const b=await readJsonBody(req); const name=String(b.name||'').trim(); const amount=Math.round(Number(b.amount_cents)); const day=Number(b.due_day); if(!name||!amount||day<1||day>31) throw new Error('Informe nome, valor e dia de vencimento válidos.'); const x=db.prepare('INSERT INTO fixed_expenses (name,amount_cents,due_day,created_by) VALUES (?,?,?,?)').run(name,amount,day,req.user.id); sendJson(res,200,{expense:db.prepare('SELECT * FROM fixed_expenses WHERE id=?').get(x.lastInsertRowid)}); } catch(e){sendJson(res,400,{error:e.message});}
}));

// ✓ paguei / ↺ desfazer — toggle do pagamento da fixa no mês (12ª regra da casa: nada é
// apagado por trás; desfazer só remove a marca, o histórico de auditoria fica).
router.post('/api/financial/fixed-expenses/:id/pay', requireCapability('financial:write', async (req, res, params) => {
  try {
    const id = Number((params || {}).id);
    const exp = db.prepare('SELECT * FROM fixed_expenses WHERE id = ?').get(id);
    if (!exp || !exp.active) return sendJson(res, 404, { error: 'despesa não encontrada' });
    const b = await readJsonBody(req);
    let m = String(b.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(m)) m = new Date().toISOString().slice(0, 7);
    const cur = db.prepare('SELECT 1 AS x FROM fixed_expense_payments WHERE fixed_expense_id = ? AND month = ?').get(id, m);
    if (cur) db.prepare('DELETE FROM fixed_expense_payments WHERE fixed_expense_id = ? AND month = ?').run(id, m);
    else db.prepare('INSERT INTO fixed_expense_payments (fixed_expense_id, month, created_by, pool) VALUES (?,?,?,?)').run(id, m, req.user.id, String(b.pool || '') === 'lucro' ? 'lucro' : 'giro');
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: cur ? 'fixed_expense.unpaid' : 'fixed_expense.paid', entityType: 'fixed_expense', entityId: id,
               details: { month: m, name: exp.name, amount_cents: exp.amount_cents } });
    sendJson(res, 200, { ok: true, paid: !cur, month: m });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/financial/fixed-expenses/:id/update', requireCapability('financial:write', async (req, res, params) => {
  try {
    const id = Number((params || {}).id);
    const exp = db.prepare('SELECT * FROM fixed_expenses WHERE id = ?').get(id);
    if (!exp) return sendJson(res, 404, { error: 'despesa não encontrada' });
    const b = await readJsonBody(req);
    const name = b.name !== undefined && String(b.name).trim() ? String(b.name).trim().slice(0, 80) : exp.name;
    const amount = b.amount_cents !== undefined ? Math.round(Number(b.amount_cents)) : exp.amount_cents;
    const day = b.due_day !== undefined ? Number(b.due_day) : exp.due_day;
    if (!(amount > 0)) return sendJson(res, 400, { error: 'valor deve ser maior que zero' });
    if (!(day >= 1 && day <= 31)) return sendJson(res, 400, { error: 'dia de vencimento deve ser 1-31' });
    db.prepare('UPDATE fixed_expenses SET name=?, amount_cents=?, due_day=? WHERE id=?').run(name, amount, day, id);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'fixed_expense.updated', entityType: 'fixed_expense', entityId: id,
               details: { before: { name: exp.name, amount_cents: exp.amount_cents, due_day: exp.due_day }, after: { name, amount_cents: amount, due_day: day } } });
    sendJson(res, 200, { ok: true });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/financial/fixed-expenses/:id/deactivate', requireCapability('financial:write', (req, res, params) => {
  try {
    const id = Number((params || {}).id);
    const exp = db.prepare('SELECT * FROM fixed_expenses WHERE id = ?').get(id);
    if (!exp) return sendJson(res, 404, { error: 'despesa não encontrada' });
    db.prepare('UPDATE fixed_expenses SET active = 0 WHERE id = ?').run(id);
    logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'fixed_expense.deactivated', entityType: 'fixed_expense', entityId: id,
               details: { name: exp.name, amount_cents: exp.amount_cents } });
    sendJson(res, 200, { ok: true });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

// 💸 cobrança Pix do acerto: payload BR Code com o valor travado (gerei na hora, nada
// gravado — o registro de pagamento continua sendo a baixa da CEO no caderno).
function openSettlementsFor(db, resellerId) {
  return db.prepare(`
    SELECT kc.kit_id, k.cycle_number, kc.total_due_to_sexs_cents AS due_cents,
           COALESCE((SELECT SUM(amount_cents) FROM receivable_payments rp WHERE rp.kit_id = kc.kit_id), 0) AS paid_cents
    FROM kit_closures kc JOIN kits k ON k.id = kc.kit_id
    WHERE k.reseller_id = ?
      AND kc.total_due_to_sexs_cents > COALESCE((SELECT SUM(amount_cents) FROM receivable_payments rp2 WHERE rp2.kit_id = kc.kit_id), 0)
      AND kc.kit_id NOT IN (SELECT kit_id FROM settlement_dismissals)
    ORDER BY kc.kit_id`).all(resellerId)
    .map(r => ({ ...r, open_cents: r.due_cents - r.paid_cents }));
}

router.get('/api/portal/acerto', requireReseller((req, res) => {
  try {
    const items = openSettlementsFor(db, req.user.reseller_id);
    const total = items.reduce((a, r) => a + r.open_cents, 0);
    const who = db.prepare('SELECT name FROM resellers WHERE id = ?').get(req.user.reseller_id);
    // Um código por kit (a CEO pediu o botão "na frente" de cada valor) + o total.
    // txid KIT<id> identifica a cobrança na conferência do banco.
    const withPix = items.map(r => ({
      ...r,
      pix: r.open_cents > 0 ? pix.cobrancaAcerto(db, { resellerName: who && who.name, amountCents: r.open_cents, txid: 'KIT' + r.kit_id }) : null,
    }));
    const pixData = total > 0 ? pix.cobrancaAcerto(db, { resellerName: who && who.name, amountCents: total, txid: 'ACERTO' + req.user.reseller_id }) : null;
    sendJson(res, 200, { open_cents: total, items: withPix, pix: pixData });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.post('/api/financial/acerto-cobranca', requireCapability('financial:write', async (req, res) => {
  try {
    const b = await readJsonBody(req);
    const rid = Number(b.reseller_id);
    if (!rid) return sendJson(res, 400, { error: 'reseller_id é obrigatório' });
    let items = openSettlementsFor(db, rid);
    if (b.kit_id) items = items.filter(r => r.kit_id === Number(b.kit_id));
    const total = items.reduce((a, r) => a + r.open_cents, 0);
    if (!(total > 0)) return sendJson(res, 400, { error: 'não há valor em aberto para essa cobrança' });
    const who = db.prepare('SELECT name FROM resellers WHERE id = ?').get(rid);
    const pixData = pix.cobrancaAcerto(db, { resellerName: who && who.name, amountCents: total, txid: b.kit_id ? ('KIT' + Number(b.kit_id)) : ('ACERTO' + rid) });
    if (!pixData) return sendJson(res, 400, { error: 'defina a chave Pix (CNPJ da conta) no chip ⚙ Pix lá embaixo do caderno para gerar o código' });
    sendJson(res, 200, { amount_cents: total, ...pixData });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/financial/commission-payments', requireCapability('financial:read', (req, res) => {
  sendJson(res, 200, { payments: financeService.listCommissionPayments() });
}));

router.post('/api/financial/commission-payments', requireCapability('financial:write', async (req, res) => {
  const body = await readJsonBody(req);
  try {
    const payment = financeService.recordCommissionPayment({ resellerId: Number(body.reseller_id), kitId: body.kit_id ? Number(body.kit_id) : null, amountCents: Math.round(Number(body.amount_cents)), actorUser: req.user, notes: body.notes });
    sendJson(res, 200, { payment });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/financial/receivable-payments', requireCapability('financial:read', (req, res) => {
  sendJson(res, 200, { payments: financeService.listReceivablePayments() });
}));

router.post('/api/financial/receivable-payments', requireCapability('financial:write', async (req, res) => {
  const body = await readJsonBody(req);
  try {
    const payment = financeService.recordReceivablePayment({ resellerId: Number(body.reseller_id), kitId: body.kit_id ? Number(body.kit_id) : null, amountCents: Math.round(Number(body.amount_cents)), actorUser: req.user, notes: body.notes, paidAt: body.paid_at || body.date || null });
    sendJson(res, 200, { payment });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}));

router.get('/api/pricing-rule/history', requireCapability('pricing:read', (req, res) => {
  const rows = db.prepare('SELECT * FROM pricing_rules ORDER BY version DESC').all();
  sendJson(res, 200, { history: rows });
}));

// ---- Metas e Comissões Extras ----
router.get('/api/goals', requireAuth((req, res) => {
  try {
    const currentMonth = new Date().toISOString().slice(0, 7);
    
    // Buscar metas do mês atual
    const goals = db.prepare(`
      SELECT g.*, r.name 
      FROM reseller_goals g
      JOIN resellers r ON r.id = g.reseller_id
      WHERE g.month = ?
      ORDER BY g.target_cents DESC
    `).all(currentMonth);
    
    // Calcular progresso de cada meta
    const goalsWithProgress = goals.map(g => {
      // Calcular vendas da revendedora no mês
      const sales = db.prepare(`
        SELECT COALESCE(SUM(kc.total_sold_confirmed_cents), 0) as total_cents
        FROM kit_closures kc
        JOIN kits k ON k.id = kc.kit_id
        WHERE k.reseller_id = ?
        AND strftime('%Y-%m', k.closed_at) = ?
      `).get(g.reseller_id, currentMonth);
      
      const currentCents = sales ? sales.total_cents : 0;
      const achieved = currentCents >= g.target_cents;
      
      return {
        ...g,
        current_cents: currentCents,
        achieved: achieved || g.achieved === 1
      };
    });
    
    // Ranking geral do mês
    const ranking = db.prepare(`
      SELECT 
        r.id,
        r.name,
        COALESCE(SUM(kc.total_sold_confirmed_cents), 0) as total_cents,
        COUNT(DISTINCT k.id) as kits_closed
      FROM resellers r
      LEFT JOIN kits k ON k.reseller_id = r.id AND strftime('%Y-%m', k.closed_at) = ?
      LEFT JOIN kit_closures kc ON kc.kit_id = k.id
      WHERE r.status = 'ativa'
      GROUP BY r.id
      ORDER BY total_cents DESC
    `).all(currentMonth);
    
    // Lista de revendedoras ativas
    const resellers = db.prepare(`
      SELECT id, name FROM resellers WHERE status = 'ativa' ORDER BY name
    `).all();
    
    sendJson(res, 200, { goals: goalsWithProgress, ranking, resellers });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}));

router.post('/api/goals', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  try {
    const { reseller_id, target_cents, bonus_pct, month } = body;
    
    if (!reseller_id || !target_cents || !month) {
      throw new Error('Campos obrigatórios: reseller_id, target_cents, month');
    }
    
    // Verificar se já existe meta para essa revendedora no mês
    const existing = db.prepare(`
      SELECT id FROM reseller_goals WHERE reseller_id = ? AND month = ?
    `).get(reseller_id, month);
    
    if (existing) {
      // Atualizar meta existente
      db.prepare(`
        UPDATE reseller_goals 
        SET target_cents = ?, bonus_pct = ?, created_by = ?
        WHERE id = ?
      `).run(target_cents, bonus_pct || 5, req.user.id, existing.id);
    } else {
      // Criar nova meta
      db.prepare(`
        INSERT INTO reseller_goals (reseller_id, month, target_cents, bonus_pct, created_by)
        VALUES (?, ?, ?, ?, ?)
      `).run(reseller_id, month, target_cents, bonus_pct || 5, req.user.id);
    }
    
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}));

// =============================================================================
// FASE 10.5 — Health check endpoints
// =============================================================================
const startTime = Date.now();

router.get('/health', async (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    sendJson(res, 200, {
      status: 'ok',
      uptime_seconds: Math.floor((Date.now() - startTime) / 1000),
      database: 'connected',
      timestamp: new Date().toISOString(),
    });
  } catch (e) {
    sendJson(res, 503, { status: 'error', database: 'disconnected', error: e.message });
  }
});

router.get('/healthz', async (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.writeHead(200); res.end('ok');
  } catch (e) {
    res.writeHead(503); res.end('error');
  }
});

router.get('/ready', async (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    sendJson(res, 200, { ready: true });
  } catch (e) {
    sendJson(res, 503, { ready: false });
  }
});

// ---- Estático (frontend) ----
function serveStatic(req, res, pathname) {
  let filePath = path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, data2) => {
        if (err2) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(data2);
      });
      return;
    }
    const ext = path.extname(filePath);
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon' };
    const cacheControl = ext === '.html' ? 'no-cache' : 'public, max-age=3600';
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': cacheControl });
    res.end(data);
  });
}

// FASE 10.5 — Server-Side Rendering: renderiza o app com dados embutidos no HTML
function serveApp(req, res) {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const token = urlObj.searchParams.get('token');
    const user = token ? auth.getUserBySessionToken(token) : null;
    if (!user) { res.writeHead(302, { Location: '/#error=Sessao expirada.' }); return res.end(); }
    const capabilities = capabilitiesFor(user);
    let dashboard = null, conversations = [], proposals = [], notifications = [];
    if (user.role === 'ceo') {
      try { dashboard = dashboardService.getDashboard(); } catch(e) {}
      try { conversations = db.prepare('SELECT * FROM conversation_messages WHERE user_id = ? AND thread = ? ORDER BY id ASC').all(user.id, 'ana'); } catch(e) {}
      try { proposals = proposalService.listProposals({ status: 'pendente' }); } catch(e) {}
      try { notifications = notificationService.listForRole('ceo'); } catch(e) {}
    }
    const initData = JSON.stringify({ token, user: auth.publicUser(user), capabilities, dashboard, conversations, proposals, notifications }).replace(/</g, '\\u003c');
    fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8', (err, html) => {
      if (err) { res.writeHead(500); return res.end('Error'); }
      const injected = html.replace('</head>', '<script>window.__INIT__=' + initData + ';</script></head>');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(injected);
    });
  } catch(e) {
    res.writeHead(302, { Location: '/#error=Erro interno.' });
    res.end();
  }
}

// =============================================================================
// FASE 10.5 — CORREÇÃO: Cabeçalhos de segurança completos
// =============================================================================
function applySecurityHeaders(res, req) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');

  // FASE 10.5 — X-Frame-Options e CSP frame-ancestors:
  // Em produção: DENY (previne clickjacking)
  // Em desenvolvimento/preview: permite iframes (necessário para preview do Arena)
  if (IS_PRODUCTION) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' https://fonts.gstatic.com; " +
      "img-src 'self' data: https:; " +
      "connect-src 'self'; " +
      "frame-ancestors 'none'"
    );
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  } else {
    // Desenvolvimento: permite iframes para preview e connect-src amplo
    res.setHeader('X-Frame-Options', 'ALLOWALL');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' https://fonts.gstatic.com; " +
      "img-src 'self' data: blob:; " +
      "connect-src 'self' *; " +
      "frame-ancestors *"
    );
  }

  // CORS
  const allowedOrigin = process.env.CORS_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');

  // Preservar Accept-Encoding para gzip
  if (req && req.headers['accept-encoding']) {
    res.setHeader('X-Original-Accept-Encoding', req.headers['accept-encoding']);
  }
}

// ── Tiles do mapa (🗺️ Abrangência) — proxy com cache ─────────────────────────
// Por que proxy e não direto no navegador: domínio compartilhado (*.onrender.com)
// sem referer é barrado pelo OSM ("403 tile usage policy" que a CEO viu), e os
// CDNs que não barram passaram a exigir API key ("api key requerido"). Servindo
// daqui: o navegador só vê 'self' (CSP satisfeita, nenhum CDN de terceiro), o
// servidor pede com UA identificado (é o que a política OSM/fr pede) e o cache
// LRU em RAM garante 1 busca de rede por tile, não por clique de zoom.
const TILE_PROVIDERS = [
  (z, x, y) => `https://a.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`,
  (z, x, y) => `https://a.basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}.png`,
  (z, x, y) => `https://a.tile.openstreetmap.org/${z}/${x}/${y}.png`,
  (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`
];
const TILE_HEADERS = {
  'User-Agent': 'SexS-OS/1.0 (mapa de cobertura interno da SexS; volume humano baixo)',
  'Accept': 'image/png,image/*;q=0.8,*/*;q=0.5'
};
const tileCache = new Map(); // "z/x/y" -> { b: Buffer, ct: string }
let tileCacheBytes = 0;
const TILE_CACHE_MAX_BYTES = 24 * 1024 * 1024;

function tileCachePut(key, b, ct) {
  tileCache.set(key, { b, ct });
  tileCacheBytes += b.length;
  while (tileCacheBytes > TILE_CACHE_MAX_BYTES && tileCache.size) {
    const oldest = tileCache.keys().next().value;
    tileCacheBytes -= tileCache.get(oldest).b.length;
    tileCache.delete(oldest);
  }
}

// Rate limit próprio (generoso — pan no mapa dispara dezenas de tiles), mesmo
// Map/limpeza do check geral; chave "rlt:" não colide com "rl:".
function tileRateOk(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  const key = 'rlt:' + ip;
  const now = Date.now();
  const e = rateLimitMap.get(key);
  if (!e || now - e.windowStart > RATE_LIMIT_WINDOW_MS) { rateLimitMap.set(key, { count: 1, windowStart: now }); return true; }
  e.count += 1;
  return e.count <= 1200;
}

async function handleMapTile(req, res, z, x, y) {
  const fail = (code, msg) => {
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    if (!res.writableEnded) { res.end(msg); }
  };
  if (!(z >= 0 && z <= 17)) return fail(400, 'zoom fora de alcance (0-17)');
  const lim = 1 << z;
  if (!(x >= 0 && x < lim && y >= 0 && y < lim)) return fail(400, 'tile fora do mundo');
  if (!tileRateOk(req)) return fail(429, 'muitos tiles ao mesmo tempo — arraste de novo em um instante');
  const key = z + '/' + x + '/' + y;
  const hit = tileCache.get(key);
  if (hit) {
    res.writeHead(200, { 'Content-Type': hit.ct, 'Cache-Control': 'public, max-age=604800, immutable', 'X-Map-Tile': 'cache' });
    return res.end(hit.b);
  }
  for (const mk of TILE_PROVIDERS) {
    try {
      const r = await fetch(mk(z, x, y), { headers: TILE_HEADERS, signal: AbortSignal.timeout(8000) });
      const ct = r.headers.get('content-type') || 'image/png';
      if (r.ok && ct.startsWith('image/')) {
        const b = Buffer.from(await r.arrayBuffer());
        if (b.length > 100 && b.length < 512 * 1024) {
          tileCachePut(key, b, ct);
          res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=604800, immutable', 'X-Map-Tile': 'proxy' });
          return res.end(b);
        }
      }
    } catch (e) { /* fornecedor mudo/lento → próximo da fila */ }
  }
  return fail(502, 'nenhum fundo de mapa respondeu agora — pinos, círculos e bairros seguem funcionando sem ele');
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res, req);

  // FASE 10.5 — Detectar JSONP callback (antes de qualquer sendJson)
  try {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const cb = u.searchParams.get('callback');
    if (cb) res._jsonpCallback = cb;
  } catch(e) {}

  // FASE 10.5 — CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // ── /maptile/{z}/{x}/{y}.png — antes do rate limit geral (120/min) de
  // propósito: um pan no mapa emite dezenas de tiles; tem limite próprio (1200).
  const tileM = /^\/maptile\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})\.png$/.exec(req.url.split('?')[0]);
  if (tileM) { await handleMapTile(req, res, +tileM[1], +tileM[2], +tileM[3]); return; }

  // FASE 10.5 — Rate limiting geral
  const rlBlocked = checkGeneralRateLimit(req);
  if (rlBlocked) {
    return sendJson(res, 429, { error: `Muitas requisições. Tente novamente em ${rlBlocked}s.` });
  }

  // FASE 10.5 — url.parse substituído por new URL()
  let pathname;
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = urlObj.pathname;
  } catch (e) {
    return sendJson(res, 400, { error: 'URL inválida.' });
  }

  // DEBUG LOG — capturar todas as requests para diagnosticar problemas com o proxy
  if (!IS_PRODUCTION) {
    console.log(`[REQ] ${req.method} ${req.url} → pathname: ${pathname}`);
  }

  // FASE 10.5 — Proxy workaround: paths com .js são tratados como API
  // O proxy do Arena só encaminha requests para paths que parecem arquivos.
  // Então o frontend chama /api/auth/login.js e aqui removemos o .js.
  if (pathname.endsWith('.js') && pathname.startsWith('/api/')) {
    pathname = pathname.slice(0, -3); // Remove .js
    req.url = req.url.replace('.js', ''); // Atualizar a URL também
  }

  // FASE 10.5 — Rotas de navegação HTML (login, logout, app)
  if (pathname === '/login' || pathname === '/logout') {
    const match = router.match('GET', pathname);
    if (match) {
      try { await match.handler(req, res, match.params); } catch(e) { res.writeHead(302, { Location: '/#error=Erro' }); res.end(); }
      return;
    }
  }

  if (pathname.startsWith('/api/') || pathname === '/health' || pathname === '/healthz' || pathname === '/ready' || pathname === '/catalogo' || pathname === '/bio' || pathname === '/app' || pathname.startsWith('/loja/')) {
    let match = router.match(req.method, pathname);

    // FASE 10.5 — Fallback: se a rota só existe como POST mas chegou como GET
    // (proxy do Arena bloqueia POST), trata como se fosse POST com os dados da query string.
    if (!match && req.method === 'GET') {
      match = router.match('POST', pathname);
      if (match) {
        // Simular um body a partir dos query parameters
        const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        const bodyObj = {};
        for (const [key, val] of urlObj.searchParams) {
          if (key !== 'token') bodyObj[key] = val;
        }
        req._simulatedBody = JSON.stringify(bodyObj);
      }
    }

    if (!match) return sendJson(res, 404, { error: 'Rota não encontrada.' });
    try {
      await match.handler(req, res, match.params);
    } catch (e) {
      // FASE 10.5 — CORREÇÃO: Tratamento global de erros
      // Nunca expor stack trace ou detalhes internos em produção
      if (IS_PRODUCTION) {
        console.error(`[ERROR] ${req.method} ${pathname}:`, e.message);
      } else {
        console.error(`[ERROR] ${req.method} ${pathname}:`, e);
      }
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Erro interno do servidor.' });
      }
    }
    return;
  }

  serveStatic(req, res, pathname);
});

// FASE 10.5 — Graceful shutdown
function gracefulShutdown(signal) {
  console.log(`\n[${signal}] Encerrando graciosamente...`);
  server.close(() => {
    console.log('Servidor fechado.');
    process.exit(0);
  });
  // Força encerramento após 10s se não fechar naturalmente
  setTimeout(() => {
    console.error('Forçando encerramento após timeout.');
    process.exit(1);
  }, 10000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// FASE 10.5 — Capturar erros não tratados
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] Unhandled Rejection:', reason);
});

// ADMIN: Reset do sistema (apaga dados de teste, mantém CEO e config)
router.post('/api/admin/reset', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  if (body.confirm !== 'RESET_SEXS_2026') {
    return sendJson(res, 403, { error: 'Confirmação inválida.' });
  }
  try {
    db.exec('BEGIN');
    // Apagar dados de negócio
    db.exec('DELETE FROM kit_item_reconciliations');
    db.exec('DELETE FROM kit_closures');
    db.exec('DELETE FROM kit_sales');
    db.exec('DELETE FROM kit_items');
    db.exec('DELETE FROM kits');
    db.exec('DELETE FROM stock_reservations');
    db.exec('DELETE FROM stock_movements');
    db.exec('DELETE FROM stock_lots');
    db.exec('DELETE FROM products');
    db.exec('DELETE FROM suppliers');
    db.exec('DELETE FROM documents');
    db.exec('DELETE FROM reseller_orders');
    db.exec('DELETE FROM expenses');
    db.exec('DELETE FROM commission_payments');
    db.exec('DELETE FROM receivable_payments');
    db.exec('DELETE FROM proposals');
    db.exec('DELETE FROM conversation_messages');
    db.exec('DELETE FROM audit_log');
    db.exec('DELETE FROM notifications');
    db.exec('DELETE FROM council_decisions');
    db.exec('DELETE FROM marketing_campaigns');
    db.exec('DELETE FROM sales_goals');
    db.exec('DELETE FROM tips');
    db.exec('DELETE FROM product_drafts');
    // Apagar revendedoras e seus users
    db.exec('DELETE FROM resellers');
    db.exec("DELETE FROM users WHERE role = 'revendedora'");
    // Apagar sessões e tokens
    db.exec('DELETE FROM sessions');
    db.exec('DELETE FROM access_tokens');
    // Recriar dicas padrão
    const ceo = db.prepare("SELECT id FROM users WHERE role = 'ceo' LIMIT 1").get();
    if (ceo) {
      const tips = [
        'Guarde os produtos em local seco e longe de luz direta.',
        'Informe a venda assim que acontecer para não esquecer no fechamento.',
        'Dúvidas sobre um produto? Pergunte antes de vender.',
      ];
      for (const t of tips) db.prepare('INSERT INTO tips (text, created_by) VALUES (?,?)').run(t, ceo.id);
    }
    db.exec('COMMIT');
    sendJson(res, 200, { ok: true, message: 'Sistema resetado com sucesso. CEO preservada.' });
  } catch (e) {
    db.exec('ROLLBACK');
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: Force-seed (repopular todos os cadastros)
router.post('/api/admin/force-seed', requireAuth(async (req, res) => {
  try {
    // Limpar dados de negócio
    db.exec('DELETE FROM kit_item_reconciliations');
    db.exec('DELETE FROM kit_closures');
    db.exec('DELETE FROM kit_sales');
    db.exec('DELETE FROM kit_items');
    db.exec('DELETE FROM kits');
    db.exec('DELETE FROM stock_reservations');
    db.exec('DELETE FROM stock_movements');
    db.exec('DELETE FROM stock_lots');
    db.exec('DELETE FROM products');
    db.exec('DELETE FROM suppliers');
    db.exec("DELETE FROM users WHERE role = 'revendedora'");
    db.exec('DELETE FROM resellers');
    db.exec('DELETE FROM expenses');

    const { simulatePricing } = require('./src/pricing');
    const { hashPassword } = require('./src/auth');
    const rule = db.prepare('SELECT * FROM pricing_rules WHERE active = 1 ORDER BY id DESC LIMIT 1').get();
    const CEO_ID = db.prepare("SELECT id FROM users WHERE role = 'ceo' ORDER BY id LIMIT 1").get().id;
    function brl(v) { return Math.round(v * 100); }

    // Fornecedor
    const supInfo = db.prepare('INSERT INTO suppliers (name) VALUES (?)').run('SexShop Atacadão (Eccosys)');
    const supplierId = supInfo.lastInsertRowid;

    // Produtos
    const products = [
      { name: 'Anel Vibrador Bichinhos', cat: 'Anéis Penianos', code: 'MA001SP', qty: 3, cost: 2.73 },
      { name: 'Egg Spider Sensual Love', cat: 'Estimuladores Masculinos', code: 'MA001SK', qty: 2, cost: 7.74 },
      { name: 'Egg Stepper Sensual Love', cat: 'Estimuladores Masculinos', code: 'MA001ST', qty: 2, cost: 7.74 },
      { name: 'Lubrificante Fresh 30ml - Tutti Frutti', cat: 'Lubrificantes', code: 'LS-TUTTI', qty: 2, cost: 5.34 },
      { name: 'Lubrificante Fresh 30ml - Morango', cat: 'Lubrificantes', code: 'LS-MORANGO', qty: 3, cost: 5.34 },
      { name: 'Lubrificante Fresh 30ml - Menta', cat: 'Lubrificantes', code: 'LS-MENTA', qty: 3, cost: 5.34 },
      { name: 'Gotas Afrodisíacas 20ml', cat: 'Estimulantes Orais', code: 'KGA20', qty: 3, cost: 9.51 },
      { name: 'Gel Massageador 250g', cat: 'Massageadores', code: 'GMS', qty: 1, cost: 4.57 },
      { name: 'Fofa Toba Excitante 15ml', cat: 'Anal', code: 'FOFA', qty: 3, cost: 4.56 },
      { name: 'Papermint Lâminas - Morango', cat: 'Acessórios', code: 'PAPER-MOR', qty: 5, cost: 1.81 },
      { name: 'Papermint Lâminas - Extra Forte', cat: 'Acessórios', code: 'PAPER-EXT', qty: 5, cost: 1.81 },
      { name: 'Kuloko Gel Excitante 15g', cat: 'Géis Excitantes', code: 'HC683', qty: 2, cost: 8.01 },
      { name: 'Triple Shock Bolinhas 3un', cat: 'Bolinhas Funcionais', code: 'TS-BOL', qty: 4, cost: 3.18 },
      { name: 'Vibrador Golfinho - Lilás', cat: 'Vibradores', code: 'SS003-LIL', qty: 1, cost: 5.76 },
      { name: 'Vibrador Golfinho - Pink', cat: 'Vibradores', code: 'SS003-PNK', qty: 1, cost: 5.76 },
      { name: 'Vibrador Golfinho - Tiffany', cat: 'Vibradores', code: 'SS003-TIF', qty: 1, cost: 5.76 },
      { name: 'Vibrador Golfinho - Verde', cat: 'Vibradores', code: 'SS003-VRD', qty: 1, cost: 5.76 },
      { name: 'Vibrador Golfinho - Vermelho', cat: 'Vibradores', code: 'SS003-VRM', qty: 1, cost: 5.76 },
      { name: 'Gel Hot Comestível - Tutti Frutti', cat: 'Géis Excitantes', code: 'GH15-TUT', qty: 1, cost: 5.48 },
      { name: 'Gel Hot Comestível - Uva', cat: 'Géis Excitantes', code: 'GH15-UVA', qty: 2, cost: 5.48 },
      { name: 'Gel Hot Comestível - Morango Champagne', cat: 'Géis Excitantes', code: 'GH15-MOR', qty: 1, cost: 5.48 },
      { name: 'Pênis Aromático 14cm - Tangerina', cat: 'Próteses', code: 'TORSVA-TAN', qty: 1, cost: 10.23 },
      { name: 'Pênis Aromático 14cm - Menta', cat: 'Próteses', code: 'TORSVA-MEN', qty: 1, cost: 10.23 },
      { name: 'Six Ball Black Ice 6un', cat: 'Bolinhas Funcionais', code: '1086', qty: 2, cost: 1.99 },
      { name: 'Power Kiss Jatos - Cereja', cat: 'Aromáticos', code: '104-CER', qty: 2, cost: 3.99 },
      { name: 'Power Kiss Jatos - Black Ice', cat: 'Aromáticos', code: '104-BLK', qty: 2, cost: 3.99 },
      { name: 'Pop Lub Gel Corporal 60g', cat: 'Lubrificantes', code: 'SS012', qty: 3, cost: 3.36 },
      { name: 'Pop Ball Beijável - Morango', cat: 'Lubrificantes', code: 'HC18-MOR', qty: 2, cost: 2.72 },
      { name: 'Pop Ball Beijável - Menta', cat: 'Lubrificantes', code: 'HC18-MEN', qty: 2, cost: 2.72 },
      { name: 'Pop Ball Beijável - Uva', cat: 'Lubrificantes', code: 'HC18-UVA', qty: 2, cost: 2.72 },
      { name: 'Pop Ball Beijável - Frutas Vermelhas', cat: 'Lubrificantes', code: 'HC18-FRV', qty: 2, cost: 2.72 },
      { name: 'Pop Ball Ice', cat: 'Lubrificantes', code: 'HC192', qty: 2, cost: 2.72 },
      { name: 'Pop Ball Hot Ice', cat: 'Lubrificantes', code: 'HC193', qty: 6, cost: 2.72 },
      { name: 'Plug Anal Coração - Roxo', cat: 'Anal', code: 'T002-ROX', qty: 2, cost: 3.20 },
      { name: 'Plug Anal Coração - Rosa', cat: 'Anal', code: 'T002-ROS', qty: 2, cost: 3.20 },
      { name: 'Anel Vibrador Bichinho - Rosa', cat: 'Anéis Penianos', code: '03138-ROSA', qty: 5, cost: 2.70 },
      { name: 'Vibrador Golfinho - Roxo', cat: 'Vibradores', code: '76175-ROXO', qty: 8, cost: 5.99 },
      { name: 'Gotas Afrodisíacas 20ml Klab', cat: 'Estimulantes Orais', code: '4310', qty: 4, cost: 3.90 },
      { name: 'Calcinha Tailandesa - Preta', cat: 'Lingeries', code: '56794-PRETO', qty: 4, cost: 11.24 },
      { name: 'Calcinha Tailandesa - Vermelha', cat: 'Lingeries', code: '56794-VERM', qty: 4, cost: 11.24 },
      { name: 'Egg Clicker Sensual Love', cat: 'Estimuladores Masculinos', code: '02535-CLICK', qty: 1, cost: 4.99 },
      { name: 'Egg Silky Sensual Love', cat: 'Estimuladores Masculinos', code: '02535-SILKY', qty: 1, cost: 4.99 },
      { name: 'Egg Twister Sensual Love', cat: 'Estimuladores Masculinos', code: '02535-TWIST', qty: 1, cost: 4.99 },
      { name: 'Egg Wavy Sensual Love', cat: 'Estimuladores Masculinos', code: '02535-WAVY', qty: 1, cost: 4.99 },
      { name: 'Sabonete Íntimo Babaloob 150ml', cat: 'Higiene Íntima', code: '11746', qty: 1, cost: 4.55 },
      { name: 'Perfume de Calcinha Beijável 40ml', cat: 'Aromáticos', code: '15742', qty: 4, cost: 6.12 },
      { name: 'Bolinha Satisfaction Duo 2un', cat: 'Bolinhas Funcionais', code: '70526', qty: 4, cost: 3.55 },
      { name: 'Bolinha Beijável Yummy - Morango Hot', cat: 'Bolinhas Funcionais', code: '95171-MOR', qty: 3, cost: 4.45 },
      { name: 'Bolinha Kiss Me Hot - Uva 3un', cat: 'Bolinhas Funcionais', code: '72288-UVA', qty: 2, cost: 3.52 },
      { name: 'Bolinha Kiss Me Hot - Morango 3un', cat: 'Bolinhas Funcionais', code: '72288-MOR', qty: 2, cost: 3.52 },
      { name: 'Bolinha Satisfaction Segredos 2un', cat: 'Bolinhas Funcionais', code: '85695', qty: 3, cost: 3.55 },
      { name: 'Plug Anal P - Azul', cat: 'Anal', code: '03124-AZUL', qty: 4, cost: 9.40 },
      { name: 'Gel Glow Virilha 250ml - Tutti Frutti', cat: 'Géis Excitantes', code: '58135-TUT', qty: 1, cost: 5.99 },
      { name: 'Creme Gel Virilha 240ml - Menta Ice', cat: 'Géis Excitantes', code: '33666-MEN', qty: 1, cost: 12.90 },
    ];

    for (const p of products) {
      const costCents = brl(p.cost);
      const pricing = simulatePricing(costCents, rule);
      const promoPrice = Math.round(pricing.min_price_cents * 1.1);
      const info = db.prepare('INSERT INTO products (name, category, default_supplier_id, internal_code, unit, last_purchase_cost_cents, min_price_cents, ideal_price_cents, promo_price_cents, low_stock_threshold) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(p.name, p.cat, supplierId, p.code, 'unidade', costCents, pricing.min_price_cents, pricing.recommended_price_cents, promoPrice, 2);
      const productId = info.lastInsertRowid;
      const lotInfo = db.prepare('INSERT INTO stock_lots (product_id, supplier_id, quantity_purchased, unit_cost_cents, created_by) VALUES (?,?,?,?,?)')
        .run(productId, supplierId, p.qty, costCents, CEO_ID);
      db.prepare('INSERT INTO stock_movements (product_id, lot_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?,?)')
        .run(productId, lotInfo.lastInsertRowid, 'entrada_compra', p.qty, p.qty, 'Compra SexShop Atacadão', CEO_ID);
    }

    // Revendedoras
    const resellers = [
      { name: 'Yasmin', phone: '(16) 99443-6541', commission: 0.30 },
      { name: 'Flavia', phone: '(16) 99418-1014', commission: 0.30 },
      { name: 'Larissa', phone: '(16) 99401-9877', commission: 0.25 },
      { name: 'Taina', phone: '(16) 99398-0297', commission: 0.25 },
      { name: 'Luana', phone: '(16) 99355-6560', commission: 0.25 },
      { name: 'Gizelle', phone: '(16) 99293-9887', commission: 0.25 },
    ];
    for (const r of resellers) {
      const rInfo = db.prepare('INSERT INTO resellers (name, phone, status, commission_pct, created_by) VALUES (?,?,?,?,?)')
        .run(r.name, r.phone, 'ativa', r.commission, CEO_ID);
      const username = r.name.toLowerCase();
      let uname = username; let n = 1;
      while (db.prepare('SELECT id FROM users WHERE username = ?').get(uname)) { n++; uname = username + n; }
      const { hash, salt } = hashPassword('@Sexs2026');
      db.prepare('INSERT INTO users (name, username, role, reseller_id, password_hash, password_salt) VALUES (?,?,?,?,?,?)')
        .run(r.name, uname, 'revendedora', rInfo.lastInsertRowid, hash, salt);
    }

    const productCount = db.prepare('SELECT COUNT(*) as c FROM products').get().c;
    const resellerCount = db.prepare('SELECT COUNT(*) as c FROM resellers').get().c;
    sendJson(res, 200, { ok: true, products: productCount, resellers: resellerCount, message: 'Seed concluído!' });
  } catch (e) {
    sendJson(res, 500, { error: e.message, stack: e.stack });
  }
}, { roles: ['ceo'] }));

// ADMIN: Atualizar custos dos produtos a partir de stock_lots
router.post('/api/admin/fix-costs', requireAuth(async (req, res) => {
  try {
    const rule = proposalService.getActivePricingRule();
    const products = db.prepare('SELECT id FROM products').all();
    let updated = 0;
    for (const p of products) {
      const lot = db.prepare('SELECT unit_cost_cents, supplier_id FROM stock_lots WHERE product_id = ? ORDER BY id DESC LIMIT 1').get(p.id);
      if (lot && lot.unit_cost_cents) {
        const { simulatePricing } = require('./src/pricing');
        const pricing = simulatePricing(lot.unit_cost_cents, rule);
        db.prepare('UPDATE products SET last_purchase_cost_cents = ?, default_supplier_id = ?, min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
          .run(lot.unit_cost_cents, lot.supplier_id, pricing.min_price_cents, pricing.current_price_cents, pricing.premium_price_cents, p.id);
        updated++;
      }
    }
    sendJson(res, 200, { ok: true, updated });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: Merge duplicate products (keep_id gets stock from remove_id, then remove_id is deleted)
router.post('/api/admin/merge-products', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const keepId = Number(body.keep_id);
    const removeId = Number(body.remove_id);
    const newCostCents = body.cost_cents ? Number(body.cost_cents) : null;
    const newName = body.name || null;

    if (!keepId || !removeId || keepId === removeId) {
      return sendJson(res, 400, { error: 'Informe keep_id e remove_id diferentes.' });
    }

    const keepProduct = db.prepare('SELECT * FROM products WHERE id = ?').get(keepId);
    const removeProduct = db.prepare('SELECT * FROM products WHERE id = ?').get(removeId);
    if (!keepProduct || !removeProduct) return sendJson(res, 404, { error: 'Produto não encontrado.' });

    // Transferir estoque do remove_id para keep_id
    const removeLots = db.prepare('SELECT * FROM stock_lots WHERE product_id = ?').all(removeId);
    for (const lot of removeLots) {
      db.prepare('UPDATE stock_lots SET product_id = ? WHERE id = ?').run(keepId, lot.id);
    }
    const removeMovements = db.prepare('SELECT * FROM stock_movements WHERE product_id = ?').all(removeId);
    for (const mov of removeMovements) {
      db.prepare('UPDATE stock_movements SET product_id = ? WHERE id = ?').run(keepId, mov.id);
    }
    // Transferir reservas
    db.prepare('UPDATE stock_reservations SET product_id = ? WHERE product_id = ?').run(keepId, removeId);
    // Transferir kit_items
    db.prepare('UPDATE kit_items SET product_id = ? WHERE product_id = ?').run(keepId, removeId);

    // Recalcular saldo das movimentações do keep_id
    const movements = db.prepare('SELECT id, quantity FROM stock_movements WHERE product_id = ? ORDER BY id').all(keepId);
    let balance = 0;
    for (const m of movements) {
      balance += m.quantity;
      db.prepare('UPDATE stock_movements SET balance_after = ? WHERE id = ?').run(balance, m.id);
    }

    // Atualizar custo e preços se informado
    if (newCostCents) {
      const { simulatePricing } = require('./src/pricing');
      const rule = proposalService.getActivePricingRule();
      const pricing = simulatePricing(newCostCents, rule);
      const promoPrice = Math.round(pricing.min_price_cents * 1.1);
      db.prepare('UPDATE products SET last_purchase_cost_cents = ?, min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
        .run(newCostCents, pricing.min_price_cents, pricing.recommended_price_cents, promoPrice, keepId);
    }

    // Atualizar nome se informado
    if (newName) {
      db.prepare('UPDATE products SET name = ? WHERE id = ?').run(newName, keepId);
    }

    // Deletar produto duplicado
    db.prepare('DELETE FROM products WHERE id = ?').run(removeId);

    const updatedProduct = db.prepare('SELECT * FROM products WHERE id = ?').get(keepId);
    const newBalance = db.prepare('SELECT COALESCE(SUM(quantity),0) as bal FROM stock_movements WHERE product_id = ?').get(keepId).bal;

    sendJson(res, 200, {
      ok: true,
      message: `Produtos mesclados! "${removeProduct.name}" removido, estoque transferido para "${updatedProduct.name}".`,
      product: { id: keepId, name: updatedProduct.name, cost: updatedProduct.last_purchase_cost_cents, balance: newBalance }
    });
  } catch (e) {
    sendJson(res, 500, { error: e.message, stack: e.stack });
  }
}, { roles: ['ceo'] }));

// ADMIN: Unificar dois produtos que representam o mesmo item físico (duplicidade).
// Diferente do merge-products, também transfere reseller_orders (pedidos de revendedoras)
// e garante que o produto mantido fique ativo no catálogo. Atualiza nome se informado.
router.post('/api/admin/unify-product', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const keepId = Number(body.keep_id);
    const removeId = Number(body.remove_id);
    const newName = body.name || null;

    if (!keepId || !removeId || keepId === removeId) {
      return sendJson(res, 400, { error: 'Informe keep_id e remove_id diferentes.' });
    }
    const keepProduct = db.prepare('SELECT * FROM products WHERE id = ?').get(keepId);
    const removeProduct = db.prepare('SELECT * FROM products WHERE id = ?').get(removeId);
    if (!keepProduct || !removeProduct) return sendJson(res, 404, { error: 'Produto não encontrado.' });

    db.exec('BEGIN');
    try {
      db.prepare('UPDATE stock_lots SET product_id = ? WHERE product_id = ?').run(keepId, removeId);
      db.prepare('UPDATE stock_movements SET product_id = ? WHERE product_id = ?').run(keepId, removeId);
      db.prepare('UPDATE stock_reservations SET product_id = ? WHERE product_id = ?').run(keepId, removeId);
      db.prepare('UPDATE kit_items SET product_id = ? WHERE product_id = ?').run(keepId, removeId);
      db.prepare('UPDATE reseller_orders SET product_id = ? WHERE product_id = ?').run(keepId, removeId);

      // Recalcular saldo (balance_after) das movimentações do produto mantido em ordem
      const movements = db.prepare('SELECT id, quantity FROM stock_movements WHERE product_id = ? ORDER BY id').all(keepId);
      let balance = 0;
      for (const m of movements) {
        balance += m.quantity;
        db.prepare('UPDATE stock_movements SET balance_after = ? WHERE id = ?').run(balance, m.id);
      }

      if (newName) {
        db.prepare('UPDATE products SET name = ? WHERE id = ?').run(newName, keepId);
      }
      // Garantir que o produto mantido esteja ativo no catálogo
      db.prepare('UPDATE products SET active = 1 WHERE id = ?').run(keepId);

      db.prepare('DELETE FROM products WHERE id = ?').run(removeId);

      const updated = db.prepare('SELECT * FROM products WHERE id = ?').get(keepId);
      const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(keepId).b;
      logAudit({ actorUserId: req.user.id, actorLabel: 'CEO', action: 'product.unified', entityType: 'product', entityId: keepId,
        details: { remove_id: removeId, remove_name: removeProduct.name, keep_name: updated.name, balance: bal } });
      db.exec('COMMIT');
      sendJson(res, 200, {
        ok: true,
        message: `Produtos unificados! "${removeProduct.name}" (id ${removeId}) removido. Tudo transferido para "${updated.name}" (id ${keepId}).`,
        product: { id: keepId, name: updated.name, balance: bal }
      });
    } catch(e) { db.exec('ROLLBACK'); throw e; }
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Separar vendas já informadas de um kit e renovar o saldo não vendido.
router.post('/api/admin/split-kit-sales', requireAuth(async (req,res) => {
  try {
    const b=await readJsonBody(req), kitId=Number(b.kit_id), kit=kitService.getKit(kitId);
    if(!kit) return sendJson(res,404,{error:'Kit não encontrado'});
    if(kit.status!=='entregue') return sendJson(res,400,{error:'O kit precisa estar entregue'});
    const nextCycle=(db.prepare('SELECT COALESCE(MAX(cycle_number),0)+1 n FROM kits WHERE reseller_id=?').get(kit.reseller_id).n);
    db.exec('BEGIN');
    const nk=db.prepare("INSERT INTO kits (reseller_id,cycle_number,status,created_by,approved_by,approved_at,delivered_at) VALUES (?,?, 'entregue',?,?,?,?)").run(kit.reseller_id,nextCycle,req.user.id,req.user.id,kit.approved_at||null,kit.delivered_at||null);
    const newKitId=Number(nk.lastInsertRowid);
    for(const item of kit.items){
      const sold=Number(item.quantity_pending_closure||item.quantity_confirmed_sold||0), unsold=Math.max(0,Number(item.quantity_delivered||item.quantity_suggested||0)-sold);
      if(sold>0){
        db.prepare('UPDATE kit_items SET quantity_delivered=?,quantity_available=0,quantity_pending_closure=? WHERE id=?').run(sold,sold,item.id);
        db.prepare('INSERT INTO kit_item_reconciliations (kit_id,kit_item_id,quantity_sold_confirmed,quantity_returned,finalized,created_by) VALUES (?,?,?,?,1,?)').run(kitId,item.id,sold,0,req.user.id);
      } else { db.prepare('UPDATE kit_items SET kit_id=? WHERE id=?').run(newKitId,item.id); }
      if(sold>0 && unsold>0){ db.prepare('INSERT INTO kit_items (kit_id,product_id,quantity_suggested,unit_sale_price_cents,quantity_delivered,quantity_available,quantity_confirmed_sold,quantity_pending_closure,quantity_returned) SELECT ?,product_id,?,unit_sale_price_cents,?,?,0,0,0 FROM kit_items WHERE id=?').run(newKitId,unsold,unsold,unsold,item.id); }
    }
    db.prepare("UPDATE kits SET status='aguardando_fechamento', closure_requested_at=datetime('now') WHERE id=?").run(kitId);
    db.exec('COMMIT');
    const closure=kitService.approveClosure(kitId,req.user);
    sendJson(res,200,{ok:true,closed_kit_id:kitId,new_kit_id:newKitId,closure});
  }catch(e){try{db.exec('ROLLBACK')}catch(_){} sendJson(res,400,{error:e.message});}
},{roles:['ceo']}));

// ADMIN: Unir kits entregues da mesma revendedora, preservando quantidades e vendas.
router.post('/api/admin/merge-kits', requireAuth(async (req,res) => {
  try { const b=await readJsonBody(req), targetId=Number(b.target_kit_id), sourceIds=(b.source_kit_ids||[]).map(Number), target=db.prepare('SELECT * FROM kits WHERE id=?').get(targetId); if(!target||!sourceIds.length) return sendJson(res,400,{error:'Informe kit principal e kits a unir'}); if(target.status!=='entregue') throw new Error('O kit principal precisa estar entregue'); db.exec('BEGIN');
    for(const sid of sourceIds){ const source=db.prepare('SELECT * FROM kits WHERE id=?').get(sid); if(!source||source.reseller_id!==target.reseller_id||source.status!=='entregue') throw new Error(`Kit #${sid} inválido para união`); const items=db.prepare('SELECT * FROM kit_items WHERE kit_id=?').all(sid); for(const it of items){ const existing=db.prepare('SELECT * FROM kit_items WHERE kit_id=? AND product_id=?').get(targetId,it.product_id); if(existing){ db.prepare('UPDATE kit_items SET quantity_suggested=quantity_suggested+?,quantity_delivered=quantity_delivered+?,quantity_available=quantity_available+?,quantity_pending_closure=quantity_pending_closure+?,quantity_confirmed_sold=quantity_confirmed_sold+?,quantity_returned=quantity_returned+?,unit_sale_price_cents=? WHERE id=?').run(it.quantity_suggested,it.quantity_delivered,it.quantity_available,it.quantity_pending_closure,it.quantity_confirmed_sold,it.quantity_returned,it.unit_sale_price_cents,existing.id); db.prepare('DELETE FROM kit_items WHERE id=?').run(it.id); } else db.prepare('UPDATE kit_items SET kit_id=? WHERE id=?').run(targetId,it.id); } db.prepare('UPDATE kits SET status=\'rejeitado\' WHERE id=?').run(sid); }
    db.exec('COMMIT'); sendJson(res,200,{ok:true,target_kit_id:targetId,merged_kit_ids:sourceIds,kit:kitService.getKit(targetId)});
  } catch(e){try{db.exec('ROLLBACK')}catch(_){} sendJson(res,400,{error:e.message});}
},{roles:['ceo']}));

// ADMIN: Transferir um kit para outra revendedora (correção de cadastro).
// Muda o reseller_id do kit (e mantém os itens entregues/disponíveis com a nova
// revendedora). NÃO mexe em estoque físico, pois os itens continuam com a mesma
// quantidade em consignado — só muda quem é o responsável.
/** 📆 Em que mês o kit fecha: entrega + 30 dias (a mesma régua da tabela do ciclo). */
function fecharEmMes(ref) {
  if (!ref) return null;
  const d = new Date(String(ref).replace(' ', 'T') + 'Z');
  d.setDate(d.getDate() + 30);
  return d.toISOString().slice(0, 7);
}

router.post('/api/admin/transfer-kit', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const kitId = Number(body.kit_id);
    const newResellerId = Number(body.new_reseller_id);
    if (!kitId || !newResellerId) return sendJson(res, 400, { error: 'kit_id e new_reseller_id são obrigatórios.' });
    const kit = db.prepare('SELECT * FROM kits WHERE id = ?').get(kitId);
    if (!kit) return sendJson(res, 404, { error: 'Kit não encontrado.' });
    const target = db.prepare('SELECT * FROM resellers WHERE id = ?').get(newResellerId);
    if (!target) return sendJson(res, 404, { error: 'Revendedora de destino não encontrada.' });
    const source = db.prepare('SELECT * FROM resellers WHERE id = ?').get(kit.reseller_id);
    db.prepare('UPDATE kits SET reseller_id = ? WHERE id = ?').run(newResellerId, kitId);
    logAudit({ actorUserId: req.user.id, actorLabel: 'CEO', action: 'kit.transferred', entityType: 'kit', entityId: kitId,
      details: { from_reseller_id: kit.reseller_id, from_reseller: source ? source.name : null, to_reseller_id: newResellerId, to_reseller: target.name } });
    sendJson(res, 200, { ok: true, message: `Kit #${kitId} transferido de "${source ? source.name : kit.reseller_id}" para "${target.name}".` });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Full reset (clear all business data, keep CEO and pricing rule)
router.post('/api/admin/full-reset', requireAuth(async (req, res) => {
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('DELETE FROM kit_item_reconciliations');
    db.exec('DELETE FROM kit_closures');
    db.exec('DELETE FROM kit_sales');
    db.exec('DELETE FROM kit_items');
    db.exec('DELETE FROM kits');
    db.exec('DELETE FROM stock_reservations');
    db.exec('DELETE FROM stock_movements');
    db.exec('DELETE FROM stock_lots');
    db.exec('DELETE FROM reseller_orders');
    db.exec('DELETE FROM products');
    db.exec('DELETE FROM suppliers');
    db.exec("DELETE FROM users WHERE role = 'revendedora'");
    db.exec('DELETE FROM resellers');
    db.exec('DELETE FROM expenses');
    db.exec('DELETE FROM proposals');
    db.exec('DELETE FROM conversation_messages');
    db.exec('DELETE FROM notifications');
    db.exec('DELETE FROM documents');
    db.exec('DELETE FROM product_drafts');
    db.exec('PRAGMA foreign_keys = ON');
    sendJson(res, 200, { ok: true, message: 'Reset completo. Dados de negócio apagados. CEO e regra de precificação preservados.' });
  } catch (e) {
    db.exec('PRAGMA foreign_keys = ON');
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: Force cancel a kit (even if delivered) - returns all stock
router.post('/api/admin/force-cancel-kit', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const kitId = Number(body.kit_id);
    if (!kitId) return sendJson(res, 400, { error: 'kit_id required' });
    const kit = kitService.getKit(kitId);
    if (!kit) return sendJson(res, 404, { error: 'Kit not found' });
    
    // Return stock: reverse delivery movements
    if (['entregue', 'aguardando_fechamento'].includes(kit.status)) {
      for (const item of kit.items) {
        const qty = item.quantity_delivered || item.quantity_suggested || 0;
        if (qty > 0) {
          const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(item.product_id).b;
          db.prepare('INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?)')
            .run(item.product_id, 'retorno_kit', qty, bal + qty, `Retorno kit #${kitId} (cancelado)`, req.user.id);
        }
      }
      // Release reservations
      db.prepare("UPDATE stock_reservations SET status = 'liberada', released_at = datetime('now') WHERE kit_id = ?").run(kitId);
    }
    
    // Reset kit items
    db.prepare("UPDATE kit_items SET quantity_delivered = 0, quantity_available = 0, quantity_confirmed_sold = 0, quantity_returned = 0 WHERE kit_id = ?").run(kitId);
    
    // Set kit status to rejeitado
    db.prepare("UPDATE kits SET status = 'rejeitado' WHERE id = ?").run(kitId);
    
    sendJson(res, 200, { ok: true, message: `Kit #${kitId} cancelado, estoque retornado.` });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Update stock lot costs (affects kit pricing)
router.post('/api/admin/update-lot-costs', requireAuth(async (req, res) => {
  try {
    const updates = await readJsonBody(req);
    if (!Array.isArray(updates)) return sendJson(res, 400, { error: 'Expected array' });
    const { simulatePricing } = require('./src/pricing');
    const rule = proposalService.getActivePricingRule();
    let count = 0;
    for (const u of updates) {
      const pid = Number(u.product_id);
      const costCents = Number(u.cost_cents);
      if (!pid || !costCents) continue;
      db.prepare('UPDATE stock_lots SET unit_cost_cents = ? WHERE product_id = ?').run(costCents, pid);
      const pricing = simulatePricing(costCents, rule);
      const promoPrice = Math.round(pricing.min_price_cents * 1.1);
      db.prepare('UPDATE products SET last_purchase_cost_cents = ?, min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
        .run(costCents, pricing.min_price_cents, pricing.recommended_price_cents, promoPrice, pid);
      count++;
    }
    sendJson(res, 200, { ok: true, updated: count });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Bulk update product prices
router.post('/api/admin/update-prices', requireAuth(async (req, res) => {
  try {
    const updates = await readJsonBody(req);
    if (!Array.isArray(updates)) return sendJson(res, 400, { error: 'Expected array' });
    const { simulatePricing } = require('./src/pricing');
    const rule = proposalService.getActivePricingRule();
    const results = [];
    for (const u of updates) {
      const pid = Number(u.product_id);
      const costCents = Number(u.cost_cents);
      if (!pid || !costCents) continue;
      const pricing = simulatePricing(costCents, rule);
      const promoPrice = Math.round(pricing.min_price_cents * 1.1);
      db.prepare('UPDATE products SET last_purchase_cost_cents = ?, min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
        .run(costCents, pricing.min_price_cents, pricing.recommended_price_cents, promoPrice, pid);
      results.push({ id: pid, cost: costCents, sale: pricing.recommended_price_cents });
    }
    sendJson(res, 200, { ok: true, updated: results.length });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Adjust stock to match original purchase quantities
router.post('/api/admin/adjust-stock', requireAuth(async (req, res) => {
  try {
    const adjustments = await readJsonBody(req);
    if (!Array.isArray(adjustments)) return sendJson(res, 400, { error: 'Expected array' });
    const results = [];
    for (const adj of adjustments) {
      const pid = Number(adj.product_id);
      const diff = Number(adj.diff);
      if (!pid || !diff) continue;
      const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(pid).b;
      const newBal = bal + diff;
      if (newBal < 0) {
        results.push({ id: pid, error: 'saldo negativo', current: bal, diff });
        continue;
      }
      const reason = typeof adj.reason === 'string' && adj.reason.trim() ? adj.reason.trim().slice(0, 200) : 'Ajuste para estoque original';
      db.prepare('INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?)')
        .run(pid, diff > 0 ? 'ajuste_positivo' : 'ajuste_negativo', diff, newBal, reason, req.user.id);
      results.push({ id: pid, ok: true, old: bal, new: newBal, diff });
    }
    const applied = results.filter(r => r.ok);
    if (applied.length) logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'stock.adjust', entityType: 'stock',
      details: { count: applied.length, reason: (Array.isArray(adjustments) && adjustments[0] && adjustments[0].reason) || 'Ajuste para estoque original' } });
    sendJson(res, 200, { ok: true, results });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Entrada de estoque (compra). Resolve o produto pelo ID ou pelo nome exato e,
// quando `create_if_missing` for verdadeiro, cria o cadastro com preços derivados da regra ativa.
router.post('/api/admin/stock-in', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const items = Array.isArray(body) ? body : body.items;
    if (!Array.isArray(items) || !items.length) return sendJson(res, 400, { error: 'items deve ser um array não vazio' });
    const reason = (typeof body.reason === 'string' && body.reason.trim()) ? body.reason.trim().slice(0, 200) : 'Entrada de estoque';
    const { simulatePricing } = require('./src/pricing');
    const rule = proposalService.getActivePricingRule();
    const results = [];
    for (const item of items) {
      const qty = Math.trunc(Number(item.qty !== undefined ? item.qty : item.quantity));
      if (!qty || qty <= 0) { results.push({ name: item.name || String(item.product_id), error: 'quantidade inválida' }); continue; }
      let costCents = Number(item.unit_cost_cents) > 0 ? Math.round(Number(item.unit_cost_cents)) : null;
      let product = null;
      if (item.product_id) product = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(item.product_id));
      if (!product && item.name) product = db.prepare('SELECT * FROM products WHERE name = ? COLLATE NOCASE').get(String(item.name).trim());
      let created = false;
      if (!product) {
        if (!item.create_if_missing || !item.name) { results.push({ name: item.name, error: 'produto não encontrado no cadastro' }); continue; }
        if (!costCents) { results.push({ name: item.name, error: 'custo unitário obrigatório para criar produto' }); continue; }
        const pricing = simulatePricing(costCents, rule);
        const info = db.prepare(`INSERT INTO products (name, category, default_supplier_id, internal_code, unit, last_purchase_cost_cents, min_price_cents, ideal_price_cents, promo_price_cents, low_stock_threshold)
                                 VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(String(item.name).trim().replace(/\s+/g, ' '), item.category || 'Geral', null, item.internal_code || '', 'unidade',
               costCents, pricing.min_price_cents, pricing.recommended_price_cents, Math.round(pricing.min_price_cents * 1.1), 2);
        product = db.prepare('SELECT * FROM products WHERE id = ?').get(info.lastInsertRowid);
        created = true;
      }
      if (!costCents) {
        const latest = db.prepare('SELECT unit_cost_cents FROM stock_lots WHERE product_id = ? ORDER BY id DESC LIMIT 1').get(product.id);
        costCents = latest ? latest.unit_cost_cents : (product.last_purchase_cost_cents || 0);
      }
      if (!costCents) { results.push({ name: product.name, error: 'custo unitário indisponível para o lote' }); continue; }
      const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(product.id).b;
      const lotInfo = db.prepare('INSERT INTO stock_lots (product_id, supplier_id, quantity_purchased, unit_cost_cents, created_by) VALUES (?,?,?,?,?)')
        .run(product.id, product.default_supplier_id || null, qty, costCents, req.user.id);
      db.prepare('INSERT INTO stock_movements (product_id, lot_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?,?)')
        .run(product.id, lotInfo.lastInsertRowid, 'entrada_compra', qty, bal + qty, reason, req.user.id);
      // Custo da compra é sempre registrado no cadastro — "last_purchase_cost" é exatamente a
      // última compra, e a tela de Estoque lê dele. Quando `reprice` vem marcado, os preços de
      // venda são recalculados pela regra ativa (mesma política do fluxo do chat,
      // stockIntents.executeCompraEstoque). Produto criado já nasce com os dois.
      const explicitCost = Number(item.unit_cost_cents) > 0;
      let repriced = false;
      // Regra da CEO (26/11): o custo de compra no cadastro NUNCA diminui — compra mais
      // barata não puxa o preço lá pra baixo. O LOTE grava o custo real da compra
      // (história honesta); o cadastro e o reprice usam o maior entre atual e novo.
      let effectiveCost = costCents;
      if (product.last_purchase_cost_cents && product.last_purchase_cost_cents > effectiveCost) {
        effectiveCost = product.last_purchase_cost_cents;
      }
      if (explicitCost) {
        db.prepare('UPDATE products SET last_purchase_cost_cents = ? WHERE id = ?').run(effectiveCost, product.id);
        if (item.reprice && !created) {
          const pricing = simulatePricing(effectiveCost, rule);
          db.prepare('UPDATE products SET min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
            .run(pricing.min_price_cents, pricing.current_price_cents, pricing.premium_price_cents, product.id);
          repriced = true;
        }
      }
      results.push({ product_id: product.id, name: product.name, created, qty, unit_cost_cents: costCents,
                     custo_cadastro_apos: effectiveCost, custo_clampado: effectiveCost !== costCents,
                     lot_id: lotInfo.lastInsertRowid, balance_before: bal, balance_after: bal + qty,
                     cost_updated: explicitCost, repriced });
    }
    const ok = results.filter(r => r.product_id);
    if (ok.length) logAudit({ actorUserId: req.user.id, actorLabel: req.user.name, action: 'stock.in', entityType: 'stock',
      details: { count: ok.length, units: ok.reduce((a, r) => a + r.qty, 0), created: ok.filter(r => r.created).length, reason } });
    sendJson(res, 200, { ok: true, applied: ok.length, results });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Bulk add products with cost and quantity

// ADMIN: correção avulsa de custo de compra (regra 26/11 embutida: só aumenta, salvo
// force:true — para quando o registro estava mesmo ERRADO e precisa cair). Não mexe em
// estoque nem em lote: é só o número do cadastro (+reprice opcional). Auditada.
router.post('/api/admin/update-product-cost', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const updates = Array.isArray(body) ? body : body.updates;
    if (!Array.isArray(updates) || !updates.length) return sendJson(res, 400, { error: 'updates deve ser um array não vazio' });
    const { simulatePricing } = require('./src/pricing');
    const rule = proposalService.getActivePricingRule();
    const results = [];
    for (const u of updates) {
      const pid = Number(u.product_id);
      const cents = Math.trunc(Number(u.unit_cost_cents));
      const product = db.prepare('SELECT * FROM products WHERE id = ?').get(pid);
      if (!product) { results.push({ product_id: pid, ok: false, error: 'não encontrado' }); continue; }
      if (!Number.isFinite(cents) || cents <= 0) { results.push({ product_id: pid, ok: false, error: 'custo inválido' }); continue; }
      const prev = product.last_purchase_cost_cents || 0;
      let applied = cents;
      if (prev > cents && !u.force) applied = prev;
      db.prepare('UPDATE products SET last_purchase_cost_cents = ? WHERE id = ?').run(applied, pid);
      let repriced = false;
      if (u.reprice && applied) {
        const pricing = simulatePricing(applied, rule);
        db.prepare('UPDATE products SET min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
          .run(pricing.min_price_cents, pricing.current_price_cents, pricing.premium_price_cents, pid);
        repriced = true;
      }
      logAudit({ actorUserId: req.user.id, actorLabel: 'CEO', action: 'product.cost_updated', entityType: 'product', entityId: pid,
        details: { prev_cents: prev, requested_cents: cents, applied_cents: applied, clamped: applied !== cents, force: !!u.force, repriced, note: u.note || null } });
      results.push({ product_id: pid, name: product.name, ok: true, prev_cents: prev, requested_cents: cents, applied_cents: applied, clamped: applied !== cents, repriced });
    }
    sendJson(res, 200, { ok: true, results });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Fix a closed kit's item counts (correct sold vs returned)
router.post('/api/admin/fix-closed-kit', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const kitId = Number(body.kit_id);
    const corrections = body.corrections; // [{kit_item_id, correct_sold, correct_returned}]
    
    const kit = kitService.getKit(kitId);
    if (!kit) return sendJson(res, 404, { error: 'Kit não encontrado' });
    
    let totalSoldCents = 0;
    let totalReturnedToStock = 0;
    
    for (const corr of corrections) {
      const ki = db.prepare("SELECT * FROM kit_items WHERE id = ? AND kit_id = ?").get(corr.kit_item_id, kitId);
      if (!ki) continue;
      
      const correctSold = Number(corr.correct_sold);
      const correctReturned = Number(corr.correct_returned);
      const previousReturned = ki.quantity_returned;
      const returnedDiff = correctReturned - previousReturned;
      
      // Update kit_items
      db.prepare("UPDATE kit_items SET quantity_confirmed_sold = ?, quantity_returned = ?, quantity_available = 0, quantity_pending_closure = 0 WHERE id = ?")
        .run(correctSold, correctReturned, ki.id);
      
      // Also update kit_item_reconciliations
      const recon = db.prepare("SELECT id FROM kit_item_reconciliations WHERE kit_item_id = ?").get(ki.id);
      if (recon) {
        db.prepare("UPDATE kit_item_reconciliations SET quantity_sold_confirmed = ?, quantity_returned = ?, finalized = 1, updated_at = datetime('now') WHERE id = ?")
          .run(correctSold, correctReturned, recon.id);
      }
      
      // Return items to stock (via stock_movements only - physical_balance is computed)
      if (returnedDiff > 0) {
        const balAgora = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(ki.product_id).b;
        db.prepare("INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?)")
          .run(ki.product_id, 'entrada_devolucao', returnedDiff, balAgora + returnedDiff,
            `Correção fechamento kit #${kitId}: ${returnedDiff}un devolvidas (não vendidas)`, req.user.id);
        totalReturnedToStock += returnedDiff;
      }
      
      totalSoldCents += correctSold * ki.unit_sale_price_cents;
    }
    
    // Update kit_closures
    const commissionPct = kit.reseller ? kit.reseller.commission_pct : 0.3;
    const commissionCents = Math.round(totalSoldCents * commissionPct);
    const dueToSexs = totalSoldCents - commissionCents;
    
    let cogs = 0;
    const allItems = db.prepare("SELECT ki.*, p.last_purchase_cost_cents FROM kit_items ki JOIN products p ON p.id = ki.product_id WHERE ki.kit_id = ?").all(kitId);
    for (const item of allItems) {
      cogs += (item.quantity_confirmed_sold || 0) * (item.last_purchase_cost_cents || 0);
    }
    const grossProfit = dueToSexs - cogs;
    
    const existingClosure = db.prepare("SELECT id FROM kit_closures WHERE kit_id = ?").get(kitId);
    if (existingClosure) {
      db.prepare("UPDATE kit_closures SET total_sold_confirmed_cents = ?, total_commission_cents = ?, total_due_to_sexs_cents = ?, cost_of_goods_sold_cents = ?, gross_profit_cents = ?, items_returned_to_stock = ? WHERE id = ?")
        .run(totalSoldCents, commissionCents, dueToSexs, cogs, grossProfit, totalReturnedToStock, existingClosure.id);
    }
    
    sendJson(res, 200, { 
      ok: true, 
      total_sold: totalSoldCents / 100,
      commission: commissionCents / 100,
      due_to_sexs: dueToSexs / 100,
      returned_to_stock: totalReturnedToStock,
      message: `Kit #${kitId} corrigido: ${corrections.length} itens ajustados, ${totalReturnedToStock} devolvidos ao estoque`
    });
  } catch(e) { 
    sendJson(res, 400, { error: e.message }); 
  }
}, { roles: ['ceo'] }));

// ADMIN: Reject all sales for specific kit_items (for items that were returned, not sold)
// ADMIN: List all sales for a kit (debug)
router.get('/api/admin/kit-sales/:kitId', requireAuth(async (req, res, params) => {
  try {
    const kitId = Number(params.kitId);
    const sales = db.prepare("SELECT ks.*, ki.product_id, p.name as product_name FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id JOIN products p ON p.id = ki.product_id WHERE ki.kit_id = ? ORDER BY ks.id").all(kitId);
    sendJson(res, 200, { sales });
  } catch(e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/admin/reject-kit-item-sales', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const kitItemIds = body.kit_item_ids;
    
    if (!kitItemIds || !Array.isArray(kitItemIds)) {
      return sendJson(res, 400, { error: 'kit_item_ids must be an array' });
    }
    
    let rejectedCount = 0;
    
    for (const kitItemId of kitItemIds) {
      const result = db.prepare("UPDATE kit_sales SET status = 'rejeitada', decided_at = datetime('now') WHERE kit_item_id = ? AND status = 'confirmada'").run(kitItemId);
      rejectedCount += result.changes;
    }
    
    sendJson(res, 200, { ok: true, rejected_count: rejectedCount });
  } catch(e) { 
    sendJson(res, 400, { error: e.message }); 
  }
}, { roles: ['ceo'] }));

// ADMIN: Force reject confirmed sales (for correcting closed kits)
router.post('/api/admin/force-reject-sales', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const saleIds = body.sale_ids; // Array of sale IDs to force reject
    
    if (!saleIds || !Array.isArray(saleIds)) {
      return sendJson(res, 400, { error: 'sale_ids must be an array' });
    }
    
    let rejectedCount = 0;
    for (const saleId of saleIds) {
      const result = db.prepare("UPDATE kit_sales SET status = 'rejeitada', decided_at = datetime('now') WHERE id = ?").run(saleId);
      rejectedCount += result.changes;
    }
    
    sendJson(res, 200, { ok: true, rejected_count: rejectedCount });
  } catch(e) { 
    sendJson(res, 400, { error: e.message }); 
  }
}, { roles: ['ceo'] }));

// ADMIN: Update unit_sale_price_cents for kit items, including recorded sales.
router.post('/api/admin/update-kit-item-and-sales-prices', requireAuth(async (req,res) => {
  try { const b=await readJsonBody(req), updates=b.updates||[]; let n=0; for(const u of updates){const id=Number(u.kit_item_id), price=Number(u.unit_sale_price_cents); if(!id||!price) continue; db.prepare('UPDATE kit_items SET unit_sale_price_cents=? WHERE id=?').run(price,id); db.prepare('UPDATE kit_sales SET unit_price_cents=? WHERE kit_item_id=?').run(price,id); n++;} sendJson(res,200,{ok:true,updated_count:n}); } catch(e){sendJson(res,400,{error:e.message});}
}));

// ADMIN: Update unit_sale_price_cents for kit items
router.post('/api/admin/update-kit-item-prices', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const updates = body.updates; // [{kit_item_id, unit_sale_price_cents}]
    
    if (!updates || !Array.isArray(updates)) {
      return sendJson(res, 400, { error: 'updates must be an array' });
    }
    
    let updatedCount = 0;
    for (const u of updates) {
      const result = db.prepare("UPDATE kit_items SET unit_sale_price_cents = ? WHERE id = ?")
        .run(Number(u.unit_sale_price_cents), Number(u.kit_item_id));
      updatedCount += result.changes;
    }
    
    sendJson(res, 200, { ok: true, updated_count: updatedCount });
  } catch(e) { 
    sendJson(res, 400, { error: e.message }); 
  }
}, { roles: ['ceo'] }));

// ADMIN: Corrigir o saldo disponível (quantity_available) de um item de kit entregue.
// Conserta o portal da revendedora quando um item foi adicionado ao kit já entregue sem
// inicializar o quantity_available (ficava 0 no portal, mesmo com unidades entregues).
// Se reconcile_stock for true, também ajusta o estoque físico do armazém (sai a qtd
// entregue do depósito) para não duplicar contagem entre o kit da revendedora e o depósito.
router.post('/api/admin/fix-kit-item-available', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const kitItemId = Number(body.kit_item_id);
    const quantityAvailable = Number(body.quantity_available);
    const reconcileStock = !!body.reconcile_stock;
    if (!kitItemId || isNaN(quantityAvailable) || quantityAvailable < 0) {
      return sendJson(res, 400, { error: 'kit_item_id e quantity_available são obrigatórios.' });
    }
    const item = db.prepare('SELECT * FROM kit_items WHERE id = ?').get(kitItemId);
    if (!item) return sendJson(res, 404, { error: 'Item de kit não encontrado.' });
    const kit = db.prepare('SELECT * FROM kits WHERE id = ?').get(item.kit_id);
    if (!kit || !['entregue','aguardando_fechamento'].includes(kit.status)) {
      return sendJson(res, 400, { error: `Kit em status "${kit ? kit.status : '?'}" — só é permitido corrigir kit entregue/aguardando fechamento.` });
    }
    db.exec('BEGIN');
    try {
      const previousAvailable = item.quantity_available;
      db.prepare('UPDATE kit_items SET quantity_available = ? WHERE id = ?').run(quantityAvailable, kitItemId);
      let stockMovementId = null;
      if (reconcileStock && item.quantity_delivered > 0) {
        const phys = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(item.product_id).b;
        const target = phys - item.quantity_delivered;
        if (target >= 0) {
          const info = db.prepare(
            'INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?)'
          ).run(item.product_id, 'entrega_kit', -item.quantity_delivered, target,
            `Correção de saldo — entrega real do kit #${item.kit_id} (${item.product_name})`, req.user.id);
          stockMovementId = info.lastInsertRowid;
        }
      }
      logAudit({ actorUserId: req.user.id, actorLabel: 'CEO', action: 'kit_item.available_fixed', entityType: 'kit_item', entityId: kitItemId,
        details: { quantity_available: quantityAvailable, previous_available: previousAvailable, reconcile_stock: reconcileStock, stock_movement_id: stockMovementId } });
      db.exec('COMMIT');
      return sendJson(res, 200, { ok: true, item: db.prepare('SELECT * FROM kit_items WHERE id = ?').get(kitItemId), stock_movement_id: stockMovementId });
    } catch(e) { db.exec('ROLLBACK'); throw e; }
  } catch(e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Realocar unidades entre linhas do MESMO kit (produto errado na linha, mistura de
// fornecedor). Não mexe em estoque físico — nenhuma caixa mudou de lugar agora; muda o
// rótulo da unidade e o que está na mão da revendedora, e descarta a conferência das duas
// linhas para que sejam reconferidas antes de fechar.
router.post('/api/admin/reassign-kit-item-units', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const kit = kitService.reassignKitItemUnits({
      kitId: Number(body.kit_id),
      fromProductId: body.from_product_id,
      toProductId: body.to_product_id,
      quantity: body.quantity,
      unitPriceCents: body.unit_price_cents,
      note: body.note,
      ceoUser: req.user,
    });
    sendJson(res, 200, { ok: true, kit });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Delete expenses by IDs
router.post('/api/admin/delete-expenses', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const ids = body.ids; // Array of expense IDs to delete
    
    if (!ids || !Array.isArray(ids)) {
      return sendJson(res, 400, { error: 'ids must be an array' });
    }
    
    let deletedCount = 0;
    for (const id of ids) {
      const result = db.prepare("DELETE FROM expenses WHERE id = ?").run(Number(id));
      deletedCount += result.changes;
    }
    
    sendJson(res, 200, { ok: true, deleted_count: deletedCount });
  } catch(e) { 
    sendJson(res, 400, { error: e.message }); 
  }
}, { roles: ['ceo'] }));

// ADMIN: List products with resellers (active kits)
router.get('/api/admin/products-with-resellers', requireAuth((req, res) => {
  try {
    const kits = db.prepare(`
      SELECT k.id as kit_id, k.status, r.name as reseller_name, r.id as reseller_id
      FROM kits k
      JOIN resellers r ON r.id = k.reseller_id
      WHERE k.status IN ('entregue', 'aguardando_fechamento')
    `).all();

    const result = {};
    
    for (const kit of kits) {
      const items = db.prepare(`
        SELECT 
          ki.id as kit_item_id,
          p.name as product_name,
          p.id as product_id,
          ki.quantity_delivered,
          ki.quantity_available,
          ki.quantity_confirmed_sold,
          ki.unit_sale_price_cents
        FROM kit_items ki
        JOIN products p ON p.id = ki.product_id
        WHERE ki.kit_id = ?
      `).all(kit.kit_id);

      for (const item of items) {
        if (!result[item.product_name]) {
          result[item.product_name] = {
            product_id: item.product_id,
            product_name: item.product_name,
            unit_price: item.unit_sale_price_cents,
            resellers: []
          };
        }
        
        result[item.product_name].resellers.push({
          reseller_name: kit.reseller_name,
          reseller_id: kit.reseller_id,
          kit_id: kit.kit_id,
          kit_status: kit.status,
          delivered: item.quantity_delivered,
          available: item.quantity_available,
          sold: item.quantity_confirmed_sold
        });
      }
    }

    sendJson(res, 200, { products: Object.values(result) });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// RESELLER: Product catalog with prices
// Mostra TODOS os produtos ativos com seus valores de venda (inclusive os sem estoque
// no momento), para a revendedora poder informar preços e pegar encomendas de itens que
// ainda não tem em mãos. available_balance indica quantas unidades há no armazém.
router.get('/api/portal/catalog', requireReseller((req, res) => {
  try {
    // Buscar todos os produtos ativos
    const products = db.prepare(`
      SELECT 
        p.id,
        p.name,
        p.category,
        p.description,
        p.photo_url,
        p.ideal_price_cents as sale_price_cents,
        COALESCE((SELECT SUM(quantity) FROM stock_movements WHERE product_id = p.id), 0) as physical_balance,
        COALESCE((SELECT SUM(quantity) FROM stock_reservations WHERE product_id = p.id AND status = 'ativa'), 0) as reserved
      FROM products p
      WHERE p.active = 1
      ORDER BY p.category, p.name
    `).all();

    // Formatar dados e calcular disponibilidade (não filtra: mostra todos)
    const catalog = products.map(p => ({
      id: p.id,
      name: p.name,
      category: p.category,
      description: p.description,
      image_url: p.photo_url,
      sale_price_cents: p.sale_price_cents,
      available_balance: (p.physical_balance - p.reserved) || 0
    }));

    sendJson(res, 200, { catalog: catalog });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}));

// ADMIN: Delete expenses by IDs
router.post('/api/admin/delete-expenses', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const ids = body.ids;
    if (!ids || !Array.isArray(ids)) return sendJson(res, 400, { error: 'ids must be an array' });
    let deletedCount = 0;
    for (const id of ids) {
      const result = db.prepare("DELETE FROM expenses WHERE id = ?").run(Number(id));
      deletedCount += result.changes;
    }
    sendJson(res, 200, { ok: true, deleted_count: deletedCount });
  } catch(e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/admin/bulk-add-products', requireAuth(async (req, res) => {
  try {
    const products = await readJsonBody(req);
    if (!Array.isArray(products)) return sendJson(res, 400, { error: 'Expected array of products' });
    const { simulatePricing } = require('./src/pricing');
    const rule = proposalService.getActivePricingRule();
    let sup = db.prepare('SELECT id FROM suppliers WHERE name = ?').get('Estoque Antigo');
    if (!sup) sup = { id: db.prepare('INSERT INTO suppliers (name) VALUES (?)').run('Estoque Antigo').lastInsertRowid };
    const supplierId = sup.id;
    const added = [];
    for (const p of products) {
      if (!p.name) continue;
      const existing = db.prepare('SELECT id FROM products WHERE name LIKE ?').get('%' + p.name + '%');
      if (existing) continue; // skip if already exists
      const costCents = Math.round((p.cost || 5) * 100);
      const pricing = simulatePricing(costCents, rule);
      const promoPrice = Math.round(pricing.min_price_cents * 1.1);
      const info = db.prepare('INSERT INTO products (name, category, default_supplier_id, internal_code, unit, last_purchase_cost_cents, min_price_cents, ideal_price_cents, promo_price_cents, low_stock_threshold) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(p.name, p.cat || 'Geral', supplierId, p.code || '', 'unidade', costCents, pricing.min_price_cents, pricing.recommended_price_cents, promoPrice, 2);
      const productId = info.lastInsertRowid;
      const qty = p.qty || 1;
      const lotInfo = db.prepare('INSERT INTO stock_lots (product_id, supplier_id, quantity_purchased, unit_cost_cents, created_by) VALUES (?,?,?,?,?)')
        .run(productId, supplierId, qty, costCents, req.user.id);
      db.prepare('INSERT INTO stock_movements (product_id, lot_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?,?)')
        .run(productId, lotInfo.lastInsertRowid, 'entrada_compra', qty, qty, 'Estoque Yasmin', req.user.id);
      added.push(p.name);
    }
    sendJson(res, 200, { ok: true, added: added.length, names: added });
  } catch (e) { sendJson(res, 500, { error: e.message }); }
}, { roles: ['ceo'] }));

// ADMIN: Add old/existing products with known sale price (not from supplier invoice)
router.post('/api/admin/add-old-products', requireAuth(async (req, res) => {
  try {
    const { simulatePricing } = require('./src/pricing');
    const rule = proposalService.getActivePricingRule();
    const CEO_ID = req.user.id;

    // Get or create "Estoque Antigo" supplier
    let sup = db.prepare('SELECT id FROM suppliers WHERE name = ?').get('Estoque Antigo');
    if (!sup) {
      sup = { id: db.prepare('INSERT INTO suppliers (name) VALUES (?)').run('Estoque Antigo').lastInsertRowid };
    }
    const supplierId = sup.id;

    const oldProducts = [
      { name: 'Prótese Realista 15cm', cat: 'Próteses', code: 'PROT-15', salePrice: 57.50, qty: 1 },
      { name: 'Slim Pingente', cat: 'Vibradores', code: 'SLIM-PING', salePrice: 30.00, qty: 1 },
      { name: 'Bolinha Mágica', cat: 'Bolinhas Funcionais', code: 'BOL-MAG', salePrice: 8.00, qty: 2 },
      { name: 'Sexy Ball Bolinha', cat: 'Bolinhas Funcionais', code: 'SEXY-BALL', salePrice: 5.00, qty: 1 },
      { name: 'Prótese Rosa Vibratória', cat: 'Próteses', code: 'PROT-ROSA-VIB', salePrice: 53.00, qty: 1 },
      { name: 'Mini Bailarina', cat: 'Vibradores', code: 'MINI-BAIL', salePrice: 25.50, qty: 1 },
      { name: 'Bombeira', cat: 'Estimuladores', code: 'BOMBEIRA', salePrice: 25.50, qty: 1 },
    ];

    const added = [];
    const updated = [];

    for (const p of oldProducts) {
      const salePriceCents = Math.round(p.salePrice * 100);
      // Custo estimado = preço_venda / multiplicador (inverso do custo×3)
      const costCents = Math.round(salePriceCents / rule.cost_multiplier);
      const minPriceCents = Math.round(costCents / (1 - rule.commission_pct));
      const promoPrice = Math.round(minPriceCents * 1.1);

      const existing = db.prepare('SELECT id FROM products WHERE name = ? COLLATE NOCASE').get(p.name);

      if (existing) {
        // Adicionar estoque ao existente
        const lotInfo = db.prepare('INSERT INTO stock_lots (product_id, supplier_id, quantity_purchased, unit_cost_cents, created_by) VALUES (?,?,?,?,?)')
          .run(existing.id, supplierId, p.qty, costCents, CEO_ID);
        const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(existing.id).b;
        db.prepare('INSERT INTO stock_movements (product_id, lot_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?,?)')
          .run(existing.id, lotInfo.lastInsertRowid, 'entrada_compra', p.qty, bal + p.qty, 'Estoque antigo (revendedora)', CEO_ID);
        updated.push({ name: p.name, qty: p.qty, salePrice: p.salePrice });
      } else {
        // Produto novo
        const info = db.prepare('INSERT INTO products (name, category, default_supplier_id, internal_code, unit, last_purchase_cost_cents, min_price_cents, ideal_price_cents, promo_price_cents, low_stock_threshold) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(p.name, p.cat, supplierId, p.code, 'unidade', costCents, minPriceCents, salePriceCents, promoPrice, 2);
        const productId = info.lastInsertRowid;
        const lotInfo = db.prepare('INSERT INTO stock_lots (product_id, supplier_id, quantity_purchased, unit_cost_cents, created_by) VALUES (?,?,?,?,?)')
          .run(productId, supplierId, p.qty, costCents, CEO_ID);
        db.prepare('INSERT INTO stock_movements (product_id, lot_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?,?)')
          .run(productId, lotInfo.lastInsertRowid, 'entrada_compra', p.qty, p.qty, 'Estoque antigo (revendedora)', CEO_ID);
        added.push({ name: p.name, qty: p.qty, cost: costCents/100, salePrice: p.salePrice });
      }
    }

    const totalProducts = db.prepare('SELECT COUNT(*) as c FROM products').get().c;
    sendJson(res, 200, { ok: true, added, updated, totalProducts, message: `${added.length} novos + ${updated.length} atualizados` });
  } catch (e) {
    sendJson(res, 500, { error: e.message, stack: e.stack });
  }
}, { roles: ['ceo'] }));

// Endpoint /app - Server-Side Rendering com token na query string




// Catálogo público de produtos
router.get('/catalogo', (req, res) => {
  const fs = require('fs');
  const path = require('path');
  const catalogoPath = path.join(__dirname, 'public', 'catalogo.html');
  let html;
  try {
    html = fs.readFileSync(catalogoPath, 'utf8');
  } catch (e) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Catálogo indisponível no momento.');
  }
  // no-cache: a vitrine muda com o estoque, e um HTML velho no navegador deixaria a
  // cliente vendo produto esgotado (o conteúdo em si é público, nada sensível).
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(html);
});

// 🔗 Link da bio (página pública estilo Instabio — catálogo, central e revendedoras ativas)
router.get('/bio', (req, res) => {
  try {
    const html = require('fs').readFileSync(path.join(__dirname, 'public', 'bio.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html);
  } catch (e) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Página indisponível no momento.');
  }
});

// 🛍️ Vitrine da Central (rota da CEO; nada aqui toca kits, caderno ou contas a receber)
router.get('/api/central/catalog', requireAuth((req, res) => {
  try { sendJson(res, 200, { products: centralSales.catalog(db) }); } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/central/sale', requireAuth(async (req, res) => {
  try {
    const b = await readJsonBody(req);
    sendJson(res, 200, centralSales.sell(db, {
      productId: Number(b.product_id), quantity: b.quantity, unitPriceCents: b.unit_price_cents, actor: req.user,
    }));
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/api/central/sales', requireAuth((req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    sendJson(res, 200, centralSales.monthView(db, u.searchParams.get('month')));
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/central/sale-void', requireAuth(async (req, res) => {
  try {
    const b = await readJsonBody(req);
    sendJson(res, 200, centralSales.voidSale(db, Number(b.id), req.user));
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// 🛍️ Lojinha por revendedora — /loja/<primeiro-nome> (a menina cola na bio do Insta e a
// cliente abre o catálogo já filtrado no que ELA tem em mãos; pedido cai no zap DELA).
// O og: abaixo é o que aparece no preview quando o link é compartilhado.
const lojaPageCache = { html: null, at: 0 };
function lojaPage() {
  const now = Date.now();
  if (!lojaPageCache.html || now - lojaPageCache.at > 30000) {
    lojaPageCache.html = require('fs').readFileSync(path.join(__dirname, 'public', 'loja.html'), 'utf8');
    lojaPageCache.at = now;
  }
  return lojaPageCache.html;
}

router.get('/loja/:slug', (req, res, params) => {
  const slug = String(params.slug || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
  let store = null;
  try { store = storeLink.build(catalogService.publicPayload(), slug); } catch (e) { console.error('[loja]', e.message); }
  const clean = (s) => String(s || '').replace(/[<>&"]/g, '');
  const og = store
    ? `<meta property="og:title" content="A lojinha da ${clean(store.reseller.greeting || store.reseller.name)} · ${clean(store.brand) || 'SexS'}">
<meta property="og:description" content="${store.products.length} produto(s) pronta(s para entrega) · peça pelo WhatsApp com a ${clean(store.reseller.greeting || store.reseller.name)}">
<meta property="og:image" content="/logo-og.png">`
    : `<meta property="og:title" content="SexS · lojinha não encontrada">`;
  let html;
  try { html = lojaPage().replace('<!--OG-->', og).replace('__SLUG__', slug); } catch (e) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Lojinha indisponível no momento.');
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(html);
});

router.get('/api/public/store/:slug', (req, res, params) => {
  const slug = String(params.slug || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
  let store = null;
  try { store = storeLink.build(catalogService.publicPayload(), slug); } catch (e) { return sendJson(res, 500, { error: 'indisponível' }); }
  if (!store) return sendJson(res, 404, { error: 'essa lojinha não existe (revendedora inativa ou nome errado)' });
  sendJson(res, 200, store);
});

function lojaHitHandler(req, res, params) {
  const slug = String(params.slug || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
  let store = null;
  try { store = storeLink.build(catalogService.publicPayload(), slug); } catch (e) {}
  if (!store) return sendJson(res, 404, { error: 'loja não encontrada' });
  const done = async () => {
    let b = {};
    try { b = await readJsonBody(req); } catch (e) {}
    const u = new URL(req.url, 'http://x');
    const kind = ['view', 'pedido'].includes(String(b.kind || u.searchParams.get('kind'))) ? String(b.kind || u.searchParams.get('kind')) : 'view';
    const pid = Number(b.product_id || u.searchParams.get('product_id')) || 0;
    try { storeLink.recordHit(db, { resellerId: store.reseller.id, kind, productId: pid }); } catch (e) {}
    sendJson(res, 200, { ok: true });
  };
  done();
}
router.get('/api/public/store/:slug/hit', lojaHitHandler);
router.post('/api/public/store/:slug/hit', lojaHitHandler);

router.get('/api/store/stats', requireAuth((req, res) => {
  try { sendJson(res, 200, { stats: storeLink.stats(db) }); } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/bio/click', async (req, res) => {
  try {
    const b = await readJsonBody(req);
    const link = String(b.link || '').slice(0, 40);
    if (!/^(catalogo|ceo|revender|revendedora:[0-9]{1,9})$/.test(link)) return sendJson(res, 400, { error: 'link inválido' });
    const day = storeLink.todayBr(); // dia civil de Brasília (UTC empurrava clique noturno p/ 'ontem')
    db.prepare(`INSERT INTO bio_clicks (day, link, clicks) VALUES (?, ?, 1)
                ON CONFLICT(day, link) DO UPDATE SET clicks = clicks + 1`).run(day, link);
    sendJson(res, 200, { ok: true });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
});

router.get('/api/bio/stats', requireAuth((req, res) => {
  try {
    const rows = db.prepare("SELECT link, SUM(clicks) AS clicks, MAX(day) AS last_day FROM bio_clicks WHERE day >= date('now','-30 days') GROUP BY link ORDER BY clicks DESC").all();
    const total = rows.reduce((a, r) => a + r.clicks, 0);
    sendJson(res, 200, { days: 30, total_clicks: total, by_link: rows });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/app', async (req, res) => {
  const urlObj = new URL(req.url, 'http://localhost');
  const token = urlObj.searchParams.get('token');
  if (!token) {
    res.writeHead(302, { Location: '/' });
    return res.end();
  }
  
  const user = auth.getUserBySessionToken(token);
  if (!user) {
    res.writeHead(302, { Location: '/?error=token_invalido' });
    return res.end();
  }
  
  // Renderizar HTML com dados do usuário embutidos
  const fs = require('fs');
  const path = require('path');
  let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  
  // Injetar script que define o token antes do init()
  const injectScript = `<script>window.SEXS_TOKEN='${token}';window.SEXS_USER=${JSON.stringify(user)};</script>`;
  
  // Inserir antes do </head>
  html = html.replace('</head>', injectScript + '</head>');
  
  // Adicionar cache-busting no script e CSS
  const timestamp = Date.now();
  html = html.replace(/<script src="([^"]+)"/g, '<script src="$1?v=' + timestamp + '"');
  html = html.replace(/<link rel="stylesheet" href="([^"]+)"/g, '<link rel="stylesheet" href="$1?v=' + timestamp + '"');
  
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});


server.listen(PORT, '0.0.0.0', async () => {
  console.log(`SexS OS rodando em http://0.0.0.0:${PORT}`);
  console.log(`Ambiente: ${IS_PRODUCTION ? 'PRODUÇÃO' : 'desenvolvimento'}${IS_DEMO_MODE ? ' (DEMO ATIVO — tokens visíveis)' : ''}`);
  console.log(`Health check: http://localhost:${PORT}/health`);

  // FASE 10.5 — Backup automático
  try {
    await backupService.autoRestoreIfNeeded();
  } catch (e) {
    console.error('[Backup] Erro no auto-restore:', e.message);
  }
  backupService.startBackupScheduler();
  backupService.setupShutdownBackup();

  // FASE 10.5 — Criar conta CEO padrão se não existir nenhuma
  try {
    const ceoExists = db.prepare("SELECT id FROM users WHERE role = 'ceo' LIMIT 1").get();
    if (!ceoExists) {
      console.log('[Setup] Nenhuma conta CEO encontrada — criando conta padrão...');
      const salt = crypto.randomBytes(16).toString('hex');
      const defaultPassword = process.env.CEO_DEFAULT_PASSWORD || 'SexS2026@Jessica';
      const hash = crypto.scryptSync(defaultPassword, salt, 64).toString('hex');
      db.prepare('INSERT INTO users (name, username, role, password_hash, password_salt) VALUES (?,?,?,?,?)').run(
        'CEO', 'ceo', 'ceo', hash, salt
      );
      console.log('[Setup] ✅ Conta CEO criada automaticamente!');
      console.log('[Setup]    Login: ceo');
      console.log('[Setup]    Senha: ' + defaultPassword);
      console.log('[Setup] ⚠️  Troque esta senha após o primeiro login!');

      // Criar regra de precificação padrão
      const ruleExists = db.prepare("SELECT id FROM pricing_rules WHERE active = 1").get();
      if (!ruleExists) {
        const ceo = db.prepare("SELECT id FROM users WHERE role = 'ceo'").get();
        db.prepare("INSERT INTO pricing_rules (version, cost_multiplier, commission_pct, premium_multiplier, active, created_by) VALUES (1, 3.0, 0.30, 1.3, 1, ?)").run(ceo.id);
        console.log('[Setup] ✅ Regra de precificação criada (custo x3, comissão 30%)');
      }

      // Criar dicas padrão
      const tipsCount = db.prepare("SELECT COUNT(*) as c FROM tips").get();
      if (tipsCount.c === 0) {
        const ceo = db.prepare("SELECT id FROM users WHERE role = 'ceo'").get();
        const tips = [
          'Guarde os produtos em local seco e longe de luz direta.',
          'Informe a venda assim que acontecer para não esquecer no fechamento.',
          'Dúvidas sobre um produto? Pergunte antes de vender.',
        ];
        for (const t of tips) db.prepare('INSERT INTO tips (text, created_by) VALUES (?,?)').run(t, ceo.id);
        console.log('[Setup] ✅ Dicas rápidas criadas');
      }
    }
  } catch (e) {
    console.error('[Setup] Erro:', e.message);
  }

  // Auto-seed + restore completo (produtos + merges + kits)
  try {
    const { autoSeed } = require('./src/autoSeed');
    autoSeed();
    
    // Restore: se não há kits ativos, recriar tudo
    const kitCount = db.prepare("SELECT COUNT(*) as c FROM kits WHERE status NOT IN ('rejeitado')").get().c;
    if (kitCount === 0) {
      console.log('[Restore] Sem kits ativos - restaurando estado completo...');
      const { simulatePricing } = require('./src/pricing');
      const rule = db.prepare('SELECT * FROM pricing_rules WHERE active = 1 LIMIT 1').get();
      const CEO_ID = db.prepare("SELECT id FROM users WHERE role = 'ceo' LIMIT 1").get().id;
      
      // Merges: [keep_id, [remove_ids], cost_cents, name]
      const merges = [[37,[14,15,16,17,18],599,'Vibrador Golfinho'],[2,[3,44,45,46,47,48,49],333,'Egg Sensual Love'],[11,[10,39,40,41],167,'Papermint Lâminas'],[7,[38],267,'Gotas Afrodisíacas 20ml'],[42,[43],1124,'Calcinha Tailandesa'],[35,[34],267,'Plug Anal Coração']];
      for (const [keep, rems, cost, name] of merges) {
        for (const rem of rems) {
          try {
            if (db.prepare('SELECT id FROM products WHERE id = ?').get(keep) && db.prepare('SELECT id FROM products WHERE id = ?').get(rem)) {
              db.prepare('UPDATE stock_lots SET product_id = ? WHERE product_id = ?').run(keep, rem);
              db.prepare('UPDATE stock_movements SET product_id = ? WHERE product_id = ?').run(keep, rem);
              db.prepare('UPDATE stock_reservations SET product_id = ? WHERE product_id = ?').run(keep, rem);
              db.prepare('DELETE FROM products WHERE id = ?').run(rem);
              db.prepare('UPDATE products SET name = ?, last_purchase_cost_cents = ? WHERE id = ?').run(name, cost, keep);
            }
          } catch(e) {}
        }
      }
      
      // Estoque extra
      const extraStock = [[6,2],[5,2],[4,2],[9,2],[12,2],[27,2],[35,2],[24,4],[26,2],[25,2]];
      for (const [pid, qty] of extraStock) {
        try {
          const bal = db.prepare('SELECT COALESCE(SUM(quantity),0) as b FROM stock_movements WHERE product_id = ?').get(pid).b;
          const lotInfo = db.prepare('INSERT INTO stock_lots (product_id, quantity_purchased, unit_cost_cents, created_by) VALUES (?,?,100,?)').run(pid, qty, CEO_ID);
          db.prepare('INSERT INTO stock_movements (product_id, lot_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?,?)')
            .run(pid, lotInfo.lastInsertRowid, 'entrada_compra', qty, bal + qty, 'Estoque extra', CEO_ID);
        } catch(e) {}
      }
      
      // Preços Yasmin (DEPOIS do estoque extra para sobrescrever custos)
      const yasminPrices = [[6,417],[5,417],[4,417],[7,267],[9,383],[11,167],[12,600],[20,433],[24,167],[26,333],[27,283],[35,267],[61,383],[62,1500],[63,850],[23,833],[2,333]];
      for (const [pid, cost] of yasminPrices) {
        try {
          const pricing = simulatePricing(cost, rule);
          db.prepare('UPDATE stock_lots SET unit_cost_cents = ? WHERE product_id = ?').run(cost, pid);
          db.prepare('UPDATE products SET last_purchase_cost_cents = ?, min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
            .run(cost, pricing.min_price_cents, pricing.recommended_price_cents, Math.round(pricing.min_price_cents * 1.1), pid);
        } catch(e) {}
      }
      
      // Preços 2x para itens com custo real > R$10 (lot_cost = custo_real * 2/3)
      const allRoundedPrices = [
        [1,275],[2,334],[4,425],[5,425],[6,425],[7,275],[8,459],[9,384],[11,175],[13,325],
        [19,550],[20,434],[21,550],[22,834],[23,834],[24,175],[25,400],[26,334],[27,284],
        [28,275],[29,275],[30,275],[31,275],[32,275],[33,275],[35,275],[36,275],[37,600],
        [42,825],[50,459],[51,617],[52,359],[53,450],[54,359],[55,359],[56,359],[57,942],
        [58,600],[59,950],[60,434],[61,384],[62,1500],[63,850],[64,1917],[65,1000],
        [66,275],[67,175],[68,1767],[69,850],[70,850]
      ]; // Todos arredondados 0,25 cima + preços antigos respeitados
      for (const [pid, cost] of allRoundedPrices) {
        try {
          const pricing = simulatePricing(cost, rule);
          db.prepare('UPDATE stock_lots SET unit_cost_cents = ? WHERE product_id = ?').run(cost, pid);
          db.prepare('UPDATE products SET last_purchase_cost_cents = ?, min_price_cents = ?, ideal_price_cents = ?, promo_price_cents = ? WHERE id = ?')
            .run(cost, pricing.min_price_cents, pricing.recommended_price_cents, Math.round(pricing.min_price_cents * 1.1), pid);
        } catch(e) {}
      }
      
      // Produtos faltantes
      const missingProducts = [['Gel Ice Comestível Caipirinha','Géis',433,2],['Six Ball Mamba Negra 6un','Bolinhas',383,2],['Slim Cone 57g','Vibradores',1500,2],['Viuva Negra','Vibradores',850,2],['Prótese Realista 15cm','Próteses',1917,2],['Slim Pingente','Vibradores',1000,2],['Bolinha Mágica','Bolinhas',267,3],['Sexy Ball Bolinha','Bolinhas',167,2],['Prótese Rosa Vibratória','Próteses',1767,2],['Mini Bailarina','Vibradores',850,2],['Bombeira','Vibradores',850,2]];
      let sup = db.prepare('SELECT id FROM suppliers LIMIT 1').get();
      if (!sup) { sup = { id: db.prepare('INSERT INTO suppliers (name) VALUES (?)').run('SexShop Atacadão').lastInsertRowid }; }
      for (const [name, cat, cost, qty] of missingProducts) {
        try {
          const exists = db.prepare('SELECT id FROM products WHERE name LIKE ?').get('%' + name + '%');
          if (!exists) {
            const pricing = simulatePricing(cost, rule);
            const pInfo = db.prepare('INSERT INTO products (name, category, default_supplier_id, unit, last_purchase_cost_cents, min_price_cents, ideal_price_cents, promo_price_cents, low_stock_threshold) VALUES (?,?,?,?,?,?,?,?,?)')
              .run(name, cat, sup.id, 'unidade', cost, pricing.min_price_cents, pricing.recommended_price_cents, Math.round(pricing.min_price_cents * 1.1), 2);
            const lotInfo = db.prepare('INSERT INTO stock_lots (product_id, supplier_id, quantity_purchased, unit_cost_cents, created_by) VALUES (?,?,?,?,?)').run(pInfo.lastInsertRowid, sup.id, qty, cost, CEO_ID);
            db.prepare('INSERT INTO stock_movements (product_id, lot_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?,?)')
              .run(pInfo.lastInsertRowid, lotInfo.lastInsertRowid, 'entrada_compra', qty, qty, 'Restore', CEO_ID);
          }
        } catch(e) {}
      }
      
      // Criar kits automaticamente
      const kitService = require('./src/kitService');
      const findProd = (name) => { const p = db.prepare('SELECT id FROM products WHERE name LIKE ? LIMIT 1').get('%' + name + '%'); return p ? p.id : null; };
      
      const yasminId = db.prepare("SELECT id FROM resellers WHERE name LIKE '%Yasmin%' OR name LIKE '%yasmin%' LIMIT 1").get();
      if (yasminId) {
        try {
          const yItems = [['Lubrificante Fresh 30ml - Menta',2],['Lubrificante Fresh 30ml - Morango',1],['Lubrificante Fresh 30ml - Tutti',1],['Gotas Afrodisíacas 20ml',1],['Fofa Toba',2],['Papermint Lâminas',1],['Kuloko Gel',1],['Gel Hot Comestível - Uva',1],['Gel Ice Comestível Caipirinha',1],['Six Ball Black Ice',4],['Power Kiss Jatos - Black',1],['Pop Lub Gel',1],['Plug Anal Coração',1],['Six Ball Mamba',1],['Slim Cone 57g',1],['Viuva Negra',1],['Pênis Aromático',1],['Egg Sensual Love',1],['Triple Shock',1]].map(([n,q]) => ({product_id: findProd(n), quantity: q})).filter(i => i.product_id);
          const kit = kitService.suggestKit({resellerId: yasminId.id, items: yItems, userId: CEO_ID});
          kitService.approveKit(kit.id, {id: CEO_ID});
          kitService.confirmDelivery(kit.id, {id: CEO_ID});
          console.log('[Restore] Kit Yasmin criado: ' + yItems.length + ' itens');
        } catch(e) { console.error('[Restore] Kit Yasmin:', e.message); }
      }
      
      const flaviaId = db.prepare("SELECT id FROM resellers WHERE name LIKE '%Flavia%' OR name LIKE '%flavia%' LIMIT 1").get();
      if (flaviaId) {
        try {
          const fItems = [['Gotas Afrodisíacas 20ml',4],['Fofa Toba',1],['Papermint Lâminas',7],['Kuloko Gel',2],['Gel Hot Comestível - Tutti',1],['Gel Hot Comestível - Morango Champagne',1],['Six Ball Black Ice',1],['Power Kiss Jatos - Cereja',2],['Pop Lub Gel',2],['Prótese Realista',1],['Egg Sensual Love',4],['Pop Ball Beijável - Morango',2],['Pop Ball Beijável - Frutas',2],['Plug Anal Coração',4],['Lubrificante Fresh 30ml - Morango',2],['Lubrificante Fresh 30ml - Menta',2],['Slim Pingente',1],['Bolinha Mágica',2],['Sexy Ball',1],['Prótese Rosa Vibratória',1],['Mini Bailarina',1],['Bombeira',1],['Vibrador Golfinho',5],['Anel Vibrador',3],['Calcinha Tailandesa',5],['Gel Massageador',1],['Kiss Me Hot - Uva',2],['Kiss Me Hot - Morango',2],['Triple Shock',1]].map(([n,q]) => ({product_id: findProd(n), quantity: q})).filter(i => i.product_id);
          const kit = kitService.suggestKit({resellerId: flaviaId.id, items: fItems, userId: CEO_ID});
          kitService.approveKit(kit.id, {id: CEO_ID});
          kitService.confirmDelivery(kit.id, {id: CEO_ID});
          console.log('[Restore] Kit Flavia criado: ' + fItems.length + ' itens');
        } catch(e) { console.error('[Restore] Kit Flavia:', e.message); }
      }
      
      console.log('[Restore] Estado completo restaurado!');
    }
  } catch (e) {
    console.error('[AutoSeed/Restore] Erro:', e.message);
  }

  const aiGateway = require('./src/aiGateway');
  const provider = aiGateway.detectProvider();
  const PAID_PROVIDERS = new Set(['anthropic', 'openai', 'gemini']);
  if (!provider) {
    console.log('IA: desligada. Sistema 100% gratuito, rodando só no mecanismo offline.');
  } else if (PAID_PROVIDERS.has(provider)) {
    console.log(`IA: ATIVA via "${provider}" — este provedor cobra por uso da API.`);
  } else {
    console.log(`IA: ativa via "${provider}" (local/Ollama — sem custo de API).`);
  }
});

module.exports = server;

// ADMIN: Criar usuário de análise com acesso somente leitura.
router.post('/api/admin/create-readonly-user', requireAuth(async (req,res) => { try { const b=await readJsonBody(req), name=String(b.name||'').trim(), username=String(b.username||'').trim().toLowerCase(), password=String(b.password||''); if(!name||!username||!password) return sendJson(res,400,{error:'name, username e password são obrigatórios'}); if(db.prepare('SELECT id FROM users WHERE username=?').get(username)) return sendJson(res,409,{error:'Usuário já existe'}); const h=auth.hashPassword(password); const x=db.prepare("INSERT INTO users (name,username,role,director_key,password_hash,password_salt) VALUES (?,?,'diretor','mentor_analise',?,?)").run(name,username,h.hash,h.salt); sendJson(res,200,{ok:true,user:{id:x.lastInsertRowid,name,username,role:'leitura_apenas'}}); } catch(e){sendJson(res,400,{error:e.message});} }, {roles:['ceo']}));

// ADMIN: Redefinir senha de uma revendedora.
router.post('/api/admin/reset-reseller-password', requireAuth(async (req,res) => {
  try { const b=await readJsonBody(req), username=String(b.username||'').trim().toLowerCase(), password=String(b.password||''); if(!username||!password) return sendJson(res,400,{error:'username e password são obrigatórios'}); const user=db.prepare("SELECT id,name FROM users WHERE username=? AND role='revendedora'").get(username); if(!user) return sendJson(res,404,{error:'Revendedora não encontrada'}); const h=auth.hashPassword(password); db.prepare('UPDATE users SET password_hash=?,password_salt=? WHERE id=?').run(h.hash,h.salt,user.id); sendJson(res,200,{ok:true,username,name:user.name}); } catch(e){sendJson(res,400,{error:e.message});}
},{roles:['ceo']}));

// ADMIN: Ajustar setor/categoria de produto.
router.post('/api/admin/update-product-category', requireAuth(async (req,res) => {
  try { const b=await readJsonBody(req); const id=Number(b.product_id); const category=String(b.category||'').trim(); if(!id||!category) return sendJson(res,400,{error:'product_id e category são obrigatórios'}); const p=db.prepare('SELECT id,name FROM products WHERE id=?').get(id); if(!p) return sendJson(res,404,{error:'Produto não encontrado'}); db.prepare('UPDATE products SET category=? WHERE id=?').run(category,id); sendJson(res,200,{ok:true,product:{id,name:p.name,category}}); } catch(e){sendJson(res,400,{error:e.message});}
}));

// ADMIN: Update product images
router.post('/api/admin/update-product-images', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const { updates } = body; // Array de {product_id, photo_url}
    
    if (!updates || !Array.isArray(updates)) {
      return sendJson(res, 400, { error: 'updates deve ser um array' });
    }
    
    let updatedCount = 0;
    for (const update of updates) {
      const result = db.prepare(
        "UPDATE products SET photo_url = ? WHERE id = ?"
      ).run(update.photo_url, update.product_id);
      updatedCount += result.changes;
    }
    
    sendJson(res, 200, { ok: true, updated_count: updatedCount });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: Ajustar a descrição de produtos. É o texto que a vitrine pública mostra no card,
// então a CEO precisa poder preencher em lote sem editar um a um na tela de estoque.
// Só mexe em products.description: preço, custo, estoque e os demais campos ficam intactos.
router.post('/api/admin/update-product-descriptions', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const { updates } = body; // Array de {product_id, description}
    if (!updates || !Array.isArray(updates)) {
      return sendJson(res, 400, { error: 'updates deve ser um array' });
    }
    let updatedCount = 0;
    const skipped = [];
    for (const update of updates) {
      const id = Number(update.product_id);
      if (!Number.isFinite(id) || id <= 0) { skipped.push({ product_id: update.product_id, motivo: 'product_id inválido' }); continue; }
      const found = db.prepare('SELECT id, name FROM products WHERE id = ?').get(id);
      if (!found) { skipped.push({ product_id: id, motivo: 'produto não encontrado' }); continue; }
      if (update.description === undefined || update.description === null) {
        skipped.push({ product_id: id, motivo: 'sem description no item' }); continue;
      }
      // O card mostra o texto dentro de um <p>, então ele entra numa linha só, com teto de
      // 600 caracteres. String vazia apaga a descrição (útil quando sobra texto velho).
      const text = String(update.description).replace(/\s+/g, ' ').trim().slice(0, 600);
      db.prepare('UPDATE products SET description = ? WHERE id = ?').run(text || null, id);
      updatedCount += 1;
      logAudit({
        actorUserId: req.user.id, actorLabel: req.user.name, action: 'product.description_updated',
        entityType: 'product', entityId: id, details: { name: found.name, chars: text.length, cleared: !text },
      });
    }
    sendJson(res, 200, { ok: true, updated_count: updatedCount, skipped });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: Update product names
router.post('/api/admin/update-product-names', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const { updates } = body; // Array de {product_id, name}
    
    if (!updates || !Array.isArray(updates)) {
      return sendJson(res, 400, { error: 'updates deve ser um array' });
    }
    
    let updatedCount = 0;
    for (const update of updates) {
      const result = db.prepare(
        "UPDATE products SET name = ? WHERE id = ?"
      ).run(update.name, update.product_id);
      updatedCount += result.changes;
    }
    
    sendJson(res, 200, { ok: true, updated_count: updatedCount });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// -----------------------------------------------------------------------------
// ADMIN: vínculo produto ↔ fornecedor (base da aba de Inteligência de Compra)
// Grava de qual fornecedor vem cada produto, com a referência, o link, o preço e o
// estoque que o site do fornecedor mostrava no momento em que foi lido. NÃO toca em
// preço de venda, estoque próprio nem despesa — é cadastro de origem, só isso.
// Quando o fornecedor é o Atacadão e a linha traz mirror_internal_code (padrão: sim),
// a referência também é espelhada em products.internal_code, que é onde a CEO já
// anota esses códigos hoje (58135-TUT, 95171-MOR...).
// -----------------------------------------------------------------------------
const SUPPLIERS_CONHECIDOS = new Set(['atacadao', 'gall', 'outro']);
const limpaTexto = (v, max) => (v === undefined || v === null ? null : String(v).replace(/\s+/g, ' ').trim().slice(0, max) || null);
const inteiro = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};

router.post('/api/admin/supplier-links', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const links = body.links;
    if (!Array.isArray(links)) return sendJson(res, 400, { error: 'links deve ser um array' });

    let saved = 0;
    const skipped = [];
    for (const l of links) {
      const productId = Number(l.product_id);
      const supplier = String(l.supplier || '').trim().toLowerCase();
      if (!Number.isFinite(productId) || productId <= 0) {
        skipped.push({ product_id: l.product_id, motivo: 'product_id inválido' }); continue;
      }
      const produto = db.prepare('SELECT id, name, internal_code FROM products WHERE id = ?').get(productId);
      if (!produto) { skipped.push({ product_id: productId, motivo: 'produto não encontrado' }); continue; }
      if (!SUPPLIERS_CONHECIDOS.has(supplier)) {
        skipped.push({ product_id: productId, supplier: l.supplier, motivo: 'fornecedor deve ser atacadao, gall ou outro' }); continue;
      }
      const ref = limpaTexto(l.supplier_ref, 80);
      const url = limpaTexto(l.supplier_url, 400);
      if (!ref && !url) {
        skipped.push({ product_id: productId, supplier, motivo: 'sem supplier_ref nem supplier_url' }); continue;
      }
      db.prepare(`INSERT INTO product_supplier_links
          (product_id, supplier, supplier_ref, supplier_url, sku_id, observed_cost_cents, supplier_stock, note, linked_by, observed_at)
          VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))
          ON CONFLICT(product_id, supplier) DO UPDATE SET
            supplier_ref = excluded.supplier_ref,
            supplier_url = excluded.supplier_url,
            sku_id = excluded.sku_id,
            observed_cost_cents = excluded.observed_cost_cents,
            supplier_stock = excluded.supplier_stock,
            note = excluded.note,
            linked_by = excluded.linked_by,
            observed_at = datetime('now'),
            updated_at = datetime('now')`)
        .run(productId, supplier, ref, url, limpaTexto(l.sku_id, 40), inteiro(l.observed_cost_cents),
             inteiro(l.supplier_stock), limpaTexto(l.note, 400), req.user.id);

      let espelhado = false;
      if (supplier === 'atacadao' && ref && l.mirror_internal_code !== false && produto.internal_code !== ref) {
        db.prepare('UPDATE products SET internal_code = ? WHERE id = ?').run(ref, productId);
        espelhado = true;
      }
      saved += 1;
      logAudit({
        actorUserId: req.user.id, actorLabel: req.user.name, action: 'product.supplier_link_saved',
        entityType: 'product', entityId: productId,
        details: { supplier, supplier_ref: ref, sku_id: limpaTexto(l.sku_id, 40), preco_lido_cents: inteiro(l.observed_cost_cents),
                   estoque_fornecedor: inteiro(l.supplier_stock), internal_code_anterior: produto.internal_code || null,
                   espelhou_internal_code: espelhado, nome: produto.name },
      });
    }
    sendJson(res, 200, { ok: true, saved, skipped });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: Inteligência de Compra ao fornecedor. A tela lê o plano de compra do simulador
// de kit, cruza com os vínculos gravados (custo do Atacadão e PIX da Gall com hora) e,
// para o produto que ainda não tem vínculo, resolve a quantidade pelo histórico de venda
// confirmada de cada revendedora. Nada aqui mexe em preço de venda, estoque ou despesa.
router.get('/api/admin/purchase-plan', requireAuth((req, res) => {
  try {
    sendJson(res, 200, purchasePlanService.buildPurchasePlan({}));
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: releitura dos preços no site do fornecedor (cache de leitura, com hora).
// Opcional: { product_ids: [...] } para atualizar só o que está sendo montado agora.
router.post('/api/admin/purchase-plan/refresh', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const only = Array.isArray(body.product_ids) && body.product_ids.length
      ? body.product_ids.map(Number) : null;
    const out = await purchasePlanService.atualizarPrecos({ only, limite: Number(body.limite || 60) });
    logAudit({
      actorUserId: req.user.id, actorLabel: req.user.name, action: 'purchase_plan.prices_refreshed',
      entityType: 'purchase_plan', entityId: 0,
      details: { lidos: out.lidos, ok: out.ok, atualizados: out.atualizados, escopo: only ? only.length : 'tudo' },
    });
    sendJson(res, 200, out);
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.get('/api/admin/supplier-links', requireAuth(async (req, res) => {
  try {
    const links = db.prepare(`
      SELECT psl.*, p.name AS product_name, p.internal_code, p.last_purchase_cost_cents
      FROM product_supplier_links psl JOIN products p ON p.id = psl.product_id
      ORDER BY p.name, psl.supplier`).all();
    const semVinculo = db.prepare(`
      SELECT p.id, p.name, p.internal_code, p.active FROM products p
      WHERE p.active = 1 AND p.id NOT IN (SELECT product_id FROM product_supplier_links)
      ORDER BY p.name`).all();
    sendJson(res, 200, {
      suppliers: ['atacadao', 'gall', 'outro'],
      total_produtos: db.prepare('SELECT COUNT(*) AS c FROM products').get().c,
      produtos_com_vinculo: new Set(links.map((l) => l.product_id)).size,
      links, sem_vinculo: semVinculo,
    });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));


// PUBLIC: catálogo da cliente final (sem login). Serve só o que a vitrine precisa:
// nome, categoria, descrição, foto e quem consegue entregar — nada de preço, custo,
// comissão, margem ou quantidade em estoque (o payload é montado sob medida no serviço).
router.get('/api/public/catalog', (req, res) => {
  try {
    // Sempre lido na hora: a vitrine reflete a venda/estoque no instante em que abre.
    res.setHeader('Cache-Control', 'no-store');
    // A assinatura já vem em hex (ASCII) do serviço — cabeçalho HTTP não deve carregar
    // byte fora do ASCII, ou um proxy corrompe e o 304 viraria 200 para sempre.
    const version = catalogService.catalogVersion();
    // Fraco (W/) de propósito: a cada leitura o payload traz um generated_at novo, então os
    // bytes não são idênticos — o que é igual é a informação que a cliente vê.
    const versionTag = version ? 'W/"' + version + '"' : null;
    res.setHeader('ETag', versionTag);
    res.setHeader('X-Catalog-Version', versionTag);
    // A página em segundo plano só pergunta "mudou alguma coisa?"; se o ETag bate, devolve
    // 304 sem corpo e nada é reprocessado.
    if (etagMatches(req.headers['if-none-match'], versionTag)) {
      res.writeHead(304, { ETag: versionTag, 'X-Catalog-Version': versionTag });
      return res.end();
    }
    sendJson(res, 200, catalogService.publicPayload());
  } catch (e) {
    sendJson(res, 500, { error: `Catálogo indisponível: ${e.message}` });
  }
});

// ADMIN: configuração da vitrine pública (ligar/desligar, nome e WhatsApp de contato).
router.get('/api/admin/catalog-settings', requireAuth((req, res) => {
  try {
    const settings = catalogService.getSettings();
    sendJson(res, 200, {
      settings: {
        enabled: settings.enabled === 1,
        contact_label: settings.contact_label,
        contact_whatsapp: settings.contact_whatsapp,
        work_with_us_message: settings.work_with_us_message,
        censored_categories: settings.censored_categories,
        updated_at: settings.updated_at,
      },
      preview: catalogService.publicPayload({ ignoreDisabled: true }),
    });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/admin/catalog-settings', requireAuth(async (req, res) => {
  const body = await readJsonBody(req);
  try {
    sendJson(res, 200, { ok: true, settings: catalogService.saveSettings(body, req.user), message: 'Configurações do catálogo salvas.' });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: Get kit closure details
router.get('/api/admin/kit-closure/:kitId', requireAuth((req, res, params) => {
  try {
    const kitId = Number(params.kitId);
    const closure = db.prepare('SELECT * FROM kit_closures WHERE kit_id = ?').get(kitId);
    if (!closure) {
      return sendJson(res, 404, { error: 'Fechamento não encontrado' });
    }
    
    // Buscar itens do kit com custos
    const items = db.prepare(`
      SELECT 
        ki.id,
        ki.product_id,
        p.name as product_name,
        ki.quantity_delivered,
        ki.quantity_confirmed_sold,
        ki.quantity_returned,
        ki.unit_sale_price_cents,
        COALESCE((
          SELECT SUM(quantity_purchased * unit_cost_cents) / NULLIF(SUM(quantity_purchased), 0)
          FROM stock_lots
          WHERE product_id = ki.product_id
        ), 0) as avg_cost_cents
      FROM kit_items ki
      JOIN products p ON p.id = ki.product_id
      WHERE ki.kit_id = ?
    `).all(kitId);
    
    sendJson(res, 200, { closure, items });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ADMIN: acerto retroativo — realoca unidade de um kit aberto para o kit JÁ ENCERRADO de
// outra revendedora (o item foi entregue no kit errado e o acerto com a dona da peça já
// aconteceu). Lança como venda confirmada, soma o valor ao fechamento existente e não
// mexe no estoque físico, porque a peça não voltou para o depósito.
router.post('/api/admin/kits/:id/reattribute-item', requireAuth(async (req, res, params) => {
  try {
    const body = await readJsonBody(req);
    if (!body.from_kit_id || !body.product_id || !body.quantity) {
      return sendJson(res, 400, { error: 'from_kit_id, product_id e quantity são obrigatórios' });
    }
    const out = kitService.reattributeItemToClosedKit({
      fromKitId: body.from_kit_id,
      toKitId: Number(params.id),
      productId: body.product_id,
      quantity: body.quantity,
      unitPriceCents: body.unit_price_cents,
      note: body.note,
      actorUser: req.user,
    });
    return sendJson(res, 200, { ok: true, ...out });
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ===== PAGAMENTOS E COMISSÕES =====

// ADMIN: Confirmar pagamento de kit e registrar comissão paga
router.post('/api/admin/kits/:id/confirm-payment', requireAuth(async (req, res, params) => {
  try {
    const kitId = Number(params.id);
    const body = await readJsonBody(req);
    const commissionAmount = body.commission_amount; // em cents
    
    // Buscar kit
    const kit = db.prepare('SELECT * FROM kits WHERE id = ?').get(kitId);
    if (!kit) {
      return sendJson(res, 404, { error: 'Kit não encontrado' });
    }
    
    if (kit.status !== 'encerrado') {
      return sendJson(res, 400, { error: 'Só é possível confirmar pagamento de kits encerrados' });
    }
    
    // Buscar closure do kit
    const closure = db.prepare('SELECT * FROM kit_closures WHERE kit_id = ?').get(kitId);
    if (!closure) {
      return sendJson(res, 404, { error: 'Fechamento do kit não encontrado' });
    }
    
    // Verificar se já foi pago
    const existingPayment = db.prepare('SELECT * FROM commission_payments WHERE kit_id = ?').get(kitId);
    if (existingPayment) {
      return sendJson(res, 400, { error: 'Pagamento já foi confirmado para este kit' });
    }
    
    // Criar tabela commission_payments se não existir
    db.exec(`
      CREATE TABLE IF NOT EXISTS commission_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kit_id INTEGER NOT NULL,
        reseller_id INTEGER NOT NULL,
        amount_cents INTEGER NOT NULL,
        paid_at TEXT NOT NULL DEFAULT (datetime('now')),
        paid_by INTEGER NOT NULL,
        notes TEXT,
        FOREIGN KEY (kit_id) REFERENCES kits(id),
        FOREIGN KEY (reseller_id) REFERENCES resellers(id),
        FOREIGN KEY (paid_by) REFERENCES users(id)
      )
    `);
    
    // Registrar pagamento
    const commissionCents = commissionAmount || closure.total_commission_cents;
    const result = db.prepare(`
      INSERT INTO commission_payments (kit_id, reseller_id, amount_cents, paid_by, notes)
      VALUES (?, ?, ?, ?, ?)
    `).run(kitId, kit.reseller_id, commissionCents, req.user.id, 'Pagamento confirmado via painel');
    
    sendJson(res, 200, {
      ok: true,
      payment_id: result.lastInsertRowid,
      kit_id: kitId,
      reseller_id: kit.reseller_id,
      amount_cents: commissionCents,
      message: 'Pagamento confirmado com sucesso'
    });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

// RESELLER: Buscar histórico de comissões recebidas
router.get('/api/portal/commission-history', requireReseller((req, res) => {
  try {
    // Criar tabela se não existir
    db.exec(`
      CREATE TABLE IF NOT EXISTS commission_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kit_id INTEGER NOT NULL,
        reseller_id INTEGER NOT NULL,
        amount_cents INTEGER NOT NULL,
        paid_at TEXT NOT NULL DEFAULT (datetime('now')),
        paid_by INTEGER NOT NULL,
        notes TEXT,
        FOREIGN KEY (kit_id) REFERENCES kits(id),
        FOREIGN KEY (reseller_id) REFERENCES resellers(id),
        FOREIGN KEY (paid_by) REFERENCES users(id)
      )
    `);
    
    // Buscar pagamentos da revendedora
    const payments = db.prepare(`
      SELECT cp.*, k.cycle_number, k.closed_at
      FROM commission_payments cp
      JOIN kits k ON k.id = cp.kit_id
      WHERE cp.reseller_id = ?
      ORDER BY cp.paid_at DESC
    `).all(req.user.reseller_id);
    
    // Calcular total
    const totalReceived = payments.reduce((sum, p) => sum + p.amount_cents, 0);
    
    sendJson(res, 200, {
      payments: payments,
      total_received_cents: totalReceived,
      total_payments: payments.length
    });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}));

// 🖼️ CEO: grava (ou limpa) a imagem própria de um produto. O base64 pode vir puro ou
// como data URI; o GET correspondente é PÚBLICO porque o catálogo (catalogo.html) é uma
// página aberta e <img> não envia Authorization.
router.post('/api/admin/product-image', requireAuth(async (req, res) => {
  try {
    const b = await readJsonBody(req, 4e6);
    const pid = Number(b.product_id);
    if (!pid) return sendJson(res, 400, { error: 'product_id é obrigatório' });
    const prod = db.prepare('SELECT id, name FROM products WHERE id = ?').get(pid);
    if (!prod) return sendJson(res, 404, { error: 'Produto não encontrado' });
    const rawIn = String(b.image_base64 == null ? '' : b.image_base64).trim();
    if (!rawIn) {
      db.prepare('DELETE FROM product_images WHERE product_id = ?').run(pid);
      db.prepare('UPDATE products SET photo_url = NULL WHERE id = ?').run(pid);
      logAudit({ actorUserId: req.user.id, actorLabel: 'CEO', action: 'product.image_cleared', entityType: 'product', entityId: pid,
                 details: { name: prod.name } });
      return sendJson(res, 200, { ok: true, cleared: true, product_id: pid });
    }
    let data = rawIn;
    let mime = 'image/jpeg';
    const m = data.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,/i);
    if (m) { mime = m[1].toLowerCase(); data = data.slice(m[0].length); }
    data = data.replace(/\s+/g, '');
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) return sendJson(res, 400, { error: 'base64 inválido' });
    if (buf.length > 1500000) return sendJson(res, 400, { error: 'imagem acima de 1,5MB — redimensione antes (o limite protege o payload do catálogo)' });
    const hex = buf.subarray(0, 12).toString('hex');
    const isJpg = hex.startsWith('ffd8ff'), isPng = hex.startsWith('89504e47');
    const isWebp = buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
    if (!isJpg && !isPng && !isWebp) return sendJson(res, 400, { error: 'formato não suportado — use JPEG, PNG ou WebP' });
    mime = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
    db.prepare(`INSERT INTO product_images (product_id, mime, data_base64, bytes, updated_at)
                VALUES (?, ?, ?, ?, datetime('now'))
                ON CONFLICT(product_id) DO UPDATE SET mime = excluded.mime, data_base64 = excluded.data_base64,
                  bytes = excluded.bytes, updated_at = excluded.updated_at`)
      .run(pid, mime, data, buf.length);
    const photoUrl = '/api/product-image/' + pid;
    if (b.set_photo !== false) db.prepare('UPDATE products SET photo_url = ? WHERE id = ?').run(photoUrl, pid);
    logAudit({ actorUserId: req.user.id, actorLabel: 'CEO', action: 'product.image_updated', entityType: 'product', entityId: pid,
               details: { name: prod.name, bytes: buf.length, mime, photo_url: b.set_photo === false ? null : photoUrl } });
    sendJson(res, 200, { ok: true, product_id: pid, bytes: buf.length, mime, photo_url: b.set_photo === false ? null : photoUrl });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/api/product-image/:id', (req, res, params) => {
  try {
    const r = db.prepare('SELECT mime, data_base64 FROM product_images WHERE product_id = ?').get(Number((params || req.params || {}).id));
    if (!r) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{\"error\":\"sem imagem para este produto\"}'); }
    const buf = Buffer.from(r.data_base64, 'base64');
    res.writeHead(200, { 'Content-Type': r.mime, 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400, immutable' });
    res.end(buf);
  } catch (e) { try { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{\"error\":\"falha ao servir imagem\"}'); } catch (_) {} }
});

// TEMP: Corrigir estrutura da tabela commission_payments

// Restaurar pedidos para pendente (usado para limpar dados de teste)
router.post('/api/admin/restore-orders', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const resellerId = body.reseller_id;
    
    const result = db.prepare(`
      UPDATE reseller_orders 
      SET status = 'pendente', updated_at = datetime('now')
      WHERE reseller_id = ? AND status = 'atendido'
    `).run(resellerId);
    
    sendJson(res, 200, { 
      message: `${result.changes} pedidos restaurados para pendente`,
      restored_count: result.changes
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));


// Separar itens de um pedido para kit em aberto
router.post('/api/admin/separate-order', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const orderId = body.order_id;
    const quantityToSeparate = body.quantity_to_separate;
    
    const order = db.prepare(`
      SELECT ro.*, p.name as product_name, p.id as product_id
      FROM reseller_orders ro
      JOIN products p ON p.id = ro.product_id
      WHERE ro.id = ?
    `).get(orderId);
    
    if (!order) {
      return sendJson(res, 404, { error: 'Pedido não encontrado' });
    }
    
    if (order.status !== 'pendente') {
      return sendJson(res, 400, { error: 'Só é possível separar pedidos pendentes' });
    }
    
    if (quantityToSeparate > order.quantity_requested) {
      return sendJson(res, 400, { error: 'Quantidade a separar maior que quantidade do pedido' });
    }
    
    // Buscar kit em aberto (status 'sugerido' sem itens ainda ou com flag de aberto)
    let kit = db.prepare(`
      SELECT id FROM kits 
      WHERE reseller_id = ? AND status = 'sugerido' AND created_at > datetime('now', '-1 hour')
      ORDER BY created_at DESC
      LIMIT 1
    `).get(order.reseller_id);
    
    if (!kit) {
      // Buscar próximo cycle_number para esta revendedora
      const lastKit = db.prepare(`
        SELECT cycle_number FROM kits 
        WHERE reseller_id = ? 
        ORDER BY cycle_number DESC 
        LIMIT 1
      `).get(order.reseller_id);
      
      const nextCycle = lastKit ? lastKit.cycle_number + 1 : 1;
      
      const result = db.prepare(`
        INSERT INTO kits (reseller_id, status, cycle_number, created_by, created_at)
        VALUES (?, 'sugerido', ?, ?, datetime('now'))
      `).run(order.reseller_id, nextCycle, req.user.id);
      
      kit = { id: result.lastInsertRowid };
    }
    
    db.prepare(`
      INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents)
      VALUES (?, ?, ?, ?)
    `).run(kit.id, order.product_id, quantityToSeparate, order.unit_price_cents || 0);
    
    const remainingQuantity = order.quantity_requested - quantityToSeparate;
    
    if (remainingQuantity === 0) {
      db.prepare(`
        UPDATE reseller_orders 
        SET status = 'separado', 
            quantity_separated = ?,
            kit_id = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `).run(quantityToSeparate, kit.id, orderId);
    } else {
      db.prepare(`
        INSERT INTO reseller_orders (reseller_id, product_id, quantity_requested, status, note, created_at)
        VALUES (?, ?, ?, 'pendente', ?, datetime('now'))
      `).run(order.reseller_id, order.product_id, remainingQuantity, order.note);
      
      db.prepare(`
        UPDATE reseller_orders 
        SET status = 'separado', 
            quantity_separated = ?,
            kit_id = ?,
            updated_at = datetime('now')
        WHERE id = ?
      `).run(quantityToSeparate, kit.id, orderId);
    }
    
    sendJson(res, 200, { 
      message: `${quantityToSeparate} itens separados para kit #${kit.id}`,
      kit_id: kit.id,
      remaining_quantity: remainingQuantity
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// Finalizar kit em aberto
router.post('/api/kits/:id/finalize', requireAuth(async (req, res, params) => {
  try {
    const kitId = Number(params.id);
    
    const kit = db.prepare('SELECT * FROM kits WHERE id = ?').get(kitId);
    if (!kit) {
      return sendJson(res, 404, { error: 'Kit não encontrado' });
    }
    
    if (kit.status !== 'sugerido') {
      return sendJson(res, 400, { error: 'Só é possível finalizar kits sugeridos' });
    }
    
    db.prepare(`
      UPDATE kits 
      SET status = 'sugerido', updated_at = datetime('now')
      WHERE id = ?
    `).run(kitId);
    
    sendJson(res, 200, { 
      message: `Kit #${kitId} finalizado e pronto para aprovação`,
      kit_id: kitId
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// Adicionar item ao kit em aberto
router.post('/api/kits/:id/add-item', requireAuth(async (req, res, params) => {
  try {
    const kitId = Number(params.id);
    const body = await readJsonBody(req);
    const productId = body.product_id;
    const quantity = body.quantity;
    
    const kit = db.prepare('SELECT * FROM kits WHERE id = ?').get(kitId);
    if (!kit) {
      return sendJson(res, 404, { error: 'Kit não encontrado' });
    }
    
    if (kit.status !== 'sugerido') {
      // Kit já entregue: o acréscimo baixa o estoque físico da empresa e credita o saldo
      // consignado do kit (com termo de entrega reemitido), em vez de só somar na lista.
      if (['entregue', 'aguardando_fechamento'].includes(kit.status)) {
        try {
          const out = kitService.addDeliveredItem({ kitId, productId, quantity, actorUser: req.user, note: body.note });
          return sendJson(res, 200, { ok: true, message: `${out.added}x ${out.product_name} acrescentados ao kit #${kitId}`, kit_item_id: out.item.id, item: out.item, stock_balance_after: out.stock_balance_after });
        } catch (e) { return sendJson(res, 400, { error: e.message }); }
      }
      return sendJson(res, 400, { error: 'Só é possível adicionar itens em kits sugeridos' });
    }
    
    const product = db.prepare('SELECT ideal_price_cents FROM products WHERE id = ?').get(productId);
    const price = product ? product.ideal_price_cents : 0;
    
    db.prepare(`
      INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents)
      VALUES (?, ?, ?, ?)
    `).run(kitId, productId, quantity, price);
    
    sendJson(res, 200, { 
      message: `Item adicionado ao kit #${kitId}`,
      kit_id: kitId
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));

// ─────────────────────────────────────────────────────────────────────────────────────
// 👥 PERFIL DAS MENINAS (aba nova da CEO — pedido de 23/12): "preciso entrar no perfil delas
// como administradora e transferir o produto de uma pra outra, porque elas trocam produto
// entre si". Mostra o que cada uma tem na mão (kit aberto, produto a produto), o que já
// vendeu, o que ainda deve de acerto, e faz a troca de unidade entre duas meninas.
// ─────────────────────────────────────────────────────────────────────────────────────
const OPEN_KIT = ['entregue', 'aguardando_fechamento'];

function resellerOpenKit(resellerId) {
  return db.prepare(`SELECT * FROM kits WHERE reseller_id = ? AND status IN ('entregue','aguardando_fechamento') ORDER BY id DESC`).get(resellerId) || null;
}
function kitStockSummary(kitId) {
  const r = db.prepare(`SELECT COALESCE(SUM(quantity_available),0) un,
      COALESCE(SUM(quantity_available * unit_sale_price_cents),0) value_cents,
      COALESCE(SUM(quantity_confirmed_sold * unit_sale_price_cents),0) sold_cents,
      COALESCE(SUM(quantity_confirmed_sold),0) sold_un,
      COALESCE(SUM(quantity_pending_closure),0) pending_un,
      COALESCE(SUM(quantity_pending_closure * unit_sale_price_cents),0) informed_cents,
      COALESCE(SUM(quantity_returned),0) returned_un,
      COALESCE(SUM(quantity_kept_by_reseller),0) kept_un,
      COALESCE(SUM(quantity_delivered),0) delivered_un
    FROM kit_items WHERE kit_id = ?`).get(kitId);
  return r || { un: 0, value_cents: 0, sold_cents: 0, sold_un: 0, pending_un: 0, informed_cents: 0, returned_un: 0, kept_un: 0, delivered_un: 0 };
}
function kitSettlement(kitId) {
  const c = db.prepare('SELECT * FROM kit_closures WHERE kit_id = ?').get(kitId);
  if (!c) return null;
  const paid = db.prepare('SELECT COALESCE(SUM(amount_cents),0) t FROM receivable_payments WHERE kit_id = ?').get(kitId).t;
  return { closure_id: c.id, closed_at: c.created_at, revenue_cents: c.total_sold_confirmed_cents, commission_cents: c.total_commission_cents,
    due_cents: c.total_due_to_sexs_cents, cogs_cents: c.cost_of_goods_sold_cents, gross_profit_cents: c.gross_profit_cents,
    paid_cents: paid, open_cents: Math.max(0, c.total_due_to_sexs_cents - paid) };
}

router.get('/api/admin/reseller-profiles', requireAuth((req, res) => {
  try {
    const girls = db.prepare('SELECT id, name, status, phone, commission_pct, bairro, created_at FROM resellers ORDER BY (status <> \'ativa\'), name').all();
    const lastSale = db.prepare(`SELECT k.reseller_id rid, MAX(ks.created_at) at FROM kit_sales ks JOIN kit_items ki ON ki.id = ks.kit_item_id JOIN kits k ON k.id = ki.kit_id GROUP BY k.reseller_id`).all();
    const when = {}; lastSale.forEach((r) => { when[r.rid] = r.at; });
    const profiles = girls.map((g) => {
      const kit = resellerOpenKit(g.id);
      const st = kit ? kitStockSummary(kit.id) : null;
      const nClosed = db.prepare('SELECT COUNT(*) n FROM kit_closures kc JOIN kits k ON k.id = kc.kit_id WHERE k.reseller_id = ?').get(g.id).n;
      // ⚠️ "em aberto" tem que ser o MESMO número que o 📒 caderno mostra: cobrança que a CEO
      // dispensou (settlement_dismissals) não volta a aparecer aqui — foi o erro que a CEO pegou
      // em 23/12: os R$116,03 do kit #32 da Maira estavam dispensados desde 03/12.
      const openDue = db.prepare(`SELECT COALESCE(SUM(kc.total_due_to_sexs_cents),0) d,
            COALESCE(SUM((SELECT COALESCE(SUM(rp.amount_cents),0) FROM receivable_payments rp WHERE rp.kit_id = kc.kit_id)),0) p
          FROM kit_closures kc JOIN kits k ON k.id = kc.kit_id
          WHERE k.reseller_id = ? AND kc.kit_id NOT IN (SELECT kit_id FROM settlement_dismissals)`).get(g.id);
      const dispensado = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(kc.total_due_to_sexs_cents -
            (SELECT COALESCE(SUM(rp3.amount_cents),0) FROM receivable_payments rp3 WHERE rp3.kit_id = kc.kit_id)),0) d
          FROM settlement_dismissals ds JOIN kit_closures kc ON kc.kit_id = ds.kit_id JOIN kits k2 ON k2.id = kc.kit_id
          WHERE k2.reseller_id = ?`).get(g.id);
      return { reseller_id: g.id, name: g.name, status: g.status, phone: g.phone, commission_pct: g.commission_pct,
        bairro: g.bairro, since: g.created_at, last_sale_at: when[g.id] || null, closures: nClosed,
        due_total_cents: openDue.d, paid_total_cents: openDue.p, due_open_cents: Math.max(0, openDue.d - openDue.p),
        dismissed_cents: Math.max(0, dispensado.d), dismissed_n: dispensado.n,
        kit_id: kit ? kit.id : null, kit_status: kit ? kit.status : null, kit_delivered_at: kit ? kit.delivered_at : null,
        kit_fecha_em: kit ? fecharEmMes(kit.delivered_at || kit.created_at) : null,
        units_in_hand: st ? st.un : 0, value_in_hand_cents: st ? st.value_cents : 0, sold_in_kit_cents: st ? st.sold_cents : 0,
        informed_in_kit_cents: st ? st.informed_cents : 0 };
    });
    sendJson(res, 200, { profiles, today: new Date().toISOString().slice(0, 10) });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.get('/api/admin/reseller-profile/:id', requireAuth((req, res, params) => {
  try {
    const g = db.prepare('SELECT * FROM resellers WHERE id = ?').get(Number(params.id));
    if (!g) return sendJson(res, 404, { error: 'Menina não encontrada.' });
    const portal = db.prepare("SELECT username FROM users WHERE reseller_id = ? AND role = 'revendedora' ORDER BY id DESC").get(g.id) || null;
    const kits = db.prepare('SELECT id, cycle_number, status, created_at, delivered_at, closed_at FROM kits WHERE reseller_id = ? ORDER BY id DESC').all(g.id);
    const open = resellerOpenKit(g.id);
    const items = open ? db.prepare(`SELECT ki.id, ki.product_id, p.name product_name, ki.unit_sale_price_cents,
          ki.quantity_delivered, ki.quantity_available, ki.quantity_confirmed_sold, ki.quantity_pending_closure,
          ki.quantity_returned, ki.quantity_kept_by_reseller, ki.quantity_damaged, ki.quantity_lost
        FROM kit_items ki JOIN products p ON p.id = ki.product_id WHERE ki.kit_id = ? ORDER BY p.name`).all(open.id) : [];
    const history = db.prepare(`SELECT k.id kit_id, k.cycle_number, kc.created_at closed_at, kc.total_sold_confirmed_cents,
        kc.total_commission_cents, kc.total_due_to_sexs_cents, kc.cost_of_goods_sold_cents, kc.gross_profit_cents,
        (SELECT COALESCE(SUM(amount_cents),0) FROM receivable_payments rp WHERE rp.kit_id = k.id) paid_cents,
        (SELECT d.reason FROM settlement_dismissals d WHERE d.kit_id = k.id) dismissed_reason,
        (SELECT d.created_at FROM settlement_dismissals d WHERE d.kit_id = k.id) dismissed_at
      FROM kit_closures kc JOIN kits k ON k.id = kc.kit_id WHERE k.reseller_id = ? ORDER BY kc.id DESC`).all(g.id)
      .map((h) => ({ ...h, open_cents: h.dismissed_reason ? 0 : Math.max(0, h.total_due_to_sexs_cents - h.paid_cents) }));
    sendJson(res, 200, {
      reseller: g, portal_username: portal ? portal.username : null,
      kits: kits.map((k) => ({ ...k, fecha_em: fecharEmMes(k.delivered_at || k.created_at), stock: kitStockSummary(k.id) })),
      open_kit: open ? { id: open.id, cycle_number: open.cycle_number, status: open.status, delivered_at: open.delivered_at, fecha_em: fecharEmMes(open.delivered_at || open.created_at), summary: kitStockSummary(open.id) } : null,
      items, history, settlement: open ? kitSettlement(open.id) : null,
      // as outras meninas que PODEM receber produto (kit aberto, sem fechamento)
      candidates: db.prepare(`SELECT k.id kit_id, k.reseller_id, r.name, k.status FROM kits k JOIN resellers r ON r.id = k.reseller_id
        WHERE k.status IN ('entregue','aguardando_fechamento') AND NOT EXISTS (SELECT 1 FROM kit_closures kc WHERE kc.kit_id = k.id) ORDER BY r.name`).all(),
    });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

router.post('/api/admin/transfer-item', requireAuth(async (req, res) => {
  try {
    const b = await readJsonBody(req);
    const out = kitService.transferItemBetweenKits({ fromKitId: b.from_kit_id, toKitId: b.to_kit_id, productId: b.product_id,
      quantity: b.quantity, note: b.note, actorUser: req.user });
    sendJson(res, 200, { ok: true, message: `${out.moved}x ${out.product_name}: ${out.from_reseller} → ${out.to_reseller}`, transfer: out });
  } catch (e) { sendJson(res, 400, { error: e.message }); }
}, { roles: ['ceo'] }));

// Buscar pedidos de uma revendedora específica
router.get('/api/admin/reseller-orders/:resellerId', requireAuth((req, res, params) => {
  try {
    const resellerId = Number(params.resellerId);
    
    const orders = db.prepare(`
      SELECT ro.*, p.name as product_name
      FROM reseller_orders ro
      JOIN products p ON p.id = ro.product_id
      WHERE ro.reseller_id = ?
      ORDER BY ro.created_at DESC
    `).all(resellerId);
    
    sendJson(res, 200, { orders });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));


// Restaurar pedidos separados para pendente
router.post('/api/admin/restore-separated-orders', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const resellerId = body.reseller_id;
    
    const result = db.prepare(`
      UPDATE reseller_orders 
      SET status = 'pendente', 
          quantity_separated = 0,
          kit_id = NULL,
          updated_at = datetime('now')
      WHERE reseller_id = ? AND status = 'separado'
    `).run(resellerId);
    
    sendJson(res, 200, { 
      message: `${result.changes} pedidos separados restaurados para pendente`,
      restored_count: result.changes
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
}, { roles: ['ceo'] }));


// Atualizar quantidades em estoque (em lote)
router.post('/api/admin/update-stock-quantities', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const updates = body.updates || [];
    
    if (!Array.isArray(updates) || updates.length === 0) {
      return sendJson(res, 400, { error: 'Nenhuma atualização fornecida' });
    }
    
    const results = [];
    
    for (const update of updates) {
      const productId = update.product_id;
      const newQuantity = parseInt(update.new_quantity);
      const reason = update.reason || 'Ajuste de estoque';
      
      if (!productId || isNaN(newQuantity) || newQuantity < 0) {
        results.push({ product_id: productId, success: false, error: 'Dados inválidos' });
        continue;
      }
      
      const currentBal = db.prepare('SELECT COALESCE(SUM(quantity),0) as bal FROM stock_movements WHERE product_id = ?').get(productId).bal;
      const diff = newQuantity - currentBal;
      
      if (diff === 0) {
        results.push({ product_id: productId, success: true, message: 'Quantidade já está correta' });
        continue;
      }
      
      const type = diff > 0 ? 'entrada_ajuste' : 'saida_ajuste';
      const newBalance = currentBal + diff;
      
      db.prepare('INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by) VALUES (?,?,?,?,?,?)')
        .run(productId, type, diff, newBalance, reason, req.user.id);
      
      results.push({ 
        product_id: productId, 
        success: true, 
        old_quantity: currentBal,
        new_quantity: newQuantity,
        difference: diff
      });
    }
    
    sendJson(res, 200, { 
      message: `${results.filter(r => r.success).length} produtos atualizados`,
      results: results
    });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));


// Atualizar preços de venda de produtos (em lote)
router.post('/api/admin/update-product-prices', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const updates = body.updates || [];
    
    if (!Array.isArray(updates) || updates.length === 0) {
      return sendJson(res, 400, { error: 'Nenhuma atualização fornecida' });
    }
    
    const results = [];
    
    for (const update of updates) {
      const productId = update.product_id;
      const idealPriceCents = parseInt(update.ideal_price_cents);
      
      if (!productId || isNaN(idealPriceCents) || idealPriceCents < 0) {
        results.push({ product_id: productId, success: false, error: 'Dados inválidos' });
        continue;
      }
      
      const result = db.prepare('UPDATE products SET ideal_price_cents = ? WHERE id = ?')
        .run(idealPriceCents, productId);
      
      if (result.changes > 0) {
        results.push({ product_id: productId, success: true, new_price_cents: idealPriceCents });
      } else {
        results.push({ product_id: productId, success: false, error: 'Produto não encontrado' });
      }
    }
    
    sendJson(res, 200, { 
      message: `${results.filter(r => r.success).length} produtos atualizados`,
      results: results
    });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));


// Buscar todos os fechamentos de kits
router.get('/api/kit-closures', requireAuth(async (req, res) => {
  try {
    const closures = db.prepare(`
      SELECT kc.*, k.reseller_id, r.name as reseller_name
      FROM kit_closures kc
      JOIN kits k ON k.id = kc.kit_id
      JOIN resellers r ON r.id = k.reseller_id
      ORDER BY kc.created_at DESC
    `).all();
    
    sendJson(res, 200, { closures });
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/admin/fix-commission-table', requireAuth(async (req, res) => {
  try {
    // Dropar tabela se existir
    db.exec('DROP TABLE IF EXISTS commission_payments');
    
    // Criar tabela com estrutura correta
    db.exec(`
      CREATE TABLE commission_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kit_id INTEGER NOT NULL,
        reseller_id INTEGER NOT NULL,
        amount_cents INTEGER NOT NULL,
        paid_at TEXT NOT NULL DEFAULT (datetime('now')),
        paid_by INTEGER NOT NULL,
        notes TEXT,
        FOREIGN KEY (kit_id) REFERENCES kits(id),
        FOREIGN KEY (reseller_id) REFERENCES resellers(id),
        FOREIGN KEY (paid_by) REFERENCES users(id)
      )
    `);
    
    sendJson(res, 200, { ok: true, message: 'Tabela commission_payments recriada com sucesso' });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/admin/deactivate-product', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const { product_id } = body;
    
    if (!product_id) {
      return sendJson(res, 400, { error: 'product_id é obrigatório' });
    }
    
    db.prepare("UPDATE products SET active = 0 WHERE id = ?").run(product_id);
    sendJson(res, 200, { ok: true });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/kits/:id/remove-item', requireAuth(async (req, res, params) => {
  try {
    const body = await readJsonBody(req);
    const { product_id } = body;
    const kitId = params.id;
    
    if (!product_id) {
      return sendJson(res, 400, { error: 'product_id é obrigatório' });
    }
    
    // Buscar o item do kit
    const kitItem = db.prepare(`
      SELECT ki.id, ki.quantity_suggested, ki.product_id
      FROM kit_items ki
      WHERE ki.kit_id = ? AND ki.product_id = ?
    `).get(kitId, product_id);
    
    if (!kitItem) {
      return sendJson(res, 404, { error: 'Item não encontrado no kit' });
    }
    
    // Calcular estoque atual do produto (mesma regra usada no resto do sistema:
    // quantidades ja sao gravadas com sinal; o CASE antigo invertia o sinal e gravava
    // um balance_after errado).
    const stockResult = db.prepare(`
      SELECT COALESCE(SUM(quantity), 0) as balance
      FROM stock_movements
      WHERE product_id = ?
    `).get(product_id);
    
    const currentBalance = stockResult ? stockResult.balance : 0;
    const newBalance = currentBalance + kitItem.quantity_suggested;
    
    // Devolver estoque (com balance_after correto)
    db.prepare(`
      INSERT INTO stock_movements (product_id, type, quantity, balance_after, reason, created_by)
      VALUES (?, 'entrada', ?, ?, 'Estorno do kit', ?)
    `).run(product_id, kitItem.quantity_suggested, newBalance, req.user.id);
    
    // Remover item do kit
    db.prepare("DELETE FROM kit_items WHERE id = ?").run(kitItem.id);
    
    // Restaurar pedido original da revendedora (mudar status de 'separado' de volta para 'pendente')
    db.prepare(`
      UPDATE reseller_orders 
      SET status = 'pendente', 
          quantity_separated = NULL,
          kit_id = NULL,
          updated_at = datetime('now')
      WHERE kit_id = ? AND product_id = ? AND status = 'separado'
    `).run(kitId, product_id);
    
    sendJson(res, 200, { ok: true, message: 'Item estornado com sucesso' });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/admin/merge-kits', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const { source_kit_id, target_kit_id } = body;
    
    if (!source_kit_id || !target_kit_id) {
      return sendJson(res, 400, { error: 'source_kit_id e target_kit_id são obrigatórios' });
    }
    
    // Verificar se os kits existem
    const sourceKit = db.prepare('SELECT * FROM kits WHERE id = ?').get(source_kit_id);
    const targetKit = db.prepare('SELECT * FROM kits WHERE id = ?').get(target_kit_id);
    
    if (!sourceKit) return sendJson(res, 404, { error: 'Kit de origem não encontrado' });
    if (!targetKit) return sendJson(res, 404, { error: 'Kit de destino não encontrado' });
    
    // Mover todos os itens do kit de origem para o kit de destino
    const items = db.prepare('SELECT * FROM kit_items WHERE kit_id = ?').all(source_kit_id);
    
    for (const item of items) {
      // Verificar se o produto já existe no kit de destino
      const existingItem = db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(target_kit_id, item.product_id);
      
      if (existingItem) {
        // Somar quantidades
        db.prepare('UPDATE kit_items SET quantity_suggested = quantity_suggested + ? WHERE id = ?').run(item.quantity_suggested, existingItem.id);
      } else {
        // Inserir novo item
        db.prepare('INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents) VALUES (?, ?, ?, ?)').run(
          target_kit_id, item.product_id, item.quantity_suggested, item.unit_sale_price_cents
        );
      }
    }
    
    // Deletar itens do kit de origem
    db.prepare('DELETE FROM kit_items WHERE kit_id = ?').run(source_kit_id);
    
    // Deletar o kit de origem
    db.prepare('DELETE FROM kits WHERE id = ?').run(source_kit_id);
    
    sendJson(res, 200, { ok: true, message: `Kit #${source_kit_id} juntado ao kit #${target_kit_id}`, items_moved: items.length });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/admin/add-item-to-kit', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const { kit_id, product_id, quantity } = body;
    
    if (!kit_id || !product_id || !quantity) {
      return sendJson(res, 400, { error: 'kit_id, product_id e quantity são obrigatórios' });
    }
    
    const kit = db.prepare('SELECT * FROM kits WHERE id = ?').get(kit_id);
    if (!kit) return sendJson(res, 404, { error: 'Kit não encontrado' });
    
    // Se o kit já foi entregue, o item adicionado está fisicamente com a revendedora,
    // então precisa contar também no quantity_available (Correção: antes ficava 0 no portal).
    const isDelivered = ['entregue', 'aguardando_fechamento'].includes(kit.status);
    
    const product = db.prepare('SELECT ideal_price_cents FROM products WHERE id = ?').get(product_id);
    const price = product ? product.ideal_price_cents : 0;
    
    // Kit aprovado tem reserva por linha, e a entrega cobra isso. Quem entra depois da
    // aprovação precisa chegar já reservado — senão a entrega quebra no dia de sair.
    const precisaReservar = ['aprovado', 'em_preparacao'].includes(kit.status);
    
    // Verificar se o produto já existe no kit
    const existingItem = db.prepare('SELECT * FROM kit_items WHERE kit_id = ? AND product_id = ?').get(kit_id, product_id);
    
    if (existingItem) {
      // Somar quantidades
      if (precisaReservar) kitService.ensureStockReservation(kit_id, product_id, quantity);
      db.prepare('UPDATE kit_items SET quantity_suggested = quantity_suggested + ?, quantity_delivered = quantity_delivered + ? WHERE id = ?').run(quantity, quantity, existingItem.id);
      if (isDelivered) {
        db.prepare('UPDATE kit_items SET quantity_available = quantity_available + ? WHERE id = ?').run(quantity, existingItem.id);
      }
      sendJson(res, 200, { message: `Quantidade atualizada no kit #${kit_id}`, updated: true });
    } else {
      if (isDelivered) {
        db.prepare(`
          INSERT INTO kit_items (kit_id, product_id, quantity_suggested, quantity_delivered, quantity_available, unit_sale_price_cents)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(kit_id, product_id, quantity, quantity, quantity, price);
      } else {
        if (precisaReservar) kitService.ensureStockReservation(kit_id, product_id, quantity);
        db.prepare(`
          INSERT INTO kit_items (kit_id, product_id, quantity_suggested, unit_sale_price_cents)
          VALUES (?, ?, ?, ?)
        `).run(kit_id, product_id, quantity, price);
      }
      sendJson(res, 200, { message: `Item adicionado ao kit #${kit_id}`, inserted: true });
    }
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));

router.post('/api/admin/update-kit-prices', requireAuth(async (req, res) => {
  try {
    const body = await readJsonBody(req);
    const { kit_id } = body;
    
    if (!kit_id) {
      return sendJson(res, 400, { error: 'kit_id é obrigatório' });
    }
    
    const items = db.prepare('SELECT ki.id, ki.product_id, p.ideal_price_cents FROM kit_items ki JOIN products p ON p.id = ki.product_id WHERE ki.kit_id = ?').all(kit_id);
    
    let updated = 0;
    for (const item of items) {
      if (item.ideal_price_cents && item.ideal_price_cents > 0) {
        db.prepare('UPDATE kit_items SET unit_sale_price_cents = ? WHERE id = ?').run(item.ideal_price_cents, item.id);
        updated++;
      }
    }
    
    sendJson(res, 200, { ok: true, message: `Preços atualizados para ${updated} itens do kit #${kit_id}` });
  } catch(e) {
    sendJson(res, 500, { error: e.message });
  }
}, { roles: ['ceo'] }));
