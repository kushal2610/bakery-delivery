// In-page test suite for index.html, run by e2e/run.mjs against the fake
// Supabase in mock_supabase.js. Returns a list of "PASS …" / "FAIL …" lines.
window.runTests = async function () {
  const R = [];
  const ok = (name, cond, extra) => R.push(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : '  [' + JSON.stringify(extra) + ']'}`);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { try { if (fn()) return true; } catch (_) {} await wait(20); } return false; }
  const M = window.__mock;
  const $ = id => document.getElementById(id);
  const visible = el => !!el && el.offsetParent !== null;
  const toast = () => $('toast').textContent;
  const dbQty = (date, s, p) => M.db.order_items.find(r => r.delivery_date === date && r.store_id === s && r.product_id === p)?.qty;
  const dbStore = id => M.db.stores.find(s => s.id === id);
  const writes = (t, op) => M.log.filter(l => l.t === t && (!op || l.op === op));
  const visibleTabs = () => [...document.querySelectorAll('.tab')].filter(visible).map(t => t.id.replace('tab-', '')).join(',');
  const activePage = () => document.querySelector('.page.active').id.replace('page-', '');
  const cards = () => [...document.querySelectorAll('#storeList .store-card')].map(c => Number(c.id.slice(5)));
  const switchText = () => [...document.querySelectorAll('#page-orders .route-opt')].map(b => b.childNodes[0].textContent.trim()).join(' | ');
  const typeQty = async (pid, store, v) => { const el = $(`${pid}-${store}`); el.value = v; el.dispatchEvent(new Event('change')); await until(() => !pending.size); };
  const rowState = pid => $(`baked-${pid}`).closest('.prod-row').className.replace('prod-row', '').trim();
  const text = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const R1 = ROUTES[1].label, R2 = ROUTES[2].label;

  // Printing: keep the invoice PDF (uncompressed, so its text is readable)
  // instead of opening the print dialog
  let printCalls = 0, lastPdf = null;
  window.printPdfBlob = async blob => { printCalls++; lastPdf = await blob.text(); return true; };
  let confirmAnswer = true;
  window.confirm = () => confirmAnswer;
  const pdfPages = () => (lastPdf?.match(/\/Type \/Page[^s]/g) || []).length;
  const pdfHas = s => !!lastPdf?.includes(`(${String(s).replace(/[()\\]/g, '\\$&')})`);
  const invData = async storeId => invoiceData((await invoiceRecs([{ storeId, date: currentDate }], false))[0], M.db.business_settings[0]);
  const invSum = (inv, label) => { const r = inv.sums.find(([l]) => l === label); return r ? money(r[1]) : ''; };

  async function login(email) {
    await ARCHIVE.done;  // background PDF uploads finish before switching user
    if (currentUser) await signOutNow();
    $('loginEmail').value = email; $('loginPassword').value = 'pw';
    await signIn();
    await until(() => dataLoaded && (profile.role || !$('loginScreen').hidden));
    await wait(30);
  }

  try {
    // ════ ADMIN ════════════════════════════════════════════════════════
    await until(() => !$('loginScreen').hidden);
    $('loginEmail').value = 'owner@test.com'; $('loginPassword').value = 'nope';
    await signIn();
    ok('wrong password: friendly error', $('loginError').textContent === 'Wrong email or password');
    await login('owner@test.com');
    const D = currentDate;
    const yymmdd = D.slice(2).replaceAll('-', '');
    ok('admin: all 7 tabs, starts on Orders', visibleTabs() === 'orders,route,totals,production,invoices,products,stores' && activePage() === 'orders', [visibleTabs(), activePage()]);

    // logo comes from the file, not an embedded copy
    ok('logo loaded from gj06-logo.png everywhere', $('splashLogo')?.getAttribute('src') === 'gj06-logo.png'
      && document.querySelector('.login-logo').getAttribute('src') === 'gj06-logo.png'
      && document.querySelector('link[rel=icon]').getAttribute('href') === 'gj06-logo.png'
      && !/data:image\/(png|jpe?g);base64/.test(document.documentElement.outerHTML));
    await until(() => $('splashLogo').complete);
    ok('logo file actually loads', $('splashLogo').naturalWidth > 0);

    setRoute(1);
    ok('route toggle shows store counts', switchText() === `${R1} · 22 | ${R2} · 0`, switchText());

    changeQty(3, '1', 1); await wait(100); changeQty(3, '1', 1); await wait(100); changeQty(3, '1', 1);
    await until(() => dbQty(D, 3, 1) === 3 && !pending.size);
    ok('3 quick taps -> 1 save', writes('order_items', 'upsert').length === 1);

    // ── prices: 6 Pack $3, 9 Pack $3.25
    for (const [pid, price] of [['1', '3'], ['2', '3.25']]) { openEditProduct(pid); $('pPrice').value = price; await saveProduct(); }
    ok('price labels say nothing about GST included', !document.body.innerHTML.includes('inc. GST'));
    showPage('orders');
    await typeQty('1', 3, '10');
    await typeQty('2', 4, '10');
    openEditStore(7); $('sp-1').value = '2.5'; await saveStore();
    showPage('orders');
    changeQty(7, '1', 1); changeQty(7, '1', 1);
    changeQty(6, '3', 1);  // Usal Pav has no price
    await until(() => !pending.size && linePrices['7|1'] === 2.5 && linePrices['4|2'] === 3.25);
    showPage('totals');
    ok('totals: value per product', $('totamt-1').textContent === '$35.00' && $('totamt-2').textContent === '$32.50', [$('totamt-1').textContent, $('totamt-2').textContent]);
    ok('totals: $67.50 + unpriced warning', $('tot-amount').textContent.startsWith('$67.50') && /1 item without a price/.test($('tot-amount').textContent), $('tot-amount').textContent);

    // ── Bake tab: store invoices + production check
    showPage('production');
    ok('Bake: store-wise lines (Uma Mart 2 × 6 Pack @ $2.50)', /2 × 6 Pack @ \$2\.50/.test(text($('pb-7'))) && text($('pb-7').querySelector('.pb-store-total')) === '$5.00', text($('pb-7')));
    ok('Bake: grand total', $('pb-total').textContent === '$67.50');
    await setBaked('1', '12'); await setBaked('2', '8');
    ok('production: equal -> green, short -> red', rowState('1') === 'ok' && rowState('2') === 'short' && $('diff-2').textContent === '-2');
    ok('production status names the shortfall', /Short: 9 Pack -2/.test($('prodStatus').textContent), $('prodStatus').textContent);

    // ── store payment mode + invoice details
    showPage('stores');
    openEditStore(7);
    ok('store form: payment mode Cash / Online, Cash by default', visible($('fPaySwitch'))
      && JSON.stringify([...$('fPaySwitch').querySelectorAll('button')].map(text)) === JSON.stringify(['💵 Cash', '📱 Online'])
      && $('fPaySwitch').querySelector('.on').textContent.includes('Cash'));
    $('fPaySwitch').querySelectorAll('button')[1].click();
    await saveStore();
    ok('payment mode Online saved for the store', dbStore(7).payment_mode === 'online' && STORES.find(s => s.id === 7).payment_mode === 'online', dbStore(7));
    openAddStore();
    ok('new store starts on Cash', $('fPayment').value === 'cash');
    closeStoreModal();
    openEditStore(3);
    ok('store form has contact, phone and ABN fields', ['fContact', 'fPhone', 'fAbn'].every(id => visible($(id))));
    $('fContact').value = 'Sam Test'; $('fPhone').value = '0412 345 678'; $('fAbn').value = '12345';
    await saveStore();
    ok('ABN that is not 11 digits is refused', /ABN must be 11 digits/.test(toast()) && dbStore(3).abn === '', toast());
    $('fAbn').value = '12  345 678 901';
    await saveStore();
    ok('contact, phone and ABN saved', dbStore(3).contact_name === 'Sam Test' && dbStore(3).phone === '0412 345 678' && dbStore(3).abn === '12 345 678 901', dbStore(3));
    openEditStore(3);
    ok('store form shows saved details again', $('fContact').value === 'Sam Test' && $('fAbn').value === '12 345 678 901');
    closeStoreModal();

    // ── Route tab: only Save PDF + Print invoices
    showPage('route');
    const btns = [...document.querySelectorAll('#page-route .route-actions button')].map(b => text(b));
    ok('Route tab buttons: Save PDF and Print invoices only', JSON.stringify(btns) === JSON.stringify(['📄 Save PDF', '🖨 Print invoices']), btns);
    ok('Route tab: no Cash / Online / Unpaid buttons', !document.querySelector('#page-route .pay-chip') && typeof setPayment === 'undefined');
    showPage('totals');
    const cardsTxt = [...document.querySelectorAll('#moneyGrid .money-card')].map(text);
    ok('Totals: sales split into Cash and Online by store payment mode', cardsTxt.includes('$62.50💵 Cash') && cardsTxt.includes('$5.00📱 Online') && !cardsTxt.some(t => /Unpaid|Not recorded/.test(t)), cardsTxt);
    showPage('route');
    ok('Maps and Copy Table code removed', typeof openMaps === 'undefined' && typeof copyCleanTable === 'undefined');

    // ── Route Save PDF: cash stores highlighted, cash total in the corner
    {
      const realSave = window.savePdfFile;
      let routeName = null;
      window.savePdfFile = (doc, name) => { routeName = name; lastPdf = doc.output(); window.routePdfB64 = btoa(lastPdf); };
      savePDF();
      window.savePdfFile = realSave;
      const tags = [...lastPdf.matchAll(/\(CASH (\$[\d.,]+)\) Tj/g)].map(m => m[1]);
      ok('route PDF: each cash store tagged with what to collect (online store not)', routeName === `GJ06-delivery-${D}.pdf`
        && tags.length === 3 && tags.reduce((s, t) => s + Number(t.slice(1)), 0) === 62.5, [routeName, tags]);
      ok('route PDF: cash summary box with stores and total', pdfHas('CASH TO COLLECT') && pdfHas('3 stores') && pdfHas('$62.50')
        && pdfPages() === 1, pdfPages());
      lastPdf = null;
    }

    // ── printing invoices (a PDF, printed from a hidden frame on a computer)
    confirmAnswer = false;
    await printInvoices();
    ok('unpriced line: asks first; "Cancel" prints nothing', printCalls === 0 && lastPdf === null);
    confirmAnswer = true;
    await printInvoices();
    ok('one PDF printed with one A4 page per store with orders', printCalls === 1 && pdfPages() === 4 && /\/MediaBox \[0 0 595\.2\d* 841\.8\d*\]/.test(lastPdf), [printCalls, pdfPages()]);
    const order = [...lastPdf.matchAll(/\((\d{6}-\d{3})\) Tj/g)].map(m => m[1].slice(-3)).filter((x, i, a) => a.indexOf(x) === i);
    ok('invoices in delivery order (stores 3, 4, 6, 7)', order.join() === '003,004,006,007', order);
    const inv3 = await invData(3), no3 = `${yymmdd}-003`;
    ok('invoice number = date + store; issue date DD/MM/YYYY; due C.O.D.', inv3.no === no3 && pdfHas(no3)
      && pdfHas(D.split('-').reverse().join('/')) && pdfHas('C.O.D.'));
    ok('business details from the database', pdfHas('Test Bakery (Example)') && pdfHas('Phone: 0400 000 000') && pdfHas('ABN: 11 111 111 111'));
    ok('Billed To: contact, store, address, phone, ABN', JSON.stringify(inv3.to) === JSON.stringify(
      ['Sam Test', 'Hamara Gaadi (Kellyville)', '3 Test St, Kellyville NSW 2000', 'Phone: 0412 345 678', 'ABN: 12 345 678 901'])
      && pdfHas('Billed To') && inv3.to.every(pdfHas), inv3.to);
    ok('line: product, qty, price, total', JSON.stringify(inv3.rows) === JSON.stringify([{ name: '6 Pack', unpriced: false, qty: 10, price: 3, amount: 30 }])
      && pdfHas('$3.00') && pdfHas('$30.00'), inv3.rows);
    ok('GST-free tax line $0.00', invSum(inv3, 'Tax (GST-free)') === '$0.00' && pdfHas('Tax (GST-free)'));
    ok('balance due is the full amount; no "Total paid" line', money(inv3.due) === '$30.00' && !inv3.sums.some(([l]) => /paid/i.test(l)) && !pdfHas('Total paid'), inv3.sums);
    ok('payment mode bar under balance due: Cash', inv3.paymentMode === 'Cash' && pdfHas('Payment mode') && pdfHas('Cash'));
    ok('bank details with invoice number as reference', ['Bank deposit', 'Example Bank', '000-000', '12345678', 'Reference:'].every(pdfHas));
    ok('footer: number, due date, balance', pdfHas(`Invoice no: ${no3}`) && pdfHas('Due date: C.O.D.') && pdfHas('Balance due: $30.00'));
    const inv7 = await invData(7);
    ok('special price on the invoice; Online store -> payment mode Online', inv7.rows[0].price === 2.5 && inv7.rows[0].amount === 5 && money(inv7.due) === '$5.00'
      && inv7.paymentMode === 'Online' && pdfHas('Online') && pdfHas('$2.50') && pdfHas('Balance due: $5.00'));
    const inv6 = await invData(6);
    ok('unpriced line marked, prints as $0.00', inv6.rows[0].unpriced && inv6.rows[0].amount === 0 && pdfHas('(no price set)') && pdfHas('Usal Pav'), inv6.rows);
    ok('logo from gj06-logo.png, embedded once for all pages', (lastPdf.match(/\/Subtype \/Image/g) || []).length === 1);
    ok('no web page printed (nothing for the browser to add a web address to)', !document.getElementById('printArea') && typeof invoiceHtml === 'undefined');

    M.db.business_settings[0].business_name = '';
    await printInvoices();
    ok('empty business details: clear message, nothing printed', printCalls === 1 && /Business details are empty/.test(toast()), toast());
    M.db.business_settings[0].business_name = 'Test Bakery (Example)';

    // phone or tablet: the PDF is saved (then Share → Print), not printed from the page
    Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
    const realSave = window.savePdfFile;
    let saved = null;
    window.savePdfFile = (doc, name) => { saved = name; };
    try {
      await printInvoices();
    } finally {
      window.savePdfFile = realSave;
      delete navigator.userAgent;
    }
    ok('iPhone: invoices saved as a PDF with a hint, not printed from the page', saved === `invoices-${D}.pdf` && printCalls === 1 && /Share → Print/.test(toast()), [saved, printCalls, toast()]);

    // ── delivery charges: fuel levy on every delivery, freight under a threshold
    const setCharges = async (fuel_levy, freight_fee, freight_under) => {
      Object.assign(M.db.business_settings[0], { fuel_levy, freight_fee, freight_under });
      await refreshCatalog();
    };
    ok('charges off: invoice has no charge rows', storeAmount(7) === 5 && deliveryCharges(7).length === 0 && !pdfHas('Fuel levy'));
    await setCharges(2, 5, 30);
    await printInvoices();
    const c3 = await invData(3), c7 = await invData(7);
    ok('$5 order (under $30): sub-total, freight $5, fuel levy $2, balance $12',
      invSum(c7, 'Sub-total') === '$5.00' && invSum(c7, 'Freight') === '$5.00' && invSum(c7, 'Fuel levy') === '$2.00' && money(c7.due) === '$12.00'
      && pdfHas('Freight') && pdfHas('Fuel levy') && pdfHas('Balance due: $12.00'), c7.sums);
    ok('$30 order (not under $30): no freight, fuel levy only',
      !invSum(c3, 'Freight') && invSum(c3, 'Fuel levy') === '$2.00' && money(c3.due) === '$32.00', c3.sums);
    ok('stop amounts include the charges; no charges for a store with no order', storeAmount(7) === 12 && storeAmount(3) === 32 && storeAmount(1) === 0, [storeAmount(7), storeAmount(3), storeAmount(1)]);
    renderPriceBreakdown();
    ok('Bake tab: charges listed under the store, in its total', /Freight ?\$5\.00 ?Fuel levy ?\$2\.00/.test(text($('pb-7'))) && text($('pb-7').querySelector('.pb-store-total')) === '$12.00', text($('pb-7')));
    await setCharges(0, 5, 50);
    ok('fuel levy off (0): freight only', JSON.stringify(deliveryCharges(7)) === JSON.stringify([{ label: 'Freight', amount: 5 }]));
    await setCharges(0, 0, 0);

    // ── Invoices tab: cut-over, credits, issuing, locking, unlocking
    const k7 = `7|${D}`, k3 = `3|${D}`;
    const invRow = key => INV.rows.find(x => x.key === key);
    const openInv = async () => { showPage('invoices'); $('invFrom').value = D; $('invTo').value = D; await loadInvoicesPage(); };
    await openInv();
    ok('Invoices: one row per store with orders; before tracking until a start date is set',
      INV.rows.length === 4 && INV.rows.every(x => x.status === 'untracked') && $('invStart').classList.contains('warn'), INV.rows.map(x => x.status));
    $('invStartDate').value = D;
    await saveAccountsStart();
    ok('admin sets the tracking start date', M.db.business_settings[0].accounts_start === D && ACCOUNTS_START === D);
    ok('from the start date: not issued yet', INV.rows.every(x => x.status === 'draft') && /4 not issued/.test($('invSummary').textContent), $('invSummary').textContent);
    toggleInvoice(k7);
    ok('open invoice: total, credit form, Save PDF; no Unlock before issuing', !!document.querySelector('.inv-detail #crAmount')
      && /Save PDF/.test(text(document.querySelector('.inv-actions'))) && !/Unlock/.test(text(document.querySelector('.inv-actions'))));
    $('crAmount').value = '9'; $('crReason').value = 'too much';
    await addCredit(k7);
    ok('credit more than the invoice is refused', /can't be more than this invoice \(\$5\.00\)/.test(toast()) && M.db.invoice_credits.length === 0, toast());
    $('crAmount').value = '2'; $('crReason').value = 'returned';
    await addCredit(k7);
    ok('credit waits for the store\'s next unsaved invoice, here this one: balance $5 - $2 = $3', M.db.invoice_credits.length === 1
      && M.db.invoice_credits[0].amount === 2 && M.db.invoice_credits[0].delivery_date === null && M.db.invoice_credits[0].for_number === `${yymmdd}-007`
      && invRow(k7).net === 3 && /Credit: returned \(inv \d{6}-007\) · comes off when this is saved/.test(text(document.querySelector('.inv-detail'))), invRow(k7));
    ok('the waiting credit shows on the not-yet-saved invoice PDF', (await invData(7)).sums.some(([l, a]) => l === `Credit: returned (inv ${yymmdd}-007)` && a === -2));

    showPage('route');
    lastPdf = null;
    await printInvoices();
    ok('printing from Route issues the day\'s invoices', M.db.invoices.length === 4 && M.db.invoice_lines.length === 4, M.db.invoices.length);
    ok('credit comes off when saved and is printed on the invoice', M.db.invoice_credits[0].delivery_date === D
      && pdfHas(`Credit: returned (inv ${yymmdd}-007)`) && pdfHas('-$2.00') && pdfHas('Balance due: $3.00'));
    await openInv();
    ok('Invoices: now issued', INV.rows.every(x => x.status === 'issued') && invRow(k7).inv.total === 5);
    // a credit on an invoice already printed waits for the next one
    INV.open = null; toggleInvoice(k3);
    $('crAmount').value = '1.5'; $('crReason').value = 'stale';
    await addCredit(k3);
    const w = M.db.invoice_credits.find(c => c.reason === 'stale');
    ok('credit on a printed invoice waits: not taken off it, shown as waiting', w && w.delivery_date === null && invRow(k3).net === 30
      && /Credit waiting for this store's next invoice: \$1\.50 stale/.test(text(document.querySelector('.inv-detail'))), text(document.querySelector('.inv-detail')));
    await deleteCredit(w.id);

    // the order changes after issuing: the invoice keeps its amounts
    showPage('orders');
    changeQty(7, '1', 1); changeQty(7, '1', 1);
    await until(() => !pending.size && dbQty(D, 7, 1) === 4);
    await openInv();
    ok('order changed after issuing: flagged, amounts kept', invRow(k7).changed && invRow(k7).total === 5 && !invRow(k3).changed, invRow(k7));
    showPage('route');
    confirmAnswer = false; lastPdf = null;
    await printInvoices();
    ok('Route print warns about a changed order (Cancel prints nothing)', lastPdf === null);
    confirmAnswer = true;
    await openInv();
    INV.open = null; toggleInvoice(k7);
    ok('admin sees Unlock on an issued invoice', /Unlock/.test(text(document.querySelector('.inv-actions'))));
    await unlockInvoice(k7);
    ok('unlock: follows the order again, credit kept', !M.db.invoices.some(i => i.store_id === 7) && invRow(k7).status === 'draft'
      && invRow(k7).total === 10 && invRow(k7).net === 8 && M.db.invoice_credits.length === 1, invRow(k7));

    // Save PDF of one invoice issues it; the filtered list as one PDF
    let savedName = null;
    const realSavePdf = window.savePdfFile;
    window.savePdfFile = (doc, name) => { savedName = name; lastPdf = doc.output(); };
    await invoicePdf(k7);
    ok('Save PDF of one invoice: issued and saved', savedName === `invoice-${yymmdd}-007.pdf` && M.db.invoices.some(i => i.store_id === 7 && i.total === 10)
      && pdfPages() === 1 && pdfHas('Balance due: $8.00'), [savedName, pdfPages()]);
    await ARCHIVE.done;
    {
      const inv7 = M.db.invoices.find(i => i.store_id === 7);
      const l7 = M.db.invoice_links.filter(l => l.invoice_id === inv7.id);
      ok('saved invoice: its PDF also stored for Google Drive, in the background', l7.length === 1 && l7[0].amount === 8
        && !!M.files[`invoice-pdfs/${l7[0].path}`] && M.files[`invoice-pdfs/${l7[0].path}`].type === 'application/pdf', l7);
      const n = M.db.invoice_links.length;
      await invoicePdf(k7);
      await ARCHIVE.done;
      ok('saving it again stores nothing new (same amount)', M.db.invoice_links.length === n);
    }
    $('invoices-search').value = 'hamara';
    renderInvoiceList();
    ok('search filters the list', filteredInvoiceRows().length === 1 && document.querySelectorAll('#invList .inv-item').length === 1);
    await invoicesBulk('save');
    ok('Save PDF of the filtered list', savedName === `invoices-${D}-to-${D}.pdf` && pdfPages() === 1 && pdfHas('Hamara Gaadi (Kellyville)'), savedName);
    $('invoices-search').value = '';
    $('invStatus').value = 'issued'; renderInvoiceList();
    ok('status filter', filteredInvoiceRows().length === 4);
    $('invStatus').value = 'all';
    window.savePdfFile = realSavePdf;

    // put store 7's order back
    showPage('orders');
    changeQty(7, '1', -1); changeQty(7, '1', -1);
    await until(() => !pending.size && dbQty(D, 7, 1) === 2);
    await unlockInvoice(k7);

    // ── Customers (admin): balances, payments, opening balances
    await openInv();
    setInvoiceView('customers');
    await loadCustomers();
    const cust = id => CUST.rows.find(x => x.storeId === id);
    ok('Customers: balances from saved invoices (store 7 not issued yet)', cust(3).owing === 30 && cust(4).owing === 32.5 && cust(7).owing === 0
      && /Owed to you: \$62\.50 · 2 stores owe/.test($('custSummary').textContent) && !$('custView').hidden && $('invView').hidden, $('custSummary').textContent);
    await toggleCustomer(3);
    ok('customer detail: unpaid invoice, amount owing filled in, store payment mode', /261\d{3}-003|Unpaid/.test(text(document.querySelector('#custList .inv-detail')))
      && $('payAmount').value === '30.00' && $('payMethod').value === 'cash', text(document.querySelector('#custList .inv-detail')));
    $('payAmount').value = '20'; $('payRef').value = 'cash on delivery';
    await recordPayment(3);
    ok('payment recorded: owing $10', M.db.customer_payments.length === 1 && M.db.customer_payments[0].amount === 20 && cust(3).owing === 10, cust(3));
    setInvoiceView('invoices');
    await loadInvoicesPage();
    $('invStatus').value = 'unpaid'; renderInvoiceList();
    ok('Invoices: Unpaid filter shows part-paid and unpaid', filteredInvoiceRows().map(x => `${x.storeId}:${x.payStatus}`).sort().join() === '3:part,4:unpaid,6:paid'.replace(',6:paid', '')
      && /Part paid/.test(text($('invList'))), filteredInvoiceRows().map(x => `${x.storeId}:${x.payStatus}:${x.balance}`));
    ok('Invoices summary shows the unpaid total', /\$42\.50 unpaid/.test($('invSummary').textContent), $('invSummary').textContent);
    setInvoiceView('customers');
    await loadCustomers();
    $('payAmount').value = '10';
    await recordPayment(3);
    ok('paid up', cust(3).owing === 0 && /Paid up/.test(text(document.querySelector('#custList [data-store="3"]'))));
    $('openingAmount').value = '15';
    await saveOpening(3);
    ok('opening balance: owed again, paid off first', cust(3).owing === 15 && M.db.opening_balances[0].amount === 15);
    const p = M.db.customer_payments[0].id;
    await deletePayment(p);
    ok('deleting a payment recalculates', M.db.customer_payments.length === 1 && cust(3).owing === 35, cust(3));
    // tidy up for the tests below
    $('openingAmount').value = ''; await saveOpening(3);
    await deletePayment(M.db.customer_payments[0].id);
    ok('opening balance 0 and no payments: owing back to $30', cust(3).owing === 30, cust(3));
    setInvoiceView('invoices');
    $('invStatus').value = 'all';

    // ── Sharing invoices and statements, CSV export
    {
      const realSave = window.savePdfFile, realCanShare = window.canShareFiles, realDownload = window.downloadFile;
      const realShare = navigator.share;
      let saved = [], shared = [], downloads = [];
      window.savePdfFile = (doc, name) => saved.push({ name, text: doc.output() });
      window.downloadFile = (name, text) => downloads.push({ name, text });
      Object.defineProperty(navigator, 'share', { configurable: true, value: async ({ files }) => { shared.push({ name: files[0].name, text: await files[0].text() }); } });
      try {
        await openInv();
        const pagesShown = async n => until(() => document.querySelectorAll('#pdfPages canvas.pdf-page').length === n, 20000);
        const actionLabels = () => [...document.querySelectorAll('#pdfActions button')].map(text);
        // preview: every page on screen; nothing is saved
        window.canShareFiles = () => false;
        const before = M.db.invoices.length;
        await previewInvoice(k7);
        ok('Preview: invoice shown on screen (pdf.js), not saved yet', !$('pdfViewer').hidden && await pagesShown(1)
          && /not saved yet/.test($('pdfNote').textContent) && M.db.invoices.length === before
          && JSON.stringify(actionLabels()) === JSON.stringify(['📤 Send (save PDF)', '📄 Save', '🖨 Print', 'Close']), [actionLabels(), $('pdfNote').textContent]);
        runPreviewAction(3);
        ok('Close: preview gone, still not saved', $('pdfViewer').hidden && M.db.invoices.length === before);
        // computer: Send saves the previewed PDF and marks the invoice sent
        await previewInvoice(k3);
        await runPreviewAction(0);
        await until(() => M.db.invoices.find(i => i.store_id === 3).sent_at);
        ok('computer: Send saves the invoice PDF and marks it sent', saved.length === 1 && saved[0].name === `invoice-${yymmdd}-003.pdf`
          && !!M.db.invoices.find(i => i.store_id === 3).sent_at && $('pdfViewer').hidden, saved.map(s => s.name));
        await loadInvoicesPage();
        ok('sent invoices show "Sent"', /Sent/.test(text(document.querySelector(`#invList [data-key="${k3}"]`))));
        // phone: Share from the preview opens the Share sheet with that PDF
        window.canShareFiles = () => true;
        await previewInvoice(`4|${D}`);
        ok('phone: preview offers Share', actionLabels()[0] === '📤 Share' && shared.length === 0);
        await runPreviewAction(0);
        await until(() => M.db.invoices.find(i => i.store_id === 4).sent_at);
        ok('phone: Share sheet gets the previewed invoice; marked sent', shared.length === 1 && shared[0].name === `invoice-${yymmdd}-004.pdf`
          && /Big Apple/.test(shared[0].text) && !!M.db.invoices.find(i => i.store_id === 4).sent_at, shared.map(s => s.name));
        // the whole list: preview without saving
        await invoicesBulk('preview');
        ok('Preview of the list: one page per invoice, nothing saved', await pagesShown(4) && M.db.invoices.length === before
          && JSON.stringify(actionLabels()) === JSON.stringify(['🖨 Print', '📄 Save', 'Close']), actionLabels());
        closePreview();

        // statements for everyone owing in the dates at the top
        setInvoiceView('customers');
        await loadCustomers();
        shared = [];
        await sendStatements();
        ok('statements: one per store owing (2), each with Preview and Share', !$('shareSheet').hidden && $('shareList').querySelectorAll('.share-row').length === 2
          && /Preview/.test(text($('shareList'))),
          text($('shareList')));
        previewPdfItem(0);
        ok('statement preview: one page', await pagesShown(1), document.querySelectorAll('#pdfPages canvas').length);
        await runPreviewAction(0);
        const st = shared[0]?.text || '';
        const stPages = (st.match(/\/Type \/Page[^s]/g) || []).length;
        const link4 = M.db.invoice_links.find(l => l.number === `${yymmdd}-004`);
        ok('statement PDF: one page; the unpaid invoice number links to its PDF', /\(STATEMENT\)/.test(st) && st.includes(`(${yymmdd}-004  \\(open\\))`)
          && st.includes('(Amount due: $32.50)') && stPages === 1 && /statement-Big-Apple-Tallawong-/.test(shared[0].name)
          && !!link4 && st.includes(`/URI (${location.origin}/i.html#${link4.code})`) && /Tap an invoice number/.test(st), [shared[0]?.name, stPages, link4]);
        ok('invoice link: saved with its PDF, amount and expiry', !!link4 && link4.amount === 32.5 && !!M.files[`invoice-pdfs/${link4.path}`]
          && /^[a-z0-9]{10}$/.test(link4.code.slice(`${yymmdd}-004-`.length)) && link4.expires_at > new Date(Date.now() + 59 * 86400e3).toISOString(), link4);
        closeShareSheet();
        const nLinks = M.db.invoice_links.length, nFiles = Object.keys(M.files).length;
        await sendStatements();
        ok('statements again: the same links are reused (nothing uploaded again)', M.db.invoice_links.length === nLinks && Object.keys(M.files).length === nFiles);
        closeShareSheet();
        $('stmtWithInvoices').checked = true;
        shared = [];
        await sendStatements(3);
        await sharePdfItem(0);
        ok('"invoices as pages": the statement and then the invoice', shared.length === 1 && (shared[0].text.match(/\/Type \/Page[^s]/g) || []).length === 2
          && shared[0].text.includes('(Amount due: $30.00)') && !shared[0].text.includes('/URI'));
        closeShareSheet();
        $('stmtWithInvoices').checked = false;

        // statements straight to the store by WhatsApp / email
        const stDay = isoDate(new Date()).slice(2).replaceAll('-', '');
        ok('customer: 💬 WhatsApp / ✉️ Email for the statement (faded without a contact)',
          /💬 WhatsApp/.test(customerDetail(CUST.rows.find(x => x.storeId === 3))) && /inv-btn off[^>]*>✉️ Email/.test(customerDetail(CUST.rows.find(x => x.storeId === 3))));
        await sendStatement(3, 'whatsapp');
        const sm = decodeURIComponent($('sendGo').href.split('?text=')[1] || '');
        const stLink = M.db.invoice_links.at(-1);
        ok('statement by WhatsApp: template filled in, link to the statement PDF', !$('sendSheet').hidden
          && $('sendGo').href.startsWith('https://wa.me/61412345678?text=')
          && sm.startsWith(`Hi Sam Test,\n\nHere is your statement from Test Bakery (Example) for ${auDate(D)} - ${auDate(D)}.\nAmount due: $30.00 (1 unpaid invoice)`)
          && stLink.code.startsWith(`st${stDay}-003-`) && sm.includes(`${location.origin}/i.html#${stLink.code}`)
          && stLink.invoice_id == null && stLink.amount === 30 && !!M.files[`invoice-pdfs/${stLink.path}`]
          && /Send statement by WhatsApp/.test($('sendTitle').textContent), [sm, stLink]);
        await sendOpened();
        await until(() => $('sendSheet').hidden);
        ok('statement sent: toast, sheet closed', /Statement sent to Hamara Gaadi \(Kellyville\)/.test(toast()), toast());
        await sendStatement(3, 'email');
        ok('a store without an email: statement not sent', /has no email/.test(toast()) && $('sendSheet').hidden, toast());
        await sendStatements();
        const row3 = [...$('shareList').querySelectorAll('.share-row')].find(r => /Hamara Gaadi \(Kellyville\)/.test(text(r)));
        ok('Statements list: each row has 💬 / ✉️ buttons', !!row3 && row3.querySelectorAll('button[aria-label="WhatsApp"], button[aria-label="Email"]').length === 2);
        const nFiles2 = Object.keys(M.files).length;
        await sendStatementItem(SHARE.items.findIndex(it => it.st.store.id === 3), 'whatsapp');
        ok('from the list: sends that statement (its PDF uploaded once)', !$('sendSheet').hidden && Object.keys(M.files).length === nFiles2 + 1
          && /Amount due: \$30\.00/.test(decodeURIComponent($('sendGo').href)));
        closeSendSheet();
        closeShareSheet();

        // CSV
        M.db.customer_payments.push({ id: 500, store_id: 3, paid_on: D, amount: 10, method: 'online', reference: '=HYPERLINK("x")' });
        exportInvoicesCsv();
        await exportPaymentsCsv();
        const inv = downloads[0]?.text.split('\r\n') || [], pay = downloads[1]?.text.split('\r\n') || [];
        ok('invoices CSV: header + one row per invoice', downloads[0]?.name === `invoices-${D}-to-${D}.csv` && inv.length === 6
          && inv[0] === 'Date,Invoice no,Store,Status,Sub-total,Freight,Fuel levy,Total,Credits,Paid,Balance,Payment mode'
          && inv.some(l => l.startsWith(`${D},${yymmdd}-007,Uma Mart,Not issued,`)), inv);
        ok('payments CSV, with formulas made harmless', downloads[1]?.name === `payments-${D}-to-${D}.csv`
          && pay[1] === `${D},Hamara Gaadi (Kellyville),10,Online,"'=HYPERLINK(""x"")"`, pay);
        M.db.customer_payments.length = 0;
      } finally {
        window.savePdfFile = realSave; window.canShareFiles = realCanShare; window.downloadFile = realDownload;
        if (realShare) Object.defineProperty(navigator, 'share', { configurable: true, value: realShare }); else delete navigator.share;
        setInvoiceView('invoices');
      }
    }

    // ── Send to the store by WhatsApp / email (template + link to the PDF)
    {
      ok('WhatsApp numbers: Australian mobiles and international', waNumber('0412 345 678') === '61412345678'
        && waNumber('+44 7700 900123') === '447700900123' && waNumber('412345678') === '61412345678' && waNumber('12') === '' && waNumber('') === '');
      ok('templates: placeholders filled, unknown ones kept, link added if missing',
        fillTemplate('Hi {contact} {foo}', { contact: 'Sam', link: 'L' }) === 'Hi Sam {foo}\n\nL'
        && fillTemplate('{link}!', { link: 'L' }) === 'L!');
      showPage('stores');
      openEditStore(7);
      $('fEmail').value = 'not-an-email';
      await saveStore();
      ok('store email: an invalid one is refused', /valid email/.test(toast()) && dbStore(7).email === '', toast());
      $('fEmail').value = 'accounts@uma.example'; $('fPhone').value = '0412 000 111';
      await saveStore();
      ok('store email and phone saved', dbStore(7).email === 'accounts@uma.example' && dbStore(7).phone === '0412 000 111', dbStore(7));
      await openInv();
      INV.open = null; toggleInvoice(k7);
      const sendBtns = () => [...document.querySelectorAll('#invList .inv-detail .inv-actions button')].filter(b => /WhatsApp|Email/.test(text(b)));
      ok('invoice: 💬 WhatsApp and ✉️ Email buttons', sendBtns().map(text).join() === '💬 WhatsApp,✉️ Email'
        && sendBtns().every(b => !b.classList.contains('off')), sendBtns().map(b => b.outerHTML));
      const filesBefore = Object.keys(M.files).length;
      await sendInvoice(k7, 'whatsapp');
      const go = $('sendGo');
      const inv7 = M.db.invoices.find(i => i.store_id === 7);
      const msg = decodeURIComponent(go.href.split('?text=')[1] || '');
      ok('WhatsApp: saves the invoice, uploads its PDF, opens the store\'s chat with the template', !$('sendSheet').hidden && !!inv7
        && Object.keys(M.files).length === filesBefore + 1 && Object.keys(M.files).at(-1).startsWith(`invoice-pdfs/${D.slice(0, 7)}/${yymmdd}-007-`)
        && go.href.startsWith('https://wa.me/61412000111?text=') && go.target === '_blank'
        && msg.startsWith(`Hi Uma Mart, invoice ${yymmdd}-007 (${D.split('-').reverse().join('/')}): ${money(inv7.total - M.db.invoice_credits
          .filter(c => c.store_id === 7 && c.delivery_date === D).reduce((t, c) => t + Number(c.amount), 0))}, Online.\n${location.origin}/i.html#${yymmdd}-007-`)
        && /^[a-z0-9]{10}$/.test(msg.split(`${yymmdd}-007-`)[1]) && $('sendSubject').hidden, [go.href, Object.keys(M.files)]);
      const link7 = M.db.invoice_links.at(-1);
      ok('the short link points to the PDF\'s storage link (60 days)', msg.endsWith(`#${link7.code}`) && link7.invoice_id === inv7.id
        && link7.url === `https://mock.supabase.co/storage/v1/object/sign/invoice-pdfs/${link7.path}?token=t${60 * 86400}`, link7);
      ok('WhatsApp: shows who it goes to; not marked sent until opened', /To Uma Mart · \+61412000111/.test(text($('sendTo'))) && !inv7.sent_at);
      $('sendText').value = 'Edited message'; updateSendLink();
      ok('the message can be changed before sending', go.href === 'https://wa.me/61412000111?text=Edited%20message');
      await sendOpened();
      await until(() => $('sendSheet').hidden);
      ok('opening WhatsApp marks the invoice sent and closes the sheet', !!M.db.invoices.find(i => i.store_id === 7).sent_at && /sent to Uma Mart/.test(toast()), toast());
      await sendInvoice(k7, 'email');
      const mail = $('sendGo').href;
      ok('Email: mailto the store with subject and the template', mail.startsWith(`mailto:accounts@uma.example?subject=${encodeURIComponent(`Invoice ${yymmdd}-007 from Test Bakery (Example)`)}&body=`)
        && decodeURIComponent(mail.split('&body=')[1]).startsWith('Hi Uma Mart,\r\nInvoice ') && mail.includes(encodeURIComponent(`i.html#${link7.code}`))
        && Object.keys(M.files).length === filesBefore + 1
        && !$('sendGo').hasAttribute('target') && !$('sendSubject').hidden, mail);
      closeSendSheet();
      await sendInvoice(`6|${D}`, 'email');
      ok('a store without an email: says so, nothing opens', /Anda Chowk has no email: add it in Stores/.test(toast()) && $('sendSheet').hidden, toast());
      M.db.invoice_links.length = 0;  // no link to reuse
      M.setMissingRpc('storage', true);
      await sendInvoice(k7, 'whatsapp');
      ok('no storage folder yet: says to re-run schema.sql', /re-run supabase\/schema\.sql/i.test(toast()) && $('sendSheet').hidden, toast());
      M.setMissingRpc('storage', false);
      // the preview offers WhatsApp / Email when the store has them
      await previewInvoice(k7);
      ok('preview: WhatsApp and Email actions', ['💬 WhatsApp', '✉️ Email'].every(l => [...document.querySelectorAll('#pdfActions button')].map(text).includes(l)));
      closePreview();
      // admin edits the templates
      ok('templates: admin sees the editor', !$('invTemplates').hidden);
      $('invTemplates').open = true;
      await loadTemplates();
      ok('templates loaded', $('tplEmailSubject').value === 'Invoice {number} from {business}' && /\{link\}/.test($('tplWhatsapp').value));
      $('tplWhatsapp').value = 'G\'day {contact}, {number} is {amount}';
      await saveTemplates();
      ok('templates saved', M.db.business_settings[0].whatsapp_template === 'G\'day {contact}, {number} is {amount}' && /saved/.test(toast()));
      await sendInvoice(k7, 'whatsapp');
      ok('new template used; link added at the end', decodeURIComponent($('sendGo').href.split('?text=')[1])
        .startsWith(`G'day Uma Mart, ${yymmdd}-007 is $3.00\n\n${location.origin}/i.html#${yymmdd}-007-`), $('sendGo').href);
      closeSendSheet();
      resetTemplates();
      await saveTemplates();
      ok('Use default puts the standard templates back', M.db.business_settings[0].whatsapp_template === DEFAULT_TEMPLATES.whatsapp_template);
      $('invTemplates').open = false;
    }

    // ── ＋ New invoice on the go (admin)
    {
      await openInv();
      const fab = $('newInvBtn');
      ok('＋ button on the Invoices tab for the admin', !fab.hidden && getComputedStyle(fab).position === 'fixed'
        && getComputedStyle(fab).display !== 'none');
      const D1 = addDays(D, 1), D2 = addDays(D, 2);
      const p0 = PRODUCTS[0].id, p1 = PRODUCTS[1].id;
      const pick = async (store, date) => { $('niStore').value = String(store); $('niDate').value = date; await loadNewInvoice(); };
      openNewInvoice();
      await until(() => !$('newInvSheet').hidden);
      ok('form: store search box, date set, nothing chosen yet', $('niSearch').type === 'search' && !$('niStore').value
        && !!$('niDate').value && $('niCreate').disabled && !$('niProducts').children.length);
      // searching for the store
      const results = () => [...$('niResults').querySelectorAll('button')];
      $('niSearch').focus(); niSearchStores(true);
      ok('search: every store listed before typing', !$('niResults').hidden && results().length === Math.min(sortedStores().length, 30), results().length);
      $('niSearch').value = 'uma'; niSearchStores();
      ok('search: typing narrows it down', results().length === 1 && /Uma Mart/.test(text(results()[0])), results().map(text));
      $('niSearch').value = 'zzzz'; niSearchStores();
      ok('search: says when nothing matches', !results().length && /No store matches/.test(text($('niResults'))));
      $('niSearch').value = 'uma'; niSearchStores();
      results()[0].click();
      await until(() => $('niProducts').children.length > 0);
      ok('search: tapping a store chooses it and shows its products', $('niStore').value === '7' && $('niSearch').value.startsWith('Uma Mart')
        && $('niResults').hidden && $('niProducts').querySelectorAll('.ni-row').length === PRODUCTS.length);
      $('niSearch').value = 'Uma Mar'; niSearchStores();
      await until(() => !$('niProducts').children.length);
      ok('search: changing the text un-chooses the store', !$('niStore').value && !$('niProducts').children.length);
      $('niSearch').value = 'blacktown'; niSearchStores(); niPickFirst();
      await until(() => !!$('niStore').value);
      ok('search: Enter picks the first match', storeById($('niStore').value)?.area === 'Blacktown', $('niStore').value);
      // a day that already has a saved invoice can't change here
      await pick(7, D);
      ok('a saved invoice: says so, nothing can change', !$('niNote').hidden && new RegExp(`Invoice ${yymmdd}-007 .* already saved`).test($('niNote').textContent)
        && $('niCreate').disabled && $(`ni-${p0}`).disabled, $('niNote').textContent);
      // a new order and invoice for tomorrow
      await pick(5, D1);
      ok('a new day: every product, empty, no note', $('niNote').hidden && $('niProducts').querySelectorAll('.ni-row').length === PRODUCTS.length
        && $(`ni-${p0}`).value === '' && $('niCreate').disabled);
      niChange(p0, 1); niChange(p0, 1); niChange(p0, -1); niChange(p0, 1);
      niSet(p1, '3'); $(`ni-${p1}`).value = '3';
      const price0 = effectivePrice(5, p0), price1 = effectivePrice(5, p1);
      ok('quantities: + / − and typing; total shown', $(`ni-${p0}`).value === '2' && !$('niCreate').disabled
        && text($('niSums').querySelector('.ni-total')) === `Total${money(cents(2 * price0 + 3 * price1))}`, text($('niSums')));
      await createInvoice();
      const inv5 = M.db.invoices.find(i => i.store_id === 5 && i.delivery_date === D1);
      const no5 = `${D1.slice(2).replaceAll('-', '')}-005`;
      ok('Create: saves the order and the invoice', dbQty(D1, 5, Number(p0)) === 2 && dbQty(D1, 5, Number(p1)) === 3
        && !!inv5 && inv5.number === no5 && Number(inv5.total) === cents(2 * price0 + 3 * price1), [inv5, M.db.order_items.filter(r => r.delivery_date === D1)]);
      ok('Create: sheet closes, the list jumps to that day with the invoice open', $('newInvSheet').hidden && INV.from === D1 && INV.to === D1
        && INV.open === `5|${D1}` && !!document.querySelector(`#invList .inv-item.open[data-key="5|${D1}"]`)
        && new RegExp(`Invoice ${no5} created`).test(toast()), [toast(), INV.open]);
      // an order already there: its quantities shown, and changed by saving
      await sb.from('order_items').upsert([{ delivery_date: D2, store_id: 6, product_id: Number(p0), qty: 4 }]);
      openNewInvoice();
      await pick(6, D2);
      ok('an existing order: its quantities are shown with a note', $(`ni-${p0}`).value === '4' && /already has an order/.test($('niNote').textContent)
        && !$('niCreate').disabled);
      niSet(p0, 0); niSet(p1, 1);
      await createInvoice();
      ok('saving changes that order (a removed line goes to 0)', dbQty(D2, 6, Number(p0)) === 0 && dbQty(D2, 6, Number(p1)) === 1
        && !!M.db.invoices.find(i => i.store_id === 6 && i.delivery_date === D2));
      openNewInvoice();
      await pick(5, D2);
      niSet(p0, 0);
      await createInvoice();
      ok('nothing to invoice: Create stays off', $('niCreate').disabled && !$('newInvSheet').hidden);
      closeNewInvoice();
      ok('Cancel closes the form', $('newInvSheet').hidden);
      await openInv();
    }

    // ── Sent marks, and ticking invoices off as paid
    {
      await openInv();
      const chip = s => text(document.querySelector(`#invList [data-key="${s}|${D}"] .inv-chip`));
      const uns = INV.rows.find(x => x.inv && !x.inv.sent_at).storeId;
      ok('list: ✓ Sent on sent invoices, Not sent on the rest; counted in the summary', chip(7) === '✓ Sent' && chip(uns) === 'Not sent'
        && /\d+ sent · \d+ not sent/.test($('invSummary').textContent), [chip(7), chip(uns), $('invSummary').textContent]);
      $('invStatus').value = 'sent'; renderInvoiceList();
      const sentRows = filteredInvoiceRows();
      $('invStatus').value = 'notsent'; renderInvoiceList();
      const unsentRows = filteredInvoiceRows();
      ok('filters: Sent to the store / Not sent yet', sentRows.length >= 1 && sentRows.every(x => x.inv?.sent_at)
        && sentRows.some(x => x.storeId === 7) && unsentRows.length >= 1 && unsentRows.every(x => !x.inv?.sent_at)
        && sentRows.length + unsentRows.length === INV.rows.filter(x => x.status !== 'untracked').length,
        [sentRows.map(x => x.storeId), unsentRows.map(x => x.storeId), INV.rows.map(x => [x.storeId, x.status, !!x.inv?.sent_at])]);
      $('invStatus').value = 'all'; renderInvoiceList();
      INV.open = null; toggleInvoice(`7|${D}`);
      const sentLine = text(document.querySelector('#invList .inv-detail .inv-sent'));
      toggleInvoice(`${uns}|${D}`);
      ok('detail: when it was sent, or not sent yet', /^✓ Sent to the store .+, \d/.test(sentLine)
        && text(document.querySelector('#invList .inv-detail .inv-sent')) === 'Not sent to the store yet', sentLine);
      // one invoice: ✓ Mark paid (its balance, today)
      INV.open = null; toggleInvoice(`4|${D}`);
      const x4 = invRow(`4|${D}`);
      const due4 = x4.balance;
      const payBtn = [...document.querySelectorAll('#invList .inv-detail .inv-actions button')].find(b => /Mark paid/.test(text(b)));
      ok('detail: ✓ Mark paid on an unpaid invoice', !!payBtn && x4.payStatus === 'unpaid');
      await markInvoicePaid(`4|${D}`);
      const pay4 = M.db.customer_payments.at(-1);
      ok('Mark paid: a payment for that invoice; it shows Paid', pay4.store_id === 4 && pay4.invoice_date === D && pay4.amount === due4
        && pay4.method === (dbStore(4).payment_mode === 'online' ? 'online' : 'cash') && invRow(`4|${D}`).payStatus === 'paid'
        && /marked paid/.test(toast()), [pay4, toast()]);
      // Customers: store 5 owes an opening balance (older) and its invoice from tomorrow
      const D1 = addDays(D, 1), no5 = M.db.invoices.find(i => i.store_id === 5 && i.delivery_date === D1).number;
      setInvoiceView('customers');
      await loadCustomers();
      CUST.open = null;
      await toggleCustomer(5);
      $('openingAmount').value = '12'; await saveOpening(5);
      const ticks = () => [...document.querySelectorAll('#custUnpaid input[type=checkbox]')];
      const rowText = () => [...document.querySelectorAll('#custUnpaid > div')].map(text);
      ok('Customers: every unpaid one has a tick box, with sent marks', ticks().length === 2 && rowText()[0].startsWith('Opening balance')
        && rowText()[1].includes(no5) && /not sent/.test(rowText()[1]) && $('tickPayBtn').disabled, rowText());
      const i5 = ticks().findIndex(t => t.closest('div').textContent.includes(no5));
      ticks()[i5].checked = true; ticks()[i5].dispatchEvent(new Event('change'));
      const owe5 = CUST.detail.unpaid[i5].balance;
      ok('ticking: the button shows how many and how much', !$('tickPayBtn').disabled
        && text($('tickPayBtn')) === `✓ Mark 1 paid · ${money(owe5)}` && ticks()[i5].closest('div').classList.contains('ticked'), text($('tickPayBtn')));
      $('payDate').value = addDays(D, -1); $('payMethod').value = 'online'; $('payRef').value = 'Bank 42';
      await markTickedPaid(5);
      const pay5 = M.db.customer_payments.at(-1);
      ok('marked paid: that invoice is paid, the older opening balance is still owed', pay5.invoice_date === D1 && pay5.amount === owe5
        && pay5.paid_on === addDays(D, -1) && pay5.method === 'online' && pay5.reference === 'Bank 42'
        && CUST.detail.unpaid.length === 1 && CUST.detail.unpaid[0].number === 'Opening balance' && CUST.rows.find(r => r.storeId === 5).owing === 12
        && new RegExp(`${no5} marked paid`).test(toast()), [pay5, CUST.detail.unpaid, toast()]);
      ok('payments list says which invoice it was for', text(document.querySelector('#custList .inv-detail')).includes(`Bank 42 · for ${no5}`));
      ticks()[0].checked = true; ticks()[0].dispatchEvent(new Event('change'));
      await markTickedPaid(5);
      ok('the opening balance can be ticked too', CUST.rows.find(r => r.storeId === 5).owing === 0 && M.db.customer_payments.at(-1).invoice_date === null
        && !document.getElementById('custUnpaid'));
      // tidy up
      M.db.customer_payments.splice(M.db.customer_payments.indexOf(pay4), 1);
      for (const p of M.db.customer_payments.filter(p => p.store_id === 5)) M.db.customer_payments.splice(M.db.customer_payments.indexOf(p), 1);
      $('openingAmount').value = ''; await saveOpening(5);
      setInvoiceView('invoices');
      await openInv();
    }

    // ── Deleting an invoice made by mistake (admin)
    {
      const D2 = addDays(D, 2), k = `6|${D2}`;
      $('invFrom').value = D2; $('invTo').value = D2; await loadInvoicesPage();
      INV.open = null; toggleInvoice(k);
      const delBtn = () => [...document.querySelectorAll('#invList .inv-detail .inv-actions button')].find(b => /Delete/.test(text(b)));
      ok('detail: 🗑 Delete for the admin', !!delBtn() && !!invRow(k)?.inv);
      confirmAnswer = false;
      await deleteInvoice(k);
      confirmAnswer = true;
      ok('Delete asks first: cancelled, nothing changes', !!M.db.invoices.find(i => i.store_id === 6 && i.delivery_date === D2));
      M.db.customer_payments.push({ id: 900, store_id: 6, paid_on: D, amount: 1, method: 'cash', reference: '', invoice_date: D2 });
      await deleteInvoice(k);
      ok('a payment marked for it: not deleted, says why', /delete that payment first/.test(toast())
        && !!M.db.invoices.find(i => i.store_id === 6 && i.delivery_date === D2), toast());
      M.db.customer_payments.splice(M.db.customer_payments.findIndex(p => p.id === 900), 1);
      await deleteInvoice(k);
      ok('deleted: invoice and its order gone, off the list', !M.db.invoices.find(i => i.store_id === 6 && i.delivery_date === D2)
        && M.db.order_items.filter(r => r.store_id === 6 && r.delivery_date === D2).every(r => r.qty === 0)
        && !invRow(k) && !document.querySelector(`#invList [data-key="${k}"]`) && /deleted/.test(toast()), toast());
      await openInv();
    }

    // ── New invoice: change or remove freight / fuel levy
    {
      const keepCh = { ...M.db.business_settings[0] };
      Object.assign(M.db.business_settings[0], { fuel_levy: 2, freight_fee: 5, freight_under: 50 });
      await refreshCatalog();
      const D4 = addDays(D, 4), p0 = PRODUCTS[0].id, pr = effectivePrice(9, p0);
      const pick = async (store, date) => { $('niStore').value = String(store); $('niDate').value = date; await loadNewInvoice(); };
      openNewInvoice();
      await pick(9, D4);
      niSet(p0, 2);
      ok('form: freight and fuel levy start at the standard charges', $('niCh-freight').value === '5.00' && $('niCh-fuel').value === '2.00'
        && $('niStd-freight').textContent === 'standard'
        && text($('niSums').querySelector('.ni-total')) === `Total${money(cents(2 * pr + 7))}`, [$('niCh-freight').value, text($('niSums'))]);
      niCharge('freight', '0', true);
      $('niCh-fuel').value = '1.25'; niCharge('fuel', '1.25');
      ok('✕ removes freight, typing changes the fuel levy; total follows', $('niCh-freight').value === '0.00'
        && /changed · standard \$5\.00/.test($('niStd-freight').textContent) && !/Freight/.test(text($('niSums')))
        && text($('niSums').querySelector('.ni-total')) === `Total${money(cents(2 * pr + 1.25))}`, text($('niSums')));
      $('niCh-fuel').value = ''; niCharge('fuel', ''); $('niCh-fuel').blur(); renderNewInvoiceSums();
      ok('emptying a charge puts the standard one back', NEWINV.charge.fuel === null && $('niCh-fuel').value === '2.00');
      $('niCh-fuel').value = '1.25'; niCharge('fuel', '1.25');
      await createInvoice();
      const inv9 = M.db.invoices.find(i => i.store_id === 9 && i.delivery_date === D4);
      ok('Create: the invoice has the charges typed in', !!inv9 && inv9.freight === 0 && inv9.fuel_levy === 1.25
        && inv9.total === cents(inv9.subtotal + 1.25) && /created/.test(toast()), [inv9, toast()]);
      ok('Create: the list shows the new total', invRow(`9|${D4}`)?.total === inv9.total, invRow(`9|${D4}`));
      // untouched: standard charges, nothing changed afterwards
      openNewInvoice();
      await pick(10, D4);
      niSet(p0, 1);
      await createInvoice();
      const inv10 = M.db.invoices.find(i => i.store_id === 10 && i.delivery_date === D4);
      ok('charges left alone: the standard ones', inv10?.freight === 5 && inv10?.fuel_levy === 2, inv10);
      // ── a store's own charges (Stores → edit), and changing them on a saved invoice
      showPage('stores');
      openEditStore(9);
      const scRows = () => [...document.querySelectorAll('#fCharges .sc-row')];
      ok('store form: Freight and Fuel levy switches, on, standard amounts as hints', scRows().length === 2
        && $('fFreightOn').checked && $('fFuelOn').checked && $('fFreight').value === '' && $('fFreight').placeholder === '5.00'
        && $('fFuel').placeholder === '2.00', scRows().map(text));
      $('fFuel').value = '-3';
      await saveStore();
      ok('store form: a bad amount is refused', /valid fuel levy amount/.test(toast()) && dbStore(9).fuel_levy == null, toast());
      $('fFreightOn').checked = false; $('fFreightOn').dispatchEvent(new Event('change'));
      ok('switching off greys out the amount', $('fFreight').disabled && scRows()[0].classList.contains('off'));
      $('fFuel').value = '1.5';
      await saveStore();
      ok('store saved with no freight and its own fuel levy', dbStore(9).freight_fee === 0 && dbStore(9).fuel_levy === 1.5
        && storeById(9).freight_fee === 0 && storeById(9).fuel_levy === 1.5, dbStore(9));
      openEditStore(9);
      ok('store form shows them again', !$('fFreightOn').checked && $('fFreight').disabled && $('fFuelOn').checked && $('fFuel').value === '1.50');
      closeStoreModal();
      ok('drafts use the store\'s own charges', JSON.stringify(chargesFor(10, storeById(9))) === JSON.stringify([{ label: 'Fuel levy', amount: 1.5 }])
        && JSON.stringify(chargesFor(10, storeById(10))) === JSON.stringify([{ label: 'Freight', amount: 5 }, { label: 'Fuel levy', amount: 2 }]));
      await openInv();
      const D5 = addDays(D, 5);
      openNewInvoice();
      niPickStore(9); $('niDate').value = D5; await loadNewInvoice();
      niSet(p0, 1);
      ok('＋ form starts with the store\'s own charges', $('niCh-freight').value === '0.00' && $('niCh-fuel').value === '1.50');
      await createInvoice();
      const inv9b = M.db.invoices.find(i => i.store_id === 9 && i.delivery_date === D5);
      ok('its saved invoice: no freight, fuel levy $1.50', inv9b?.freight === 0 && inv9b?.fuel_levy === 1.5, inv9b);
      // change charges on a saved invoice (store 10, from above: freight $5, fuel levy $2)
      $('invFrom').value = D4; $('invTo').value = D4; await loadInvoicesPage();
      const k10 = `10|${D4}`;
      INV.open = null; toggleInvoice(k10);
      const chBtn = [...document.querySelectorAll('#invList .inv-detail .inv-actions button')].find(b => /Freight \/ fuel levy/.test(text(b)));
      ok('saved invoice: 🚚 Freight / fuel levy button (admin)', !!chBtn);
      openInvoiceCharges(k10);
      ok('its form: both on, with the amounts on the invoice', $('icFreightOn').checked && $('icFreight').value === '5.00'
        && $('icFuelOn').checked && $('icFuel').value === '2.00');
      $('icFuelOn').checked = false; invChargeSwitch('icFuel', false, 2);
      $('icFreight').value = '3.5';
      await saveInvoiceCharges(k10);
      const inv10b = M.db.invoices.find(i => i.store_id === 10 && i.delivery_date === D4);
      ok('saved: freight $3.50, no fuel levy, total follows', inv10b.freight === 3.5 && inv10b.fuel_levy === 0
        && inv10b.total === cents(inv10b.subtotal + 3.5) && invRow(k10).total === inv10b.total && /charges saved/.test(toast()), [inv10b, toast()]);
      INV.open = null; toggleInvoice(k10); openInvoiceCharges(k10);
      $('icFuelOn').checked = true; invChargeSwitch('icFuel', true, 2);
      ok('switching a charge back on fills in the store\'s usual amount', $('icFuel').value === '2.00' && !$('icFuel').disabled);
      INV.charges = null;
      M.db.stores.find(s => s.id === 9).freight_fee = null; M.db.stores.find(s => s.id === 9).fuel_levy = null;
      Object.assign(M.db.business_settings[0], { fuel_levy: keepCh.fuel_levy, freight_fee: keepCh.freight_fee, freight_under: keepCh.freight_under });
      await refreshCatalog();
      await openInv();
    }

    // ── Date buttons: Last week, Last month, Till date
    {
      showPage('invoices');
      ok('date buttons: Last week, Last month, Till date', [...document.querySelectorAll('.inv-quick button')].map(text).join() === 'Last week,Last month,Till date',
        [...document.querySelectorAll('.inv-quick button')].map(text));
      const today = isoDate(new Date());
      await setInvoiceRange('lastmonth');
      const lastDay = (() => { const d = parseIsoDate(today.slice(0, 8) + '01'); d.setDate(0); return isoDate(d); })();
      ok('Last month: the 1st to the last day of last month', $('invFrom').value === lastDay.slice(0, 8) + '01' && $('invTo').value === lastDay,
        [$('invFrom').value, $('invTo').value]);
      await setInvoiceRange('todate');
      ok('Till date: from the tracking start to today (or the delivery day shown)', $('invFrom').value === ACCOUNTS_START && $('invTo').value === (currentDate > today ? currentDate : today), [$('invFrom').value, $('invTo').value]);
      await openInv();
    }

    // ── routes still work
    showPage('stores');
    openEditStore(4); pickFormRoute(2); await saveStore();
    showPage('orders');
    ok('store moved to route 2', dbStore(4).route === 2 && cards().length === 21 && switchText() === `${R1} · 21 | ${R2} · 1`, switchText());
    setRoute(1);

    // ════ BAKER ════════════════════════════════════════════════════════
    await login('baker@test.com');
    ok('baker: tabs Orders/Route/Totals/Bake/Invoices, starts on Bake', visibleTabs() === 'orders,route,totals,production,invoices' && activePage() === 'production', [visibleTabs(), activePage()]);
    ok('baker: store-wise lines from the server', /2 × 6 Pack @ \$2\.50/.test(text($('pb-7'))) && $('pb-total').textContent === '$67.50');
    ok('baker: no price list loaded', !Object.keys(PRICES.normal).length);
    showPage('route');
    ok('baker: Print invoices button', visible($('printInvoicesBtn')));
    {
      const realSave = window.savePdfFile;
      window.savePdfFile = doc => { lastPdf = doc.output(); };
      savePDF();
      window.savePdfFile = realSave;
      ok('baker: route PDF without cash amounts', pdfHas('TOTAL') && !/CASH/.test(lastPdf));
    }
    lastPdf = null;
    await printInvoices();
    const b3 = await invData(3);
    ok('baker prints the same invoices, with payment modes', pdfPages() === 4 && money(b3.due) === '$30.00'
      && b3.paymentMode === 'Cash' && (await invData(7)).paymentMode === 'Online' && pdfHas('Balance due: $30.00'), [pdfPages(), b3.sums]);
    showPage('invoices'); $('invFrom').value = D; $('invTo').value = D; await loadInvoicesPage();
    INV.open = null; toggleInvoice(`7|${D}`);
    ok('baker: Invoices tab, sees the credit, no Unlock or remove-credit', INV.rows.length === 4 && INV.rows.every(x => x.status === 'issued')
      && /Credit: returned/.test(text(document.querySelector('.inv-detail'))) && !document.querySelector('.inv-detail .inv-x')
      && !/Unlock/.test(text(document.querySelector('.inv-actions'))) && !document.querySelector('#invStartDate'));
    ok('baker: no Customers view, no paid/unpaid filters or payment status', !visible($('invViewSwitch'))
      && ![...$('invStatus').options].some(o => /paid/i.test(o.value)) && !/Paid|Unpaid/.test(text($('invList'))));
    $('crAmount').value = '1'; $('crReason').value = 'broken pack';
    await addCredit(`7|${D}`);
    ok('baker gives a credit', M.db.invoice_credits.length === 2 && M.db.invoice_credits[1].updated_by === 'u-baker');
    ok('baker: no template editor', $('invTemplates').hidden);
    INV.open = null; toggleInvoice(INV.rows[0].key);
    ok('baker: no Delete on invoices', ![...document.querySelectorAll('#invList .inv-detail button')].some(x => /Delete/.test(text(x))));
    ok('baker: no ＋ new invoice button', $('newInvBtn').hidden && getComputedStyle($('newInvBtn')).display === 'none');
    M.db.invoice_links.length = 0;
    await sendInvoice(`3|${D}`, 'whatsapp');
    ok('baker sends by WhatsApp (PDF and link made by the baker)', !$('sendSheet').hidden && Object.values(M.files).at(-1).by === 'u-baker'
      && M.db.invoice_links.at(-1).number === `${yymmdd}-003`
      && $('sendGo').href.startsWith('https://wa.me/61412345678?text=Hi%20Sam%20Test'), $('sendGo').href);
    closeSendSheet();

    // ════ DRIVER ═══════════════════════════════════════════════════════
    await login('driver@test.com');
    ok('driver: tabs Route/Totals, starts on Route', visibleTabs() === 'route,totals' && activePage() === 'route');
    ok('driver: Save PDF + Print invoices', JSON.stringify([...document.querySelectorAll('#page-route .route-actions button')].map(b => text(b))) === JSON.stringify(['📄 Save PDF', '🖨 Print invoices']));
    lastPdf = null;
    M.db.invoice_links.length = 0;
    await printInvoices();
    await ARCHIVE.done;
    ok('driver: printed invoices stored for Google Drive (one PDF each)', M.db.invoices.length > 0
      && M.db.invoices.filter(i => i.delivery_date === D).every(i => M.db.invoice_links.filter(l => l.invoice_id === i.id).length === 1)
      && Object.values(M.files).at(-1).by === 'u-driver' && !/not stored/.test(toast()), [M.db.invoices.length, M.db.invoice_links.length, toast()]);
    const d7 = await invData(7);
    ok('driver prints invoices with store prices', pdfPages() === 4 && d7.rows[0].price === 2.5 && d7.rows[0].qty === 2 && pdfHas('$2.50'), [pdfPages(), d7.rows]);
    Object.assign(M.db.business_settings[0], { fuel_levy: 2, freight_fee: 5, freight_under: 50 });
    await refreshCatalog();
    showPage('route');
    ok('driver: amount to collect includes freight + fuel levy', storeAmount(7) === 12
      && [...document.querySelectorAll('#page-route .stop-amount')].map(text).includes('$12.00'),
      [...document.querySelectorAll('#page-route .stop-amount')].map(text));
    {
      const realSave = window.savePdfFile;
      window.savePdfFile = doc => { lastPdf = doc.output(); };
      savePDF();
      window.savePdfFile = realSave;
      const cashDue = orderedStores().filter(s => s.payment_mode !== 'online').reduce((n, s) => n + storeAmount(s.id), 0);
      ok('driver: route PDF cash total includes the charges', pdfHas('CASH TO COLLECT') && pdfHas(money(cashDue))
        && !pdfHas(`CASH ${money(storeAmount(7))}`), money(cashDue));
    }
    Object.assign(M.db.business_settings[0], { fuel_levy: 0, freight_fee: 0, freight_under: 0 });
    await refreshCatalog();
    ok('driver: still no price list', !Object.keys(PRICES.normal).length);

    // ════ NO ROLE ══════════════════════════════════════════════════════
    await login('new@test.com');
    ok('no role: notice, no tabs', /no role yet/.test($('loginError').textContent) && visibleTabs() === '');
    await signOutNow();
  } catch (e) {
    R.push('EXCEPTION ' + e.stack);
  }
  return R;
};
