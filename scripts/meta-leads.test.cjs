'use strict';
// node --test scripts/meta-leads.test.cjs
// Set FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 to include the transaction and outbox tests.
// No real sheet, customer, SMTP server or relay is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fromFunctions = require('node:module').createRequire(require.resolve('../functions/package.json'));
const { initializeApp, deleteApp } = fromFunctions('firebase-admin/app');
const { getFirestore } = fromFunctions('firebase-admin/firestore');
const { ROOT, PAGE, validate, header, parse, reader, reason } = require('../functions/meta-sheets');
const { run, save, deliver, inquiryId, routeState, queue } = require('../functions/meta-leads');
const now = Date.parse('2026-12-17T19:00:00+01:00');
const route = { pageId:PAGE, formId:'12345678901234567', type:'realizace', sheetId:'x'.repeat(44),
  tab:'Poptávky', from:now-600000, campaignId:'' };
const repair = { ...route, formId:'22345678901234567', type:'servis', tab:'Servis' };
const raw = ['id','created_time','ad_id','ad_name','adset_id','adset_name','campaign_id','campaign_name',
  'form_id','form_name','is_organic','platform','co_plánujete?','v_jaké_obci_bude_zařízení?','o_jaký_objekt_jde?',
  'psč_objektu','e-mail','celé_jméno','telefonní__číslo','lead_status','Priority','cost_per_lead'];
const row = ['l:99001122334455660',new Date(now-3000).toISOString(),'ag:11111222223333334','unused',
  'as:11111222223333335','unused','c:11111222223333336','unused','f:'+route.formId,'unused',false,'fb',
  'Nádrž na dešťovou vodu','Nová Ves','Rodinný dům','012 34','contact@example.test','Jan Ukázkový',
  'p:+420900222000','CREATED','unused','never-copy-this'];
const serviceRaw = raw.slice();
serviceRaw.splice(12, 3, 'co_potřebujete?','ve_které_obci_je_čistírna?','jaký_je_typ_čistírny_nebo_co_se_při_provozu_děje?');
const serviceRow = row.slice();
serviceRow[8] = 'f:'+repair.formId;
serviceRow.splice(11, 5, 'instagram','Pravidelný servis','Nová Ves','Kontrola systému','12345');
const change = props => Object.assign(row.slice(), props);
const read = async r => r.type === 'servis' ? {raw:serviceRaw, rows:[serviceRow]} : {raw, rows:[row]};
const parseRow = (data=row, r=route, h=raw) => parse(r, header(h,r), data, now);
const id = inquiryId(parseRow().meta);

test('scheduled function uses Prague time and the website trigger leaves Meta mail untouched', async () => {
  const { syncMetaLeads, onInquiryCreated } = require('../functions');
  assert.equal(syncMetaLeads.__endpoint.scheduleTrigger.timeZone,'Europe/Prague');
  assert.equal(syncMetaLeads.__endpoint.scheduleTrigger.schedule,'* * * * *');
  const previous = process.env.SMTP_URL;
  process.env.SMTP_URL = 'unset';
  try {
    await onInquiryCreated.run({ data:{ data:()=>parseRow(), ref:{ update:()=>assert.fail('wrong mail path') } } });
  } finally {
    if (previous === undefined) delete process.env.SMTP_URL;
    else process.env.SMTP_URL = previous;
  }
});

test('route bindings are private, form-specific and unambiguous', () => {
  validate([route, repair]);
  validate([route, { ...repair, tab:route.tab, sheetId:'a'.repeat(30) }]);
  assert.throws(() => validate([]), /route-count/);
  assert.throws(() => validate([route, route]), /conflicting/);
  assert.throws(() => validate([route, {...repair,formId:route.formId}]), /conflicting/);
  assert.throws(() => validate([route, {...repair,tab:route.tab.toUpperCase()}]), /conflicting/);
  assert.throws(() => validate([{...route,pageId:'00012345'}]), /route/);
  assert.throws(() => validate([{...route,tab:"A'!X"}]), /tab-binding/);
  assert.throws(() => validate([{...route,sheetId:'../../file'}]), /sheet-binding/);
  assert.throws(() => validate([{...route,formId:1234567890123456}]), /form-binding/);
  assert.throws(() => validate([{...route,from:0}]), /activation/);
});

test('maps both Czech forms, preserves IDs and leading zeroes, strips unrelated columns', () => {
  const x = parseRow();
  assert.equal(x.source,'meta');
  assert.equal(x.status,'new');
  assert.equal(x.service,'destovka');
  assert.equal(x.serviceLabel,'Dešťová voda');
  assert.equal(x.kind,'realizace');
  assert.equal(x.location,'Nová Ves');
  assert.equal(x.postalCode,'01234');
  assert.equal(x.phone,'+420900222000');
  assert.equal(x.meta.leadId,'99001122334455660');
  assert.equal(x.meta.adsetId,'11111222223333335');
  assert.equal(x.meta.platform,'fb');
  assert.match(x.message,/Rodinný dům/);
  assert.doesNotMatch(JSON.stringify(x), /unused|never-copy-this|cost_per_lead|sheetId|Priority/);
  assert.match(id,/^meta[a-f0-9]{64}$/);
  const y = parseRow(serviceRow,repair,serviceRaw);
  assert.equal(y.kind,'pravidelny');
  assert.equal(y.service,'pravidelny_servis');
  assert.equal(y.meta.platform,'ig');
  assert.match(y.message,/Kontrola systému/);
  assert.notEqual(inquiryId(y.meta),id);
  assert.equal(parseRow(change({15:1234})).postalCode,'01234');
  assert.equal(parseRow(change({15:'chybné'})).postalCode,'');
  assert.match(parseRow(change({15:'chybné'})).message,/PSČ k ověření/);
  const optional = raw.map((v,i) => [15,18].includes(i) ? '' : v);
  assert.equal(parseRow(row,route,optional).phone,'');
  assert.equal(parseRow(row,route,optional).postalCode,'');
});

test('ignores historical, dummy, flagged and unrelated campaign submissions', () => {
  assert.equal(parseRow([]),null);
  assert.equal(parseRow(change({1:new Date(route.from-1).toISOString()})),null);
  assert.equal(parseRow(change({17:'<test lead: dummy data for celé_jméno>'})),null);
  assert.equal(parseRow(change({18:'p:<test lead: dummy data for phone_number>'})),null);
  assert.equal(parseRow([...row,true],route,[...raw,'is_test_lead']),null);
  assert.equal(parseRow(row,{...route,campaignId:'12345678'}),null);
  assert.equal(parseRow(row,{...route,campaignId:'11111222223333336'}).meta.campaignId,'11111222223333336');
});

test('blocks mismatched pages, forms, lost precision, formulas and unsafe headers', () => {
  assert.throws(() => parseRow(change({8:'f:'+repair.formId})), /form-mismatch/);
  assert.throws(() => parseRow([...row,'pg:11223344'],route,[...raw,'page_id']), /page-mismatch/);
  assert.throws(() => parseRow(change({0:2**55})), /unsafe-value/);
  assert.throws(() => parseRow(change({1:'2026-12-17'})), /timestamp/);
  assert.throws(() => parseRow(change({1:new Date(now+600000).toISOString()})), /timestamp/);
  assert.throws(() => parseRow(change({16:'a@example.test\nBcc: extra@example.test'})), /email/);
  assert.throws(() => parseRow(change({13:'=IMPORTXML()'})), /formula/);
  assert.throws(() => header([...raw,'email'],route), /duplicate-email/);
  assert.throws(() => header(raw.filter(v=>v!=='form_id'),route), /missing-form/);
  assert.throws(() => header(raw,repair), /missing/);
  assert.equal(reason(new Error('sensitive upstream message')),'unavailable');
});

test('reader requests only two ranges over fixed HTTPS and sanitizes access errors', async () => {
  const auth = {getAccessToken:async ()=>'example-token-test-only'};
  const request = async (url,opt) => {
    assert.equal(url.origin,'https://sheets.googleapis.com');
    assert.deepEqual(url.searchParams.getAll('ranges'), ["'Poptávky'!A1:AZ1","'Poptávky'!A8:AZ107"]);
    assert.equal(url.searchParams.get('valueRenderOption'),'FORMULA');
    assert.equal(opt.redirect,'error');
    return Response.json({spreadsheetId:route.sheetId, valueRanges:[{values:[raw]},{values:[row]}]});
  };
  assert.deepEqual(await reader({auth,request})(route,8),{raw,rows:[row]});
  const deny = async status => Response.json({error:{message:'do-not-log',details:[{reason:'ACCESS_TOKEN_SCOPE_INSUFFICIENT'}]}},{status});
  await assert.rejects(reader({auth,request:()=>deny(403)})(route,2),/sheet-oauth-scope/);
  await assert.rejects(reader({auth,request:()=>deny(404)})(route,2),/sheet-missing/);
  await assert.rejects(reader({auth,request:async()=>Response.json({})})(route,2),/sheet-mismatch/);
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
function withStore(title, fn) {
  test(title, {skip:!/^127\.0\.0\.1:\d+$/.test(host || '') && 'requires local Firestore emulator'}, async t => {
    const name = 'leads-'+randomUUID();
    const app = initializeApp({projectId:'demo-cista-leads'},name);
    t.after(() => deleteApp(app));
    const db = getFirestore(app,name);
    const config = (routes=[route], opts={}) => db.doc(ROOT).set({enabled:true,routes,...opts});
    await fn(db,config);
  });
}

withStore('disabled and timed preflight modes never enqueue, deliver or advance a cursor', async (db,config) => {
  let calls = 0;
  const send = async () => { calls++; };
  const clean = async () => {
    assert.equal((await db.collection('inquiries').get()).size,0);
    assert.equal((await db.collection(queue).get()).size,0);
    assert.equal((await db.doc(routeState(route)).get()).exists,false);
    assert.equal(calls,0);
  };
  assert.deepEqual(await run(db,send,{read,now}),{enabled:false});
  await config([route,repair],{enabled:false,probeUntil:now+60000});
  const stats = await run(db,send,{read,now,probeMail:async ()=>'ready'});
  assert.equal(stats.enabled,false);
  assert.equal(stats.relayReady,true);
  assert.equal(stats.routes.realizace.eligible,1);
  assert.equal(stats.routes.servis.postalCode,true);
  await assert.rejects(run(db,send,{read,now,probeMail:async ()=>'unavailable'}), /mail\/probe/);
  assert.deepEqual(await run(db,send,{read,now:now+60001}),{enabled:false});
  await clean();
});

withStore('both forms deliver once, reordered columns and deleted records never trigger another send', async (db,config) => {
  await config([route,repair]);
  const sent = [];
  const send = async ({id,role,inquiry}) => { sent.push([id,role,inquiry.postalCode]); return 'sent'; };
  const stats = await run(db,send,{read,now});
  assert.equal(stats.sent,4);
  assert.equal(sent.filter(([key])=>key===id).length,2);
  assert.equal(sent.filter(([,role])=>role==='confirm').length,2);
  const target = db.doc('inquiries/'+id);
  const saved = (await target.get()).data();
  assert.equal(saved.mail.confirm,'sent');
  assert.equal(saved.mail.notify,'sent');
  assert.equal(saved.source,'meta');
  assert.equal(saved.createdAt.toMillis()>0,true);
  await target.delete();
  const extra = async route => {
    const data = await read(route);
    return {raw:['another status',...data.raw], rows:data.rows.map(x=>['new',...x])};
  };
  const again = await run(db,send,{read:extra,now:now+60000});
  assert.equal(again.sent,0);
  assert.equal(sent.length,4);
  assert.equal((await target.get()).exists,false);
});

withStore('transactional deduplication separates same-named municipalities by postal code', async db => {
  const x = parseRow();
  const results = await Promise.all([save(db,x,now),save(db,x,now)]);
  assert.deepEqual(results.sort(),['created','existing']);
  assert.equal(await save(db,parseRow(change({0:'l:999999999991'})),now),'duplicate');
  assert.equal(await save(db,parseRow(change({0:'l:999999999992',15:'987 65'})),now),'created');
  assert.equal((await db.collection('inquiries').get()).size,2);
  assert.equal((await db.collection(queue).get()).size,4);
});

withStore('retry uses only the failed role even if Sheets is offline and never logs recipient details', async (db,config) => {
  await config();
  const attempts = [];
  const send = async ({role}) => {
    attempts.push(role);
    if (role==='confirm' && attempts.filter(a=>a==='confirm').length === 1) throw Error('contact@example.test');
    return 'sent';
  };
  await assert.rejects(run(db,send,{read,now}), /mail\/attention/);
  const last = db.doc(ROOT+'/health/current');
  assert.doesNotMatch(JSON.stringify((await last.get()).data()),/contact@example/);
  assert.equal((await run(db,send,{read,now:now+1000})).sent,0);
  const failed = async () => { throw Error('contact@example.test'); };
  await assert.rejects(run(db,send,{read:failed,now:now+61000}), /realizace\/unavailable/);
  assert.equal(attempts.filter(x=>x==='confirm').length,2);
  assert.equal(attempts.filter(x=>x==='notify').length,1);
  const saved = (await db.doc('inquiries/'+id).get()).data();
  assert.equal(saved.mail.confirm,'sent');
  assert.equal(saved.mail.notify,'sent');
  assert.doesNotMatch(JSON.stringify((await last.get()).data()),/contact@example/);
});

withStore('a malformed lead is revisited after later valid submissions have been delivered', async (db,config) => {
  await config();
  const rows = [change({16:'invalid'}),row,[],[],[],[]];
  const read = async (_,n)=>({raw,rows:rows.slice(n-2)});
  const send = async ()=>'sent';
  await assert.rejects(run(db,send,{read,now}), /invalid-rows/);
  const state = db.doc(routeState(route));
  assert.deepEqual((await state.get()).data().failedRows,[2]);
  assert.equal((await db.collection('inquiries').get()).size,1);
  rows[0] = change({0:'l:999999999993',15:'333 22'});
  assert.equal((await run(db,send,{read,now:now+60000})).sent,2);
  assert.deepEqual((await state.get()).data().failedRows,[]);
  assert.equal((await db.collection('inquiries').get()).size,2);
});

withStore('leases prevent concurrent delivery and unrelated web records cannot activate mail', async db => {
  const data = parseRow();
  await save(db,data,now);
  const calls = [];
  const send = async ({role})=>{ calls.push(role); return 'sent'; };
  const confirm = db.doc(queue+'/'+id+'-confirm');
  await Promise.all([deliver(db,confirm,send,now),deliver(db,confirm,send,now)]);
  assert.deepEqual(calls,['confirm']);
  await db.doc('inquiries/'+id).update({source:'web'});
  const notify = db.doc(queue+'/'+id+'-notify');
  assert.equal(await deliver(db,notify,send,now),'skipped');
  assert.equal((await notify.get()).data().state,'cancelled');
  assert.deepEqual(calls,['confirm']);
});
