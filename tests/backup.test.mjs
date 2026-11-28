// Tests backup/drive-backup.gs (a Google Apps Script) in Node, with stand-ins
// for the Google services it uses.   Run:  cd tests && npm run test:backup
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../backup/drive-backup.gs', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : '  ' + JSON.stringify(extra)}`); };

function setup({ props, missing = [], failTable = null, rows = {} }) {
  const calls = [], files = [], mails = [], triggers = [], folders = [];
  const folder = name => {
    const f = { name, children: [], files: [],
      createFolder(n) { const c = folder(n); this.children.push(c); folders.push(c); return c; },
      getFoldersByName(n) { const m = this.children.filter(c => c.name === n); let i = 0; return { hasNext: () => i < m.length, next: () => m[i++] }; },
      createFile(n, content, type) { const file = { folder: this.name, name: n, content, type }; this.files.push(file); files.push(file); return file; },
      getUrl: () => `https://drive.google.com/drive/folders/${name.replace(/\W/g, '')}` };
    return f;
  };
  const root = folder('My Drive');
  const ctx = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] ?? null }) },
    DriveApp: { getRootFolder: () => root },
    UrlFetchApp: { fetch(url, opts) {
      calls.push({ url, headers: opts.headers });
      const table = url.match(/\/rest\/v1\/(\w+)\?/)[1];
      const offset = Number(url.match(/offset=(\d+)/)[1]), limit = Number(url.match(/limit=(\d+)/)[1]);
      const resp = (c, body) => ({ getResponseCode: () => c, getContentText: () => body });
      if (missing.includes(table)) return resp(404, '{"code":"PGRST205"}');
      if (table === failTable) return resp(401, '{"message":"Invalid API key"}');
      return resp(200, JSON.stringify((rows[table] || []).slice(offset, offset + limit)));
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
        const b = { timeBased: () => b, onMonthDay: d => (t.day = d, b), atHour: h => (t.hour = h, b),
          inTimezone: z => (t.tz = z, b), create: () => (triggers.push(t), t) };
        return b;
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { ctx, calls, files, mails, triggers, root, folders };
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
  ok('one CSV per table (missing table skipped) + README', names.length === 14 && names.includes('order_items.csv')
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
  ok('README lists the restore order', /Import data from CSV/.test(t.files.at(-1).content) && summary.length === 14);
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
  ok('one monthly trigger: 1st of the month, 3 am Sydney (re-running doesn\'t add more)', t.triggers.length === 1
    && JSON.stringify(t.triggers[0]) === JSON.stringify({ fn: 'backupNow', day: 1, hour: 3, tz: 'Australia/Sydney' }), t.triggers);
  ok('setting up also makes a backup straight away', t.mails.length === 2);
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
