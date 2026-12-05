const integer = new Intl.NumberFormat("en-US");
const escape = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const cashLines = values => values.filter(item =>
  /^[a-z]{3}$/.test(item.currency) && Number.isSafeInteger(item.amount)).map(item => {
  const currency = item.currency.toUpperCase();
  const units = new Intl.NumberFormat("en-US", {style: "currency", currency, currencyDisplay: "code"});
  // Stripe represents ISK and UGX with two decimal places for compatibility.
  const digits = ["ISK", "UGX"].includes(currency) ? 2 : units.resolvedOptions().maximumFractionDigits;
  return escape(units.format(item.amount / 10 ** digits));
}).join(" · ") || "No amounts reported";
const count = value => Number.isInteger(value) ? integer.format(value) : "Unavailable";

async function readResult(task) {
  try { return await task(); } catch { return null; }
}

export async function financePage({catalog, liteLLMReady, liteLLMModels, cash}, query) {
  const [release, postgres, deployments, balance] = await Promise.all([
    readResult(() => catalog.current()), readResult(liteLLMReady), readResult(liteLLMModels),
    cash ? readResult(cash) : null,
  ]);
  const registered = new Set(deployments ?? []);
  const offerings = [...(release?.models.values() ?? [])];
  const routeCount = [...(release?.routes.values() ?? [])].filter(alias => registered.has(alias)).length;
  const terms = [...query.trim().toLowerCase().split(/\s+/)].slice(0, 8);
  const visible = offerings.filter(model => terms.every(term =>
    [model.title, model.request_model_id, model.publisher, model.supplier].join(" ").toLowerCase().includes(term)));
  const rows = visible.slice(0, 100).map(model => {
    const variant = release.routes.get(model.id);
    const status = variant && deployments === null ? "Unverified" : registered.has(variant) ? "Registered" : "Catalog only";
    return `<tr><td><strong>${escape(model.title)}</strong><small>${escape(model.request_model_id)}</small></td>
      <td>${escape(model.supplier)}</td><td>${status}</td></tr>`;
  }).join("");
  const info = deployments === null ? "Unavailable" : count(routeCount);
  const database = postgres === null ? "Unavailable" : postgres ? "Connected" : "Disconnected";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Atheria Finance</title><style>
:root{color-scheme:dark;font:15px -apple-system,BlinkMacSystemFont,sans-serif;background:#0d1116;color:#e5eaf1}
*{box-sizing:border-box}main{max-width:1120px;margin:auto;padding:36px clamp(18px,4.5vw,62px) 52px}
header{display:flex;justify-content:space-between;align-items:end;gap:16px;margin-bottom:24px}
h1{font-size:34px;line-height:1.15;margin:0}h2{font-size:20px;margin:0}
.identity,small,label{color:#a3afbe}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:18px}
article,section{background:#151b23;border:1px solid #293443;border-radius:12px;padding:18px}
.cash{display:flex;gap:22px;flex-wrap:wrap;margin:12px 0 0}.cash dt{color:#a3afbe}.cash dd{margin:5px 0 0;font-weight:600}article span{display:block;color:#a3afbe}article strong{display:block;font-size:clamp(19px,3.1vw,31px);margin-top:7px}
section{margin-bottom:18px}p{color:#a3afbe;line-height:1.5;margin-bottom:0}.toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
form{display:flex;align-items:center;gap:8px}input,button{font:inherit;background:#0c1218;border:1px solid #394653;border-radius:7px;color:inherit;padding:8px 12px}button{background:#222e3b;cursor:pointer}input{width:min(260px,46vw)}
table{border-collapse:collapse;width:100%;margin-top:16px;text-align:left}
th,td{padding:11px 9px;border-bottom:1px solid #293443;vertical-align:top}th{color:#a3afbe;font-weight:600}td small{display:block;margin-top:4px;overflow-wrap:anywhere}
tbody tr:last-child td{border-bottom:none}@media(max-width:520px){main{padding:24px 12px}.metrics{gap:6px}article,section{padding:12px}header{display:block}.identity{display:block;margin-top:8px}}
</style></head><body><main>
<header><h1>Finance</h1><span class="identity">Atherial Routing</span></header>
<div class="metrics">
<article><span>Catalog offerings</span><strong>${count(release?.client.model_count)}</strong></article>
<article><span>Registered with LiteLLM</span><strong>${info}</strong></article>
<article><span>LiteLLM database</span><strong>${database}</strong></article>
</div>
${cash ? `<section><h2>Stripe cash balance</h2>${balance ? `<dl class="cash">
<div><dt>Available</dt><dd>${cashLines(balance.available)}</dd></div>
<div><dt>Pending</dt><dd>${cashLines(balance.pending)}</dd></div>
</dl>` : "<p>The live Stripe cash balance is temporarily unavailable.</p>"}</section>` : ""}
<section><div class="toolbar"><h2>LiteLLM model directory</h2>
<form action="/finance" method="get"><label for="model">Find a model</label>
<input type="search" name="q" id="model" value="${escape(query)}"><button>Search</button></form></div>
${offerings.length ? `<p>Showing ${count(Math.min(visible.length,100))} of ${count(visible.length)} matching offerings.</p>
<table><thead><tr><th scope="col">Model</th><th scope="col">Supplier</th><th scope="col">LiteLLM</th></tr></thead><tbody>${rows || '<tr><td colspan="3">No matching models.</td></tr>'}</tbody></table>` : "<p>The hosted catalog is temporarily unavailable.</p>"}
</section></main></body></html>`;
}
