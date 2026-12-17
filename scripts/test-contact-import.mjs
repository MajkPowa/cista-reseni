// Node 22+, no packages required. Run node --test scripts/test-contact-import.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { FileError, INVALID_CELL, parseCSV, readContactFile } from '../dist/crm/contact-reader.js';
import { headerIndex, inferMapping, mappingIssue, previewContacts, writePayload } from '../dist/crm/contact-review.js';

function review(csv, existing = []) {
  const [header, ...rows] = parseCSV(csv);
  return previewContacts(rows, inferMapping(header.cells), existing);
}

test('CSV export z CRM, středníky v textu, uvozovky, víceřádková poznámka a PSČ s nulou', () => {
  const [row] = review('\uFEFF"Název";"Typ";"Kontaktní osoba";"Telefon";"E-mail";"Adresa";"Obec";"PSČ";"Poznámka";"Počet zařízení";"Počet zakázek"\r\n' +
    '"Test; subjekt";"Firma";"Osoba A";"+420 222 111 000";"test@example.org";"Ulice 1";"Lhota";"012 34";"První ""část""\r\ndruhá část";"0";"0"');
  assert.equal(row.kind, 'new');
  assert.deepEqual(row.customer, {
    name: 'Test; subjekt', type: 'company', contactPerson: 'Osoba A', phone: '+420 222 111 000',
    email: 'test@example.org', address: 'Ulice 1', city: 'Lhota', postalCode: '01234', note: 'První "část"\ndruhá část'
  });
});

test('Windows-1250, UTF-16, tabulátory a čárky v exportu z Excelu', async () => {
  const bytes = Buffer.from('4ee17a65763b5053c80ac865736be93b3132333435', 'hex');
  const [sheet] = await readContactFile(new File([bytes], 'TEST.CSV'));
  assert.deepEqual(sheet.read().map(r => r.cells), [['Název', 'PSČ'], ['České', '12345']]);
  const utf16 = Buffer.from('\uFEFFJméno\tPříjmení\tPSČ\r\nTest\tJeden\t00123', 'utf16le');
  const [tab] = await readContactFile(new File([utf16], 'test.tsv'));
  assert.deepEqual(tab.read()[1].cells, ['Test', 'Jeden', '00123']);
  const [row] = review('sep=,\r\nJméno,Příjmení,PSČ\r\nTest,Jeden,00123');
  assert.equal(row.line, 3);
  assert.equal(row.customer.name, 'Test Jeden');
  assert.equal(row.customer.postalCode, '00123');
});

test('Výběr záhlaví, ruční přiřazení a kontrola vícekrát vybraného sloupce', () => {
  const rows = parseCSV('Kontakty 1. čtvrtletí\nFirma;Město;Náš kód\nUkázka;Lhota;31000');
  assert.equal(headerIndex(rows), 1);
  const m = inferMapping(rows[1].cells);
  assert.equal(m.postalCode, -1);
  assert.ok(mappingIssue({ ...m, name: -1 }));
  assert.ok(mappingIssue({ ...m, postalCode: m.city }));
  const [row] = previewContacts(rows.slice(2), { ...m, postalCode: 2 }, [], 'company');
  assert.equal(row.customer.postalCode, '31000');
  assert.equal(row.customer.type, 'company');
});

test('Chybné jednotlivé řádky nebrání importu ostatních kontaktů', async () => {
  const rows = review('Název;E-mail;PSČ;Tel.\nA;test@example.org;;\nB;;1234;\nC;test;;\nD;;12345;123\n;test@example.org;;\n=Vzorec;;11122;\nE;;;');
  assert.deepEqual(rows.map(r => r.kind), ['new', 'error', 'error', 'error', 'error', 'error', 'error']);
  assert.equal(rows[0].customer.postalCode, '');
  await assert.rejects(() => writePayload(rows[1]));
});

test('Telefon a e-mail rozpoznají shody ve stejném souboru i v CRM. Zápis má stálé ID.', async () => {
  const rows = review('Název;Telefon;Email\nTest;+420 222 000 111;Aa@example.org\nJiný;222000111;\nDalší;;AA@example.org\nČtvrtý;00420222000112;',
    [{ id: 'existing', name: 'Jméno', phone: '222 000 112' }]);
  assert.deepEqual(rows.map(r => r.kind), ['new', 'duplicate', 'duplicate', 'duplicate']);
  const payload = await writePayload(rows[0]);
  assert.match(payload.importId, /^imp-[a-f0-9]{64}$/);
  assert.equal(payload.importId, (await writePayload(review('Název;Telefon;Email\ntest;222000111;aa@example.org')[0])).importId);
  assert.equal(review('Název;Telefon;Email\nTest;+420 222 000 111;Aa@example.org', [payload])[0].kind, 'duplicate');
  await assert.rejects(() => writePayload(rows[1]));
});

test('Doplnění prázdného PSČ jen při jednoznačné shodě zákazníka', async () => {
  const customer = { id: 'doc1', name: 'Test A', email: 'a@example.org', city: 'Lhota' };
  const input = 'Jméno;Email;PSČ;Obec\nTest A;A@example.org;351 01;Lhota';
  const [row] = review(input, [customer]);
  assert.equal(row.kind, 'patch');
  const payload = await writePayload(row);
  assert.equal(payload.updatePostalCodeOf, 'doc1');
  assert.deepEqual(payload.expected, { name: customer.name, email: customer.email, phone: '', city: customer.city, address: '' });
  assert.equal(payload.postalCode, '35101');
  assert.equal(review(input, [{ ...customer, postalCode: '12345' }])[0].kind, 'duplicate');
  assert.equal(review(input, [customer, { ...customer, id: 'doc2' }])[0].kind, 'duplicate');
  assert.equal(review(input, [{ ...customer, name: 'Test B' }])[0].kind, 'duplicate');
  assert.equal(review(input, [{ ...customer, city: 'Jiná Lhota' }])[0].kind, 'duplicate');
  assert.equal(review(input, [{ ...customer, email: '' }])[0].kind, 'duplicate');
  assert.equal(review('Název;Obec;PSČ\nTest A;Lhota;35101', [customer])[0].kind, 'duplicate');
  assert.deepEqual(review(input + '\nTest A;a@example.org;45101;Lhota', [customer]).map(r => r.kind), ['error', 'error']);
  assert.deepEqual(review(input + '\nTest A;a@example.org;35101;Lhota', [customer]).map(r => r.kind), ['patch', 'duplicate']);
});

test('Stejný název a adresa v obcích různých PSČ jsou různé kontakty', () => {
  const csv = 'Název;Adresa;Obec;PSČ\nTest A;Čp. 10;Lhota;35101\nTest A;Čp. 10;Lhota;41000';
  const two = review(csv);
  assert.deepEqual(two.map(r => r.kind), ['new', 'new']);
  assert.deepEqual(review(csv, [two[0].customer]).map(r => r.kind), ['duplicate', 'new']);
  const existing = { ...two[0].customer, id: 'doc1', postalCode: '' };
  assert.equal(review(csv.split('\n').slice(0, 2).join('\n'), [existing])[0].kind, 'patch');
});

test('Neplatné a příliš velké vstupy se odmítnou', async () => {
  assert.throws(() => parseCSV('Jméno;Telefon\n"Neuzavřeno;123456789'), FileError);
  assert.throws(() => parseCSV('A;B\n'.repeat(10002)), FileError);
  assert.throws(() => parseCSV('A;'.repeat(200) + 'B'), FileError);
  await assert.rejects(() => readContactFile(new File(['abc'], 's.xls')), FileError);
  await assert.rejects(() => readContactFile(new File(['abc'], 's.xlsx')), FileError);
  await assert.rejects(() => readContactFile({ size: 11 * 1024 * 1024, name: 'test.csv' }), FileError);
});

// Minimal, in-memory ZIP of test XML fragments. No files need to be written.
function fixture(files) {
  const entries = [], directory = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path), xml = Buffer.from(text), compressed = deflateRawSync(xml);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(xml), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(xml.length, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    entries.push(header, name, compressed);
    directory.push(central, name);
    offset += header.length + name.length + compressed.length;
  }
  const footer = Buffer.alloc(22), table = Buffer.concat(directory);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(directory.length / 2, 8);
  footer.writeUInt16LE(directory.length / 2, 10);
  footer.writeUInt32LE(table.length, 12);
  footer.writeUInt32LE(offset, 16);
  return new File([...entries, table, footer], 'test.xlsx');
}

const xml = {
  'xl/workbook.xml': '<workbook xmlns:r="urn:rels"><sheets><sheet name="Skrytý" state="hidden" r:id="r1"/><sheet name="Prázdný" r:id="r1"/><sheet name="A &amp; B" r:id="r2"/><sheet name="Odkaz" r:id="r3"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml" Type="urn:/worksheet"/><Relationship Id="r2" Target="/xl/worksheets/sheet2.xml" Type="urn:/worksheet"/><Relationship Id="r3" TargetMode="External" Target="worksheets/sheet2.xml" Type="urn:/worksheet"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Název</t></si><si><r><t>PS</t></r><r><t>Č</t></r></si><si><t>Test &amp; Co</t></si></sst>',
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData/></worksheet>',
  'xl/worksheets/sheet2.xml': '<worksheet><sheetData>' +
    '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2" t="s"><v>1</v></c><c r="D2" t="inlineStr"><is><t>Telefon</t></is></c></row>' +
    '<row r="7"><c r="A7" t="s"><v>2</v></c><c r="C7" t="n"><v>1234</v></c><c r="D7"><v>222000111</v></c></row>' +
    '<row r="8"><c r="A8" t="inlineStr"><is><t>Test B</t></is></c><c r="C8"><f>1+2</f><v>3</v></c></row>' +
    '</sheetData></worksheet>'
};
test('XLSX načte viditelné listy, sdílené řetězce, vynechané sloupce a čísla. Vzorce odmítne.', async () => {
  const sheets = await readContactFile(fixture(xml));
  assert.deepEqual(sheets.map(s => s.name), ['Prázdný', 'A & B']);
  assert.deepEqual(sheets[0].read(), []);
  const [header, ...rows] = sheets[1].read();
  assert.equal(header.cells[2], 'PSČ');
  assert.equal(rows[0].line, 7);
  assert.equal(rows[0].cells[0], 'Test & Co');
  assert.equal(rows[1].cells[2], INVALID_CELL);
  const [ok, bad] = previewContacts(rows, inferMapping(header.cells), []);
  assert.equal(ok.kind, 'new');
  assert.equal(ok.customer.postalCode, '01234');
  assert.equal(ok.customer.phone, '222000111');
  assert.equal(bad.kind, 'error');
});
test('Neplatné XML a deklarace DTD se nečtou', async () => {
  await assert.rejects(() => readContactFile(fixture({ ...xml, 'xl/workbook.xml': '<!DOCTYPE x><workbook/>' })), FileError);
  const [sheet] = await readContactFile(fixture({ ...xml, 'xl/worksheets/sheet1.xml': '<worksheet><sheetData></worksheet>' }));
  assert.throws(() => sheet.read(), FileError);
});
