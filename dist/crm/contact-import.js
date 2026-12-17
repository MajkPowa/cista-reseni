import { FileError, INVALID_CELL, readContactFile } from './contact-reader.js';
import { columns, types, inferMapping, headerIndex, mappingIssue, previewContacts, writePayload } from './contact-review.js';

const pageSize = 25;
const kinds = { new: 'Nové', patch: 'Chybějící PSČ', duplicate: 'Shody', error: 'Chyby' };

// All imported values are text, including file names, column labels and notes.
function node(tag, className = '', ...children) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}
function button(text, click, className = 'btn btn-small') {
  const el = node('button', className, text);
  el.type = 'button';
  el.addEventListener('click', click);
  return el;
}
function select(label, entries, value, change) {
  const el = node('select');
  el.setAttribute('aria-label', label);
  for (const [key, name] of entries) el.append(new Option(name, String(key)));
  el.value = String(value);
  el.addEventListener('change', () => change(el.value));
  return el;
}
function check(text, value, change) {
  const input = node('input');
  input.type = 'checkbox';
  input.checked = value;
  input.addEventListener('change', () => change(input.checked));
  return node('label', 'ci-check', input, text);
}
function downloadTemplate() {
  const header = 'Název;Typ;Kontaktní osoba;Telefon;E-mail;Adresa;Obec;PSČ;Poznámka';
  const url = URL.createObjectURL(new Blob(['\uFEFF' + header + '\r\n'], { type: 'text/csv;charset=utf-8' }));
  const a = node('a');
  a.href = url;
  a.download = 'zakaznici-sablona.csv';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
const excerpt = text => String(text ?? '').slice(0, 60);
const cellText = value => value === INVALID_CELL ? 'Vzorec / chyba' : excerpt(value);

export function openContactImport({ getCustomers, saveBatch, formatPostalCode, demo, signal, onClose }) {
  if (signal?.aborted || document.querySelector('.contact-import')) return;
  if (!document.getElementById('contact-import-css')) {
    const sheet = node('link');
    sheet.id = 'contact-import-css';
    sheet.rel = 'stylesheet';
    sheet.href = new URL('./contact-import.css', import.meta.url).href;
    document.head.append(sheet);
  }
  const dialog = node('dialog', 'contact-import');
  dialog.setAttribute('aria-labelledby', 'ci-title');
  const title = node('h2', '', 'Import zákazníků');
  title.id = 'ci-title';
  const body = node('div', 'ci-body');
  const content = node('fieldset', 'ci-content');
  const error = node('p', 'form-message');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const status = node('p', 'ci-status');
  status.setAttribute('role', 'status');
  const cancel = button('Zavřít', () => dialog.close());
  const submit = button('Importovat', save, 'btn btn-primary');
  submit.disabled = true;
  if (demo) submit.hidden = true;
  const footer = node('div', 'ci-foot', status, cancel, submit);
  const file = node('input');
  file.type = 'file';
  file.accept = '.xlsx,.csv,.tsv';
  file.addEventListener('change', loadFile);
  const sheetChoice = node('div');
  const setup = node('div');
  const preview = node('div');
  const source = node('div', 'ci-source',
    node('label', '', 'Excel nebo CSV', file),
    button('Stáhnout šablonu CSV', downloadTemplate, 'link'));
  if (demo) content.append(node('p', 'notice', 'V ukázce je dostupný jen náhled. Používejte výhradně smyšlené údaje.'));
  content.append(source,
    node('p', 'hint', 'XLSX, CSV nebo TSV do 10 MB a 10 000 řádků. Soubor se zpracuje v prohlížeči. Do CRM se uloží až vybrané kontakty po potvrzení.'),
    sheetChoice, setup, preview);
  body.append(content, error);
  dialog.append(node('div', 'ci-head', title), body, footer);
  document.body.append(dialog);
  let busy = false, disposed = false, sheets = [], rows = [], header = 0, mapping = {}, reviewed = [];
  let defaultType = 'household', includeNew = true, includePostal = false, filter = '', page = 0;
  const omitted = new Set();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort', dispose);
    if (dialog.open) dialog.close();
    dialog.remove();
    onClose?.();
  };
  signal?.addEventListener('abort', dispose, { once: true });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', dispose, { once: true });
  dialog.showModal();
  file.focus();

  function message(text = '') {
    error.textContent = text;
    error.hidden = !text;
    if (text) error.scrollIntoView({ block: 'nearest' });
  }
  function reset() {
    reviewed = [];
    omitted.clear();
    page = 0;
    filter = '';
    preview.replaceChildren();
    submit.disabled = true;
    submit.textContent = 'Importovat';
    status.textContent = '';
    message();
  }
  async function loadFile() {
    const selected = file.files[0];
    reset();
    sheets = [];
    sheetChoice.replaceChildren();
    setup.replaceChildren();
    if (!selected) return;
    defaultType = 'household';
    file.disabled = true;
    status.textContent = 'Načítám tabulku…';
    try {
      sheets = await readContactFile(selected);
      if (disposed) return;
      if (sheets.length > 1) {
        const options = sheets.map((s, i) => [i, s.name]);
        sheetChoice.append(node('label', 'ci-field', 'List v sešitu', select('List v sešitu', options, 0, i => loadSheet(+i))));
      }
      loadSheet(0);
    } catch (e) {
      file.value = '';
      status.textContent = '';
      message(e instanceof FileError ? e.message : 'Soubor se nepodařilo načíst.');
    } finally {
      file.disabled = false;
    }
  }
  function loadSheet(index) {
    reset();
    setup.replaceChildren();
    rows = [];
    try { rows = sheets[index].read(); }
    catch (e) {
      if (sheets.length === 1) file.value = '';
      return message(e instanceof FileError ? e.message : 'List nelze načíst. Uložte kontakty jako CSV nebo vyberte jiný list.');
    }
    if (rows.length < 2) return message('Vložte tabulku s řádkem názvů sloupců a alespoň jedním kontaktem.');
    chooseHeader(headerIndex(rows));
  }
  function chooseHeader(index) {
    header = index;
    mapping = inferMapping(rows[index].cells);
    includeNew = true;
    includePostal = false;
    const heads = rows.slice(0, 20).map((r, i) => [i, 'Řádek ' + r.line + ' · ' + excerpt(r.cells.map(cellText).filter(Boolean).join(', '))]);
    const options = Object.entries(types);
    const config = node('div', 'ci-selection',
      node('label', '', 'Záhlaví tabulky', select('Záhlaví tabulky', heads, header, n => chooseHeader(+n))),
      node('label', '', 'Typ při prázdné hodnotě', select('Typ při prázdné hodnotě', options, defaultType, v => {
        defaultType = v;
        review();
      })));
    const cells = rows[index].cells;
    const headers = Array.from({ length: cells.length }, (_, i) => [i, (i + 1) + '. ' + (cellText(cells[i]) || 'Bez názvu')]);
    const controls = node('div', 'ci-mapping');
    const details = node('details', 'ci-details', node('summary', '', 'Přiřazení sloupců'), controls);
    details.open = Boolean(mappingIssue(mapping));
    for (const { field, label } of columns) {
      const options = [[-1, 'Vynechat'], ...headers];
      controls.append(node('label', '', label, select(label, options, mapping[field], i => {
        mapping[field] = Number(i);
        review();
      })));
    }
    setup.replaceChildren(config, details);
    review();
  }
  function review() {
    reset();
    const issue = mappingIssue(mapping);
    if (issue) return message(issue);
    if (header >= rows.length - 1) return message('Pod vybraným záhlavím nejsou žádné kontakty.');
    reviewed = previewContacts(rows.slice(header + 1), mapping, getCustomers(), defaultType);
    const counts = { new: 0, patch: 0, duplicate: 0, error: 0 };
    for (const row of reviewed) counts[row.kind]++;
    const totals = node('div', 'ci-counts');
    const filters = [['', 'Všechny řádky']];
    for (const [kind, label] of Object.entries(kinds)) {
      totals.append(node('div', 'ci-count ci-' + kind, node('strong', '', String(counts[kind])), node('span', '', label)));
      if (counts[kind]) filters.push([kind, label]);
    }
    const actions = node('div', 'ci-options');
    const table = node('div', 'ci-results');
    function render() {
      const items = filter ? reviewed.filter(row => row.kind === filter) : reviewed;
      const first = page * pageSize;
      const visible = items.slice(first, first + pageSize);
      const list = node('ol', 'ci-list');
      for (const row of visible) {
        const { customer: c, kind, reason, line } = row;
        const location = [c.address, [c.postalCode && (formatPostalCode(c.postalCode) || c.postalCode), c.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
        const details = node('div', 'ci-info',
          node('strong', '', c.name || 'Bez jména'),
          node('span', '', [types[c.type] || c.type, c.contactPerson].filter(Boolean).join(' · ')),
          node('span', '', [c.email, c.phone].filter(Boolean).join(' · ')));
        const badge = node('div', 'ci-reason', node('span', 'ci-badge ci-' + kind, kind === 'new' ? 'Nový' : kind === 'patch' ? 'Doplnit PSČ' : kind === 'error' ? 'Chyba' : 'Shoda'));
        if (reason) badge.append(node('span', '', reason));
        const number = node('div', 'ci-line', String(line));
        if (enabled(row)) {
          const box = node('input');
          box.type = 'checkbox';
          box.setAttribute('aria-label', 'Zahrnout řádek ' + line);
          box.checked = !omitted.has(line);
          box.addEventListener('change', () => {
            if (box.checked) omitted.delete(line); else omitted.add(line);
            summary();
          });
          number.append(box);
        }
        const place = node('div', 'ci-place', location || 'Bez adresy');
        if (c.note) place.append(node('details', '', node('summary', '', 'Poznámka'), c.note));
        list.append(node('li', '', number, details, place, badge));
      }
      table.replaceChildren(list);
      if (items.length > pageSize) {
        const move = delta => { page += delta; render(); table.scrollIntoView({ block: 'start' }); };
        const before = button('Předchozí', () => move(-1));
        const after = button('Další', () => move(1));
        before.disabled = page === 0;
        after.disabled = first + pageSize >= items.length;
        table.append(node('div', 'ci-page', before, node('span', '', (first + 1) + '–' + (first + visible.length) + ' z ' + items.length), after));
      }
      summary();
    }
    if (counts.new) actions.append(check('Přidat nové zákazníky', includeNew, value => { includeNew = value; render(); }));
    if (counts.patch) actions.append(check('Doplnit chybějící PSČ u stávajících zákazníků', includePostal, value => { includePostal = value; render(); }));
    const toolbar = node('div', 'ci-toolbar', node('h3', '', 'Náhled'),
      select('Filtrovat náhled', filters, filter, value => { filter = value; page = 0; render(); }));
    preview.append(totals, actions, node('p', 'hint', 'Řádky s chybou nebo duplicitou se přeskočí. Vyplněné údaje se nepřepíšou. Filtr mění pouze náhled.'), toolbar, table);
    render();
  }
  function enabled(row) { return (row.kind === 'new' && includeNew) || (row.kind === 'patch' && includePostal); }
  function selectedRows() { return reviewed.filter(row => enabled(row) && !omitted.has(row.line)); }
  function summary() {
    const selected = selectedRows();
    const added = selected.filter(row => row.kind === 'new').length;
    status.textContent = 'Nové ' + added + ' · Doplnit PSČ ' + (selected.length - added) + ' · Přeskočit ' + (reviewed.length - selected.length);
    submit.textContent = 'Importovat (' + selected.length + ')';
    submit.disabled = !selected.length || Boolean(demo) || busy;
  }
  async function save() {
    if (demo || busy || disposed) return;
    const selected = selectedRows();
    if (!selected.length) return;
    if (navigator.onLine === false) return message('Pro uložení kontaktů se prosím připojte k internetu.');
    const latest = previewContacts(rows.slice(header + 1), mapping, getCustomers(), defaultType);
    if (latest.some((row, i) => row.kind !== reviewed[i].kind || row.updatePostalCodeOf !== reviewed[i].updatePostalCodeOf ||
      JSON.stringify(row.expected) !== JSON.stringify(reviewed[i].expected))) {
      review();
      return message('Zákazníci v CRM se mezitím změnili. Zkontrolujte aktualizovaný náhled a výběr.');
    }
    message();
    busy = true;
    content.disabled = cancel.disabled = submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    let created = 0, updated = 0, skipped = reviewed.length - selected.length, processed = 0;
    try {
      for (let i = 0; i < selected.length; i += 50) {
        status.textContent = 'Ukládám ' + i + ' z ' + selected.length + '…';
        const batch = await Promise.all(selected.slice(i, i + 50).map(writePayload));
        if (disposed) return;
        const result = await saveBatch(batch);
        if (disposed) return;
        created += result.created;
        updated += result.updated;
        skipped += result.skipped;
        processed += batch.length;
      }
      content.replaceChildren(node('h3', '', 'Import dokončen'), node('p', '', 'Noví zákazníci ' + created + ' · Doplněná PSČ ' + updated + ' · Přeskočené řádky ' + skipped));
      submit.hidden = true;
      status.textContent = '';
      body.scrollTop = 0;
    } catch {
      if (disposed) return;
      reset();
      file.value = '';
      setup.replaceChildren();
      sheetChoice.replaceChildren();
      message('Ukládání se přerušilo. Potvrzeno ' + processed + ' z ' + selected.length + ' řádků. Zkontrolujte připojení a oprávnění. Poté načtěte soubor znovu, uložené kontakty se přeskočí.');
    } finally {
      busy = false;
      content.disabled = cancel.disabled = false;
      submit.removeAttribute('aria-busy');
    }
  }
  return dispose;
}
