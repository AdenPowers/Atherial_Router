// Metronome is read through a named Cloudflare binding, never a client key.
// Supports a Worker secret or the account-level Secrets Store binding API.
export async function metronomeToken(env) {
  const binding = env.METRONOME_API_TOKEN;
  const value = typeof binding === 'string' ? binding :
    binding && typeof binding.get === 'function' ? await binding.get() : null;
  if (typeof value !== 'string' || !/^\S{10,8192}$/.test(value)) {
    throw new Error('metronome_secret_required');
  }
  return value;
}

export async function metronomeRequest(env, path, body, {fetcher = fetch, method = 'POST',query} = {}) {
  if (!/^\/v[12]\//.test(path) || /[?#\\\r\n]/.test(path)) throw new Error('invalid_metronome_path');
  if (!['GET', 'POST'].includes(method)) throw new Error('invalid_metronome_method');
  const token = await metronomeToken(env);
  const target=new URL('https://api.metronome.com'+path);
  for(const [name,value] of Object.entries(query || {})){
    if(!['limit','next_page','include_archived'].includes(name))throw new Error('invalid_metronome_query');
    target.searchParams.set(name,String(value));
  }
  const response = await fetcher(target.href, {
    method, redirect:'manual', signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
    ...(method === 'POST' ? {body:JSON.stringify(body)} : {}),
  });
  if (!response.ok) {
    const error = new Error('metronome_request_failed');
    error.status = response.status;
    error.retryable = response.status === 429 || response.status >= 500;
    try {
      const detail=await response.json();
      if(typeof detail.message==='string')error.providerMessage=detail.message.replaceAll(token,'[redacted]').slice(0,300);
    }catch{}
    throw error;
  }
  if (response.status === 204) return {};
  try { return await response.json(); } catch { throw new Error('invalid_metronome_response'); }
}

export async function metronomeStatus(env, fetcher = fetch) {
  const result = await metronomeRequest(env, '/v1/customers', undefined, {fetcher, method:'GET'});
  if (!Array.isArray(result.data)) throw new Error('invalid_metronome_response');
  return {connected:true, customers_on_first_page:result.data.length,
    more_customers:Boolean(result.next_page), checked_at:new Date().toISOString()};
}

// Explicitly read-only setup inspection. These POST endpoints list configuration;
// no customer, price, contract, credit, usage event, or invoice is created here.
export async function metronomeSetupState(env, fetcher = fetch) {
  const reads = {
    billable_metrics:['/v1/billable-metrics','GET'],
    rate_cards:['/v1/contract-pricing/rate-cards/list','POST'],
    products:['/v1/contract-pricing/products/list','POST'],
    credit_types:['/v1/credit-types/list','GET'],
    billing_providers:['/v1/listConfiguredBillingProviders','POST'],
  };
  const configuration = {};
  await Promise.all(Object.entries(reads).map(async ([name,[path,method]]) => {
    try { configuration[name] = await metronomeRequest(env,path,{}, {fetcher,method}); }
    catch (error) { configuration[name] = {error:'configuration_read_failed',http_status:error.status || null}; }
  }));
  let model_catalog;
  try {
    const response = await fetcher('https://llm.stripe.com/v1/models', {
      method:'GET', redirect:'manual', signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer '+env.STRIPE_SECRET_KEY,Accept:'application/json'},
    });
    if (!response.ok) model_catalog = {error:'model_catalog_read_failed',http_status:response.status};
    else {
      const value = await response.json();
      if (!Array.isArray(value.data)) throw new Error('invalid_model_catalog');
      model_catalog = value;
    }
  } catch { model_catalog = {error:'model_catalog_read_failed'}; }
  return {configuration,model_catalog,checked_at:new Date().toISOString()};
}

export async function metronomeBalance(env, {customerId, creditTypeId, filters}, options) {
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  if (!uuid.test(customerId || '') || !uuid.test(creditTypeId || '')) {
    throw new Error('metronome_customer_binding_required');
  }
  const result = await metronomeRequest(env, '/v1/contracts/customerBalances/getNetBalance', {
    customer_id:customerId, credit_type_id:creditTypeId, ...(filters ? {filters} : {}),
  }, options);
  const data = result.data;
  if (!data || data.credit_type_id !== creditTypeId ||
      !['string', 'number'].includes(typeof data.balance) ||
      !/^-?\d+(?:\.\d+)?$/.test(String(data.balance)) ||
      !Number.isFinite(Number(data.balance))) throw new Error('invalid_metronome_balance');
  // Units are deliberately explicit. USD(cents) and custom credit units must
  // not be treated as USD dollars without the configured conversion.
  return {balance:String(data.balance), creditTypeId:data.credit_type_id};
}
