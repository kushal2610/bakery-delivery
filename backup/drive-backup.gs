/**
 * Bakery Delivery: monthly backup to Google Drive.
 *
 * Runs in YOUR Google account (script.google.com). On the 1st of each month
 * it copies every table of the Supabase database into a new folder
 * "Bakery backups / Backup YYYY-MM-DD" in your Drive (one CSV file per
 * table) and emails you a short summary. Old backups are kept.
 *
 * Setup (once; see README "Monthly backup to Google Drive"):
 *   1. script.google.com → New project → paste this file → Save.
 *   2. Project Settings (⚙) → Script properties → add
 *        SUPABASE_URL         https://YOUR-PROJECT.supabase.co
 *        SUPABASE_SECRET_KEY  a secret key made for this backup
 *   3. Choose "setUpMonthlyBackup" at the top → Run → allow access.
 *      That makes the first backup now and schedules the monthly one.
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
const PAGE_SIZE = 1000;  // rows per request (Supabase's usual maximum)

/** Makes a backup now and runs one on the 1st of every month (3 am Sydney). */
function setUpMonthlyBackup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'backupNow')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('backupNow').timeBased().onMonthDay(1).atHour(3).inTimezone('Australia/Sydney').create();
  backupNow();
}

/** One backup: a new dated folder with one CSV file per table. */
function backupNow() {
  const props = PropertiesService.getScriptProperties();
  const url = String(props.getProperty('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const key = String(props.getProperty('SUPABASE_SECRET_KEY') || '').trim();
  if (!/^https:\/\/[\w.-]+$/.test(url) || !key) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY in Project Settings → Script properties');
  }
  const stamp = Utilities.formatDate(new Date(), 'Australia/Sydney', 'yyyy-MM-dd');
  const folder = childFolder_(DriveApp.getRootFolder(), BACKUP_FOLDER).createFolder(`Backup ${stamp}`);
  const summary = [];
  for (const [table, order] of BACKUP_TABLES) {
    const rows = fetchTable_(url, key, table, order);
    if (rows === null) { summary.push(`${table}: not in this database (skipped)`); continue; }
    folder.createFile(`${table}.csv`, toCsv_(rows), MimeType.CSV);
    summary.push(`${table}: ${rows.length} row${rows.length === 1 ? '' : 's'}`);
  }
  folder.createFile('README.txt', [
    `Bakery Delivery backup, ${stamp} (Sydney time).`,
    'One CSV file per table of the Supabase database. Open them in Excel or Google Sheets.',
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

// All rows of one table, a page at a time; null if the table doesn't exist
function fetchTable_(url, key, table, order) {
  const headers = { apikey: key };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;  // older "service_role" key
  const sort = order.split(',').map(c => `${c}.asc`).join(',');
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const res = UrlFetchApp.fetch(`${url}/rest/v1/${table}?select=*&order=${sort}&limit=${PAGE_SIZE}&offset=${offset}`,
      { headers, muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code === 404) return null;
    if (code !== 200) throw new Error(`Backup of ${table} failed (${code}): ${res.getContentText().slice(0, 300)}`);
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
