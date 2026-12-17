// Čtení výlučně v prohlížeči. Z XLSX nepotřebujeme styly, přílohy ani propojení.
// Čísla řádků a prázdné sloupce zachováváme, aby šlo chyby v Excelu dohledat.
import { Parser, unzipSync } from './contact-xlsx-vendor.js';

const MB = 1024 * 1024;
const MAX_ROWS = 10001, MAX_COLUMNS = 200, MAX_CELLS = 250000;
export class FileError extends Error {}
function requireFile(ok, message = 'Soubor není platný sešit XLSX. Zkuste ho v Excelu znovu uložit.') {
  if (!ok) throw new FileError(message);
}
const moreRows = 'V tabulce je více než 10 000 datových řádků. Rozdělte ji do více souborů.';
const tooWide = 'Tabulka je příliš rozsáhlá. Vyberte nejvýše 200 sloupců a 250 000 buněk.';
const tooLarge = 'Soubor je příliš velký. Rozdělte ho nebo uložte samotné kontakty do CSV.';
// A formula result may be stale or link to a different file. Never evaluate it.
export const INVALID_CELL = Symbol('vzorec nebo chyba Excelu');
const nonempty = row => row.some(v => v === INVALID_CELL || String(v ?? '').trim() !== '');

function decodeCSV(bytes) {
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('windows-1250').decode(bytes); }
}

function separator(text) {
  const counts = new Map([[';', 0], [',', 0], ['\t', 0]]);
  let quoted = false, lines = 0;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (quoted) continue;
    if (ch === '\n' && ++lines === 8) break;
    if (counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

export function parseCSV(source) {
  let text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  requireFile(!text.includes('\0'), 'Uložte tabulku jako textový soubor CSV nebo jako XLSX.');
  const declaration = /^sep=([;,\t])\n/i.exec(text);
  if (declaration) text = text.slice(declaration[0].length);
  const delim = declaration?.[1] || separator(text);
  const rows = [];
  let row = [], field = '', quoted = false, closed = false, cells = 0;
  let line = declaration ? 2 : 1, start = line;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i] ?? '\n';
    if (quoted && ch === '"') {
      if (text[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (quoted) {
      if (ch === '\n') line++;
      field += ch;
    } else if (ch === delim || ch === '\n') {
      requireFile(row.length < MAX_COLUMNS && ++cells <= MAX_CELLS, tooWide);
      row.push(field.trim());
      field = '';
      closed = false;
      if (ch === '\n') {
        if (nonempty(row)) rows.push({ line: start, cells: row });
        requireFile(rows.length <= MAX_ROWS, moreRows);
        row = [];
        start = ++line;
      }
    } else if (closed) {
      requireFile(/\s/.test(ch), 'Zkontrolujte uvozovky a oddělovače v CSV na řádku ' + line + '.');
    } else if (ch === '"' && !field.trim()) {
      field = '';
      quoted = true;
    } else field += ch;
    requireFile(field.length <= 64000, 'Příliš dlouhá buňka na řádku ' + start + '. Zkontrolujte také uvozovky.');
  }
  requireFile(!quoted, 'Neuzavřené uvozovky v CSV na řádku ' + start + '.');
  return rows;
}

function xml(bytes, open, close = () => {}, text = () => {}) {
  requireFile(bytes);
  const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  requireFile(!/<!DOCTYPE|<!ENTITY/i.test(content));
  const parser = new Parser();
  const local = name => name.slice(name.lastIndexOf(':') + 1);
  const stack = [];
  parser.on('openTag', (name, attrs, decode) => {
    requireFile(stack.length < 64);
    stack.push(local(name));
    open(stack.at(-1), attrs, decode, stack);
  });
  parser.on('closeTag', name => {
    requireFile(stack.pop() === local(name));
    close(local(name), stack);
  });
  parser.on('text', (value, decode) => text(decode(value), stack));
  parser.on('cdata', value => text(value, stack));
  parser.on('error', () => requireFile(false));
  parser.parse(content);
  requireFile(stack.length === 0);
}

function sharedStrings(bytes) {
  const strings = [];
  if (!bytes) return strings;
  let current = '';
  xml(bytes, tag => {
    if (tag === 'si') current = '';
  }, tag => {
    if (tag === 'si') {
      requireFile(strings.length < MAX_CELLS, tooWide);
      strings.push(current);
    }
  }, (v, stack) => {
    if (stack.at(-1) === 't' && !stack.includes('rPh')) current += v;
  });
  return strings;
}

function columnIndex(ref) {
  const match = /^([A-Z]{1,3})[0-9]+$/i.exec(ref);
  requireFile(match);
  let index = 0;
  for (const c of match[1].toUpperCase()) index = index * 26 + c.charCodeAt(0) - 64;
  return index - 1;
}

function sheetRows(bytes, strings) {
  const rows = [];
  let row, cell, next = 1, cellCount = 0, characters = 0;
  xml(bytes, (tag, attrs, decode, stack) => {
    if (tag === 'row' && stack.at(-2) === 'sheetData') {
      const line = Number(attrs().r || next);
      requireFile(Number.isSafeInteger(line) && line >= next);
      row = { line, cells: [] };
      next = line + 1;
    } else if (tag === 'c' && row) {
      const { r, t } = attrs();
      const index = r ? columnIndex(r) : row.cells.length;
      requireFile(index < MAX_COLUMNS && ++cellCount <= MAX_CELLS, tooWide);
      requireFile(!(index in row.cells));
      cell = { index, type: t, value: '', invalid: t === 'e' };
    } else if (cell && tag === 'f') cell.invalid = true;
  }, tag => {
    if (tag === 'c' && cell && row) {
      let value = cell.value;
      if (cell.invalid) value = INVALID_CELL;
      else if (cell.type === 's') {
        requireFile(/^\d+$/.test(value) && Number(value) < strings.length);
        value = strings[Number(value)];
      } else if ((!cell.type || cell.type === 'n') && /^\d+(?:\.0+)?$/.test(value) && Number.isSafeInteger(Number(value))) {
        value = Number(value); // distinguish a numeric 1234 from a text "1234" when reading PSČ
      }
      if (typeof value === 'string') {
        characters += value.length;
        requireFile(value.length <= 64000 && characters <= 16 * MB, tooLarge);
      }
      row.cells[cell.index] = value;
      cell = null;
    } else if (tag === 'row' && row) {
      if (nonempty(row.cells)) rows.push(row);
      requireFile(rows.length <= MAX_ROWS, moreRows);
      row = null;
    }
  }, (v, stack) => {
    if (cell && (stack.at(-1) === 'v' || (cell.type === 'inlineStr' && stack.at(-1) === 't' && !stack.includes('rPh')))) {
      cell.value += v;
    }
  });
  return rows;
}

function xlsx(bytes) {
  let total = 0, entries = 0;
  const seen = new Set();
  const files = unzipSync(bytes, { filter({ name, originalSize, size, compression }) {
    requireFile(++entries <= 4096, tooLarge);
    if (!/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/\\]+\.xml)$/.test(name)) return false;
    requireFile(!seen.has(name) && (compression !== 0 || size === originalSize));
    seen.add(name);
    total += originalSize;
    requireFile(total <= 24 * MB && originalSize <= 16 * MB, tooLarge);
    return true;
  } });
  const targets = new Map();
  xml(files['xl/_rels/workbook.xml.rels'], (tag, attrs, decode) => {
    if (tag !== 'Relationship') return;
    const { Id, Target, TargetMode, Type } = attrs();
    if (TargetMode === 'External' || !Type?.endsWith('/worksheet')) return;
    const path = decode(Target).replace(/^\/xl\//, '').replace(/^\.\//, '');
    if (/^worksheets\/[^/\\]+\.xml$/.test(path)) targets.set(Id, 'xl/' + path);
  });
  const strings = sharedStrings(files['xl/sharedStrings.xml']);
  const sheets = [];
  xml(files['xl/workbook.xml'], (tag, attrs, decode) => {
    if (tag !== 'sheet') return;
    const a = attrs();
    const id = Object.keys(a).find(key => key.endsWith(':id'));
    const payload = files[targets.get(a[id])];
    if (!payload || (a.state && a.state !== 'visible')) return;
    sheets.push({ name: decode(a.name || 'List'), read: () => sheetRows(payload, strings) });
  });
  requireFile(sheets.length, 'Sešit neobsahuje viditelný list s tabulkou.');
  return sheets;
}

export async function readContactFile(file) {
  requireFile(file.size <= 10 * MB, 'Soubor může mít nejvýše 10 MB. Rozdělte ho do menších tabulek.');
  requireFile(file.size, 'Soubor je prázdný.');
  requireFile(/\.(xlsx|csv|tsv)$/i.test(file.name), 'V Excelu zvolte Uložit jako a vyberte XLSX nebo CSV.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (/\.xlsx$/i.test(file.name)) {
    try { return xlsx(bytes); }
    catch (e) {
      if (e instanceof FileError) throw e;
      throw new FileError('Sešit se nepodařilo načíst. Uložte jej bez hesla do XLSX nebo CSV.');
    }
  }
  return [{ name: 'CSV', read: () => parseCSV(decodeCSV(bytes)) }];
}
