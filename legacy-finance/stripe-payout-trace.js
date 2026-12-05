const objectId=value=>typeof value==='string'?value:value?.id;

export async function payoutTrace(stripe, list, {link, account, start, end}) {
 const dates={'created[gte]':String(start),'created[lt]':String(end)};
 const [merchant,payouts,sessions]=await Promise.all([
  stripe('/v1/account'),
  list('/v1/payouts',{...dates,'expand[0]':'data.destination'}),
  list('/v1/checkout/sessions',{...dates,payment_link:link,status:'complete',
   'expand[0]':'data.payment_intent.latest_charge.balance_transaction'}),
 ]);
 if(merchant.id!==account)throw Error('Stripe account did not match the Finance binding');

 const paidDeposits=sessions.filter(s=>s.livemode&&s.payment_link===link&&s.payment_status==='paid'&&
  s.payment_intent?.status==='succeeded'&&s.payment_intent.latest_charge?.paid).map(s=>{
  const payment=s.payment_intent,charge=payment.latest_charge,txn=charge.balance_transaction;
  return {id:s.id,created:s.created,amount:s.amount_total,currency:s.currency,charge:charge.id,
   balance_transaction:objectId(txn),net:Number.isSafeInteger(txn?.net)?txn.net:null,
   refunded:charge.amount_refunded,disputed:charge.disputed===true};
 });
 const recent=payouts.filter(row=>row.livemode).slice(0,20);
 const traces=await Promise.all(recent.map(async p=>{
  const compare=p.automatic&&p.status==='paid'&&p.reconciliation_status==='completed';
  const rows=compare?await list('/v1/balance_transactions',{payout:p.id}).catch(()=>null):null;
  const matches=rows===null?[]:paidDeposits.filter(d=>rows.some(row=>row.id===d.balance_transaction||objectId(row.source)===d.charge));
  const destination=p.destination;
  return {id:p.id,created:p.created,arrival_date:p.arrival_date,amount:p.amount,currency:p.currency,status:p.status,
   automatic:p.automatic===true,reconciliation_status:p.reconciliation_status??null,
   destination:typeof destination==='object'&&destination?{kind:destination.object,last4:destination.last4??null}:null,
   transaction_match:rows===null?'unavailable':'verified',matched_deposits:matches.map(d=>d.id)};
 }));
 return {start,end,payouts_enabled:merchant.payouts_enabled===true,
  schedule:merchant.settings?.payouts?.schedule?.interval??null,
  payout_count:payouts.length,payouts:traces,paid_deposits:paidDeposits};
}
