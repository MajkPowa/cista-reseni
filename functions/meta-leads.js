'use strict';

// This scheduled worker consumes only the private, explicitly activated Google Sheets routes.
// Importing a CRM contact or creating a public website inquiry cannot enqueue a Meta e-mail.
const { createHash } = require('node:crypto');
const { FieldValue } = require('firebase-admin/firestore');
const { ROOT, PAGE, validate, header, parse, reader, check, reason } = require('./meta-sheets');

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const roles = ['notify', 'confirm'];
const queue = ROOT + '/queue';
const routeState = r => ROOT + '/readers/' + hash([r.type, r.pageId, r.formId, r.sheetId, r.tab, r.from, r.campaignId || '']);
const mapping = ix => hash(Object.keys(ix).sort());
const inquiryId = meta => 'meta' + hash([meta.pageId, meta.formId, meta.leadId]);
const normalized = s => s.trim().replace(/\s+/g,' ').toLowerCase().normalize('NFC');
const contentKey = row => hash([row.meta.formId, row.service, normalized(row.email), normalized(row.name),
  row.phone.replace(/\s+/g,''), normalized(row.location), row.postalCode, normalized(row.message)]);

async function save(db, data, now) {
  const id = inquiryId(data.meta);
  const marker = db.doc(ROOT + '/seen/' + id);
  const inquiry = db.doc('inquiries/' + id);
  const repeat = db.doc(ROOT + '/recent/' + contentKey(data));
  return db.runTransaction(async tx => {
    // The marker survives deletion of an inquiry and later reordering of the source sheet.
    if ((await tx.get(marker)).exists) return 'existing';
    const recent = (await tx.get(repeat)).data();
    const duplicate = recent && Math.abs(recent.at - data.meta.submittedAt) <= 86400000;
    if (duplicate) {
      tx.create(marker, { at: now, duplicateOf: recent.id });
      return 'duplicate';
    }
    tx.create(marker, { at:now });
    tx.set(repeat, { at:data.meta.submittedAt, id });
    tx.create(inquiry, { ...data, createdAt:FieldValue.serverTimestamp(),
      mail:{ notify:'pending', confirm:'pending', at:FieldValue.serverTimestamp() } });
    for (const role of roles) {
      tx.create(db.doc(queue + '/' + id + '-' + role), { id, role, attempts:0, state:'pending', due:now });
    }
    return 'created';
  });
}

async function poll(db, route, { read, persist = save, now = Date.now() }) {
  const state = db.doc(routeState(route));
  const prior = (await state.get()).data();
  const next = prior?.next || 2;
  const first = Math.max(2, next - 3);
  const { raw, rows } = await read(route, first);
  const ix = header(raw, route);
  // Only watch mapped fields. Meta sometimes appends ancillary workflow columns.
  const signature = mapping(ix);
  check(!prior?.signature || prior.signature === signature, 'mapping-changed');
  check(Array.isArray(rows) && rows.length <= 100 && first + rows.length >= next, 'rows-removed');

  const counts = { created:0, existing:0, duplicate:0, ignored:0, failed:0 };
  const failed = new Set(prior?.failedRows || []);
  const issues = new Set();
  async function handle(row, n) {
    try {
      const record = parse(route, ix, row, now);
      const result = record ? await persist(db, record, now) : 'ignored';
      check(Object.hasOwn(counts, result), 'unrecognized-result');
      counts[result]++;
      failed.delete(n);
    } catch (error) {
      failed.add(n);
      issues.add(reason(error));
    }
  }
  for (const [i,row] of rows.entries()) await handle(row, i + first);

  // Revisit old malformed rows after new submissions. One bad lead cannot block the next page.
  const backlog = [...failed].filter(n => n < first).sort((a,b) => a - b);
  let retried = prior?.retried || 0;
  if (backlog.length) {
    const start = backlog.find(n => n > retried) || backlog[0];
    const retry = await read(route, start);
    check(mapping(header(retry.raw, route)) === signature, 'mapping-changed');
    for (const n of backlog.filter(n => n < start+100 && n >= start)) {
      retried = n;
      if (!retry.rows[n-start]) issues.add('rows-removed');
      else await handle(retry.rows[n-start], n);
    }
  }
  counts.failed = failed.size;
  await state.set({ next:first+rows.length, signature, counts, retried, failedRows:[...failed],
    issues:[...issues], checkedAt:now, success:failed.size===0 });
  return counts;
}

// A lease and a per-role idempotency key on the relay protect against retries and lost HTTP replies.
async function deliver(db, ref, send, now) {
  const job = await db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    if (!current || current.due == null || current.due > now) return null;
    const { id, role } = current;
    check(/^meta[a-f0-9]{64}$/.test(id) && roles.includes(role) && ref.id === id+'-'+role, 'invalid-job');
    const inquiry = (await tx.get(db.doc('inquiries/' + id))).data();
    if (!inquiry || inquiry.source !== 'meta' || inquiry.meta?.pageId !== PAGE || inquiryId(inquiry.meta) !== id) {
      tx.set(ref, { id, role, state:'cancelled', at:now });
      return null;
    }
    if (inquiry.mail?.[role] === 'sent') {
      tx.set(ref, { id, role, state:'sent', at:now });
      return null;
    }
    const attempts = current.attempts + 1;
    tx.update(ref, { attempts, state:'sending', due:now + 5*60000 });
    return { id, role, attempts, inquiry };
  });
  if (!job) return 'skipped';
  const { id, role, attempts, inquiry } = job;
  let sent;
  try {
    sent = await send({ id, role, inquiry }) === 'sent';
  } catch {
    // Do not store or log exceptions containing a URL, response body or recipient data.
    sent = false;
  }
  const state = sent ? 'sent' : attempts < 12 ? 'retry' : 'review';
  await db.runTransaction(async tx => {
    const target = db.doc('inquiries/' + id);
    const current = (await tx.get(ref)).data();
    if (current?.attempts !== attempts || current.state !== 'sending') return;
    if ((await tx.get(target)).exists) {
      tx.update(target, { ['mail.'+role]:sent ? 'sent' : 'error', 'mail.at':FieldValue.serverTimestamp() });
    }
    const next = { id, role, attempts, state, at:now };
    if (state === 'retry') next.due = now + Math.min(60, 2 ** (attempts-1)) * 60000;
    tx.set(ref, next);
  });
  return state;
}

// A timed preflight runs under the actual worker identity with the pipeline disabled.
// It only records aggregate diagnostics. It never advances cursors or processes the outbox.
async function probe(route, read, now) {
  const { raw, rows } = await read(route, 2);
  const ix = header(raw, route);
  const counts = { postalCode:'postalCode' in ix, phone:'phone' in ix, eligible:0, ignored:0, failed:0 };
  const errors = new Set();
  for (const row of rows) {
    try {
      if (parse(route, ix, row, now)) counts.eligible++;
      else counts.ignored++;
    } catch (error) {
      counts.failed++;
      errors.add(reason(error));
    }
  }
  return { ...counts, errors:[...errors] };
}

async function run(db, send, { read = reader(), now = Date.now(), persist = save, probeMail } = {}) {
  const cfg = (await db.doc(ROOT).get()).data();
  const enabled = cfg?.enabled === true;
  if (!enabled && !(cfg?.probeUntil > now)) return { enabled:false };
  const report = { enabled, checkedAt:now, routes:{}, sent:0, retry:0, review:0, skipped:0, issues:[] };
  validate(cfg.routes);
  if (!enabled) {
    try { report.relayReady = await probeMail() === 'ready'; }
    catch { report.relayReady = false; }
    if (!report.relayReady) report.issues.push('mail/probe');
  }
  for (const route of cfg.routes) {
    try {
      const counts = enabled ? await poll(db, route, { read, now, persist }) : await probe(route, read, now);
      report.routes[route.type] = counts;
      if (counts.failed) report.issues.push(route.type + '/invalid-rows');
    } catch (error) {
      report.issues.push(route.type + '/' + reason(error));
    }
  }
  // Old messages must also be processed during a temporary Google outage.
  const pending = enabled ? (await db.collection(queue).where('due','<=',now).limit(30).get()).docs : [];
  for (const doc of pending) {
    try {
      const outcome = await deliver(db, doc.ref, send, now);
      report[outcome]++;
    } catch (error) {
      report.issues.push('mail/' + reason(error));
    }
  }
  if (report.review || report.retry) report.issues.push('mail/attention');
  await db.doc(ROOT+'/health/current').set(report);
  check(!report.issues.length, [...new Set(report.issues)].join(', '));
  return report;
}

module.exports={ run, poll, save, deliver, inquiryId, routeState, queue };
