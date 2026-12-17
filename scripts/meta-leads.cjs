#!/usr/bin/env node
'use strict';
// Run from the repository root with operator ADC. Only --apply writes a binding.
// The IDs and tab names are stored in the private Firestore system collection, never in dist.
const { createRequire } = require('node:module');
const fromFunctions = createRequire(require.resolve('../functions/package.json'));
const { initializeApp, deleteApp } = fromFunctions('firebase-admin/app');
const { getFirestore } = fromFunctions('firebase-admin/firestore');
const { ROOT, PAGE, validate, reason } = require('../functions/meta-sheets');
const { routeState, queue } = require('../functions/meta-leads');
const projectId = 'cista-reseni-20261112';
const usage = [
  'node scripts/meta-leads.cjs status',
  'node scripts/meta-leads.cjs bind realizace|servis FORM_ID SPREADSHEET_ID "TAB" "YYYY-MM-DDTHH:mm:ss+01:00" [CAMPAIGN_ID] [--apply]',
  'node scripts/meta-leads.cjs probe|enable|pause [--apply]'
].join('\n');

async function main(args) {
  if (!args.length || args[0] === '--help') return console.log(usage);
  const apply = args.at(-1) === '--apply';
  if (apply) args.pop();
  const cmd = args.shift();
  if (process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST) throw Error('emulator');
  const app = initializeApp({ projectId });
  try {
    const db = getFirestore(app);
    const ref = db.doc(ROOT);
    if (cmd === 'status' && !args.length && !apply) {
      const current = (await ref.get()).data();
      const last = (await db.doc(ROOT + '/health/current').get()).data();
      const readers = [];
      for (const route of current?.routes || []) {
        const state = (await db.doc(routeState(route)).get()).data();
        readers.push({ type:route.type, from:new Date(route.from).toISOString(),
          campaignFilter:!!route.campaignId, ...state, signature:undefined });
      }
      const deliveries = {};
      for (const state of ['sent','pending','sending','retry','review','cancelled']) {
        deliveries[state] = (await db.collection(queue).where('state','==',state).count().get()).data().count;
      }
      console.log(JSON.stringify({ enabled:current?.enabled===true, probing:current?.probeUntil>Date.now(), readers, last, deliveries }, null, 2));
      return;
    }
    const previous = await ref.get();
    const config = previous.data() || { enabled:false, routes:[] };
    config.probeUntil = 0;
    if (cmd === 'bind' && [5,6].includes(args.length)) {
      if (config.enabled) throw Error('pause-first');
      const [type, formId, sheetId, tab, from, campaignId = ''] = args;
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(from)) throw Error('invalid-from');
      const newRoute = { type, pageId:PAGE, formId, sheetId, tab, from:Date.parse(from), campaignId };
      config.routes = [...config.routes.filter(r => r.type !== type), newRoute];
    } else if (cmd === 'probe' && !args.length) {
      if (config.enabled) throw Error('pause-first');
      config.probeUntil = Date.now() + 180000;
    } else if (['pause','enable'].includes(cmd) && !args.length) {
      config.enabled = cmd === 'enable';
    } else throw Error('usage');
    if (cmd !== 'pause') validate(config.routes);
    if (apply) {
      if (previous.exists) await ref.update(config, { lastUpdateTime:previous.updateTime });
      else await ref.create(config);
    }
    console.log(JSON.stringify({ applied:apply, enabled:config.enabled, probing:config.probeUntil>Date.now(),
      routes:config.routes.map(r => ({ type:r.type, from:new Date(r.from).toISOString(), campaignFilter:!!r.campaignId })) }));
  } finally { await deleteApp(app); }
}
main(process.argv.slice(2)).catch(error => {
  const local = ['usage','invalid-from','pause-first','emulator'].includes(error.message);
  console.error('Meta configuration failed', local ? error.message : reason(error));
  if (error.message === 'usage') console.error(usage);
  process.exitCode = 1;
});
