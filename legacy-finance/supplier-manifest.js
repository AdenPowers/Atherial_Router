// An independent supplier release, separate from private billing and customer data.
export const path = '/app/models/on-demand/current';
export const publishPath = '/finance/inference/api/publish-manifest';
const schema = 'atheria.on-demand-models.v2';
const order = ['OpenRouter', 'Cloudflare', 'GCP'];
const decodedLimit = 16 * 1024 * 1024;
const storedLimit = 1400000;
const query = 'SELECT * FROM atheria_supplier_manifest WHERE singleton = 1';
export const migration = `CREATE TABLE IF NOT EXISTS atheria_supplier_manifest (
 singleton INTEGER PRIMARY KEY CHECK(singleton = 1), run_id TEXT NOT NULL,
 started_ms INTEGER NOT NULL, published_ms INTEGER NOT NULL, manifest_gzip TEXT NOT NULL,
 summary_json TEXT NOT NULL)`;

export function validateManifest(value, now = Date.now()) {
 if (value?.schema !== schema || !/^[0-9a-f]{32}$/.test(value.run_id)
     || !Number.isSafeInteger(value.started_ms) || value.started_ms <= 0 || value.started_ms > now + 60000
     || !Array.isArray(value.models) || value.models.length < 3 || value.models.length > 4000
     || value.models.length !== value.model_count || !Array.isArray(value.suppliers) || value.suppliers.length !== order.length) return null;
 const known = new Set();
 const counts = [0,0,0];
 let previous = 0;
 for (const model of value.models) {
  const index = order.indexOf(model?.supplier);
  if (index < previous || index < 0 || typeof model.id !== 'string' || model.id.length > 600
      || typeof model.request_model_id !== 'string' || !model.request_model_id
      || model.id !== model.supplier.toLowerCase() + ':' + model.request_model_id || known.has(model.id)
      || typeof model.title !== 'string' || !model.title || model.title.length > 500
      || typeof model.thumbnail !== 'string' || !model.thumbnail.startsWith('https://')
      || !Array.isArray(model.tasks) || !model.tasks.length || model.tasks.some(t => typeof t !== 'string')
      || typeof model.description !== 'string' || !model.settings_schema || typeof model.settings_schema !== 'object'
      || !model.prices || typeof model.prices !== 'object') return null;
  previous = index;
  known.add(model.id);
  counts[index] += 1;
 }
 if (!order.every((supplier, i) => counts[i] > 0 && value.suppliers[i]?.name === supplier
      && value.suppliers[i]?.model_count === counts[i])) return null;
 return {run_id: value.run_id, started_ms: value.started_ms, model_count: value.model_count,
         suppliers: value.suppliers,
         models: value.models.map(({id, title, supplier, request_model_id, publisher, tasks}) =>
          ({id, title, supplier, request_model_id, publisher, tasks}))};
}

export async function publishManifest(db, raw, summary) {
 const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
 const zipped = new Uint8Array(await new Response(stream).arrayBuffer());
 const parts = [];
 for (let offset = 0; offset < zipped.length; offset += 16384) {
  parts.push(String.fromCharCode(...zipped.subarray(offset, offset + 16384)));
 }
 const encoded = btoa(parts.join(''));
 if (encoded.length > storedLimit) return 'too_large';
 await db.prepare(`INSERT INTO atheria_supplier_manifest VALUES (1, ?, ?, ?, ?, ?)
  ON CONFLICT(singleton) DO UPDATE SET run_id = excluded.run_id, started_ms = excluded.started_ms,
   published_ms = excluded.published_ms, manifest_gzip = excluded.manifest_gzip, summary_json = excluded.summary_json
  WHERE excluded.started_ms > atheria_supplier_manifest.started_ms`)
  .bind(summary.run_id, summary.started_ms, Date.now(), encoded, JSON.stringify(summary)).run();
 const row = await db.prepare('SELECT run_id FROM atheria_supplier_manifest WHERE singleton = 1').first();
 return row?.run_id === summary.run_id ? 'published' : 'superseded';
}

export async function manifestSummary(db) {
 const row = await db.prepare('SELECT published_ms, summary_json FROM atheria_supplier_manifest WHERE singleton = 1').first();
 return row ? {...JSON.parse(row.summary_json), published_ms: row.published_ms} : null;
}

export async function serveManifest(request, db) {
 const url = new URL(request.url);
 if (url.protocol !== 'https:') return Response.json({error:'https_required'}, {status:403});
 if (!['GET','HEAD'].includes(request.method)) return Response.json({error:'method_not_allowed'}, {status:405,headers:{Allow:'GET, HEAD'}});
 const row = await db.prepare(query).first();
 if (!row) return Response.json({error:'manifest_not_published'}, {status:404,headers:{'Cache-Control':'no-store'}});
 const etag = '"' + row.run_id + '"';
 const headers = {'Cache-Control':'public, max-age=120', 'Content-Type':'application/json',
                  'X-Content-Type-Options':'nosniff', ETag:etag, Vary:'Accept-Encoding'};
 if (request.headers.get('If-None-Match')?.split(',').map(v=>v.trim()).includes(etag)) {
  return new Response(null, {status:304,headers});
 }
 if (request.method === 'HEAD') return new Response(null, {headers});
 const data = Uint8Array.from(atob(row.manifest_gzip), c=>c.charCodeAt(0));
 if (/\bgzip\b/.test(request.headers.get('Accept-Encoding') || '')) {
  return new Response(data, {headers:{...headers,'Content-Encoding':'gzip'},encodeBody:'manual'});
 }
 const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
 return new Response(stream, {headers});
}

export const manifestByteLimit = decodedLimit;
