const day = 86400;
const groups = new Set(['day','week','month']);

function parseDate(value) {
 if (!/^\d{4}-\d{2}-\d{2}$/.test(value??'')) return null;
 const date = new Date(value+'T00:00:00Z');
 return Number.isFinite(+date)&&date.toISOString().startsWith(value+'T') ? +date/1000 : null;
}

export function reportPeriod(query, now = Date.now()) {
 const from=parseDate(query.get('from')), through=parseDate(query.get('through'));
 const group=query.get('group')??'day';
 if (!groups.has(group)||from===null||through===null||from<0||from>through||through>now/1000) return null;
 return {from,until:Math.min(through+day,Math.floor(now/1000)),group,
  start:query.get('from'),end:query.get('through')};
}

function groupDate(date,group) {
 if(group==='month')return date.slice(0,7);
 if(group==='day')return date;
 const utc = new Date(date+'T00:00:00Z');
 utc.setUTCDate(utc.getUTCDate()-(utc.getUTCDay()+6)%7);
 return utc.toISOString().slice(0,10);
}

export function groupCash(activity, period) {
 const grouped = new Map();
 for (const row of activity.days) {
  const date=groupDate(row.date,period.group);
  const key=date+'|'+row.currency;
  const bucket=grouped.get(key)??{date,currency:row.currency,collected:0n,refunds:0n,fees:0n};
  for (const name of ['collected','refunds','fees']) bucket[name]+=BigInt(row[name]);
  grouped.set(key,bucket);
 }
 return {period,currencies:activity.currencies,rows:[...grouped.values()].map(row=>({
  date:row.date,currency:row.currency,collected:String(row.collected),refunds:String(row.refunds),fees:String(row.fees),
 })).sort((a,b)=>a.date.localeCompare(b.date))};
}

export async function checkoutReview(stripe, stripeList, paymentLinkId) {
 if (!/^plink_\w+$/.test(paymentLinkId??'')) return {status:'unavailable'};
 const path='/v1/payment_links/'+paymentLinkId;
 const link=await stripe(path);
 if(link.livemode!==true||link.id!==paymentLinkId) return {status:'unavailable'};
 const lines=await stripeList(path+'/line_items',{});
 return {status:'verified',active:link.active===true,automatic_tax:link.automatic_tax?.enabled===true,
  lines:lines.map(line=>({description:String(line.description??'').slice(0,180),
   unit_amount:Number.isSafeInteger(line.price?.unit_amount)?line.price.unit_amount:null,
   currency:line.currency??line.price?.currency??null,custom_amount:line.price?.custom_unit_amount?.enabled===true}))};
}

const supplierNames=['Google','Cloudflare','OpenRouter','Hugging Face'];
const costLabels=['Cloudflare platform','Google Cloud / Runner','Google inference','Cloudflare inference','OpenRouter','Hugging Face','Metronome','Business taxes'];
const goodCents=value=>Number.isSafeInteger(value)&&value>=0&&value<=100000000000;

export async function supplierBudgets(db, refills, available, now=Date.now()) {
 const {results}=await db.prepare('SELECT supplier,reference,paid_ms,charged_cents FROM atheria_refill_receipts ORDER BY paid_ms,reference').all();
 return Object.fromEntries(supplierNames.map(name=>{
  const own=refills[name];
  const update=own.source==='operator'?own.updated_ms:null;
  const ownReceipts=results.filter(row=>row.supplier===name&&row.paid_ms<=now);
  const since=ownReceipts.filter(row=>Number.isSafeInteger(update)&&row.paid_ms>update);
  const pair=since.findIndex((row,i)=>i>0&&row.paid_ms-since[i-1].paid_ms<=day*1000);
  const reserves=supplierNames.filter(n=>n!==name).reduce((sum,n)=>sum+refills[n].refill_cents,0);
  const headroom=Number.isSafeInteger(available)?Math.max(0,available-reserves):null;
  const requested=2*own.refill_cents;
  return [name,{
   spending_cents:headroom,reserved_cents:reserves,last_refill:ownReceipts.at(-1)?.paid_ms??null,
   count_24h:since.filter(row=>now-row.paid_ms<=day*1000).length,
   review:pair<0?null:{triggered_at:since[pair].paid_ms,suggested_cents:requested,
    ready:headroom!==null&&headroom>=requested&&requested>0},
  }];
 }));
}

export async function recordRefill(db,value,now=Date.now()) {
 const {supplier,reference,paid_at,charged_cents}=value??{};
 const paid=typeof paid_at==='string'?Date.parse(paid_at):NaN;
 if(!supplierNames.includes(supplier)||typeof reference!=='string'||! /^[A-Za-z0-9_.:/-]{3,128}$/.test(reference)
  ||typeof paid_at!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(paid_at)||!Number.isSafeInteger(paid)||paid<=0||paid>now
  ||!goodCents(charged_cents)||charged_cents===0)return 'invalid';
 await db.prepare('INSERT INTO atheria_refill_receipts VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
  .bind(supplier,reference,paid,charged_cents).run();
 const row=await db.prepare('SELECT paid_ms,charged_cents FROM atheria_refill_receipts WHERE supplier=? AND reference=?')
  .bind(supplier,reference).first();
 return row?.paid_ms===paid&&row.charged_cents===charged_cents?'saved':'conflict';
}

export function earnedProfit(report, stripeFees) {
 if(!report||!goodCents(stripeFees)||!goodCents(report.earned_usage_cents)||!goodCents(report.deposit_fee_cents)
  ||!costLabels.every(name=>goodCents(report.costs?.[name])))return null;
 return report.earned_usage_cents+report.deposit_fee_cents-stripeFees
  -costLabels.reduce((total,name)=>total+report.costs[name],0);
}

export async function latestClose(db) {
 const row=await db.prepare('SELECT period_start,period_end,source,report FROM atheria_finance_closes ORDER BY period_end DESC LIMIT 1').first();
 return row?{period_start:row.period_start,period_end:row.period_end,source:row.source,...JSON.parse(row.report)}:null;
}

export async function writeClose(db, value, stripeFees, now=Date.now()) {
 const {period_start,period_end,source,report}=value??{};
 const from=parseDate(period_start),end=parseDate(period_end);
 const profit=earnedProfit(report,stripeFees);
 if(from===null||end===null||from>end||end+day>now/1000||profit===null||typeof source!=='string'
   ||source.trim().length<3||source.length>240||Object.keys(report.costs).length!==costLabels.length
   ||!goodCents(report.sales_tax_cents))return 'invalid';
 const reportJson=JSON.stringify({
  earned_usage_cents:report.earned_usage_cents,deposit_fee_cents:report.deposit_fee_cents,
  sales_tax_cents:report.sales_tax_cents,stripe_fees_cents:stripeFees,profits_cents:profit,
  costs:Object.fromEntries(costLabels.map(name=>[name,report.costs[name]])),
 });
 const result=await db.prepare(`INSERT INTO atheria_finance_closes(period_start,period_end,source,report)
  SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM atheria_finance_closes WHERE period_start<=? AND period_end>=?)`)
  .bind(period_start,period_end,source.trim(),reportJson,period_end,period_start).run();
 if(result.meta.changes===1)return 'saved';
 const existing=await db.prepare('SELECT source,report FROM atheria_finance_closes WHERE period_start=? AND period_end=?')
  .bind(period_start,period_end).first();
 return existing?.source===source.trim()&&existing?.report===reportJson?'saved':'conflict';
}

export {costLabels};
