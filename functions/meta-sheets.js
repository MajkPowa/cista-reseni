'use strict';

// Private bindings. Never copy a spreadsheet ID, a row or a Google error into a log or an inquiry.
const { GoogleAuth } = require('google-auth-library');
const { SERVICE_LABELS } = require('./mail');

const ROOT = 'system/metaLeads';
const PAGE = '1444778252060266';
const PROFILE = '61597728144738';
const validId = value => typeof value === 'string' && /^[1-9]\d{4,24}$/.test(value);
class ImportError extends Error {}
function check(ok, code) { if (!ok) throw new ImportError(code); }
const reason = error => error instanceof ImportError ? error.message : 'unavailable';
function validate(routes) {
  check(Array.isArray(routes) && routes.length > 0 && routes.length <= 2, 'route-count');
  for (const [i,r] of routes.entries()) {
    check(r && r.pageId === PAGE && ['realizace', 'servis'].includes(r.type), 'route');
    check(validId(r.formId) && (!r.campaignId || validId(r.campaignId)), 'form-binding');
    check(typeof r.sheetId === 'string' && /^[a-zA-Z0-9_-]{20,128}$/.test(r.sheetId), 'sheet-binding');
    check(typeof r.tab === 'string' && /^[\p{L}\p{N} ()_.,-]{1,90}$/u.test(r.tab), 'tab-binding');
    check(Number.isSafeInteger(r.from) && r.from >= Date.UTC(2026, 11, 1), 'activation');
    check(!routes.slice(0,i).some(other => (
      other.type === r.type || other.formId === r.formId ||
      (other.sheetId === r.sheetId && other.tab.toLowerCase() === r.tab.toLowerCase()))), 'conflicting-bindings');
  }
}

const normalize = x => String(x ?? '').trim().normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

// Use named fields, not positions. Added workflow columns such as Priority do not affect the mapping.
const fields = {
  lead: ['id','lead_id','leadgen_id'], time: ['created_time','created_at'], page: ['page_id','pageid'],
  form: ['form_id','formid'], ad: ['ad_id'], adset: ['adset_id'], campaign: ['campaign_id'],
  platform: ['platform'], test: ['is_test','test_lead','is_test_lead'],
  name: ['full_name','cele_jmeno','jmeno_a_prijmeni','jmeno'],
  email: ['email','e_mail','e_mailova_adresa','emailova_adresa','email_address'],
  phone: ['phone_number','phone','telefonni_cislo','telefon','mobil'],
  postalCode: ['psc_objektu','psc_objektu_5_cislic','psc','zip','zip_code','postal_code','postovni_smerovaci_cislo','psc_obce','psc_mista_realizace'],
  location: ['location','obec','obec_objektu','obec_stavby','obec_instalace','obec_realizace','city','mesto'],
  plan: ['co_planujete','co_chcete_resit','zamer'], site: ['v_jake_obci_bude_zarizeni'],
  object: ['o_jaky_objekt_jde','typ_objektu','objekt'],
  care: ['co_potrebujete','typ_servisu'], plant: ['ve_ktere_obci_je_cistirna'],
  problem: ['jaky_je_typ_cistirny_nebo_co_se_pri_provozu_deje','typ_cistirny_nebo_popis_problemu','typ_cistirny','popis_problemu']
};
const aliases = new Map(Object.entries(fields).flatMap(([key, names]) => names.map(name => [name, key])));
function header(raw, route) {
  check(Array.isArray(raw), 'missing-header');
  const indices = {};
  raw.forEach((value, i) => {
    const key = aliases.get(normalize(value));
    if (!key) return;
    check(!(key in indices), 'duplicate-' + key);
    indices[key] = i;
  });
  const primary = route.type === 'realizace' ? 'site' : 'plant';
  if (primary in indices) indices.location = indices[primary];
  const required = ['lead','time','form','name','email','location',
    ...(route.type === 'realizace' ? ['plan','object'] : ['care','problem'])];
  if (route.campaignId) required.push('campaign');
  for (const key of required) check(key in indices, 'missing-' + key);
  return indices;
}

const offers = {
  realizace: {
    domovni_cov: 'cov', cov_pro_firmu_nebo_obec: 'cov_firmy', nadrz_na_destovou_vodu: 'destovka',
    cov_i_nadrz: 'komplex', potrebuji_poradit: 'poradit'
  },
  servis: {
    pravidelny_servis: 'pravidelny_servis', kontrola_nebo_oprava: 'servis',
    zprovozneni_ci_nastaveni: 'zprovozneni', potrebuji_poradit: 'poradit'
  }
};
function parse(route, ix, row, now = Date.now()) {
  check(Array.isArray(row), 'row');
  if (!row.some(x => String(x ?? '').trim())) return null;
  function get(key) {
    const val = row[ix[key]];
    if (val == null || val === '') return '';
    check(typeof val === 'string' || typeof val === 'boolean' || Number.isSafeInteger(val), 'unsafe-value');
    const text = String(val).trim();
    check(!text.startsWith('='), 'formula');
    return text;
  }
  function id(key, prefix, optional = false) {
    const value = get(key).replace(prefix, '');
    if (!value && optional) return '';
    check(validId(value), 'invalid-' + key);
    return value;
  }
  const created = get('time');
  check(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/.test(created), 'timestamp');
  const submittedAt = Date.parse(created);
  check(Number.isFinite(submittedAt) && submittedAt <= now + 300000, 'timestamp');
  if (submittedAt < route.from) return null;
  if ('page' in ix) check([PAGE, PROFILE].includes(id('page', /^(?:p|page|pg):/i)), 'page-mismatch');
  check(id('form', /^f:/i) === route.formId, 'form-mismatch');
  // Meta's test tool may write a genuine e-mail address alongside dummy answers.
  if (/^(true|1|yes|ano)$/i.test(get('test')) || Object.keys(ix).some(key =>
    /^(?:p:\s*)?<?test lead:\s*dummy data for /i.test(get(key)))) return null;
  const campaignId = id('campaign', /^c:/i, !route.campaignId);
  if (route.campaignId && route.campaignId !== campaignId) return null;
  const name = get('name').replace(/\s+/g,' '), location = get('location').replace(/\s+/g,' ');
  const email = get('email');
  check(/^[^@,;:<>\s"\\]+@[\p{L}0-9.-]+\.[\p{L}0-9-]{2,}$/u.test(email) && email.length <= 200, 'email');
  check(name.length > 0 && name.length <= 100 && location.length > 0 && location.length <= 120, 'contact');
  const phone = get('phone').replace(/^p:\s*/i, '').replace(/\s+/g,' ').slice(0,40);
  const rawZip = get('postalCode').replace(/\s+/g,'');
  const zip = typeof row[ix.postalCode] === 'number' ? rawZip.padStart(5,'0') : rawZip;
  const postalCode = /^\d{5}$/.test(zip) ? zip : '';
  const isService = route.type === 'servis';
  const need = get(isService ? 'care' : 'plan');
  const description = get(isService ? 'problem' : 'object');
  check(need.length > 0 && description.length > 0, 'answers');
  const service = Object.hasOwn(offers[route.type], normalize(need))
    ? offers[route.type][normalize(need)] : (isService ? 'servis' : 'poradit');
  const kind = service === 'pravidelny_servis' ? 'pravidelny' : route.type;
  // Preserve a mistyped postal code for staff review instead of discarding the whole lead.
  const message = [need, (isService ? 'Zařízení a provoz — ' : 'Objekt — ') + description,
    rawZip && !postalCode ? 'PSČ k ověření — ' + get('postalCode').slice(0,30) : ''].filter(Boolean).join('\n').slice(0,2000);
  const platform = new Map([['facebook','fb'],['fb','fb'],['instagram','ig'],['ig','ig']]).get(normalize(get('platform'))) || '';
  return {
    service, serviceLabel: SERVICE_LABELS[service], kind, location, postalCode, name, email, phone, message,
    status: 'new', source: 'meta', attachments: [],
    meta: { pageId: PAGE, formId: route.formId, leadId: id('lead', /^l:/i), campaignId, platform,
      adId: id('ad', /^ag?:/i, true), adsetId: id('adset', /^as:/i, true), submittedAt }
  };
}

function reader({ auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] }), request = fetch } = {}) {
  return async (route, first) => {
    const u = new URL('https://sheets.googleapis.com/v4/spreadsheets/' + route.sheetId + '/values:batchGet');
    for (const range of ['A1:AZ1','A'+first+':AZ'+(first+99)]) u.searchParams.append('ranges', "'" + route.tab + "'!" + range);
    u.searchParams.set('valueRenderOption', 'FORMULA');
    u.searchParams.set('majorDimension', 'ROWS');
    const token = await auth.getAccessToken().catch(() => null);
    check(typeof token === 'string' && token.length > 20, 'reader-identity');
    const result = await request(u, { headers:{ Authorization: 'Bearer '+token }, redirect:'error', signal:AbortSignal.timeout(15000) });
    if (result.status === 403) {
      const body = await result.json().catch(() => null);
      const info = body?.error?.details;
      const missingScope = Array.isArray(info) && info.some(x => x?.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT');
      throw new ImportError(missingScope ? 'sheet-oauth-scope' : 'sheet-access');
    }
    check(result.status !== 401, 'reader-identity');
    check(result.status !== 404, 'sheet-missing');
    check(result.status !== 400, 'sheet-range');
    check(result.status !== 429, 'sheet-quota');
    check(result.ok, 'sheet-unavailable');
    const data = await result.json();
    check(data.spreadsheetId === route.sheetId && data.valueRanges?.length === 2, 'sheet-mismatch');
    const [head,page] = data.valueRanges;
    return { raw:head.values?.[0], rows:page.values || [] };
  };
}

module.exports={ ROOT, PAGE, validate, header, parse, reader, check, reason };
