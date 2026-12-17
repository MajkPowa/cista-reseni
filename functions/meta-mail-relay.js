'use strict';
const { sign } = require('node:crypto');
const { defineSecret } = require('firebase-functions/params');
const { SERVICE_LABELS } = require('./mail');
const metaMailKey = defineSecret('META_MAIL_KEY');
const endpoint = 'https://www.cistareseni.cz/crm/meta-mail.php';

async function post(data, expected) {
  const body = JSON.stringify({ purpose:'cr-meta-mail-v1', time:Math.floor(Date.now()/1000), ...data });
  const signature = sign('RSA-SHA256', Buffer.from(body),
    Buffer.from(metaMailKey.value(), 'base64')).toString('base64');
  const result = await fetch(endpoint, { method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{ 'Content-Type':'application/json', 'X-CR-Signature':signature }, body });
  if (!result.ok || (await result.text()).trim() !== expected) throw new Error('meta-mail-unavailable');
  return expected;
}

async function sendMetaMail({ id, role, inquiry }) {
  if (!/^meta[a-f0-9]{64}$/.test(id) || !['confirm','notify'].includes(role) ||
      inquiry?.source !== 'meta' || inquiry.meta?.pageId !== '1444778252060266' ||
      typeof inquiry.email !== 'string' || /[\s\x00-\x1f,;<>]/.test(inquiry.email) ||
      !/^[^@]+@[^@]+\.[^@]+$/.test(inquiry.email)) throw new Error('invalid-meta-mail');
  const { name, email, phone, message, location, postalCode, service } = inquiry;
  const details = role === 'notify' ?
    { name, phone, message, location, postalCode, topic:SERVICE_LABELS[service] || 'Konzultace' } : {};
  return post({ id, role, email, ...details }, 'sent');
}
module.exports = { metaMailKey, sendMetaMail, probe:() => post({ role:'probe' }, 'ready') };
