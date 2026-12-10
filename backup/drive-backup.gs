/**
 * Bakery Delivery: backups to Google Drive.
 *
 * Runs in YOUR Google account (script.google.com):
 *   • Every night (2 am Sydney): copies each newly saved invoice PDF into
 *     "Bakery invoices / <Store> / <YYYY-MM> / <invoice no>.pdf". A newer
 *     version of an invoice replaces the older file. PDFs copied more than
 *     62 days ago (their links have expired) are then removed from Supabase
 *     storage, so it doesn't fill up. Drive keeps them.
 *   • On the 1st of each month (3 am): copies every table of the database
 *     into a new folder "Bakery backups / Backup YYYY-MM-DD" (one CSV file per
 *     table) and emails you a short summary. Old backups are kept.
 *
 * Setup (once; see README "Monthly backup to Google Drive"):
 *   1. script.google.com → New project → paste this file → Save.
 *   2. Project Settings (⚙) → Script properties → add
 *        SUPABASE_URL         https://YOUR-PROJECT.supabase.co
 *        SUPABASE_SECRET_KEY  a secret key made for this backup
 *   3. Choose "setUpMonthlyBackup" at the top → Run → allow access.
 *      That makes a backup and copies the invoices now, and schedules both.
 *
 * The secret key can read everything, so it lives only in this script's
 * properties (never in the app or on GitHub). Delete it in Supabase to stop.
 */

// Every table, with the columns that keep the order stable between pages
const BACKUP_TABLES = [
  ['stores', 'id'],
  ['products', 'id'],
  ['prices', 'id'],
  ['order_items', 'delivery_date,store_id,product_id'],
  ['order_item_prices', 'delivery_date,store_id,product_id'],
  ['deliveries', 'delivery_date,store_id'],
  ['production', 'production_date,product_id'],
  ['business_settings', 'id'],
  ['profiles', 'id'],
  ['invoices', 'id'],
  ['invoice_lines', 'invoice_id,product_id'],
  ['invoice_credits', 'id'],
  ['customer_payments', 'id'],
  ['opening_balances', 'store_id'],
  ['invoice_links', 'code'],
];
const BACKUP_FOLDER = 'Bakery backups';
const INVOICE_FOLDER = 'Bakery invoices';
const PDF_BUCKET = 'invoice-pdfs';
const KEEP_DAYS = 62;              // in Supabase storage after copying (links work 60 days)
const PAGE_SIZE = 1000;            // rows per request (Supabase's usual maximum)
const TIME_BUDGET_MS = 4.5 * 60e3; // Google stops a run at 6 minutes; the rest is copied the next night
const COPIED_UNTIL = 'INVOICES_COPIED_UNTIL';  // script property: the last copied link's time

/** Makes a backup and copies the invoices now; schedules both. */
function setUpMonthlyBackup() {
  ScriptApp.getProjectTriggers()
    .filter(t => ['backupNow', 'copyInvoicesNow'].includes(t.getHandlerFunction()))
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('backupNow').timeBased().onMonthDay(1).atHour(3).inTimezone('Australia/Sydney').create();
  ScriptApp.newTrigger('copyInvoicesNow').timeBased().everyDays(1).atHour(2).inTimezone('Australia/Sydney').create();
  backupNow();
  copyInvoicesNow();
}

function settings_() {
  const props = PropertiesService.getScriptProperties();
  const url = String(props.getProperty('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const key = String(props.getProperty('SUPABASE_SECRET_KEY') || '').trim();
  if (!/^https:\/\/[\w.-]+$/.test(url) || !key) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY in Project Settings → Script properties');
  }
  const headers = { apikey: key };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;  // older "service_role" key
  return { url, headers, props };
}

/** One backup: a new dated folder with one CSV file per table. */
function backupNow() {
  const { url, headers } = settings_();
  const stamp = Utilities.formatDate(new Date(), 'Australia/Sydney', 'yyyy-MM-dd');
  const folder = childFolder_(DriveApp.getRootFolder(), BACKUP_FOLDER).createFolder(`Backup ${stamp}`);
  const summary = [];
  for (const [table, order] of BACKUP_TABLES) {
    const sort = order.split(',').map(c => `${c}.asc`).join(',');
    const rows = fetchRows_(url, headers, `${table}?select=*&order=${sort}`);
    if (rows === null) { summary.push(`${table}: not in this database (skipped)`); continue; }
    folder.createFile(`${table}.csv`, toCsv_(rows), MimeType.CSV);
    summary.push(`${table}: ${rows.length} row${rows.length === 1 ? '' : 's'}`);
  }
  folder.createFile('README.txt', [
    `Bakery Delivery backup, ${stamp} (Sydney time).`,
    'One CSV file per table of the Supabase database. Open them in Excel or Google Sheets.',
    `Invoice PDFs are in the "${INVOICE_FOLDER}" folder, one folder per store.`,
    'To restore into an empty database: run supabase/schema.sql, then import each file in',
    'Supabase → Table Editor → (table) → Insert → Import data from CSV, in this order:',
    BACKUP_TABLES.map(t => t[0]).join(', '),
    '',
    ...summary,
  ].join('\n'), MimeType.PLAIN_TEXT);
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), `Bakery backup ${stamp} saved to Google Drive`,
    `Saved to Google Drive → ${BACKUP_FOLDER} → Backup ${stamp}\n\n${summary.join('\n')}\n\n${folder.getUrl()}`);
  return summary;
}

/** Copies newly saved invoice PDFs into their store's folder; then tidies storage. */
function copyInvoicesNow() {
  const { url, headers, props } = settings_();
  const started = Date.now();
  const since = props.getProperty(COPIED_UNTIL) || '1970-01-01T00:00:00Z';
  const links = fetchRows_(url, headers, 'invoice_links?select=code,invoice_id,number,path,created_at'
    + `&invoice_id=not.is.null&created_at=gt.${encodeURIComponent(since)}&order=created_at.asc,code.asc`);
  if (links === null) throw new Error('No invoice_links table: re-run supabase/schema.sql');
  const invoices = {};
  const ids = [...new Set(links.map(l => l.invoice_id))];
  for (let i = 0; i < ids.length; i += 100) {
    (fetchRows_(url, headers, `invoices?select=id,store_id,delivery_date,number&id=in.(${ids.slice(i, i + 100).join(',')})&order=id.asc`) || [])
      .forEach(inv => { invoices[inv.id] = inv; });
  }
  const stores = {};
  (fetchRows_(url, headers, 'stores?select=id,name&order=id.asc') || []).forEach(s => { stores[s.id] = s.name; });
  // Several versions of one invoice since the last run: only the newest is copied
  const newest = {};
  links.forEach((l, i) => { newest[l.invoice_id] = i; });

  const root = childFolder_(DriveApp.getRootFolder(), INVOICE_FOLDER);
  let copied = 0, skipped = 0, finished = true;
  for (let i = 0; i < links.length; i++) {
    if (Date.now() - started > TIME_BUDGET_MS) { finished = false; break; }
    const link = links[i], inv = invoices[link.invoice_id];
    if (newest[link.invoice_id] === i && inv) {
      const res = UrlFetchApp.fetch(`${url}/storage/v1/object/${PDF_BUCKET}/${encodePath_(link.path)}`, { headers, muteHttpExceptions: true });
      const code = res.getResponseCode();
      if (code === 200) {
        const name = `${inv.number}.pdf`;
        const store = String(stores[inv.store_id] || `Store ${inv.store_id}`).replace(/[\\/:*?"<>|]+/g, '-').trim();
        const folder = childFolder_(childFolder_(root, store), String(inv.delivery_date).slice(0, 7));
        const old = folder.getFilesByName(name);
        while (old.hasNext()) old.next().setTrashed(true);  // a newer version replaces it
        folder.createFile(res.getBlob().setName(name));
        copied++;
      } else if (code === 400 || code === 404) {
        skipped++;  // no longer in storage
      } else {
        throw new Error(`Copying invoice ${inv.number} failed (${code}): ${res.getContentText().slice(0, 300)}`);
      }
    }
    props.setProperty(COPIED_UNTIL, link.created_at);  // carry on from here next time
  }
  const removed = finished ? cleanUpStorage_(url, headers, props.getProperty(COPIED_UNTIL)) : 0;
  const summary = `Invoices copied to Google Drive: ${copied}${skipped ? `, ${skipped} no longer stored` : ''}`
    + `${finished ? '' : ' (more next run)'}; old PDFs removed from Supabase: ${removed}`;
  console.log(summary);
  return summary;
}

// Removes PDFs (and statements) older than KEEP_DAYS from storage, but only
// those made before the last invoice copied to Drive. Returns how many.
function cleanUpStorage_(url, headers, copiedUntil) {
  if (!copiedUntil) return 0;
  const cutoff = new Date(Math.min(Date.now() - KEEP_DAYS * 86400e3, Date.parse(copiedUntil))).toISOString();
  let removed = 0;
  const months = storageList_(url, headers, '').filter(o => o.id == null && /^\d{4}-\d{2}$/.test(o.name)).map(o => o.name);
  for (const month of months.filter(m => m <= cutoff.slice(0, 7))) {
    const old = storageList_(url, headers, `${month}/`).filter(o => o.id != null && o.created_at && o.created_at < cutoff)
      .map(o => `${month}/${o.name}`);
    for (let i = 0; i < old.length; i += 100) {
      const res = UrlFetchApp.fetch(`${url}/storage/v1/object/${PDF_BUCKET}`, { method: 'delete', headers,
        contentType: 'application/json', payload: JSON.stringify({ prefixes: old.slice(i, i + 100) }), muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) throw new Error(`Removing old PDFs failed (${res.getResponseCode()}): ${res.getContentText().slice(0, 300)}`);
      removed += old.slice(i, i + 100).length;
    }
  }
  return removed;
}

// Files and folders (folders have id null) directly inside a storage folder
function storageList_(url, headers, prefix) {
  const out = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const res = UrlFetchApp.fetch(`${url}/storage/v1/object/list/${PDF_BUCKET}`, { method: 'post', headers,
      contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ prefix, limit: PAGE_SIZE, offset, sortBy: { column: 'name', order: 'asc' } }) });
    if (res.getResponseCode() !== 200) throw new Error(`Listing stored PDFs failed (${res.getResponseCode()}): ${res.getContentText().slice(0, 300)}`);
    const page = JSON.parse(res.getContentText());
    out.push(...page);
    if (page.length < PAGE_SIZE) return out;
  }
}

const encodePath_ = p => String(p).split('/').map(encodeURIComponent).join('/');

// All rows of a query (PostgREST), a page at a time; null if the table doesn't exist
function fetchRows_(url, headers, query) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const res = UrlFetchApp.fetch(`${url}/rest/v1/${query}&limit=${PAGE_SIZE}&offset=${offset}`,
      { headers, muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code === 404) return null;
    if (code !== 200) throw new Error(`Backup of ${query.split('?')[0]} failed (${code}): ${res.getContentText().slice(0, 300)}`);
    const page = JSON.parse(res.getContentText());
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

// CSV with a header row of every column found
function toCsv_(rows) {
  const cols = [];
  rows.forEach(r => Object.keys(r).forEach(c => { if (!cols.includes(c)) cols.push(c); }));
  const cell = v => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}

function childFolder_(parent, name) {
  const found = parent.getFoldersByName(name);
  return found.hasNext() ? found.next() : parent.createFolder(name);
}
