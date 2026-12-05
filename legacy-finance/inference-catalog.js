const suppliers = ['Google', 'Cloudflare', 'OpenRouter', 'Hugging Face'];
const cents = value => Number.isInteger(value) && value >= 0 && value <= 10000000;

function boundedText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

export function validateCatalog(value) {
  if (!value || !/^[a-f0-9]{32}$/.test(value.run_id) || !Number.isSafeInteger(value.started_ms)
      || value.started_ms <= 0 || value.started_ms > Date.now() + 60000
      || !Array.isArray(value.buckets) || !value.buckets.length || value.buckets.length > 2500) {
    return null;
  }
  const buckets = [];
  const ids = new Set();
  const primaryRoutes = new Set();
  for (const bucket of value.buckets) {
    if (!bucket || !boundedText(bucket.id, 400) || ids.has(bucket.id)
        || !boundedText(bucket.model, 400) || !bucket.suppliers
        || Object.keys(bucket.suppliers).length !== suppliers.length) return null;
    ids.add(bucket.id);
    const routes = {};
    for (const supplier of suppliers) {
      const entries = bucket.suppliers[supplier];
      if (!Array.isArray(entries) || entries.length > 200) return null;
      routes[supplier] = [];
      for (const entry of entries) {
        if (!entry || !boundedText(entry.request_model_id, 400)
            || !boundedText(entry.task, 100) || !boundedText(entry.upstream, 200)) return null;
        const {request_model_id, task, upstream, source, match, release_date} = entry;
        const routeId = JSON.stringify([supplier, request_model_id]);
        if (supplier !== 'Hugging Face') {
          if (primaryRoutes.has(routeId)) return null;
          primaryRoutes.add(routeId);
        }
        if (source !== undefined && (!boundedText(source, 750) || !source.startsWith('https://'))) return null;
        if (match !== undefined && !boundedText(match, 120)) return null;
        if (release_date !== undefined && (typeof release_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(release_date))) return null;
        routes[supplier].push({request_model_id, task, upstream, source, match, release_date});
      }
    }
    if (!suppliers.some(supplier => supplier !== 'Hugging Face' && routes[supplier].length)) return null;
    if (bucket.family !== undefined && !boundedText(bucket.family, 240)) return null;
    buckets.push({id: bucket.id, model: bucket.model, suppliers: routes, family: bucket.family});
  }
  return {run_id: value.run_id, started_ms: value.started_ms, buckets};
}

export async function publishCatalog(db, catalog) {
  // Retries with the same run ID are idempotent. Slow older runs cannot overwrite a newer run.
  await db.prepare(`
    INSERT INTO atheria_inference_catalog VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(singleton) DO UPDATE SET
      run_id = excluded.run_id, started_ms = excluded.started_ms,
      published_ms = excluded.published_ms, catalog_json = excluded.catalog_json
    WHERE excluded.started_ms > atheria_inference_catalog.started_ms
  `).bind(catalog.run_id, catalog.started_ms, Date.now(), JSON.stringify(catalog.buckets)).run();
  const published = await db.prepare(
    'SELECT run_id FROM atheria_inference_catalog WHERE singleton = 1'
  ).first();
  return published?.run_id === catalog.run_id;
}

export async function readInference(db) {
  const catalog = await db.prepare('SELECT * FROM atheria_inference_catalog WHERE singleton = 1').first();
  const {results} = await db.prepare('SELECT * FROM atheria_inference_refills').all();
  const refills = Object.fromEntries(suppliers.map(supplier => {
    const row = results.find(item => item.supplier === supplier);
    return [supplier, row
      ? {refill_cents: row.refill_cents, threshold_cents: row.threshold_cents,
         updated_ms: row.updated_ms, source: 'operator'}
      : {refill_cents: 1500, threshold_cents: 0, source: 'prototype_default'}];
  }));
  return {refills, catalog: catalog ? {run_id: catalog.run_id, published_ms: catalog.published_ms,
    buckets: JSON.parse(catalog.catalog_json)} : null};
}

export async function writeRefill(db, value) {
  if (!value || !suppliers.includes(value.supplier)
      || !cents(value.refill_cents) || !cents(value.threshold_cents)) return false;
  await db.prepare(`
    INSERT INTO atheria_inference_refills VALUES (?, ?, ?, ?)
    ON CONFLICT(supplier) DO UPDATE SET refill_cents = excluded.refill_cents,
      threshold_cents = excluded.threshold_cents, updated_ms = excluded.updated_ms
  `).bind(value.supplier, value.refill_cents, value.threshold_cents, Date.now()).run();
  return true;
}
