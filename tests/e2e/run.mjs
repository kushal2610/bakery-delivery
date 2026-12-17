// App tests: builds a test copy of index.html wired to the fake Supabase
// (mock_supabase.js), drives headless Chrome over the DevTools protocol, runs
// tests.js, and saves screenshots plus a PDF of the printed invoices to out/.
//   Run:  cd tests && npm run test:app        (Chrome path: set CHROME=...)
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(here, 'out');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// ── build the test pages ──
const app = readFileSync(join(root, 'index.html'), 'utf8');
const cdn = app.match(/<script defer src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@[^"]+"[^>]*><\/script>/s);
if (!cdn) throw new Error('Supabase <script> tag not found in index.html');
const mocked = app.replace(cdn[0], '<script src="mock_supabase.js"></script>');
const setConfig = (page, url, key) => {
  let n = 0;
  page = page.replace(/const SUPABASE_URL\s*=\s*'[^']*';/, () => (n++, `const SUPABASE_URL = '${url}';`));
  page = page.replace(/const SUPABASE_ANON_KEY\s*=\s*'[^']*';/, () => (n++, `const SUPABASE_ANON_KEY = '${key}';`));
  if (n !== 2) throw new Error('Supabase config constants not found');
  return page;
};
// The app's public address: links sent to stores must never point at a local copy
const appUrl = app.match(/const APP_URL\s*=\s*'([^']*)';/)?.[1] || '';
const appUrlOk = /^https:\/\/[^/]+\/.*\/$/.test(appUrl) || /^https:\/\/[^/]+\/$/.test(appUrl);
// The real project's URL/key/address in index.html are never used by the tests
writeFileSync(join(out, 'app.html'),
  setConfig(mocked, 'https://test.supabase.co', 'test-key')
    .replace(/const APP_URL\s*=\s*'[^']*';/, `const APP_URL = new URL('./', location.href).href;  // test server`)
    .replace('</body>', '<script src="tests.js"></script>\n</body>'));
writeFileSync(join(out, 'unconfigured.html'),
  setConfig(mocked, 'https://YOUR-PROJECT-REF.supabase.co', 'YOUR-ANON-OR-PUBLISHABLE-KEY'));
for (const f of ['mock_supabase.js', 'tests.js']) copyFileSync(join(here, f), join(out, f));
for (const f of ['gj06-logo.png', 'invoicing.js']) copyFileSync(join(root, f), join(out, f));
// The short-link page must use the same Supabase project as the app
const linkPage = readFileSync(join(root, 'i.html'), 'utf8');
const cfg = page => ['SUPABASE_URL', 'SUPABASE_ANON_KEY'].map(k => page.match(new RegExp(`const ${k}\\s*=\\s*'([^']*)'`))?.[1]);
const sameConfig = JSON.stringify(cfg(linkPage)) === JSON.stringify(cfg(app)) && !!cfg(app)[0];
// Served below with a fake Supabase at /sb that knows one link code
const LINK_OK = '261211-004-abcdefghij', LINK_PDF = '/sb/storage/v1/object/sign/invoice-pdfs/2026-12/x.pdf?token=1';
let linkCalls = [];
// Serve out/ over http (like the real site; file:// pages can't load the logo)
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png' };
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/sb/rest/v1/rpc/invoice_link' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c).on('end', () => {
      const code = JSON.parse(body).p_code;
      linkCalls.push({ code, apikey: req.headers.apikey });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(code === LINK_OK ? site + LINK_PDF : null));
    });
    return;
  }
  if (path.startsWith('/sb/storage/')) { res.writeHead(200, { 'Content-Type': 'text/plain' }).end('the invoice PDF'); return; }
  const name = decodeURIComponent(path).replace(/^\/+/, '');
  if (!/^[\w.-]+$/.test(name)) { res.writeHead(404).end(); return; }
  try {
    const body = readFileSync(join(out, name));
    res.writeHead(200, { 'Content-Type': TYPES[extname(name)] || 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${server.address().port}`;
// i.html checks the PDF link starts with its Supabase URL (any https *.supabase.co in real use)
writeFileSync(join(out, 'i.html'), linkPage
  .replace(/const SUPABASE_URL\s*=\s*'[^']*';/, `const SUPABASE_URL = '${site}/sb';`)
  .replace(/const SUPABASE_ANON_KEY\s*=\s*'[^']*';/, `const SUPABASE_ANON_KEY = 'link-test-key';`));


// ── drive Chrome ──
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${join(out, 'profile')}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ready = false;
for (let i = 0; i < 100 && !ready; i++) {
  try { await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); ready = true; } catch { await sleep(100); }
}
const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let nextId = 1;
const waiting = new Map(), listeners = [], errors = [];
ws.addEventListener('message', ev => {
  const msg = JSON.parse(ev.data);
  if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); return; }
  if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map(a => a.value ?? a.description).join(' '));
  listeners.forEach(l => l(msg));
});
const send = (method, params = {}) => new Promise(r => { const id = nextId++; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const navigate = async url => {
  const loaded = new Promise(r => listeners.push(m => { if (m.method === 'Page.loadEventFired') r(); }));
  await send('Page.navigate', { url });
  await loaded;
};
const evaluate = async (expression, timeout = 90000) => {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout });
  if (res.result?.exceptionDetails) return { error: res.result.exceptionDetails.exception?.description };
  return res.result?.result?.value;
};
const shot = async name => writeFileSync(join(out, name), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

let failed = 0;
const report = line => { if (!line.startsWith('PASS')) failed++; console.log(line); };

// 1. Not configured yet
await navigate(site + '/unconfigured.html');
await sleep(1200);
const setup = await evaluate(`[document.getElementById('loginScreen').hidden, document.getElementById('loginError').textContent, document.getElementById('loginBtn').disabled]`);
report((setup[0] === false && /Setup needed/.test(setup[1]) && setup[2] === true ? 'PASS' : 'FAIL') + ' unconfigured: setup message, sign-in disabled');

// 1b. The short invoice link page (i.html)
report(`${sameConfig ? 'PASS' : 'FAIL'} i.html uses the same Supabase URL and key as index.html`);
report(`${appUrlOk ? 'PASS' : 'FAIL'} index.html has the app's public https address for links (APP_URL)  ${appUrl}`);
await navigate(`${site}/i.html#${LINK_OK}`);
await sleep(1500);
const opened = await evaluate('location.href');
report(`${opened === site + LINK_PDF && linkCalls[0]?.code === LINK_OK && linkCalls[0]?.apikey === 'link-test-key' ? 'PASS' : 'FAIL'} link page: opens the invoice PDF${opened === site + LINK_PDF ? '' : '  ' + opened}`);
await navigate(`${site}/i.html#261211-004-zzzzzzzzzz`);
await sleep(1000);
const expired = await evaluate(`[document.getElementById('title').textContent, document.getElementById('msg').textContent, location.pathname]`);
report(`${expired[0] === 'Invoice 261211-004' && /expired/.test(expired[1]) && expired[2] === '/i.html' ? 'PASS' : 'FAIL'} link page: unknown or expired code says so${expired[0] === 'Invoice 261211-004' ? '' : '  ' + JSON.stringify(expired)}`);
await navigate(`${site}/i.html?st261211-004-zzzzzzzzzz`);
await sleep(1000);
const stmt = await evaluate(`[document.getElementById('title').textContent, document.getElementById('msg').textContent]`);
report(`${stmt[0] === 'Your statement' && /statement has been updated/.test(stmt[1]) ? 'PASS' : 'FAIL'} link page: statement links are recognised${stmt[0] === 'Your statement' ? '' : '  ' + JSON.stringify(stmt)}`);
linkCalls = [];
await navigate(`${site}/i.html?261211`);  // (a new page: a #-only change wouldn't reload)
await sleep(600);
const partial = await evaluate(`document.getElementById('title').textContent`);
report(`${partial === 'Link not complete' && !linkCalls.length ? 'PASS' : 'FAIL'} link page: a cut-off link asks nothing of the database`);
await shot('link-expired.png');

// 2. The suite
await navigate(site + '/app.html');
await sleep(1200);
const results = await evaluate('runTests()');
(Array.isArray(results) ? results : [`FAIL suite did not finish: ${JSON.stringify(results)}`]).forEach(report);

// 3. Screenshots + the printed invoices as an A4 PDF
const signInAs = (email, page) => evaluate(`(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  if (currentUser) await signOutNow();
  document.getElementById('loginEmail').value = '${email}';
  document.getElementById('loginPassword').value = 'pw';
  await signIn();
  const t = Date.now(); while (!dataLoaded && Date.now() - t < 3000) await sleep(20);
  await sleep(300);
  document.getElementById('installBanner').style.display = 'none';
  document.getElementById('toast').classList.remove('show');
  showPage('${page}'); window.scrollTo(0, 0);
  await sleep(300);
})()`);
await signInAs('owner@test.com', 'route');
await shot('route-admin.png');
await evaluate(`(async () => { showPage('stores'); openEditStore(3); await new Promise(r => setTimeout(r, 200)); })()`);
await shot('store-form.png');
await evaluate(`(async () => {
  closeStoreModal(); showPage('invoices');
  document.getElementById('invFrom').value = currentDate; document.getElementById('invTo').value = currentDate;
  await loadInvoicesPage(); INV.open = null; toggleInvoice('7|' + currentDate); window.scrollTo(0, 0);
  await new Promise(r => setTimeout(r, 200));
})()`);
await shot('invoices-admin.png');
await evaluate(`(async () => {
  __mock.db.customer_payments.push({ id: 900, store_id: 4, paid_on: currentDate, amount: 12.5, method: 'online', reference: 'Bank transfer' });
  setInvoiceView('customers'); await loadCustomers(); CUST.open = null; await toggleCustomer(4);
  document.querySelector('#custList [data-store="4"]').scrollIntoView();
  await new Promise(r => setTimeout(r, 200));
})()`);
await shot('customers-admin.png');
await evaluate(`(async () => {
  __mock.db.opening_balances.push({ store_id: 4, amount: 40 });
  await loadCustomers();
  tickUnpaid(1, true); document.querySelector('#custUnpaid input[data-i="1"]').checked = true;
  document.getElementById('custUnpaid').scrollIntoView({ block: 'start' }); window.scrollBy(0, -230);
  await new Promise(r => setTimeout(r, 200));
})()`);
await shot('customers-ticks.png');
await evaluate(`(async () => {
  __mock.db.opening_balances.length = 0; CUST.detail.ticked.clear(); await loadCustomers();
  setInvoiceView('invoices'); window.scrollTo(0, 0); await loadInvoicesPage();
  INV.open = '4|' + currentDate; renderInvoiceList();
  await new Promise(r => setTimeout(r, 200));
})()`);
await shot('invoices-sent.png');
await evaluate(`(async () => {
  setInvoiceView('invoices'); window.scrollTo(0, 0); await loadInvoicesPage();
  await previewInvoice('7|' + currentDate);
  const t = Date.now(); while (!document.querySelector('#pdfPages canvas') && Date.now() - t < 20000) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 500));
})()`);
await shot('preview.png');
await evaluate(`closePreview()`);
await evaluate(`(async () => {
  await sendInvoice('7|' + currentDate, 'whatsapp');
  document.getElementById('toast').classList.remove('show');
  await new Promise(r => setTimeout(r, 300));
})()`);
await shot('send-whatsapp.png');
await evaluate(`(async () => {
  closeSendSheet(); await sendInvoice('7|' + currentDate, 'email');
  document.getElementById('toast').classList.remove('show');
  await new Promise(r => setTimeout(r, 300));
})()`);
await shot('send-email.png');
await evaluate(`(async () => {
  closeSendSheet(); await new Promise(r => setTimeout(r, 300));
})()`);
await shot('invoices-fab.png');
await evaluate(`(async () => {
  openNewInvoice();
  document.getElementById('niDate').value = addDays(currentDate, 3);
  niPickStore(9);
  await loadNewInvoice();
  niChange(PRODUCTS[0].id, 1); niChange(PRODUCTS[0].id, 1); niSet(PRODUCTS[2].id, 5);
  document.getElementById('ni-' + PRODUCTS[2].id).value = 5;
  await new Promise(r => setTimeout(r, 300));
})()`);
await shot('new-invoice.png');
await evaluate(`(async () => {
  document.getElementById('niSearch').value = 'black'; niSearchStores();
  await new Promise(r => setTimeout(r, 200));
})()`);
await shot('new-invoice-search.png');
await evaluate(`(async () => {
  closeNewInvoice(); showPage('stores'); openEditStore(4);
  document.getElementById('fFuelOn').click(); document.getElementById('fFreight').value = '3.50';
  document.getElementById('fCharges').scrollIntoView({ block: 'center' });
  await new Promise(r => setTimeout(r, 200));
})()`);
await shot('store-charges.png');
await evaluate(`(async () => {
  closeStoreModal(); showPage('invoices');
  document.getElementById('invFrom').value = currentDate; document.getElementById('invTo').value = currentDate;
  await loadInvoicesPage();
  INV.open = '4|' + currentDate; INV.charges = INV.open; renderInvoiceList();
  document.getElementById('icFreight').scrollIntoView({ block: 'center' });
  await new Promise(r => setTimeout(r, 200));
})()`);
await shot('invoice-charges.png');
await evaluate(`INV.charges = null; INV.open = null; renderInvoiceList()`);
// The invoices PDF exactly as the app makes it
const pdfB64 = await evaluate(`(async () => {
  closeStoreModal(); window.confirm = () => true;
  Object.assign(__mock.db.business_settings[0], { fuel_levy: 2, freight_fee: 5, freight_under: 50 });
  await refreshCatalog();
  let b64 = null;
  window.printPdfBlob = async blob => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    b64 = btoa(bin);
    return true;
  };
  await printInvoices();
  return b64;
})()`);
const pdf = Buffer.from(pdfB64 || '', 'base64');
writeFileSync(join(out, 'invoices.pdf'), pdf);
const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
report(`${pages === 4 ? 'PASS' : 'FAIL'} invoices.pdf has one A4 page per invoice (4)${pages === 4 ? '' : `  [${pages}]`}`);

// Page 1 of a PDF as an image, drawn with pdf.js (needs internet; skipped if offline)
const renderPage1 = async (b64, name) => {
  const png = await evaluate(`(async () => {
    try {
      if (!window.pdfjsLib) await new Promise((ok, fail) => { const s = document.createElement('script');
        s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js'; s.onload = ok; s.onerror = fail; document.head.append(s); });
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      const bytes = Uint8Array.from(atob('${b64 || ''}'), c => c.charCodeAt(0));
      const page = await (await pdfjsLib.getDocument({ data: bytes }).promise).getPage(1);
      const vp = page.getViewport({ scale: 1.5 });
      const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      return c.toDataURL('image/png').split(',')[1];
    } catch (e) { return null; }
  })()`);
  if (png) writeFileSync(join(out, name), Buffer.from(png, 'base64'));
  else console.log(`(${name} skipped: pdf.js could not be loaded)`);
};
await renderPage1(pdfB64, 'invoice-page1.png');

// A statement (store 4: a credit, a part payment and an opening balance)
const stB64 = await evaluate(`(async () => {
  const db = __mock.db;
  db.invoice_credits.push({ id: 901, store_id: 4, delivery_date: currentDate, amount: 2.5, reason: 'damaged' });
  db.opening_balances.push({ store_id: 4, amount: 40 });
  db.customer_payments.push({ id: 902, store_id: 4, paid_on: currentDate, amount: 50, method: 'cash', reference: '' });
  const st = await statementData(4, currentDate, currentDate);
  const doc = await statementPdf(st, db.business_settings[0], false);
  const bytes = new Uint8Array(doc.output('arraybuffer'));
  let bin = '';
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
})()`);
writeFileSync(join(out, 'statement.pdf'), Buffer.from(stB64 || '', 'base64'));
await renderPage1(stB64, 'statement-page1.png');

// The Route tab's Save PDF (admin: cash stores highlighted, cash total in the corner)
const routeB64 = await evaluate('window.routePdfB64 || ""');
if (routeB64) await renderPage1(routeB64, 'route-page1.png');



console.log(`\nconsole errors: ${errors.length ? '\n  ' + errors.join('\n  ') : 'none'}`);
console.log(`${failed ? failed + ' failed' : 'all passed'} · screenshots and invoices.pdf in ${out}`);
ws.close();
proc.kill();
server.close();
process.exit(failed || errors.length ? 1 : 0);
