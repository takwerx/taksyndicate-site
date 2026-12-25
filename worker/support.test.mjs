// Run:  node --test worker/
// Stripe is replaced by a stub, so no key and no network are needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleSupport, toCents } from './support.js';

const SITE = 'https://www.example.org';
const TEST = { STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'rk_test_dummy' };
const ID = 'cs_test_a1b2c3d4e5f6g7';

let calls = [];
function stubStripe(data, status = 200) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(data), { status });
  };
}
const session = { url: 'https://checkout.stripe.com/c/pay/cs_test_x' };

function post(fields, { env = TEST, origin = SITE } = {}) {
  return handleSupport(new Request(`${SITE}/api/support/checkout`, {
    method: 'POST', headers: { Origin: origin }, body: new URLSearchParams(fields),
  }), env);
}
const get = (path, env = TEST) => handleSupport(new Request(SITE + path), env);
const where = (r) => r.headers.get('Location');

test('toCents is exact and strict', () => {
  for (const [v, c] of [['5', 500], ['7.5', 750], ['7.05', 705], ['19.99', 1999], [' 10 ', 1000], ['0', 0]]) assert.equal(toCents(v), c);
  for (const v of ['', '-5', '1e3', '5.555', '5,00', '$5', 'abc', '1234567', null, undefined, '٥']) assert.equal(toCents(v), null);
});

for (const amount of ['5', '15', '25']) {
  test(`one-time $${amount}`, async () => {
    stubStripe(session);
    const r = await post({ frequency: 'once', amount });
    assert.equal(r.status, 303);
    assert.equal(where(r), session.url);
    const b = calls[0].init.body;
    assert.equal(b.get('mode'), 'payment');
    assert.equal(b.get('line_items[0][price_data][unit_amount]'), `${amount}00`);
    assert.equal(b.has('line_items[0][price_data][recurring][interval]'), false);
  });
}

test('custom one-time and custom monthly', async () => {
  stubStripe(session);
  await post({ frequency: 'once', amount: 'custom', custom_amount: '7.50' });
  assert.equal(calls[0].init.body.get('line_items[0][price_data][unit_amount]'), '750');
  stubStripe(session);
  await post({ frequency: 'monthly', amount: 'custom', custom_amount: '12' });
  const b = calls[0].init.body;
  assert.equal(b.get('mode'), 'subscription');
  assert.equal(b.get('line_items[0][price_data][recurring][interval]'), 'month');
  assert.equal(b.has('submit_type'), false); // Stripe: payment mode only in this API version
  assert.match(b.get('custom_text[submit][message]'), /\$12 today and every month until you cancel/);
});

test('bad amounts never reach Stripe', async () => {
  const bad = [
    { frequency: 'once', amount: '6' }, { frequency: 'once' }, { amount: '5' }, { frequency: 'weekly', amount: '5' },
    ...['0', '0.99', '500.01', '-5', '1e2', 'NaN', '', '5.001'].map((custom_amount) => ({ frequency: 'once', amount: 'custom', custom_amount })),
  ];
  for (const f of bad) {
    stubStripe(session);
    assert.equal(where(await post(f)), `${SITE}/support/?status=amount`, JSON.stringify(f));
    assert.equal(calls.length, 0);
  }
});

test('payments stay closed unless mode and key match', async () => {
  for (const env of [
    {}, { STRIPE_SECRET_KEY: 'sk_live_x' }, { STRIPE_MODE: 'off', STRIPE_SECRET_KEY: 'sk_live_x' },
    { STRIPE_MODE: 'test', STRIPE_SECRET_KEY: 'sk_live_x' }, { STRIPE_MODE: 'live', STRIPE_SECRET_KEY: 'sk_test_x' }, { STRIPE_MODE: 'live' },
  ]) {
    stubStripe(session);
    assert.equal(where(await post({ frequency: 'once', amount: '5' }, { env })), `${SITE}/support/?status=unavailable`);
    assert.equal(calls.length, 0);
  }
});

test('other origins, other methods and rate limit', async () => {
  stubStripe(session);
  assert.equal((await post({ frequency: 'once', amount: '5' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await get('/api/support/checkout')).status, 405);
  assert.equal((await get('/api/support/other')).status, 404);
  const env = { ...TEST, SUPPORT_LIMIT: { limit: async () => ({ success: false }) } };
  assert.equal(where(await post({ frequency: 'once', amount: '5' }, { env })), `${SITE}/support/?status=busy`);
  assert.equal(calls.length, 0);
});

test('a Stripe error sends the visitor back and does not leak the key', async () => {
  const logged = [];
  const old = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  stubStripe({ error: { type: 'invalid_request_error', message: 'Invalid API Key provided: rk_test_dummy' } }, 401);
  const r = await post({ frequency: 'once', amount: '5' });
  console.error = old;
  assert.equal(where(r), `${SITE}/support/?status=unavailable`);
  assert.doesNotMatch(logged.join('\n'), /rk_test/);
});

test('status reports each state and no personal data', async () => {
  const base = { metadata: { source: 'support-page' }, amount_total: 1500, mode: 'payment', customer_details: { email: 'a@b.c' } };
  for (const [s, state] of [
    [{ status: 'complete', payment_status: 'paid' }, 'paid'],
    [{ status: 'complete', payment_status: 'unpaid' }, 'processing'],
    [{ status: 'open', payment_status: 'unpaid' }, 'open'],
    [{ status: 'expired', payment_status: 'unpaid' }, 'open'],
  ]) {
    stubStripe({ ...base, ...s });
    assert.deepEqual(await (await get(`/api/support/status?session_id=${ID}`)).json(), { ok: true, state, amount: '$15', monthly: false });
  }
  stubStripe({ ...base, metadata: {} });
  assert.equal((await get(`/api/support/status?session_id=${ID}`)).status, 404);
  stubStripe(base);
  assert.equal((await get('/api/support/status?session_id=../customers')).status, 400);
  assert.equal(calls.length, 0);
});

test('manage goes only to the Stripe portal', async () => {
  const link = 'https://billing.stripe.com/p/login/test_abc';
  assert.equal(where(await get('/api/support/manage', { STRIPE_PORTAL_URL: link })), link);
  for (const u of [undefined, '', 'https://evil.example/']) assert.equal(where(await get('/api/support/manage', { STRIPE_PORTAL_URL: u })), `${SITE}/support/?status=portal`);
});
