// Tests backup/drive-backup.gs (a Google Apps Script) in Node, with stand-ins
// for the Google services it uses.   Run:  cd tests && npm run test:backup
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../backup/drive-backup.gs', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : '  ' + JSON.stringify(extra)}`); };

// A tiny PostgREST filter: eq / gt / in / not.is.null on the rows of a table
function filterRows(list, url) {
  const q = new URL(url).searchParams;
  return list.filter(r => [...q.entries()].every(([k, v]) => {
    if (['select', 'order', 'limit', 'offset'].includes(k)) return true;
    if (v === 'not.is.null') return r[k] != null;
    if (v.startsWith('gt.')) return String(r[k]) > v.slice(3);
    if (v.startsWith('in.(')) return v.slice(4, -1).split(',').includes(String(r[k]));
    return true;
  }));
}

function setup({ props, missing = [], failTable = null, rows = {}, storage = {}, failDownload = null }) {
  const calls = [], files = [], mails = [], triggers = [], folders = [], deleted = [];
  const folder = name => {
    const f = { name, children: [], files: [],
      createFolder(n) { const c = folder(n); c.parent = this; this.children.push(c); folders.push(c); return c; },
      getFoldersByName(n) { const m = this.children.filter(c => c.name === n); let i = 0; return { hasNext: () => i < m.length, next: () => m[i++] }; },
      getFilesByName(n) { const m = this.files.filter(x => x.name === n && !x.trashed); let i = 0; return { hasNext: () => i < m.length, next: () => m[i++] }; },
      createFile(n, content, type) {
        const file = typeof n === 'object' ? { folder: this, name: n.name, content: n.bytes, type: n.type } : { folder: this, name: n, content, type };
        file.setTrashed = t => { file.trashed = t; };
        this.files.push(file); files.push(file); return file;
      },
      getUrl: () => `https://drive.google.com/drive/folders/${name.replace(/\W/g, '')}` };
    return f;
  };
  const root = folder('My Drive');
  const resp = (c, body, blob) => ({ getResponseCode: () => c, getContentText: () => body,
    getBlob: () => ({ ...blob, setName(n) { this.name = n; return this; } }) });
  const ctx = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    DriveApp: { getRootFolder: () => root },
    UrlFetchApp: { fetch(url, opts) {
      calls.push({ url, headers: opts.headers, method: opts.method || 'get', payload: opts.payload });
      const st = url.match(/\/storage\/v1\/object\/(list\/)?invoice-pdfs\/?(.*)$/);
      if (st) {  // Supabase storage: { 'YYYY-MM/file.pdf': { created_at, bytes } }
        if (st[1]) {
          const { prefix, offset, limit } = JSON.parse(opts.payload);
          const names = Object.keys(storage).filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length));
          const out = [...new Set(names.map(n => n.split('/')[0]))].sort().map(n => names.includes(n)
            ? { name: n, id: 'obj', created_at: storage[prefix + n].created_at } : { name: n, id: null });
          return resp(200, JSON.stringify(out.slice(offset, offset + limit)));
        }
        if (opts.method === 'delete') {
          JSON.parse(opts.payload).prefixes.forEach(p => { deleted.push(p); delete storage[p]; });
          return resp(200, '[]');
        }
        const path = decodeURIComponent(st[2]);
        if (path === failDownload) return resp(500, 'boom');
        return storage[path] ? resp(200, '', { bytes: storage[path].bytes, type: 'application/pdf' }) : resp(400, '{"error":"not_found"}');
      }
      const table = url.match(/\/rest\/v1\/(\w+)\?/)[1];
      const offset = Number(url.match(/offset=(\d+)/)[1]), limit = Number(url.match(/limit=(\d+)/)[1]);
      if (missing.includes(table)) return resp(404, '{"code":"PGRST205"}');
      if (table === failTable) return resp(401, '{"message":"Invalid API key"}');
      return resp(200, JSON.stringify(filterRows(rows[table] || [], url).slice(offset, offset + limit)));
    } },
    Utilities: { formatDate: () => '2026-12-01' },
    MimeType: { CSV: 'text/csv', PLAIN_TEXT: 'text/plain' },
    MailApp: { sendEmail: (to, subject, body) => mails.push({ to, subject, body }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    ScriptApp: {
      getProjectTriggers: () => triggers.map(t => ({ getHandlerFunction: () => t.fn, t })),
      deleteTrigger: x => triggers.splice(triggers.indexOf(x.t), 1),
      newTrigger(fn) {
        const t = { fn };
        const b = { timeBased: () => b, onMonthDay: d => (t.day = d, b), everyDays: n => (t.everyDays = n, b), atHour: h => (t.hour = h, b),
          inTimezone: z => (t.tz = z, b), create: () => (triggers.push(t), t) };
        return b;
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { ctx, calls, files, mails, triggers, root, folders, deleted, props, storage };
}

const PROPS = { SUPABASE_URL: 'https://abc.supabase.co/', SUPABASE_SECRET_KEY: 'sb_secret_test' };
const orderItems = Array.from({ length: 2345 }, (_, i) => ({ delivery_date: '2026-11-01', store_id: i + 1, product_id: 1, qty: i }));
const stores = [{ id: 1, name: 'Mum\'s "Provider", Toongabbie', area: 'Toongabbie\nNSW', archived: false, extra: null }];

// 1. A normal backup
{
  const t = setup({ props: PROPS, missing: ['deliveries'], rows: { order_items: orderItems, stores } });
  const summary = t.ctx.backupNow();
  const names = t.files.map(f => f.name);
  ok('one dated folder inside "Bakery backups"', t.root.children.length === 1 && t.root.children[0].name === 'Bakery backups'
    && t.folders.map(f => f.name).join() === 'Bakery backups,Backup 2026-12-01', t.folders.map(f => f.name));
  ok('one CSV per table (missing table skipped) + README', names.length === 15 && names.includes('order_items.csv')
    && !names.includes('deliveries.csv') && names.at(-1) === 'README.txt', names);
  const oi = t.files.find(f => f.name === 'order_items.csv').content.trim().split('\r\n');
  ok('all rows across pages (2,345 rows = 3 requests)', oi.length === 2346 && oi[0] === 'delivery_date,store_id,product_id,qty'
    && t.calls.filter(c => c.url.includes('/order_items?')).length === 3, [oi.length, t.calls.filter(c => c.url.includes('/order_items?')).length]);
  ok('pages in a stable order', t.calls.find(c => c.url.includes('/order_items?')).url
    === 'https://abc.supabase.co/rest/v1/order_items?select=*&order=delivery_date.asc,store_id.asc,product_id.asc&limit=1000&offset=0');
  const st = t.files.find(f => f.name === 'stores.csv').content;
  ok('CSV quotes commas, quotes and line breaks; empty for null',
    st === 'id,name,area,archived,extra\r\n1,"Mum\'s ""Provider"", Toongabbie","Toongabbie\nNSW",false,\r\n', st);
  ok('empty table: header-less empty file', t.files.find(f => f.name === 'prices.csv').content === '\r\n');
  ok('secret key sent as apikey only (new-style key)', t.calls.every(c => c.headers.apikey === 'sb_secret_test' && !c.headers.Authorization));
  ok('summary email to the script owner', t.mails.length === 1 && t.mails[0].to === 'owner@example.com'
    && /order_items: 2345 rows/.test(t.mails[0].body) && /deliveries: not in this database/.test(t.mails[0].body), t.mails[0]);
  ok('README lists the restore order', /Import data from CSV/.test(t.files.at(-1).content) && summary.length === 15);
  t.ctx.backupNow();
  ok('next backup goes into the same "Bakery backups" folder', t.root.children.length === 1 && t.root.children[0].children.length === 2);
}

// 2. Older service_role key: also sent as a bearer token
{
  const t = setup({ props: { ...PROPS, SUPABASE_SECRET_KEY: 'eyJhbGciOiJIUzI1NiJ9.x.y' } });
  t.ctx.backupNow();
  ok('older JWT key also sent as Authorization: Bearer', t.calls[0].headers.Authorization === 'Bearer eyJhbGciOiJIUzI1NiJ9.x.y');
}

// 3. Problems stop the backup with a clear message (Google emails you the error)
{
  const t = setup({ props: {} });
  let err = '';
  try { t.ctx.backupNow(); } catch (e) { err = e.message; }
  ok('no settings: tells you what to set, makes nothing', /Script properties/.test(err) && t.folders.length === 0, err);
  const t2 = setup({ props: PROPS, failTable: 'invoices' });
  err = '';
  try { t2.ctx.backupNow(); } catch (e) { err = e.message; }
  ok('wrong key: fails with the reason, no "saved" email', /Backup of invoices failed \(401\)/.test(err) && t2.mails.length === 0, err);
  const t3 = setup({ props: { ...PROPS, SUPABASE_URL: 'http://evil.example' } });
  err = '';
  try { t3.ctx.backupNow(); } catch (e) { err = e.message; }
  ok('only an https Supabase address is accepted', /Script properties/.test(err) && t3.calls.length === 0);
}

// 4. Monthly schedule
{
  const t = setup({ props: PROPS });
  t.ctx.setUpMonthlyBackup();
  t.ctx.setUpMonthlyBackup();
  ok('two triggers: tables on the 1st at 3 am, invoices every night at 2 am, Sydney (re-running doesn\'t add more)', t.triggers.length === 2
    && JSON.stringify(t.triggers[0]) === JSON.stringify({ fn: 'backupNow', day: 1, hour: 3, tz: 'Australia/Sydney' })
    && JSON.stringify(t.triggers[1]) === JSON.stringify({ fn: 'copyInvoicesNow', everyDays: 1, hour: 2, tz: 'Australia/Sydney' }), t.triggers);
  ok('setting up also makes a backup straight away', t.mails.length === 2);
}

// 6. Invoice PDFs into a folder per store, every night
{
  const ago = days => new Date(Date.now() - days * 86400e3).toISOString();
  const link = (code, invoice_id, path, created_at) => ({ code, invoice_id, number: code.slice(0, 10), path, created_at });
  const rows = {
    stores: [{ id: 3, name: 'Hamara Gaadi (Kellyville)' }, { id: 7, name: 'Uma Mart / Blacktown' }],
    invoices: [{ id: 1, store_id: 3, delivery_date: '2026-10-05', number: '261005-003' },
               { id: 2, store_id: 7, delivery_date: '2026-12-01', number: '261201-007' },
               { id: 3, store_id: 3, delivery_date: '2026-12-01', number: '261201-003' }],
    invoice_links: [
      link('261005-003-aaaaaaaaaa', 1, '2026-10/261005-003-aaaaaaaaaa.pdf', ago(70)),
      link('st261005-003-bbbbbbbbbb', null, '2026-10/st261005-003-bbbbbbbbbb.pdf', ago(69)),
      link('261201-007-cccccccccc', 2, '2026-12/261201-007-cccccccccc.pdf', ago(3)),
      link('261201-003-dddddddddd', 3, '2026-12/261201-003-dddddddddd.pdf', ago(2)),
      link('261201-003-eeeeeeeeee', 3, '2026-12/261201-003-eeeeeeeeee.pdf', ago(1)),  // newer version
    ],
  };
  const storage = Object.fromEntries(rows.invoice_links.map(l => [l.path, { created_at: l.created_at, bytes: `PDF ${l.code}` }]));
  const t = setup({ props: { ...PROPS }, rows, storage });
  const summary = t.ctx.copyInvoicesNow();
  const pdfs = t.files.filter(f => !f.trashed).map(f => `${f.folder.parent.parent.name}/${f.folder.parent.name}/${f.folder.name}/${f.name}=${f.content}`).sort();
  ok('each invoice in Bakery invoices / <store> / <month> / <number>.pdf (statements not copied)', JSON.stringify(pdfs) === JSON.stringify([
    'Bakery invoices/Hamara Gaadi (Kellyville)/2026-10/261005-003.pdf=PDF 261005-003-aaaaaaaaaa',
    'Bakery invoices/Hamara Gaadi (Kellyville)/2026-12/261201-003.pdf=PDF 261201-003-eeeeeeeeee',
    'Bakery invoices/Uma Mart - Blacktown/2026-12/261201-007.pdf=PDF 261201-007-cccccccccc',
  ]), pdfs);
  ok('only the newest version of an invoice is copied', !t.calls.some(c => c.url.includes('dddddddddd')));
  ok('remembers how far it got', t.props.INVOICES_COPIED_UNTIL === rows.invoice_links.at(-1).created_at);
  ok('PDFs over 62 days old removed from Supabase once copied (invoice and statement); newer kept',
    JSON.stringify(t.deleted.sort()) === JSON.stringify(['2026-10/261005-003-aaaaaaaaaa.pdf', '2026-10/st261005-003-bbbbbbbbbb.pdf'])
    && Object.keys(t.storage).length === 3, t.deleted);
  ok('summary says what happened', /copied to Google Drive: 3/.test(summary) && /removed from Supabase: 2/.test(summary), summary);
  // The next night: nothing new, nothing copied again
  const before = t.files.length;
  t.ctx.copyInvoicesNow();
  ok('next run: only new invoices (none)', t.files.length === before);
  // An invoice saved again (unlocked + reissued): the new PDF replaces the old file
  rows.invoice_links.push(link('261201-007-ffffffffff', 2, '2026-12/261201-007-ffffffffff.pdf', ago(0)));
  t.storage['2026-12/261201-007-ffffffffff.pdf'] = { created_at: ago(0), bytes: 'PDF v2' };
  t.ctx.copyInvoicesNow();
  const uma = t.files.filter(f => f.name === '261201-007.pdf');
  ok('a newer version replaces the old file in Drive', uma.length === 2 && uma[0].trashed && !uma[1].trashed && uma[1].content === 'PDF v2');
  // Nothing removed from storage before it has been copied
  const t2 = setup({ props: { ...PROPS }, rows: { ...rows, invoice_links: rows.invoice_links.slice(0, 1) },
    storage: { ...storage }, failDownload: '2026-10/261005-003-aaaaaaaaaa.pdf' });
  let err = '';
  try { t2.ctx.copyInvoicesNow(); } catch (e) { err = e.message; }
  ok('a failed copy stops with the reason and removes nothing', /Copying invoice 261005-003 failed \(500\)/.test(err)
    && !t2.deleted.length && !t2.props.INVOICES_COPIED_UNTIL, err);
  // Gone from storage (e.g. removed earlier): skipped, not an error
  const t3 = setup({ props: { ...PROPS }, rows: { ...rows, invoice_links: rows.invoice_links.slice(2, 3) }, storage: {} });
  ok('a PDF no longer in storage is skipped', /no longer stored/.test(t3.ctx.copyInvoicesNow()) && !t3.files.length);
}

// 5. Every table in supabase/schema.sql is backed up
{
  const schema = readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
  const tables = [...schema.matchAll(/create table if not exists public\.(\w+)/g)].map(m => m[1]).sort();
  const t = setup({ props: PROPS });
  const backed = vm.runInContext('BACKUP_TABLES.map(t => t[0])', t.ctx).sort();
  ok('every database table is in the backup', JSON.stringify(backed) === JSON.stringify(tables), { tables, backed });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
