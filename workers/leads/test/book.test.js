import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';

const SITE = 'https://samsquaredsoftwares.com';
const ENDPOINT = SITE + '/api/lead';
const TOKEN = 'pat-eu1-test-token-000';

let seq = 0;
function uniq() {
  seq += 1;
  return { ip: `198.51.100.${seq}`, email: `book${seq}@venue.test` };
}

function booking(overrides = {}) {
  return {
    name: 'Thandi Nkosi',
    email: 'thandi@venue.test',
    phone: '+27 82 000 0000',
    venue: 'Rooftop Lounge',
    venue_type: 'Nightclub / lounge',
    interest: 'SAMePOS Dashboard',
    preferred_date: '2026-11-20',
    preferred_time: 'Morning (09:00 - 12:00)',
    message: 'Three bars, about 600 guests on a Saturday.',
    _honey: '',
    ...overrides,
  };
}

function formData(values) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(values)) fd.append(key, value);
  return fd;
}

async function send(values, { ip, db = env.DB, token = TOKEN } = {}) {
  const request = new Request(ENDPOINT, {
    method: 'POST',
    headers: { Origin: SITE, Referer: SITE + '/book', 'CF-Connecting-IP': ip },
    body: formData(values),
  });
  const testEnv = {
    DB: db,
    LEAD_LIMITER: env.LEAD_LIMITER,
    ALLOWED_ORIGINS: env.ALLOWED_ORIGINS,
    HUBSPOT_TOKEN: token,
  };
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

// Fake HubSpot that remembers contacts and deals. fail(method, path) can
// return a Response to make one call fail.
let hubspot;
let crm;
function hubspotOk() {
  crm = { contacts: new Map(), deals: [], fail: () => null };
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    const method = init.method || 'GET';
    const failed = crm.fail(method, pathname);
    if (failed) return failed;
    const body = init.body ? JSON.parse(init.body) : null;
    if (method === 'POST' && pathname === '/crm/v3/objects/contacts') {
      if (crm.contacts.has(body.properties.email)) return new Response('{}', { status: 409 });
      const id = String(501 + crm.contacts.size);
      crm.contacts.set(body.properties.email, { id, properties: body.properties });
      return Response.json({ id }, { status: 201 });
    }
    if (method === 'GET' && pathname.startsWith('/crm/v3/objects/contacts/')) {
      const { id } = crm.contacts.get(decodeURIComponent(pathname.split('/').pop()));
      const results = crm.deals.filter((d) => d.contact === id).map((d) => ({ id: d.id }));
      return Response.json({ id, ...(results.length && { associations: { deals: { results } } }) });
    }
    if (pathname === '/crm/v3/objects/deals/batch/read') {
      const ids = body.inputs.map((i) => i.id);
      return Response.json({ results: crm.deals.filter((d) => ids.includes(d.id)) });
    }
    if (method === 'POST' && pathname === '/crm/v3/objects/deals') {
      const id = String(901 + crm.deals.length);
      crm.deals.push({
        id,
        contact: body.associations[0].to.id,
        properties: { ...body.properties, createdate: new Date().toISOString() },
      });
      return Response.json({ id }, { status: 201 });
    }
    return new Response('unexpected', { status: 500 });
  });
}
function call(path) {
  return hubspot.mock.calls.find(([url]) => String(url).endsWith(path));
}
const dealsDown = (method, path) =>
  (method === 'POST' && path === '/crm/v3/objects/deals' ? new Response('{}', { status: 502 }) : null);
const row = (email) => env.DB.prepare('SELECT * FROM leads WHERE email = ?1').bind(email).first();
const brokenDb = { prepare() { return { bind() { return { run() { throw new Error('D1_ERROR: no such table'); } }; } }; } };

// Ages the rows past the grace period, then runs the cron.
async function cron(token = TOKEN) {
  await env.DB.prepare("UPDATE leads SET created_at = datetime(created_at, '-20 minutes')").run();
  await worker.scheduled({}, { DB: env.DB, HUBSPOT_TOKEN: token });
}

beforeEach(() => {
  hubspot = hubspotOk();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('/book submissions', () => {
  it('stores every booking field in D1', async () => {
    const { ip, email } = uniq();
    const res = await send(booking({ email }), { ip });

    expect(res.status).toBe(204);
    const row = await env.DB.prepare('SELECT * FROM leads WHERE email = ?1').bind(email).first();
    expect(row).toMatchObject({
      phone: '+27 82 000 0000',
      venue_type: 'Nightclub / lounge',
      preferred_date: '2026-11-20',
      preferred_time: 'Morning (09:00 - 12:00)',
      source: '/book',
    });
  });

  it('creates the contact, then opens a deal linked to it', async () => {
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });

    const [, contactInit] = call('/objects/contacts');
    expect(contactInit.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(contactInit.body)).toEqual({
      properties: { email, firstname: 'Thandi', lastname: 'Nkosi', company: 'Rooftop Lounge', phone: '+27 82 000 0000' },
    });

    const deal = JSON.parse(call('/crm/v3/objects/deals')[1].body);
    expect(deal.properties).toMatchObject({
      dealname: 'Demo request | Rooftop Lounge',
      pipeline: 'default',
      dealstage: 'appointmentscheduled',
    });
    expect(deal.properties.description).toContain('Interested in: SAMePOS Dashboard');
    expect(deal.properties.description).toContain('Preferred demo: 2026-11-20, Morning (09:00 - 12:00)');
    expect(deal.associations).toEqual([{
      to: { id: '501' },
      types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }],
    }]);
  });

  it('names the deal after the person when no venue is given, and sends no empty fields', async () => {
    const { ip, email } = uniq();
    await send(booking({ email, name: 'Cher', venue: '', phone: '' }), { ip });

    const props = JSON.parse(call('/objects/contacts')[1].body).properties;
    expect(props).toEqual({ email, firstname: 'Cher' });
    expect(JSON.parse(call('/crm/v3/objects/deals')[1].body).properties.dealname).toBe('Demo request | Cher');
  });

  it('does not open a second deal for a double submit', async () => {
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });
    await send(booking({ email }), { ip });

    const deals = hubspot.mock.calls.filter(([url]) => String(url).endsWith('/crm/v3/objects/deals'));
    expect(deals).toHaveLength(1);
  });

  it('makes no HubSpot calls when the token is not set', async () => {
    const { ip, email } = uniq();
    // null, not undefined: undefined would fall back to the default token.
    const res = await send(booking({ email }), { ip, token: null });

    expect(res.status).toBe(204);
    expect(hubspot).not.toHaveBeenCalled();
  });

  it('still answers 204 and skips the deal when the contact cannot be created', async () => {
    hubspot.mockImplementation(async () => new Response('{}', { status: 401 }));
    const { ip, email } = uniq();
    const res = await send(booking({ email }), { ip });

    expect(res.status).toBe(204);
    expect(hubspot).toHaveBeenCalledTimes(1);
  });

  it('never logs the token, even when HubSpot is unreachable', async () => {
    hubspot.mockRejectedValue(new TypeError(`fetch failed with Bearer ${TOKEN}`));
    const logs = vi.spyOn(console, 'log');
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });

    const out = logs.mock.calls.flat().join('\n');
    expect(out).toContain('hubspot.failed');
    expect(out).not.toContain(TOKEN);
  });

  it('keeps the lead in HubSpot when D1 is down', async () => {
    const broken = { prepare() { return { bind() { return { run() { throw new Error('D1_ERROR: no such table'); } }; } }; } };
    const { ip, email } = uniq();
    const res = await send(booking({ email }), { ip, db: broken });

    expect(res.status).toBe(204);
    expect(call('/crm/v3/objects/deals')).toBeTruthy();
  });

  it('answers 503 when D1 is down and HubSpot fails too', async () => {
    hubspot.mockImplementation(async () => new Response('{}', { status: 500 }));
    const broken = { prepare() { return { bind() { return { run() { throw new Error('D1_ERROR: no such table'); } }; } }; } };
    const { ip, email } = uniq();
    const res = await send(booking({ email }), { ip, db: broken });

    expect(res.status).toBe(503);
  });

  it.each([
    ['preferred_date', '2026-11-27'],
    ['preferred_time', 'Afternoon (12:00 - 15:00)'],
    ['phone', '+27 83 111 1111'],
    ['venue', 'Other Lounge'],
    ['venue_type', 'Restaurant'],
    ['interest', 'Full POS'],
  ])('keeps a second booking that changes only %s', async (field, value) => {
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });
    await send(booking({ email, [field]: value }), { ip });

    const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM leads WHERE email = ?1').bind(email).first();
    expect(n).toBe(2);
    expect(crm.deals).toHaveLength(2);
  });

  it('never edits an existing contact, and puts the new details on the deal', async () => {
    const { ip, email } = uniq();
    const original = { email, firstname: 'Real', phone: '011 000 0000' };
    crm.contacts.set(email, { id: '77', properties: original });
    await send(booking({ email }), { ip });

    expect(crm.contacts.get(email).properties).toEqual(original);
    expect(hubspot.mock.calls.every(([, init]) => ['GET', 'POST'].includes(init.method))).toBe(true);
    expect(crm.deals[0].contact).toBe('77');
    expect(crm.deals[0].properties.description).toContain('Name: Thandi Nkosi');
    expect(crm.deals[0].properties.description).toContain('Phone: +27 82 000 0000');
  });

  it('opens one deal when D1 is down and the visitor retries, and none extra once D1 is back', async () => {
    const { ip, email } = uniq();
    await send(booking({ email }), { ip, db: brokenDb });
    await send(booking({ email }), { ip, db: brokenDb });
    await send(booking({ email }), { ip });

    expect(crm.deals).toHaveLength(1);
    expect((await row(email)).hubspot_status).toBe('done');
  });

  it.each([
    ['5-page 3D website (R30,000)', 'Website quote'],
    ['9-page 3D website + marketing (R40,000)', 'Website quote'],
    ['3D landing page (R12,000)', 'Website quote'],
    ['Full POS', 'Enquiry'],
    ['Just exploring', 'Enquiry'],
  ])('names a contact-form lead for "%s" a %s', async (interest, label) => {
    const { ip, email } = uniq();
    await send({ name: 'Ada', email, venue: 'Cafe', interest, message: 'Hi' }, { ip });

    expect(crm.deals[0].properties.dealname).toBe(`${label} | Cafe`);
  });

  it.each(['2026-02-31', '2026-13-01', '2027-02-29', '2026-00-10'])('rejects the impossible date %s', async (date) => {
    const { ip, email } = uniq();
    const res = await send(booking({ email, preferred_date: date }), { ip });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_date', field: 'preferred_date' });
  });

  it('accepts a real leap day', async () => {
    const { ip, email } = uniq();
    expect((await send(booking({ email, preferred_date: '2028-02-29' }), { ip })).status).toBe(204);
  });

  it.each([
    ['phone', { phone: 'call me maybe' }, 'invalid_phone'],
    ['preferred_date', { preferred_date: '20/11/2026' }, 'invalid_date'],
    ['venue_type', { venue_type: 'x'.repeat(101) }, 'field_too_long'],
  ])('rejects a bad %s', async (field, override, error) => {
    const { ip, email } = uniq();
    const res = await send(booking({ email, ...override }), { ip });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error, field });
    expect(hubspot).not.toHaveBeenCalled();
  });
});

describe('HubSpot retries', () => {
  beforeEach(() => env.DB.prepare('DELETE FROM leads').run());

  it('retries a failed sync from the cron until the deal exists', async () => {
    crm.fail = dealsDown;
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });
    expect(await row(email)).toMatchObject({ hubspot_status: 'pending', hubspot_attempts: 1 });

    crm.fail = () => null;
    await cron();
    expect(crm.deals).toHaveLength(1);
    expect(await row(email)).toMatchObject({ hubspot_status: 'done', hubspot_attempts: 2 });

    await cron();
    expect(crm.deals).toHaveLength(1);
  });

  it('does not duplicate the deal when only the "done" mark was lost', async () => {
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });
    await env.DB.prepare("UPDATE leads SET hubspot_status = 'pending'").run();
    await cron();

    expect(crm.deals).toHaveLength(1);
    expect((await row(email)).hubspot_status).toBe('done');
  });

  it('gives up after 10 attempts and keeps the lead', async () => {
    crm.fail = dealsDown;
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });
    for (let i = 0; i < 12; i++) await cron();

    expect(await row(email)).toMatchObject({ hubspot_status: 'failed', hubspot_attempts: 10 });
  });

  it('leaves a fresh lead to the sync that is already running', async () => {
    crm.fail = dealsDown;
    const { ip, email } = uniq();
    await send(booking({ email }), { ip });
    hubspot.mockClear();
    await worker.scheduled({}, { DB: env.DB, HUBSPOT_TOKEN: TOKEN });

    expect(hubspot).not.toHaveBeenCalled();
  });

  it('does not queue leads stored without a token, and the cron does nothing without one', async () => {
    const { ip, email } = uniq();
    await send(booking({ email }), { ip, token: null });
    await cron(null);
    await cron();

    expect((await row(email)).hubspot_status).toBeNull();
    expect(hubspot).not.toHaveBeenCalled();
  });
});
