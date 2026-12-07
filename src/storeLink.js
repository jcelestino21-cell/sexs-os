'use strict';
/**
 * Lojinha por revendedora — /loja/<slug>. Cada menina ganha um link próprio para a bio
 * do Instagram: a cliente abre o catálogo já filtrado no que ELA tem em mãos, e o botão
 * de pedido cai no WhatsApp DELA, com o produto escrito na mensagem.
 *
 * Regra do slug (decisão CEO, 03/12): o MESMO login do portal — primeiro nome em
 * minúsculo sem acento. Colisão (duas Marias ativas): a segunda vira maria2, igual ao
 * sufixo que o portal já usa (resellerService). Nada é gravado no banco: o slug nasce
 * do nome a cada leitura, então renomear a menina muda o link junto (e a CEO vê o link
 * novo na própria tela de Revendedoras).
 */

// primeiro token do nome, sem acento, minúsculo, só [a-z0-9]
function slugifyName(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  const s = first
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
  return s || 'loja';
}

/** rows = [{id, name}] na ordem desejada (id). Retorna Map id→slug único. */
function assignSlugs(rows) {
  const used = new Set();
  const out = new Map();
  for (const r of rows) {
    let base = slugifyName(r.name);
    let slug = base;
    let n = 2;
    while (used.has(slug)) slug = `${base}${n++}`;
    used.add(slug);
    out.set(r.id, slug);
  }
  return out;
}

/** A central também tem link: /loja/central = o que está no depósito da CEO (fora dos
 * kits). reseller_id 0 nos contadores (FK não é imposta no driver — mesmo truque usado
 * em product_id 0 para "sem produto"). */
const CENTRAL_SLUG = 'central';

/** Monta a vitrine de UMA menina a partir do payload público já censurado. */
function build(payload, slug) {
  if (slug === CENTRAL_SLUG) {
    const products = (payload.products || []).filter((p) => (p.holders || []).some((h) => h.kind === 'estoque'));
    return {
      ok: true,
      enabled: payload.enabled,
      brand: payload.brand,
      generated_at: payload.generated_at,
      reseller: { id: 0, name: 'Central SexS', greeting: 'Central', whatsapp: (payload.contact && payload.contact.whatsapp) || null, slug: CENTRAL_SLUG },
      categories: [...new Set(products.map((p) => p.category))],
      products,
      contact: payload.contact || null,
    };
  }
  const resellers = payload.resellers || [];
  const slugs = assignSlugs(resellers.slice().sort((a, b) => a.id - b.id));
  const me = resellers.find((r) => slugs.get(r.id) === slug);
  if (!me) return null;
  const products = (payload.products || []).filter((p) =>
    (p.holders || []).some((h) => h.kind === 'revendedora' && h.reseller_id === me.id));
  return {
    ok: true,
    enabled: payload.enabled,
    brand: payload.brand,
    generated_at: payload.generated_at,
    reseller: { id: me.id, name: me.name, greeting: me.greeting, whatsapp: me.whatsapp, slug },
    categories: [...new Set(products.map((p) => p.category))],
    products,
    contact: payload.contact || null,
  };
}

/** Data civil de São Paulo ('YYYY-MM-DD'). toISOString() corta em UTC: visita das 20h30
 * entraria como "ontem" e a janela de 14 dias empurraria contagem de noite pra trás. */
function todayBr(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** Contador por dia: view = abriu a lojinha; pedido = apertou "Pedir no zap".
 * A central (id 0) não é revendedora — os cliques dela vão para bio_clicks, que não tem
 * FK nenhuma e já é lido no /api/bio/stats (lab = better-sqlite3, que impõe FOREIGN KEY
 * por padrão; não dá para meter reseller_id 0 em store_hits). */
function recordHit(db, { resellerId, kind, productId = 0 }) {
  const day = todayBr();
  if (!resellerId) {
    const link = kind === 'pedido' ? 'loja:central:pedido' : 'loja:central';
    db.prepare(`INSERT INTO bio_clicks (day, link, clicks) VALUES (?, ?, 1)
                ON CONFLICT(day, link) DO UPDATE SET clicks = clicks + 1`).run(day, link);
    return;
  }
  db.prepare(`INSERT INTO store_hits (day, reseller_id, kind, product_id, hits) VALUES (?, ?, ?, ?, 1)
              ON CONFLICT(day, reseller_id, kind, product_id) DO UPDATE SET hits = hits + 1`)
    .run(day, resellerId, kind, Number(productId) || 0);
}

/** 14 dias por menina + histórico total — para a tela de Revendedoras e decisões. */
function stats(db) {
  const per = db.prepare(`
    SELECT r.id, r.name,
           COALESCE(SUM(CASE WHEN h.day >= date('now','-13 days') AND h.kind = 'view' THEN h.hits END), 0)   AS views14,
           COALESCE(SUM(CASE WHEN h.day >= date('now','-13 days') AND h.kind = 'pedido' THEN h.hits END), 0) AS pedidos14,
           COALESCE(SUM(h.hits), 0) AS hits_all
      FROM resellers r LEFT JOIN store_hits h ON h.reseller_id = r.id
     WHERE r.status = 'ativa'
     GROUP BY r.id ORDER BY views14 DESC`).all();
  const rows = db.prepare(`SELECT id, name FROM resellers WHERE status = 'ativa' ORDER BY id`).all();
  const slugs = assignSlugs(rows);
  const out = per.map((p) => ({ ...p, slug: slugs.get(p.id) }));
  const cen = db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN link = 'loja:central' AND day >= date('now','-13 days') THEN clicks END), 0)   AS views14,
           COALESCE(SUM(CASE WHEN link = 'loja:central:pedido' AND day >= date('now','-13 days') THEN clicks END), 0) AS pedidos14,
           COALESCE(SUM(clicks), 0) AS hits_all
      FROM bio_clicks WHERE link IN ('loja:central', 'loja:central:pedido')`).get();
  out.push({ id: 0, name: 'Central (SexS)', slug: CENTRAL_SLUG, views14: Number(cen.views14), pedidos14: Number(cen.pedidos14), hits_all: Number(cen.hits_all) });
  return out.sort((a, b) => b.views14 - a.views14);
}

module.exports = { slugifyName, assignSlugs, build, recordHit, stats, todayBr, CENTRAL_SLUG };
