// Relais d'import : lit une page de recette (Marmiton, 750g, CuisineAZ…) et renvoie
// les données structurées schema.org/Recipe qu'elle publie. Réservé aux membres connectés.
// Jow (app.jow.com / jow.fr) ne publie pas de JSON-LD : on lit son API publique.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// deno-lint-ignore no-explicit-any
function findRecipe(o: any): any {
  if (!o || typeof o !== 'object') return null;
  if (Array.isArray(o)) { for (const x of o) { const f = findRecipe(x); if (f) return f; } return null; }
  const t = o['@type'];
  if (t === 'Recipe' || (Array.isArray(t) && t.includes('Recipe'))) return o;
  if (o['@graph']) return findRecipe(o['@graph']);
  if (o.mainEntity) return findRecipe(o.mainEntity);
  return null;
}

const UA = 'Mozilla/5.0 (compatible; CuisineFoyer/1.0)';
const BROWSER_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const JOW_COVERS = 2;
const JOW_UNITS: Record<string, string> = {
  tbsp: 'c. à s.', tsp: 'c. à c.', handful: 'poignée', handfuls: 'poignées', bunch: 'botte', pinch: 'pincée',
  L: 'l', can: 'boîte', clove: 'gousse', cloves: 'gousses', slice: 'tranche', slices: 'tranches',
};
const isJow = (h: string) => /(^|\.)jow\.(fr|com)$/.test(h);

// deno-lint-ignore no-explicit-any
function jowLine(c: any, covers: number): string {
  const name = c?.ingredient?.name || c?.name;
  if (!name) return '';
  const amount = (c.quantityPerCover ?? 0) * covers;
  if (!amount) return name;
  // deno-lint-ignore no-explicit-any
  const abbs: any[] = c.unit?.abbreviations || [];
  const a = abbs.find((x) => amount >= (x.minAmount ?? 0) && (x.maxAmount == null || amount < x.maxAmount)) || abbs[abbs.length - 1];
  const v = a ? amount * (a.divisor || 1) : amount;
  const n = String(+v.toFixed(v < 10 ? 2 : 0));
  const label = String(a?.label ?? '').trim();
  const unit = JOW_UNITS[label] ?? label;
  return [n, unit, name].filter(Boolean).join(' ');
}

async function jowRecipeId(u: URL): Promise<string | null> {
  const fromUrl = (s: string) => s.match(/recipeId=([0-9a-f]{24})/i)?.[1] || s.match(/\/recipes?\/(?:[^/?#]*-)?([0-9a-f]{24})(?:[/?#]|$)/i)?.[1] || null;
  const direct = fromUrl(u.toString());
  if (direct) return direct;
  // Lien court sans identifiant : on suit les redirections et on cherche l'identifiant en chemin.
  let cur = u.toString();
  for (let i = 0; i < 6; i++) {
    const r = await fetch(cur, { redirect: 'manual', headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(8000) });
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      cur = new URL(loc, cur).toString();
      const id = fromUrl(cur);
      if (id) return id;
      if (!isJow(new URL(cur).hostname)) return null;
      continue;
    }
    const body = (await r.text()).slice(0, 2_000_000);
    return fromUrl(body) || body.match(/"(?:_id|recipeId)"\s*:\s*"([0-9a-f]{24})"/i)?.[1] || null;
  }
  return null;
}

async function importJow(u: URL): Promise<Response> {
  const id = await jowRecipeId(u);
  if (!id) return json({ error: 'Recette Jow introuvable dans ce lien' }, 422);
  const r = await fetch(`https://api.jow.fr/public/recipe/${id}`, {
    headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/json', 'Accept-Language': 'fr-FR,fr;q=0.9' },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) return json({ error: `Jow a répondu ${r.status}` }, 502);
  const rec = await r.json();
  const all = [...(rec.constituents || []), ...(rec.additionalConstituents || [])];
  const ingredients = all.map((c) => jowLine(c, JOW_COVERS)).filter(Boolean);
  // deno-lint-ignore no-explicit-any
  const list: any[] = rec.directions || rec.steps || rec.instructions || [];
  const steps = list.map((d) => typeof d === 'string' ? d : d?.label || d?.description || d?.text).filter(Boolean);
  return json({
    name: rec.title || rec.name,
    recipeYield: JOW_COVERS,
    recipeIngredient: ingredients,
    recipeInstructions: steps,
    totalTime: rec.totalPreparationAndCookingTime,
  });
}

// Recherche par titre dans Jow. Leur moteur fait un OU sur les mots : on re-classe par mots trouvés dans le titre.
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
async function searchJow(query: string): Promise<Response> {
  const q = query.trim().slice(0, 100);
  if (q.length < 2) return json({ error: 'Tape au moins 2 lettres' }, 400);
  const p = new URLSearchParams({ start: '0', availabilityZoneId: 'FR', query: q, limit: '40' });
  const r = await fetch(`https://api.jow.fr/public/recipe/quicksearch?${p}`, {
    method: 'POST',
    body: '{}',
    headers: { 'User-Agent': BROWSER_UA, 'Accept': 'application/json', 'Content-Type': 'application/json', 'Accept-Language': 'fr', 'x-jow-withmeta': '1' },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) return json({ error: `Jow a répondu ${r.status}` }, 502);
  const body = await r.json();
  // deno-lint-ignore no-explicit-any
  const list: any[] = body?.data?.content || body?.content || (Array.isArray(body?.data) ? body.data : []);
  const words = fold(q).split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const results = list
    .map((x, i) => {
      const t = fold(String(x.title || ''));
      return {
        id: String(x._id || x.id || ''),
        title: String(x.title || ''),
        minutes: (x.preparationTime || 0) + (x.cookingTime || 0) || null,
        n: (x.constituents || []).length || null,
        score: words.filter((w) => t.includes(w)).length * 100 - i,
      };
    })
    .filter((x) => /^[0-9a-f]{24}$/i.test(x.id) && x.title)
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map(({ score: _s, ...x }) => x);
  return json({ results });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const payload = await req.json();
    if (typeof payload?.jowSearch === 'string') return await searchJow(payload.jowSearch);
    const { url } = payload;
    const u = new URL(url);
    const host = u.hostname;
    if (!['http:', 'https:'].includes(u.protocol) || !host.includes('.') || /^(localhost|\d+(\.\d+){3}|\[)/.test(host) || host.endsWith('.internal') || host.endsWith('.local')) {
      return json({ error: 'Lien invalide' }, 400);
    }
    if (isJow(host)) return await importJow(u);
    const r = await fetch(u, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return json({ error: `Le site a répondu ${r.status}` }, 502);
    const html = (await r.text()).slice(0, 3_000_000);
    const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    for (const b of blocks) {
      try {
        const rec = findRecipe(JSON.parse(b.trim()));
        if (rec) {
          return json({
            name: rec.name,
            recipeYield: rec.recipeYield,
            recipeIngredient: rec.recipeIngredient || rec.ingredients || [],
            recipeInstructions: rec.recipeInstructions || [],
            totalTime: rec.totalTime,
          });
        }
      } catch { /* bloc JSON-LD invalide : on passe au suivant */ }
    }
    return json({ error: 'Aucune recette lisible sur cette page' }, 422);
  } catch {
    return json({ error: 'Import impossible' }, 500);
  }
});
