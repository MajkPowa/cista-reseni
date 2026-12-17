import { INVALID_CELL } from './contact-reader.js';

const plain = v => String(v ?? '').trim();
const key = v => plain(v).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const identity = v => plain(v).normalize('NFC').toLowerCase().replace(/\s+/g, ' ');
const phoneKey = v => plain(v).replace(/\D/g, '').replace(/^(?:00)?420(?=\d{9}$)/, '');
const zip = v => plain(v).replace(/\s+/g, '');
const fields = [
  ['name', 'Jméno nebo název', 160, 'název|název firmy|název společnosti|subjekt|název subjektu|obchodní firma|firma|společnost|zákazník|odběratel|klient|jméno a příjmení|celé jméno|jméno|křestní jméno|name|full name|company|first name'],
  ['surname', 'Příjmení zvlášť', 160, 'příjmení|last name|surname'],
  ['type', 'Typ zákazníka', 60, 'typ|druh subjektu|typ subjektu|kategorie zákazníka|type'],
  ['contactPerson', 'Kontaktní osoba', 120, 'kontakt|zástupce|jednatel|contact person'],
  ['phone', 'Telefon', 40, 'tel|telefonní číslo|mobil|mobilní telefon|mobilní číslo|telefon 1|tel číslo|telefon kontakt|mobile|phone|phone number'],
  ['email', 'E-mail', 200, 'email|e-mailová adresa|mail|emailová adresa|e-mail 1|email 1|email address'],
  ['address', 'Adresa', 200, 'ulice|ulice a číslo|ulice a číslo popisné|ulice čp|ulice a č.p.|adresa sídla|ulice a čp|street|address'],
  ['city', 'Obec', 120, 'město|město obec|obec město|lokalita|pošta|bydliště|city|town'],
  ['postalCode', 'PSČ', 16, 'p s č|poštovní směrovací číslo|psč obce|psč sídla|zip|zip code|postal code|postalcode|postcode'],
  ['note', 'Poznámka', 4000, 'poznámky|pozn|doplňující údaje|komentář|note|notes']
];
export const columns = fields.map(([field, label, max, names]) => ({
  field, label, max, aliases: [label, ...names.split('|')].map(key)
}));
export const types = { household: 'Domácnost', company: 'Firma', municipality: 'Obec', other: 'Jiné' };
const typeNames = new Map([
  ['household', 'domácnost|osoba|fyzická osoba|fo|soukromá osoba|household'],
  ['company', 'firma|společnost|podnikatel|osvč|právnická osoba|po|company'],
  ['municipality', 'obec|město|městys|municipality'],
  ['other', 'jiné|jiný|ostatní|other']
].flatMap(([value, labels]) => labels.split('|').map(v => [key(v), value])));

export function inferMapping(cells) {
  const headers = cells.map(key);
  return Object.fromEntries(columns.map(({ field, aliases }) => {
    for (const alias of aliases) {
      const index = headers.indexOf(alias);
      if (index >= 0) return [field, index];
    }
    return [field, -1];
  }));
}

export function headerIndex(rows) {
  const scores = rows.slice(0, 20).map(row => Object.values(inferMapping(row.cells)).filter(i => i >= 0).length);
  return Math.max(0, scores.indexOf(Math.max(...scores)));
}

export function mappingIssue(mapping) {
  const indexes = Object.values(mapping).filter(i => i >= 0);
  if (!(mapping.name >= 0)) return 'Vyberte sloupec se jménem nebo názvem zákazníka.';
  if (indexes.length !== new Set(indexes).size) return 'Jeden sloupec souboru lze přiřadit pouze k jednomu údaji.';
  if (!['phone', 'email', 'address', 'city', 'postalCode'].some(k => mapping[k] >= 0)) {
    return 'Přiřaďte také telefon, e-mail, adresu, obec nebo PSČ.';
  }
  return '';
}

function validate(cells, mapping, defaultType) {
  const customer = {};
  const issues = [];
  for (const { field, label, max } of columns) {
    const raw = cells[mapping[field]];
    if (raw === INVALID_CELL) issues.push('Ve sloupci „' + label + '“ nahraďte vzorec nebo chybu hodnotou.');
    let value = raw === INVALID_CELL ? '' : plain(raw);
    if (value.length > max) issues.push('Pole „' + label + '“ má limit ' + max + ' znaků.');
    if (value.startsWith('=')) issues.push('Ve sloupci „' + label + '“ použijte hodnotu bez vzorce.');
    if (field === 'postalCode') {
      value = zip(value).replace(/^'/, '');
      // Excel can drop the leading zero when a five-place value was stored as a number.
      if (typeof raw === 'number' && /^\d{4}$/.test(value)) value = '0' + value;
      if (value && !/^\d{5}$/.test(value)) issues.push('PSČ musí mít pět číslic.');
    }
    if (field === 'phone' && value) {
      value = value.replace(/^'(?=\+?\d)/, '');
      if (!/^\+?[\d ()/.-]+$/.test(value) || !/^\d{6,15}$/.test(phoneKey(value))) issues.push('Neplatný telefon.');
    }
    if (field === 'email' && value && !/^[^\s@,;<>]+@[^\s@,;<>.]+(?:\.[^\s@,;<>.]+)+$/.test(value)) {
      issues.push('Neplatný e-mail.');
    }
    customer[field] = value;
  }
  customer.name = [customer.name, customer.surname].filter(Boolean).join(' ');
  delete customer.surname;
  if (!customer.name) issues.push('Chybí jméno nebo název.');
  else if (customer.name.length > 160) issues.push('Jméno může mít nejvýše 160 znaků.');
  if (!customer.phone && !customer.email && !customer.address && !customer.city && !customer.postalCode) {
    issues.push('Chybí kontakt i adresa.');
  }
  const type = customer.type ? typeNames.get(key(customer.type)) : defaultType;
  if (!Object.hasOwn(types, type)) issues.push('Neznámý typ zákazníka „' + customer.type.slice(0, 32) + '“.');
  else customer.type = type;
  return { customer, issues };
}

// Names of municipalities alone never identify a contact. Only a single,
// consistent match may receive a missing PSČ, never an address correction.
function identifiers(c) {
  const result = [];
  if (c.email) result.push('e:' + identity(c.email));
  if (phoneKey(c.phone).length >= 6) result.push('p:' + phoneKey(c.phone));
  if (c.city && c.address) result.push('a:' + JSON.stringify([c.name, c.city, c.address].map(identity)));
  else if (c.city || c.address || c.postalCode) result.push('n:' + JSON.stringify([c.name, c.city, c.address].map(identity)));
  return result;
}

function canFillZIP(current, incoming) {
  if (!current.id || zip(current.postalCode) || !incoming.postalCode || identity(current.name) !== identity(incoming.name)) return false;
  const sameEmail = incoming.email && identity(incoming.email) === identity(current.email);
  const samePhone = incoming.phone && phoneKey(incoming.phone) === phoneKey(current.phone);
  const samePlace = incoming.address && incoming.city && identity(incoming.address) === identity(current.address) && identity(incoming.city) === identity(current.city);
  if (!sameEmail && !samePhone && !samePlace) return false;
  return ['phone', 'email', 'city', 'address', 'contactPerson'].every(field => {
    const normalize = field === 'phone' ? phoneKey : identity;
    return !current[field] || !incoming[field] || normalize(current[field]) === normalize(incoming[field]);
  });
}

function contactIndex() {
  const index = new Map();
  return {
    add(c) {
      for (const id of identifiers(c)) {
        if (!index.has(id)) index.set(id, new Set());
        index.get(id).add(c);
      }
    },
    matching(c) {
      const result = new Set();
      for (const id of identifiers(c)) {
        for (const found of index.get(id) || []) {
          // Identical street and town labels can belong to distinct towns.
          if (id.startsWith('n:') && (found.phone || found.email) && (c.phone || c.email)) continue;
          if ((id.startsWith('a:') || id.startsWith('n:')) && zip(found.postalCode) && c.postalCode && zip(found.postalCode) !== c.postalCode) continue;
          result.add(found);
          if (result.size > 1) return [...result];
        }
      }
      return [...result];
    }
  };
}

export function previewContacts(rows, mapping, customers, defaultType = 'household') {
  const error = mappingIssue(mapping);
  if (error) throw new Error(error);
  const existing = contactIndex(), imported = contactIndex(), patches = new Map();
  for (const c of customers) existing.add(c);
  const result = [];
  for (const { cells, line } of rows) {
    const { customer, issues } = validate(cells, mapping, defaultType);
    const row = { line, customer, kind: 'new', reason: '' };
    result.push(row);
    if (issues.length) {
      row.kind = 'error';
      row.reason = issues.join(' ');
      continue;
    }
    const matches = existing.matching(customer);
    if (matches.length) {
      const [current] = matches;
      row.kind = 'duplicate';
      row.reason = matches.length > 1 ? 'Více shod v CRM.' : 'Shoda v CRM s kontaktem „' + current.name + '“.';
      if (matches.length !== 1 || !canFillZIP(current, customer)) continue;
      const previous = patches.get(current.id);
      if (previous) {
        if (previous.customer.postalCode !== customer.postalCode || previous.kind === 'error') {
          previous.kind = row.kind = 'error';
          previous.reason = row.reason = 'Různá PSČ pro stejný kontakt.';
        } else row.reason = 'Stejné doplnění PSČ je už na řádku ' + previous.line + '.';
        continue;
      }
      patches.set(current.id, row);
      row.kind = 'patch';
      row.reason = 'V CRM chybí PSČ.';
      row.updatePostalCodeOf = current.id;
      row.expected = Object.fromEntries(['name', 'phone', 'email', 'address', 'city'].map(k => [k, String(current[k] ?? '')]));
      continue;
    }
    if (imported.matching(customer).length) {
      row.kind = 'duplicate';
      row.reason = 'Shoda s dřívějším řádkem v souboru.';
      continue;
    }
    imported.add(customer);
  }
  return result;
}

export async function writePayload(row) {
  if (row.kind !== 'new' && row.kind !== 'patch') throw new Error('Zápis bez schváleného řádku není povolen.');
  const c = row.customer;
  const id = [identity(c.name), phoneKey(c.phone), identity(c.email), identity(c.address), identity(c.city), c.postalCode];
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(id)));
  const importId = 'imp-' + Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('');
  const result = { ...c, importId };
  if (row.kind === 'patch') Object.assign(result, { updatePostalCodeOf: row.updatePostalCodeOf, expected: row.expected });
  return result;
}
