// TAKwerx support page: one-time and monthly support through Stripe Checkout.
//
//   POST /api/support/checkout   makes a Checkout Session, then sends the browser to Stripe
//   GET  /api/support/status     tells the thank-you page if a session was paid
//   GET  /api/support/manage     sends the browser to the Stripe Customer Portal login
//
// Card data never touches this site: Stripe hosts the payment page. Nothing is stored here,
// and nothing is unlocked by a payment, so there is no database and no webhook. Stripe is the
// record of each payment and sends the receipts.
//
// STRIPE_MODE must be "test" or "live" AND match the type of key in STRIPE_SECRET_KEY.
// Any other combination keeps payments closed, so a live key alone cannot turn them on.

const STRIPE_API = 'https://api.stripe.com/v1';
const STRIPE_VERSION = '2024-06-20';
export const MIN_CENTS = 100; // $1
export const MAX_CENTS = 50000; // $500
const PRESETS = ['5', '15', '25'];
const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

export async function handleSupport(request, env) {
  const url = new URL(request.url);
  switch (url.pathname) {
    case '/api/support/checkout': return checkout(request, env, url);
    case '/api/support/status': return status(request, env, url);
    case '/api/support/manage': return manage(request, env, url);
    default: return json({ ok: false, error: 'Not found.' }, 404);
  }
}

async function checkout(request, env, url) {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed.' }, 405, { Allow: 'POST' });
  // Only our own page may post here.
  if (request.headers.get('Origin') !== url.origin) return json({ ok: false, error: 'Bad origin.' }, 403);
  if (await limited(request, env)) return back(url, 'busy');

  const key = stripeKey(env);
  if (!key) return back(url, 'unavailable');

  if (Number(request.headers.get('Content-Length') || 0) > 4096) return json({ ok: false, error: 'Too large.' }, 413);
  let form;
  try { form = await request.formData(); } catch { return json({ ok: false, error: 'Bad form data.' }, 400); }

  const frequency = form.get('frequency');
  if (frequency !== 'once' && frequency !== 'monthly') return back(url, 'amount');
  const choice = form.get('amount');
  const cents = choice === 'custom' ? toCents(form.get('custom_amount')) : PRESETS.includes(choice) ? toCents(choice) : null;
  if (cents === null || cents < MIN_CENTS || cents > MAX_CENTS) return back(url, 'amount');

  const monthly = frequency === 'monthly';
  const dollars = usd(cents);
  const body = new URLSearchParams({
    mode: monthly ? 'subscription' : 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(cents),
    'line_items[0][price_data][product_data][name]': monthly ? 'TAKwerx monthly developer support' : 'TAKwerx developer support',
    'line_items[0][price_data][product_data][description]': 'Voluntary tip for free, open-source TAKwerx software.',
    'metadata[source]': 'support-page',
    success_url: `${url.origin}/support/thanks/?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${url.origin}/support/?status=canceled`,
  });
  if (monthly) {
    body.set('line_items[0][price_data][recurring][interval]', 'month');
    body.set('subscription_data[metadata][source]', 'support-page');
    body.set('custom_text[submit][message]', `You will be charged ${dollars} today and every month until you cancel. To cancel at any time, go to ${url.host}/cancel. This is voluntary developer support, not a tax-deductible donation.`);
  } else {
    body.set('submit_type', 'pay');
    body.set('payment_intent_data[description]', 'TAKwerx developer support');
    body.set('payment_intent_data[metadata][source]', 'support-page');
    body.set('custom_text[submit][message]', 'One-time payment. This is voluntary developer support, not a tax-deductible donation.');
  }

  const session = await stripe(key, 'POST', '/checkout/sessions', body);
  if (!session || !isCheckoutUrl(session.url)) return back(url, 'unavailable');
  return redirect(session.url);
}

async function status(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: 'Method not allowed.' }, 405, { Allow: 'GET' });
  if (await limited(request, env)) return json({ ok: false, error: 'Too many tries.' }, 429);
  const id = url.searchParams.get('session_id') || '';
  if (!SESSION_ID.test(id)) return json({ ok: false, error: 'Bad session.' }, 400);
  const key = stripeKey(env);
  if (!key) return json({ ok: false, error: 'Not available.' }, 503);

  const s = await stripe(key, 'GET', `/checkout/sessions/${id}`);
  // Only sessions made by this page, and only what the thank-you text needs: no name, no email.
  if (!s || s.metadata?.source !== 'support-page') return json({ ok: false, error: 'Not found.' }, 404);
  const state = s.status !== 'complete' ? 'open' : s.payment_status === 'unpaid' ? 'processing' : 'paid';
  return json({ ok: true, state, amount: usd(s.amount_total), monthly: s.mode === 'subscription' });
}

function manage(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: 'Method not allowed.' }, 405, { Allow: 'GET' });
  const portal = env.STRIPE_PORTAL_URL || '';
  return portal.startsWith('https://billing.stripe.com/p/login/') ? redirect(portal) : back(url, 'portal');
}

// ---------- helpers ----------

function stripeKey(env) {
  const key = env.STRIPE_SECRET_KEY || '';
  if (env.STRIPE_MODE === 'live' && /^(sk|rk)_live_/.test(key)) return key;
  if (env.STRIPE_MODE === 'test' && /^(sk|rk)_test_/.test(key)) return key;
  return null;
}

async function stripe(key, method, path, body) {
  try {
    const r = await fetch(STRIPE_API + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': STRIPE_VERSION },
      body,
    });
    const data = await r.json();
    if (r.ok) return data;
    // Type, code and parameter only. The message can hold part of a key.
    console.error('stripe error', r.status, data.error?.type, data.error?.code, data.error?.param);
  } catch (e) {
    console.error('stripe unreachable', e && e.name);
  }
  return null;
}

// "7", "7.5" or "7.50" to cents, without floating point. Anything else is null.
export function toCents(v) {
  const m = typeof v === 'string' && /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(v.trim());
  return m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : null;
}

function usd(cents) { return `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`; }

function isCheckoutUrl(u) {
  try { return new URL(u).protocol === 'https:'; } catch { return false; }
}

async function limited(request, env) {
  if (!env.SUPPORT_LIMIT) return false;
  const { success } = await env.SUPPORT_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
  return !success;
}

function back(url, status) { return redirect(`${url.origin}/support/?status=${status}`); }

// 303: the browser follows with GET, so a reload never posts the form again.
function redirect(location) {
  return new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  });
}
