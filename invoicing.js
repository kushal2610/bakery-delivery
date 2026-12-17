// Invoicing: invoice PDFs (Route tab and Invoices tab), saved invoices and
// credits. Loaded by index.html after its main script and uses its globals
// (sb, STORES, PRODUCTS, can, money, showToast, dbCall, chargesFor, …).
//
// An invoice is one store's deliveries on one date. From the cut-over date
// (business_settings.accounts_start) it is saved ("issued") the first time
// it is printed, saved or shared; after that it keeps its amounts even if the
// order changes. Before the cut-over, invoices are worked out from the order.

const LOGO_URL = 'gj06-logo.png';

// Invoice number from the delivery date and store: 16 Nov 2026, store 12 ->
// "261116-012". Unique per store and day, and the same on every reprint.
function invoiceNumber(iso, storeId) {
  return `${iso.slice(2).replaceAll('-', '')}-${String(storeId).padStart(3, '0')}`;
}

const auDate = iso => iso.split('-').reverse().join('/');  // 2026-11-16 -> 16/11/2026
const dayLabel = iso => parseIsoDate(iso).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' });
const cents = n => Math.round(n * 100) / 100;

let ACCOUNTS_START = null;  // first tracked date ('YYYY-MM-DD'), null = not set up
const isTracked = iso => !!ACCOUNTS_START && iso >= ACCOUNTS_START;

const storeById = id => STORES.find(s => s.id === Number(id))
  || { id: Number(id), name: `Store #${id}`, area: '', address: '', contact_name: '', phone: '', email: '', abn: '', payment_mode: 'cash' };
const productOrder = id => { const i = PRODUCTS.findIndex(p => Number(p.id) === Number(id)); return i < 0 ? 1e9 + Number(id) : i; };
const productName = id => PRODUCTS.find(p => Number(p.id) === Number(id))?.name || `Product #${id}`;
const creditsTotal = rec => rec.credits.reduce((sum, c) => sum + c.amount, 0);
// A credit as the app uses it. waiting = not on an invoice yet: it comes off
// the store's next invoice that isn't saved (printed/shared) yet.
const creditOf = c => ({ id: c.id, storeId: Number(c.store_id), amount: Number(c.amount), reason: c.reason || '',
  forNo: c.for_number || '', givenOn: c.given_on || null, waiting: c.delivery_date == null });

// ── INVOICE RECORDS ──────────────────────────────────────────────────────────
// { storeId, date, no, store, invoiceId (null = not issued), lines, subtotal,
//   charges: [{label, amount}], credits: [creditOf()], total, paymentMode }

function issuedRec(inv, lineRows, credits) {
  const charges = [];
  if (Number(inv.freight) > 0) charges.push({ label: 'Freight', amount: Number(inv.freight) });
  if (Number(inv.fuel_levy) > 0) charges.push({ label: 'Fuel levy', amount: Number(inv.fuel_levy) });
  return {
    storeId: Number(inv.store_id), date: inv.delivery_date, no: inv.number, store: storeById(inv.store_id),
    invoiceId: inv.id, sentAt: inv.sent_at || null,
    lines: [...lineRows].sort((a, b) => productOrder(a.product_id) - productOrder(b.product_id)).map(l => ({
      name: l.product_name, qty: Number(l.qty), price: l.unit_price == null ? null : Number(l.unit_price), amount: Number(l.amount),
    })),
    subtotal: Number(inv.subtotal), charges, credits, total: Number(inv.total), paymentMode: inv.payment_mode,
  };
}

// Not issued: from the order lines (store_price_breakdown rows) and today's charges
function liveRec(storeId, date, rows, credits) {
  const store = storeById(storeId);
  const lines = [...rows].sort((a, b) => productOrder(a.product_id) - productOrder(b.product_id)).map(r => ({
    name: productName(r.product_id), qty: Number(r.qty), price: r.unit_price == null ? null : Number(r.unit_price), amount: Number(r.amount),
  }));
  const subtotal = cents(lines.reduce((sum, l) => sum + l.amount, 0));
  const charges = chargesFor(subtotal, store);
  return {
    storeId, date, no: invoiceNumber(date, storeId), store, invoiceId: null, sentAt: null,
    lines, subtotal, charges, credits, total: cents(charges.reduce((sum, c) => sum + c.amount, subtotal)), paymentMode: store.payment_mode,
  };
}

async function loadAccountsStart() {
  const { data, error } = await sb.from('business_settings').select('accounts_start').eq('id', 1).maybeSingle();
  if (!error) ACCOUNTS_START = data?.accounts_start || null;
}

// Of some not-yet-saved invoices ({storeId, date}), the one a waiting credit
// will come off: the store's earliest on or after the day it was given
// (the same rule issue_invoices() uses when it saves them in date order)
const waitingTarget = (c, unsaved) => unsaved
  .filter(u => u.storeId === c.storeId && (!c.givenOn || u.date >= c.givenOn))
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))[0] || null;

// Invoice records for [{storeId, date}], in that order (stores without
// orders are left out). With `issue`, tracked ones are saved first.
async function invoiceRecs(keys, issue) {
  if (!keys.length) return [];
  const dates = [...new Set(keys.map(k => k.date))].sort();
  const from = dates[0], to = dates[dates.length - 1];
  if (issue) {
    for (const d of dates.filter(isTracked)) {
      const { error } = await sb.rpc('issue_invoices', { p_date: d, p_store_ids: keys.filter(k => k.date === d).map(k => k.storeId) });
      if (error) throw error;
    }
  }
  const [inv, cr, wt] = await Promise.all([
    sb.from('invoices').select('*').gte('delivery_date', from).lte('delivery_date', to),
    sb.from('invoice_credits').select('*').gte('delivery_date', from).lte('delivery_date', to),
    sb.from('invoice_credits').select('*').is('delivery_date', null),
  ]);
  // Before schema.sql is re-run these tables don't exist: invoices are worked out as before
  const invoices = inv.error ? [] : inv.data, credits = cr.error ? [] : cr.data, waiting = wt.error ? [] : wt.data.map(creditOf);
  const key = (s, d) => `${Number(s)}|${d}`;
  const issued = new Map(invoices.map(i => [key(i.store_id, i.delivery_date), i]));
  const ids = keys.map(k => issued.get(key(k.storeId, k.date))?.id).filter(Boolean);
  let lineRows = [];
  if (ids.length) {
    const res = await sb.from('invoice_lines').select('*').in('invoice_id', ids);
    if (res.error) throw res.error;
    lineRows = res.data;
  }
  const live = {};
  for (const d of dates) {
    if (!keys.some(k => k.date === d && !issued.has(key(k.storeId, d)))) continue;
    const { data, error } = await sb.rpc('store_price_breakdown', { p_date: d });
    if (error) throw error;
    live[d] = data || [];
  }
  // Not saved yet (a preview): waiting credits show where they'll come off
  const unsaved = keys.filter(k => !issued.has(key(k.storeId, k.date)) && isTracked(k.date));
  const target = new Map(waiting.map(c => [c, waitingTarget(c, unsaved)]));
  return keys.map(k => {
    const cs = credits.filter(c => key(c.store_id, c.delivery_date) === key(k.storeId, k.date)).map(creditOf);
    const i = issued.get(key(k.storeId, k.date));
    if (i) return issuedRec(i, lineRows.filter(l => l.invoice_id === i.id), cs);
    const rows = (live[k.date] || []).filter(r => Number(r.store_id) === k.storeId);
    cs.push(...waiting.filter(c => target.get(c) === k));
    return rows.length ? liveRec(k.storeId, k.date, rows, cs) : null;
  }).filter(Boolean);
}

// ── PDF ──────────────────────────────────────────────────────────────────────
// Everything printed on one invoice (amounts as numbers)
function invoiceData(rec, biz) {
  const has = (label, v) => (v ? `${label}${v}` : '');
  const store = rec.store;
  return {
    no: rec.no,
    date: auDate(rec.date),
    from: { name: biz.business_name, lines: [biz.address, has('Phone: ', biz.phone), has('ABN: ', biz.abn)].filter(Boolean) },
    to: [store.contact_name, store.name, store.address || store.area, has('Phone: ', store.phone), has('ABN: ', store.abn)].filter(Boolean),
    rows: rec.lines.map(l => ({ name: l.name, unpriced: l.price == null, qty: l.qty, price: l.price, amount: l.amount })),
    sums: [
      ['Sub-total', rec.subtotal],
      ...rec.charges.map(c => [c.label, c.amount]),
      ...rec.credits.map(c => [`Credit${c.reason ? ': ' + c.reason : ''}${c.forNo ? ` (inv ${c.forNo})` : ''}`, -c.amount]),
      ['Tax (GST-free)', 0],
    ],
    due: cents(rec.total - creditsTotal(rec)),
    paymentMode: PAY_MODE_NAMES[rec.paymentMode] || 'Cash',
    bank: [['Bank:', biz.bank_name], ['Name:', biz.account_name], ['BSB:', biz.bsb], ['Account:', biz.account_no]].filter(([, v]) => v),
  };
}

// The logo file as a data URL for the PDF (null if it can't be loaded)
async function logoDataUrl() {
  try {
    const res = await fetch(LOGO_URL);
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  } catch (_) { return null; }
}

// Drawing helpers shared by invoices and statements (A4, mm). Standard PDF
// fonts only cover Western characters.
function pdfKit(doc) {
  const pdfText = s => String(s ?? '').replace(/[–—]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  return {
    L: 16, R: 194, W: 178,
    ink: () => doc.setTextColor(17, 17, 17),
    font: (style, size) => { doc.setFont('helvetica', style); doc.setFontSize(size); },
    fit: (s, w) => doc.splitTextToSize(pdfText(s), w)[0] || '',
  };
}

// Title, logo, your details / Billed To, and the info strip; returns the y below it
function drawHeader(doc, title, from, to, meta, logo) {
  const { L, R, W, ink, font, fit } = pdfKit(doc);
  ink(); font('normal', 30);
  doc.text(title, L, 34, { charSpace: 3 });
  if (logo) { try { doc.addImage(logo, 'PNG', R - 40, 12, 40, 40 * 880 / 960, 'logo'); } catch (_) {} }

  let yL = 62, yR = 62;
  font('bold', 12); doc.text(fit(from.name, 100), L, yL); yL += 6;
  font('normal', 10); from.lines.forEach(s => { doc.text(fit(s, 100), L, yL); yL += 5; });
  font('bold', 12); doc.text('Billed To', R, yR, { align: 'right' }); yR += 6;
  font('normal', 10); to.forEach(s => { doc.text(fit(s, 75), R, yR, { align: 'right' }); yR += 5; });

  const y = Math.max(yL, yR) + 4;
  doc.setDrawColor(204, 204, 204); doc.setLineWidth(0.3);
  doc.rect(L, y, W, 14);
  meta.forEach(([label, value], i) => {
    const x = L + i * W / meta.length;
    if (i) doc.line(x, y, x, y + 14);
    font('normal', 7); doc.setTextColor(102, 102, 102); doc.text(label, x + 4, y + 5, { charSpace: 0.3 });
    font('bold', 11); ink(); doc.text(fit(value, W / meta.length - 6), x + 4, y + 11);
  });
  return y + 22;
}

// "How to pay" with bank details; returns nothing
function drawHowToPay(doc, bank, reference, y) {
  const { L, ink, font, fit } = pdfKit(doc);
  let yp = y + 4;
  font('bold', 12.5); ink(); doc.text('How to pay', L, yp); yp += 6;
  font('normal', 10);
  if (bank.length) {
    doc.text('Bank deposit', L, yp); yp += 5;
    [...bank, ['Reference:', reference]].forEach(([k, v]) => {
      font('bold', 10); doc.text(k, L, yp);
      font('normal', 10); doc.text(fit(v, 60), L + 25, yp); yp += 5;
    });
  }
}

// Dark bar with white text (label left, value right)
function drawBar(doc, x, y, w, label, value) {
  const { font } = pdfKit(doc);
  doc.setFillColor(26, 26, 26);  // set every time: white text also changes the fill colour
  doc.rect(x, y, w, 11, 'F');
  font('bold', 13); doc.setTextColor(255, 255, 255);
  doc.text(label, x + 4, y + 7.3);
  doc.text(value, x + w - 4, y + 7.3, { align: 'right' });
}

function drawFooter(doc, parts) {
  const { L, R, ink, font } = pdfKit(doc);
  ink(); font('italic', 24);
  doc.text('Thank You', 105, 266, { align: 'center' });
  doc.setDrawColor(204, 204, 204); doc.line(L, 274, R, 274);
  font('normal', 8.5); doc.setTextColor(102, 102, 102);
  doc.text(parts[0], L, 279);
  doc.text(parts[1], 105, 279, { align: 'center' });
  doc.text(parts[2], R, 279, { align: 'right' });
}

// One invoice (one A4 page, more if it has many lines)
function drawInvoice(doc, inv, logo) {
  const { L, R, W, ink, font, fit } = pdfKit(doc);
  let y = drawHeader(doc, 'INVOICE', inv.from, inv.to, [['INVOICE NO', inv.no], ['ISSUE DATE', inv.date], ['DUE DATE', 'C.O.D.']], logo);

  // Lines
  const col = { qty: 120, price: 157, total: R - 4 };
  const header = () => {
    doc.setFillColor(26, 26, 26); doc.rect(L, y, W, 9, 'F');
    font('bold', 10); doc.setTextColor(255, 255, 255);
    doc.text('Description', L + 4, y + 6);
    doc.text('Qty', col.qty, y + 6, { align: 'center' });
    doc.text('Price', col.price, y + 6, { align: 'right' });
    doc.text('Total', col.total, y + 6, { align: 'right' });
    y += 9;
  };
  header();
  inv.rows.forEach((row, i) => {
    if (y > 262) { doc.addPage(); y = 20; header(); }
    if (i % 2) { doc.setFillColor(236, 236, 236); doc.rect(L, y, W, 8, 'F'); }
    font('normal', 10); ink();
    const name = fit(row.name, row.unpriced ? 62 : 90);
    doc.text(name, L + 4, y + 5.5);
    if (row.unpriced) {
      const nameW = doc.getTextWidth(name);
      doc.setTextColor(183, 121, 31); doc.setFontSize(8.5);
      doc.text('(no price set)', L + 4 + nameW + 2, y + 5.5);
      ink(); doc.setFontSize(10);
    }
    doc.text(String(row.qty), col.qty, y + 5.5, { align: 'center' });
    doc.text(row.unpriced ? '-' : money(row.price), col.price, y + 5.5, { align: 'right' });
    doc.text(money(row.amount), col.total, y + 5.5, { align: 'right' });
    y += 8;
  });

  // How to pay + sums (moved to a new page if they don't fit)
  const sumsH = inv.sums.length * 6 + 26;
  const payH = inv.bank.length ? (inv.bank.length + 2) * 5 + 7 : 7;
  if (y + 9 + Math.max(sumsH, payH) > 255) { doc.addPage(); y = 20; } else y += 9;
  drawHowToPay(doc, inv.bank, inv.no, y);
  const sx = R - 78;
  let ys = y + 4;
  font('normal', 10); ink();
  inv.sums.forEach(([label, amount]) => {
    doc.text(fit(label, 52), sx + 4, ys);
    doc.text(money(amount), R - 4, ys, { align: 'right' });
    ys += 6;
  });
  drawBar(doc, sx, ys - 2, 78, 'Balance due', money(inv.due));
  drawBar(doc, sx, ys + 11, 78, 'Payment mode', inv.paymentMode);  // the store's payment mode
  drawFooter(doc, [`Invoice no: ${inv.no}`, 'Due date: C.O.D.', `Balance due: ${money(inv.due)}`]);
}

// ── STATEMENTS (admin) ───────────────────────────────────────────────────────
// A store's unpaid invoices in a date range (plus any unpaid opening balance)
async function statementData(storeId, from, to) {
  const { data, error } = await sb.rpc('invoice_balances', { p_from: from, p_to: to, p_store: storeId });
  if (error) throw error;
  const rows = (data || []).filter(r => Number(r.balance) > 0.004).map(r => ({
    date: r.delivery_date, no: r.number, invoiceId: r.invoice_id == null ? null : Number(r.invoice_id),
    total: Number(r.total), credits: Number(r.credits), paid: Number(r.paid), balance: Number(r.balance),
  }));
  return { store: storeById(storeId), from, to, rows, due: cents(rows.reduce((t, r) => t + r.balance, 0)) };
}

// links: { invoice no: short link } shown as tappable invoice numbers
function drawStatement(doc, st, biz, logo, links = {}) {
  const { L, R, W, ink, font, fit } = pdfKit(doc);
  const has = (label, v) => (v ? `${label}${v}` : '');
  const store = st.store;
  const ref = `Statement ${store.name}`;
  let y = drawHeader(doc, 'STATEMENT',
    { name: biz.business_name, lines: [biz.address, has('Phone: ', biz.phone), has('ABN: ', biz.abn)].filter(Boolean) },
    [store.contact_name, store.name, store.address || store.area, has('Phone: ', store.phone), has('ABN: ', store.abn)].filter(Boolean),
    [['DATE', auDate(isoDate(new Date()))], ['PERIOD', `${auDate(st.from)} - ${auDate(st.to)}`], ['AMOUNT DUE', money(st.due)]], logo);

  const col = { no: L + 30, total: 122, credits: 144, paid: 166, balance: R - 4 };
  const header = () => {
    doc.setFillColor(26, 26, 26); doc.rect(L, y, W, 9, 'F');
    font('bold', 10); doc.setTextColor(255, 255, 255);
    doc.text('Date', L + 4, y + 6);
    doc.text('Invoice', col.no, y + 6);
    doc.text('Total', col.total, y + 6, { align: 'right' });
    doc.text('Credits', col.credits, y + 6, { align: 'right' });
    doc.text('Paid', col.paid, y + 6, { align: 'right' });
    doc.text('Balance', col.balance, y + 6, { align: 'right' });
    y += 9;
  };
  header();
  st.rows.forEach((r, i) => {
    if (y > 262) { doc.addPage(); y = 20; header(); }
    if (i % 2) { doc.setFillColor(236, 236, 236); doc.rect(L, y, W, 8, 'F'); }
    font('normal', 10); ink();
    doc.text(r.date ? auDate(r.date) : '-', L + 4, y + 5.5);
    if (links[r.no]) {  // blue, underlined, tappable
      font('bold', 10); doc.setTextColor(20, 90, 200);
      const label = `${r.no}  (open)`;
      doc.text(label, col.no, y + 5.5);
      const w = doc.getTextWidth(label);
      doc.setDrawColor(20, 90, 200); doc.setLineWidth(0.2); doc.line(col.no, y + 6.3, col.no + w, y + 6.3);
      doc.link(col.no, y + 1, w, 6, { url: links[r.no] });
      font('normal', 10); ink();
    } else doc.text(fit(r.no, 46), col.no, y + 5.5);
    doc.text(money(r.total), col.total, y + 5.5, { align: 'right' });
    doc.text(r.credits ? money(-r.credits) : '-', col.credits, y + 5.5, { align: 'right' });
    doc.text(r.paid ? money(-r.paid) : '-', col.paid, y + 5.5, { align: 'right' });
    doc.text(money(r.balance), col.balance, y + 5.5, { align: 'right' });
    y += 8;
  });
  if (!st.rows.length) { font('italic', 10); ink(); doc.text('Nothing owing for this period. Thank you!', L + 4, y + 6); y += 9; }
  else if (Object.keys(links).length) {
    font('italic', 9); doc.setTextColor(90, 90, 90);
    doc.text(`Tap an invoice number to open that invoice (links work for ${LINK_DAYS} days).`, L + 4, y + 5.5); y += 7;
    ink();
  }

  if (y + 9 + 50 > 255) { doc.addPage(); y = 20; } else y += 9;
  const bank = [['Bank:', biz.bank_name], ['Name:', biz.account_name], ['BSB:', biz.bsb], ['Account:', biz.account_no]].filter(([, v]) => v);
  drawHowToPay(doc, bank, ref, y);
  drawBar(doc, R - 78, y + 2, 78, 'Amount due', money(st.due));
  drawFooter(doc, [`${st.rows.length} unpaid invoice${st.rows.length === 1 ? '' : 's'}`, `${auDate(st.from)} - ${auDate(st.to)}`, `Amount due: ${money(st.due)}`]);
}

// Statement PDF. Each invoice number on it links to that invoice's PDF; with
// `withInvoices` the invoices are added as pages instead.
async function statementPdf(st, biz, withInvoices) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  doc.setProperties({ title: `Statement ${st.store.name}` });
  const logo = await logoDataUrl();
  const keys = st.rows.filter(r => r.invoiceId).map(r => ({ storeId: st.store.id, date: r.date }));
  const recs = keys.length ? await invoiceRecs(keys, false) : [];
  const links = {};
  if (!withInvoices) for (const rec of recs) links[rec.no] = await invoiceLink(rec, biz);
  drawStatement(doc, st, biz, logo, links);
  if (withInvoices) for (const rec of recs) { doc.addPage(); drawInvoice(doc, invoiceData(rec, biz), logo); }
  return doc;
}

const fileSafe = s => String(s).replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'store';

// ── SHARING ──────────────────────────────────────────────────────────────────
// Phones: the Share sheet (WhatsApp, email, …); computers: download. Shown as
// buttons so the Share sheet opens on its own tap (phones refuse it after
// waiting for the network).
const SHARE = { items: [] };
function canShareFiles() {
  try { return !!navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.pdf', { type: 'application/pdf' })] }); }
  catch (_) { return false; }
}

// items: [{ label, doc, filename, title, onSent, st }] (st: a statement, which
// can also go straight to the store by WhatsApp / email)
function offerPdfs(title, items) {
  if (!items.length) { showToast('Nothing to send'); return; }
  SHARE.items = items;
  document.getElementById('shareTitle').textContent = title;
  document.getElementById('shareList').innerHTML = items.map((it, i) => `<div class="share-row">
    <span>${safeText(it.label)}</span>
    <span class="share-btns">${it.st ? Object.entries(CHANNELS).map(([ch, c]) => `<button class="inv-btn${sendAddress(it.st.store, ch)
      ? '' : ' off'}" onclick="sendStatementItem(${i}, '${ch}')" title="${c.name}" aria-label="${c.name}">${c.icon}</button>`).join('') : ''}
    <button class="inv-btn" onclick="previewPdfItem(${i})">👁 Preview</button>
    <button class="inv-btn" id="share-${i}" onclick="sharePdfItem(${i})">${canShareFiles() ? '📤 Share' : '📄 Save'}</button></span></div>`).join('');
  document.getElementById('shareSheet').hidden = false;
}

function sendStatementItem(i, ch) {
  const it = SHARE.items[i];
  if (it?.st) return sendStatement(it.st.store.id, ch, it.doc, it.st);
}

async function sharePdfItem(i) {
  const it = SHARE.items[i];
  if (!it) return;
  if (!(await sharePdfDoc(it.doc, it.filename, it.title))) return;
  const btn = document.getElementById(`share-${i}`);
  if (btn) btn.textContent = '✓ Done';
  it.onSent?.();
}

// Preview one file from the send list; Share from there
function previewPdfItem(i) {
  const it = SHARE.items[i];
  if (!it) return;
  showPreview(it.doc, it.label, '', [
    { label: canShareFiles() ? '📤 Share' : '📄 Save', run: async () => { await sharePdfItem(i); closePreview(); } },
    { label: 'Close', run: closePreview },
  ]);
}

function closeShareSheet() {
  document.getElementById('shareSheet').hidden = true;
  SHARE.items = [];
}

// ── PREVIEW ──────────────────────────────────────────────────────────────────
// Shows a PDF on screen, every page, with what to do next (Share, Save, Print).
// pdf.js is loaded only when needed, from cdnjs, checked against these hashes.
const PDFJS = {
  lib: { url: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
         sri: 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e' },
  worker: { url: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
            sri: 'sha384-SnzOobpRMLXZ52iJvZm/C0fYw0OQemTXzTjIsdsfMcrCtCEe9qgzxTd3RSklO5x2' },
};
let _pdfjs = null;
function loadPdfJs() {
  _pdfjs ||= (async () => {
    if (!window.pdfjsLib) {
      await new Promise((resolve, reject) => {
        const s = Object.assign(document.createElement('script'),
          { src: PDFJS.lib.url, integrity: PDFJS.lib.sri, crossOrigin: 'anonymous', referrerPolicy: 'no-referrer' });
        s.onload = resolve;
        s.onerror = () => reject(new Error('Could not load the preview. Check the connection.'));
        document.head.append(s);
      });
    }
    // The worker is fetched with the same integrity check, then run from memory
    const res = await fetch(PDFJS.worker.url, { integrity: PDFJS.worker.sri, referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error('Could not load the preview. Check the connection.');
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }));
    return window.pdfjsLib;
  })().catch(e => { _pdfjs = null; throw e; });
  return _pdfjs;
}

const PREVIEW = { actions: [], seq: 0 };

// actions: [{ label, run }] buttons under the preview; note: shown above the pages
async function showPreview(doc, title, note, actions) {
  const seq = ++PREVIEW.seq;
  PREVIEW.actions = actions;
  document.getElementById('pdfTitle').textContent = title;
  document.getElementById('pdfNote').textContent = note || '';
  document.getElementById('pdfNote').hidden = !note;
  document.getElementById('pdfActions').innerHTML = actions.map((a, i) =>
    `<button class="route-btn${i === 0 ? ' btn-dark' : ''}" onclick="runPreviewAction(${i})">${a.label}</button>`).join('');
  const pages = document.getElementById('pdfPages');
  pages.innerHTML = '<div class="inv-empty">Loading preview…</div>';
  document.getElementById('pdfViewer').hidden = false;
  try {
    const lib = await loadPdfJs();
    const pdf = await lib.getDocument({ data: new Uint8Array(doc.output('arraybuffer')) }).promise;
    if (seq !== PREVIEW.seq) return;
    pages.innerHTML = '';
    const width = Math.min(pages.clientWidth - 24, 820);
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: (width / base.width) * (window.devicePixelRatio || 1) });
      const canvas = Object.assign(document.createElement('canvas'), { width: vp.width, height: vp.height, className: 'pdf-page' });
      canvas.style.width = `${width}px`;
      pages.append(canvas);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      if (seq !== PREVIEW.seq) return;
    }
  } catch (error) {
    if (seq === PREVIEW.seq) pages.innerHTML = `<div class="inv-empty">⚠️ ${safeText(error.message || 'Could not show the preview')}</div>`;
  }
}

function runPreviewAction(i) { return PREVIEW.actions[i]?.run(); }

function closePreview() {
  PREVIEW.seq++;
  document.getElementById('pdfViewer').hidden = true;
  document.getElementById('pdfPages').innerHTML = '';
  PREVIEW.actions = [];
}

// Share a PDF: phone Share sheet, else saved. Must run straight from a tap
// (phones refuse the Share sheet after waiting for the network). Returns false if cancelled.
async function sharePdfDoc(doc, filename, title) {
  if (canShareFiles()) {
    const file = new File([doc.output('blob')], filename, { type: 'application/pdf' });
    try {
      await navigator.share({ files: [file], title });
      return true;
    } catch (e) {
      if (e?.name === 'AbortError') return false;  // closed the Share sheet
    }
  }
  savePdfFile(doc, filename);
  showToast('📄 PDF saved: attach it to an email or message');
  return true;
}

// Invoices tab: preview one invoice (not saved yet), then Share / Save / Print.
// Sending saves it (and notes it as sent); the PDF shared is the one previewed.
async function previewInvoice(key) {
  const x = invRow(key);
  if (!x || INV.busy) return;
  if (typeof window.jspdf === 'undefined') { showToast('PDF library loading, try again in a moment...'); return; }
  INV.busy = true;
  try {
    const biz = await loadBusiness();
    if (!biz) return;
    const [rec] = await invoiceRecs([{ storeId: x.storeId, date: x.date }], false);
    if (!rec) { showToast('No order on this day'); return; }
    const doc = await invoicesPdf([rec], biz, `Invoice ${rec.no}`);
    const filename = `invoice-${rec.no}.pdf`;
    const note = rec.invoiceId ? '' : isTracked(rec.date)
      ? 'Preview: not saved yet. Sharing, saving or printing saves it (then it keeps these amounts).' : '';
    showPreview(doc, `${rec.store.name} · ${rec.no}`, note, [
      { label: canShareFiles() ? '📤 Share' : '📤 Send (save PDF)', run: async () => {
        if (!(await sharePdfDoc(doc, filename, `Invoice ${rec.no}`))) return;  // straight from the tap
        closePreview();
        await saveSentInvoice(rec, biz);
      } },
      ...Object.entries(CHANNELS).filter(([ch]) => sendAddress(rec.store, ch)).map(([ch, c]) =>
        ({ label: `${c.icon} ${c.name}`, run: async () => { closePreview(); await sendInvoice(key, ch); } })),
      { label: '📄 Save', run: async () => { closePreview(); await invoicePdf(key); } },
      { label: '🖨 Print', run: async () => { closePreview(); await printInvoiceRows([x]); } },
      { label: 'Close', run: closePreview },
    ]);
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally { INV.busy = false; }
}

// After an invoice was shared: save it (if tracked) and note that it was sent.
// Warns if the order changed between the preview and saving.
async function saveSentInvoice(rec, biz) {
  try {
    const [saved] = await invoiceRecs([{ storeId: rec.storeId, date: rec.date }], true);
    if (saved?.invoiceId) await sb.rpc('mark_invoices_sent', { p_ids: [saved.invoiceId] });
    if (saved) archiveInvoices([saved], biz);
    if (saved && Math.abs((saved.total - creditsTotal(saved)) - (rec.total - creditsTotal(rec))) > 0.004) {
      showToast('⚠️ The order changed while sending: the saved invoice differs from the one sent. Send it again.');
    }
  } catch (error) {
    showToast('⚠️ Sent, but not saved: ' + friendlyError(error));
  }
  await loadInvoicesPage();
}

// ── SEND TO THE STORE: WhatsApp / email ──────────────────────────────────────
// Opens the store's WhatsApp chat (its phone) or a new email (its email) with
// the admin's template filled in. A web page can't attach a file there, so
// the message has a private link to the invoice PDF (works for 60 days).
// Sending saves the invoice first, so the PDF behind the link can't change.
const PDF_BUCKET = 'invoice-pdfs';
const LINK_DAYS = 60;
const DEFAULT_TEMPLATES = {
  whatsapp_template: 'Hi {contact},\n\nYour invoice {number} for {date} from {business} is ready.\nBalance due: {amount} ({payment})\n\nView or download it here:\n{link}\n\nThank you!',
  email_subject: 'Invoice {number} from {business}',
  email_template: 'Hi {contact},\n\nPlease find your invoice {number} for the delivery on {date}.\n\nBalance due: {amount}\nPayment: {payment}\n\nView or download the invoice (PDF):\n{link}\n\nThank you for your business,\n{business}',
  statement_whatsapp_template: 'Hi {contact},\n\nHere is your statement from {business} for {period}.\nAmount due: {amount} ({count})\n\nView it here (tap an invoice number on it to open that invoice):\n{link}\n\nThank you!',
  statement_email_subject: 'Statement from {business}: {amount} due',
  statement_email_template: 'Hi {contact},\n\nPlease find your statement for {period}.\n\nAmount due: {amount} ({count})\n\nView or download the statement (PDF). Tap an invoice number on it to open that invoice:\n{link}\n\nPayment details are on the statement.\n\nThank you for your business,\n{business}',
};
const CHANNELS = {
  whatsapp: { icon: '💬', name: 'WhatsApp', field: 'phone', go: 'Open WhatsApp' },
  email:    { icon: '✉️', name: 'Email',    field: 'email', go: 'Open email' },
};
const SEND = { ch: null, to: '', done: false, onSent: null };

function validEmail(e) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e || '').trim()) && String(e).trim().length <= 254; }

// WhatsApp number in international form, digits only ('' if not a number):
// 0412 345 678 -> 61412345678 (Australia); +44 7700 900123 -> 447700900123
function waNumber(phone) {
  const raw = String(phone || '').trim();
  let d = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) { /* already international */ }
  else if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = '61' + d.slice(1);
  else if (d.length === 9 && d.startsWith('4')) d = '61' + d;  // 412 345 678
  return /^[1-9]\d{7,14}$/.test(d) ? d : '';
}

// Where this channel sends to for a store ('' = not set up)
const sendAddress = (store, ch) => ch === 'whatsapp' ? waNumber(store.phone) : validEmail(store.email) ? store.email.trim() : '';

function fillTemplate(tpl, vals) {
  let text = String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vals, k) ? vals[k] : m));
  if (vals.link && !String(tpl || '').includes('{link}')) text = `${text.trimEnd()}\n\n${vals.link}`;
  return text;
}

function messageValues(rec, biz, link) {
  const d = invoiceData(rec, biz);
  return { contact: rec.store.contact_name || rec.store.name, store: rec.store.name, number: rec.no, date: auDate(rec.date),
    amount: money(d.due), payment: d.paymentMode, business: biz.business_name, link };
}

// The saved template, or the default before one is saved (or schema.sql re-run)
const template = (biz, k) => String(biz[k] ?? '').trim() ? String(biz[k]) : DEFAULT_TEMPLATES[k];

// Short link to a PDF on the app's public address (APP_URL in index.html):
// <app>/i.html#<invoice no>-<10 random characters>, or #st<yymmdd>-<store>-… for a statement
const shortLink = code => new URL(`i.html#${code}`, APP_URL).href;

// The PDF in private storage (folder: 'YYYY-MM'), with a link for LINK_DAYS saved under `code`
async function storePdfLink(doc, code, folder, row) {
  const path = `${folder}/${code}.pdf`;
  const bucket = sb.storage.from(PDF_BUCKET);
  const up = await bucket.upload(path, doc.output('blob'), { contentType: 'application/pdf', upsert: false });
  if (up.error) throw new Error(`Could not upload the PDF (${up.error.message}). Re-run supabase/schema.sql.`);
  const { data, error } = await bucket.createSignedUrl(path, LINK_DAYS * 86400);
  if (error || !data?.signedUrl) throw new Error(`Could not make the PDF link (${error?.message || 'no link'})`);
  const saved = await sb.from('invoice_links').insert({ code, path, url: data.signedUrl,
    expires_at: new Date(Date.now() + (LINK_DAYS * 86400 - 60) * 1000).toISOString(), ...row });
  if (saved.error) throw new Error(`Could not save the link (${saved.error.message}). Re-run supabase/schema.sql.`);
  return shortLink(code);
}
const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');

// A link to this invoice's PDF that works for at least 30 more days: the last
// one made, if its amount is unchanged; else the PDF goes to private storage
// (doc: the PDF if already made) and gets a new link for LINK_DAYS.
async function invoiceLink(rec, biz, doc) {
  const due = cents(rec.total - creditsTotal(rec));
  const soon = new Date(Date.now() + 30 * 86400e3).toISOString();
  let q = sb.from('invoice_links').select('code, amount, expires_at').eq('number', rec.no).gt('expires_at', soon);
  q = rec.invoiceId ? q.eq('invoice_id', rec.invoiceId) : q.is('invoice_id', null);
  const found = await q;
  if (found.error) throw new Error('Invoice links need the latest database update: re-run supabase/schema.sql.');
  const same = found.data.find(l => Math.abs(Number(l.amount) - due) < 0.005);
  if (same) return shortLink(same.code);

  doc ||= await invoicesPdf([rec], biz, `Invoice ${rec.no}`);
  return storePdfLink(doc, `${rec.no}-${randomCode()}`, rec.date.slice(0, 7), { invoice_id: rec.invoiceId, number: rec.no, amount: due });
}

// ── COPY FOR GOOGLE DRIVE ────────────────────────────────────────────────────
// Every saved invoice's PDF also goes to private storage, in the background
// after printing / saving / sending (skipped if it's there with the same
// amount). The Drive script (backup/drive-backup.gs) files each one under its
// store every night.
const ARCHIVE = { queue: [], done: Promise.resolve() };
function archiveInvoices(recs, biz) {
  const add = recs.filter(r => r.invoiceId);
  if (!add.length || !biz) return ARCHIVE.done;
  const idle = !ARCHIVE.queue.length;
  ARCHIVE.queue.push(...add.map(rec => ({ rec, biz })));
  if (idle) ARCHIVE.done = runArchive();
  return ARCHIVE.done;
}
async function runArchive() {
  let failed = 0, lastError = null;
  while (ARCHIVE.queue.length) {
    if (!currentUser) { ARCHIVE.queue.length = 0; return; }  // signed out: stored next time it's saved
    const { rec, biz } = ARCHIVE.queue[0];
    try { await invoiceLink(rec, biz); } catch (e) { failed++; lastError = e; }
    ARCHIVE.queue.shift();
  }
  if (failed) {
    console.warn('Invoice PDFs not stored for Drive:', lastError);
    showToast(`⚠️ ${failed} invoice PDF${failed > 1 ? 's' : ''} not stored for Google Drive: ${friendlyError(lastError)}`);
  }
}

// A new link to a statement PDF (statements change with every payment, so no reuse)
function statementLink(doc, st) {
  const today = isoDate(new Date());
  const number = `st${today.slice(2).replaceAll('-', '')}-${String(st.store.id).padStart(3, '0')}`;
  return storePdfLink(doc, `${number}-${randomCode()}`, today.slice(0, 7), { invoice_id: null, number, amount: st.due });
}

// A store has no number / email for this channel: say so (true = can send)
function checkAddress(store, ch) {
  if (sendAddress(store, ch)) return true;
  showToast(`${store.name} has no ${ch === 'whatsapp' ? 'phone number' : 'email'}: `
    + (isAdmin() ? 'add it in Stores first' : 'ask an admin to add it in Stores'));
  return false;
}

// Invoices tab: 💬 WhatsApp / ✉️ Email on one invoice
async function sendInvoice(key, ch) {
  const x = invRow(key);
  const c = CHANNELS[ch];
  if (!x || !c || INV.busy || !checkAddress(x.store, ch)) return;
  if (typeof window.jspdf === 'undefined') { showToast('PDF library loading, try again in a moment...'); return; }
  if (!x.inv && !unpricedConfirm(x.unpriced)) return;
  INV.busy = true;
  showToast(`Preparing the ${c.name} message…`);
  try {
    const biz = await loadBusiness();
    if (!biz) return;
    const [rec] = await invoiceRecs([{ storeId: x.storeId, date: x.date }], true);  // saved first
    if (!rec) { showToast('No order on this day'); return; }
    const vals = messageValues(rec, biz, await invoiceLink(rec, biz));
    openSendSheet(ch, {
      store: rec.store, title: `Send invoice ${rec.no}`, what: 'invoice',
      subject: fillTemplate(template(biz, 'email_subject'), { ...vals, link: '' }),
      text: fillTemplate(template(biz, ch === 'email' ? 'email_template' : 'whatsapp_template'), vals),
      onSent: async () => {
        if (rec.invoiceId) {
          const { error } = await sb.rpc('mark_invoices_sent', { p_ids: [rec.invoiceId] });
          if (error) console.warn('mark sent:', error.message);
        }
        showToast(`Invoice ${rec.no} sent to ${rec.store.name} ✓`);
        await loadInvoicesPage();
      },
    });
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally {
    INV.busy = false;
    await loadInvoicesPage();  // it's saved now
  }
}

// Customers: 💬 WhatsApp / ✉️ Email a store's statement for the dates at the
// top. doc: the statement PDF if already made (from the Statements list).
async function sendStatement(storeId, ch, doc, st) {
  const store = storeById(storeId);
  const c = CHANNELS[ch];
  if (!c || INV.busy || !checkAddress(store, ch)) return;
  if (typeof window.jspdf === 'undefined') { showToast('PDF library loading, try again in a moment...'); return; }
  const from = document.getElementById('invFrom').value, to = document.getElementById('invTo').value;
  if (!st && (!from || !to || from > to)) { showToast('Choose the dates at the top first'); return; }
  INV.busy = true;
  showToast(`Preparing the ${c.name} message…`);
  try {
    const biz = await loadBusiness();
    if (!biz) return;
    st ||= await statementData(storeId, from, to);
    if (!st.rows.length) { showToast(`${store.name} owes nothing for invoices in these dates`); return; }
    doc ||= await statementPdf(st, biz, document.getElementById('stmtWithInvoices')?.checked ?? false);
    const n = st.rows.length;
    const vals = { contact: store.contact_name || store.name, store: store.name, period: `${auDate(st.from)} - ${auDate(st.to)}`,
      amount: money(st.due), count: `${n} unpaid invoice${n === 1 ? '' : 's'}`, business: biz.business_name,
      link: await statementLink(doc, st) };
    openSendSheet(ch, {
      store, title: 'Send statement', what: 'statement',
      subject: fillTemplate(template(biz, 'statement_email_subject'), { ...vals, link: '' }),
      text: fillTemplate(template(biz, ch === 'email' ? 'statement_email_template' : 'statement_whatsapp_template'), vals),
      onSent: () => showToast(`Statement sent to ${store.name} ✓`),
    });
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally { INV.busy = false; }
}

// m: { store, title, what ('invoice' / 'statement'), subject, text, onSent }
function openSendSheet(ch, m) {
  const c = CHANNELS[ch];
  Object.assign(SEND, { ch, to: sendAddress(m.store, ch), done: false, onSent: m.onSent });
  document.getElementById('sendTitle').textContent = `${c.icon} ${m.title} by ${c.name}`;
  document.getElementById('sendTo').innerHTML = `To <b>${safeText(m.store.name)}</b> · ${safeText(ch === 'whatsapp' ? '+' + SEND.to : SEND.to)}`;
  const subject = document.getElementById('sendSubject');
  subject.hidden = ch !== 'email';
  subject.value = ch === 'email' ? m.subject : '';
  document.getElementById('sendText').value = m.text;
  document.getElementById('sendHint').textContent = `You can change the message here. The link opens the ${m.what} PDF for ${LINK_DAYS} days.`;
  const go = document.getElementById('sendGo');
  go.textContent = `${c.icon} ${c.go}`;
  go.classList.toggle('wa', ch === 'whatsapp');
  if (ch === 'whatsapp') go.target = '_blank'; else go.removeAttribute('target');
  updateSendLink();
  document.getElementById('sendSheet').hidden = false;
}

function updateSendLink() {
  const text = document.getElementById('sendText').value;
  document.getElementById('sendGo').href = SEND.ch === 'whatsapp'
    ? `https://wa.me/${SEND.to}?text=${encodeURIComponent(text)}`
    : `mailto:${encodeURIComponent(SEND.to).replace(/%40/g, '@')}?subject=${encodeURIComponent(document.getElementById('sendSubject').value)}`
      + `&body=${encodeURIComponent(text.replace(/\r?\n/g, '\r\n'))}`;
}

// The WhatsApp / email link was tapped
async function sendOpened() {
  const onSent = SEND.onSent;
  if (!onSent || SEND.done) return;
  SEND.done = true;
  setTimeout(closeSendSheet, 300);  // after the link has opened
  await onSent();
}

function closeSendSheet() {
  document.getElementById('sendSheet').hidden = true;
  SEND.onSent = null;
}

// Admin: the message templates (business_settings), field id per column
const TEMPLATE_FIELDS = {
  whatsapp_template: 'tplWhatsapp', email_subject: 'tplEmailSubject', email_template: 'tplEmail',
  statement_whatsapp_template: 'tplStWhatsapp', statement_email_subject: 'tplStEmailSubject', statement_email_template: 'tplStEmail',
};
async function loadTemplates() {
  const { data, error } = await sb.from('business_settings').select(Object.keys(TEMPLATE_FIELDS).join(', ')).eq('id', 1).maybeSingle();
  if (error) { showToast('⚠️ Templates need the latest database update: re-run supabase/schema.sql.'); return; }
  setTemplateFields(Object.fromEntries(Object.keys(TEMPLATE_FIELDS).map(k => [k, template(data || {}, k)])));
}

function setTemplateFields(t) {
  Object.entries(TEMPLATE_FIELDS).forEach(([k, id]) => { document.getElementById(id).value = t[k]; });
}

function resetTemplates() {
  setTemplateFields(DEFAULT_TEMPLATES);
  showToast('Default templates filled in: Save to keep them');
}

async function saveTemplates() {
  const fields = Object.fromEntries(Object.entries(TEMPLATE_FIELDS).map(([k, id]) => [k, document.getElementById(id).value.trim()]));
  if (Object.values(fields).some(v => !v)) { showToast('Fill in every template, or press Use default'); return; }
  const res = await dbCall(sb.from('business_settings').update(fields).eq('id', 1).select('id'), true);
  if (res.ok) showToast('Message templates saved ✓');
}

async function printInvoiceRows(rows) {
  if (INV.busy) return;
  INV.busy = true;
  try {
    const x = rows[0];
    await invoiceRowsPdf(rows, 'print', rows.length === 1 ? `invoice-${x.no}.pdf` : `invoices-${INV.from}-to-${INV.to}.pdf`,
      rows.length === 1 ? `Invoice ${x.no}` : `Invoices ${auDate(INV.from)} – ${auDate(INV.to)}`);
    await loadInvoicesPage();
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally { INV.busy = false; }
}

// Customers: statements for the dates chosen at the top (one store, or every
// store owing something in those dates)
async function sendStatements(storeId) {
  if (INV.busy) return;
  if (typeof window.jspdf === 'undefined') { showToast('PDF library loading, try again in a moment...'); return; }
  const from = document.getElementById('invFrom').value, to = document.getElementById('invTo').value;
  if (!from || !to || from > to) { showToast('Choose the dates at the top first'); return; }
  INV.busy = true;
  try {
    const biz = await loadBusiness();
    if (!biz) return;
    const withInvoices = document.getElementById('stmtWithInvoices')?.checked ?? false;
    const ids = storeId ? [storeId] : CUST.rows.filter(x => x.owing > 0.004).map(x => x.storeId);
    showToast(ids.length > 1 ? `Preparing ${ids.length} statements…` : 'Preparing the statement…');
    const items = [];
    for (const id of ids) {
      const st = await statementData(id, from, to);
      if (!storeId && !st.rows.length) continue;  // nothing owing in these dates
      const doc = await statementPdf(st, biz, withInvoices);
      items.push({ label: `${st.store.name} · ${money(st.due)}`, doc, st, title: `Statement ${st.store.name}`,
        filename: `statement-${fileSafe(st.store.name)}-${from}-to-${to}.pdf` });
    }
    if (!items.length) { showToast('No store owes anything for invoices in these dates'); return; }
    offerPdfs(storeId ? `Statement · ${auDate(from)} – ${auDate(to)}` : `Statements · ${auDate(from)} – ${auDate(to)}`, items);
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally { INV.busy = false; }
}

// ── CSV EXPORT (admin): for your accountant, and as a backup ─────────────────
function csvCell(v) {
  if (typeof v === 'number') return String(v);
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;  // stop spreadsheets treating text as a formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const toCsv = rows => rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

function downloadFile(filename, text, type) {
  const url = URL.createObjectURL(new Blob(['﻿' + text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function exportInvoicesCsv() {
  const rows = [...INV.rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (!rows.length) { showToast('No invoices in these dates'); return; }
  downloadFile(`invoices-${INV.from}-to-${INV.to}.csv`, toCsv([
    ['Date', 'Invoice no', 'Store', 'Status', 'Sub-total', 'Freight', 'Fuel levy', 'Total', 'Credits', 'Paid', 'Balance', 'Payment mode'],
    ...rows.map(x => [x.date, x.no, x.store.name, x.inv ? (x.payStatus ? PAY_STATUS[x.payStatus].label : 'Issued') : INV_STATUS[x.status].label,
      x.inv ? Number(x.inv.subtotal) : x.live ?? 0, x.inv ? Number(x.inv.freight) : 0, x.inv ? Number(x.inv.fuel_levy) : 0,
      x.total, x.credit, x.paid, x.payStatus ? x.balance : x.net, PAY_MODE_NAMES[x.inv?.payment_mode || x.store.payment_mode] || '']),
  ]), 'text/csv');
}

async function exportPaymentsCsv() {
  const { data, error } = await sb.from('customer_payments').select('*').gte('paid_on', INV.from).lte('paid_on', INV.to);
  if (error) { showToast('⚠️ ' + friendlyError(error)); return; }
  if (!data.length) { showToast('No payments in these dates'); return; }
  downloadFile(`payments-${INV.from}-to-${INV.to}.csv`, toCsv([
    ['Date', 'Store', 'Amount', 'Method', 'Reference'],
    ...data.sort((a, b) => (a.paid_on < b.paid_on ? -1 : a.paid_on > b.paid_on ? 1 : a.id - b.id))
      .map(p => [p.paid_on, storeById(p.store_id).name, Number(p.amount), PAY_MODE_NAMES[p.method] || p.method, p.reference || '']),
  ]), 'text/csv');
}

// Business details for the PDF, or null (with a message) if not set up
async function loadBusiness() {
  const { data: biz, error } = await sb.from('business_settings').select('*').eq('id', 1).maybeSingle();
  if (error || !biz?.business_name) {
    showToast(error
      ? '⚠️ Could not load business details. Re-run supabase/schema.sql.'
      : '⚠️ Business details are empty. Run business_details.sql in Supabase.');
    return null;
  }
  return biz;
}

async function invoicesPdf(recs, biz, title) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  doc.setProperties({ title });
  const logo = await logoDataUrl();
  recs.forEach((rec, i) => {
    if (i) doc.addPage();
    drawInvoice(doc, invoiceData(rec, biz), logo);
  });
  return doc;
}

function savePdfFile(doc, filename) { doc.save(filename); }

// Phones and tablets can't print a PDF from inside the page: they save it
const isMobileDevice = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// Computer: print the PDF from a hidden frame (prints the PDF itself, so no
// web address or page numbers are added). Returns false if that isn't possible.
let _printFrame = null;
function printPdfBlob(blob) {
  _printFrame?.remove();
  const frame = _printFrame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  frame.src = URL.createObjectURL(blob);
  return new Promise(resolve => {
    frame.onload = () => {
      try { frame.contentWindow.focus(); frame.contentWindow.print(); resolve(true); } catch (_) { resolve(false); }
    };
    document.body.append(frame);
  });
}

// 'print': print dialog on a computer, saved on a phone; 'save': saved
async function deliverPdf(doc, filename, mode) {
  if (mode === 'save') {
    savePdfFile(doc, filename);
    showToast('📄 PDF saved');
  } else if (isMobileDevice()) {
    savePdfFile(doc, filename);
    showToast('📄 Invoices saved. Open the PDF, then Share → Print');
  } else if (!(await printPdfBlob(doc.output('blob')))) {
    savePdfFile(doc, filename);
    showToast('📄 Invoices saved as a PDF. Open it to print');
  }
}

const unpricedConfirm = n => !n || confirm(`${n} order line${n > 1 ? 's have' : ' has'} no price and will print as $0.00. Print anyway?`);

// ── ROUTE TAB: PRINT THE DAY'S INVOICES ──────────────────────────────────────
// One A4 invoice per store with orders on the selected date, in delivery
// order, all in one PDF (a PDF, so iPhone Safari adds no web address/date).
async function printInvoices() {
  if (!currentUser || !sb) return;
  if (typeof window.jspdf === 'undefined') { showToast('PDF library loading, try again in a moment...'); return; }
  const btn = document.getElementById('printInvoicesBtn');
  const date = currentDate;
  btn.disabled = true;
  btn.textContent = 'Preparing…';
  try {
    await reloadDay();  // latest quantities and prices
    if (date !== currentDate) return;
    const stops = orderedStores();
    if (!stops.length) { showToast('No orders for this date'); return; }
    const lines = s => PRODUCTS.map(p => invoiceLine(s.id, p.id)).filter(Boolean);
    const withLines = stops.filter(s => lines(s).length);
    if (!withLines.length) { showToast('⚠️ Invoice prices unavailable. Re-run supabase/schema.sql.'); return; }
    if (!unpricedConfirm(withLines.reduce((n, s) => n + lines(s).filter(l => l.price == null).length, 0))) return;
    const biz = await loadBusiness();
    if (!biz) return;
    await loadAccountsStart();
    const recs = await invoiceRecs(withLines.map(s => ({ storeId: s.id, date })), true);
    // Invoices issued before the order changed print as they were saved
    const changed = recs.filter(r => r.invoiceId && Math.abs(r.subtotal - lines(storeById(r.storeId)).reduce((t, l) => t + l.amount, 0)) > 0.004);
    if (changed.length && !confirm(`${changed.length} invoice${changed.length > 1 ? 's were' : ' was'} saved before the order changed `
      + `(${changed.map(r => r.store.name).join(', ')}) and will print as saved. Add a credit, or ask an admin to unlock `
      + 'it in Invoices. Print anyway?')) return;
    await deliverPdf(await invoicesPdf(recs, biz, `Invoices ${auDate(date)}`), `invoices-${date}.pdf`, 'print');
    archiveInvoices(recs, biz);
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally {
    btn.disabled = false;
    btn.textContent = '🖨 Print invoices';
  }
}

// ── INVOICES TAB ─────────────────────────────────────────────────────────────
const INV = { from: '', to: '', rows: [], open: null, seq: 0, busy: false, view: 'invoices' };

const STATUS_OPTIONS = [['all', 'All'], ['draft', 'Not issued'], ['issued', 'Issued'],
  ['sent', 'Sent to the store'], ['notsent', 'Not sent yet'], ['changed', 'Order changed'],
  ['unpaid', 'Unpaid', true], ['paid', 'Paid', true]];  // true = admin only (payments)
const PAY_STATUS = { paid: { label: 'Paid', cls: 'ok' }, part: { label: 'Part paid', cls: 'part' }, unpaid: { label: 'Unpaid', cls: 'bad' } };
const invKey = (s, d) => `${Number(s)}|${d}`;

const INV_STATUS = {
  issued:    { label: 'Not sent',        cls: 'notsent' },  // saved, not sent to the store yet
  sent:      { label: '✓ Sent',          cls: 'ok' },
  draft:     { label: 'Not issued',      cls: 'draft' },
  untracked: { label: 'Before tracking', cls: 'muted' },
};

// Last week (Mon-Sun), last month, or till date (from the tracking start, else
// the start of this month, to today)
async function setInvoiceRange(kind) {
  const today = isoDate(new Date());
  const dow = (parseIsoDate(today).getDay() + 6) % 7;  // Monday = 0
  let from, to;
  if (kind === 'lastmonth') {
    const d = parseIsoDate(today.slice(0, 8) + '01'); d.setDate(0);  // last day of last month
    to = isoDate(d);
    from = to.slice(0, 8) + '01';
  } else if (kind === 'todate') {
    if (!ACCOUNTS_START) {
      const before = document.getElementById('invFrom').value + document.getElementById('invTo').value;
      await loadAccountsStart();
      // dates picked meanwhile win
      if (document.getElementById('invFrom').value + document.getElementById('invTo').value !== before) return;
    }
    to = currentDate > today ? currentDate : today;  // includes tomorrow's deliveries once the app has moved on to them
    from = ACCOUNTS_START && ACCOUNTS_START <= to ? ACCOUNTS_START : today.slice(0, 8) + '01';
  } else {
    from = addDays(today, -dow - (kind === 'lastweek' ? 7 : 0));
    to = addDays(from, 6);
  }
  document.getElementById('invFrom').value = from;
  document.getElementById('invTo').value = to;
  loadInvoicesPage();
}

function showInvoicesPage() {
  const sel = document.getElementById('invStatus');
  const keep = sel.value;
  sel.innerHTML = STATUS_OPTIONS.filter(o => !o[2] || isAdmin()).map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  sel.value = [...sel.options].some(o => o.value === keep) ? keep : 'all';
  if (!isAdmin()) INV.view = 'invoices';
  showInvoiceView();
  if (!document.getElementById('invFrom').value) setInvoiceRange('todate');
  else loadInvoicesPage();
}

function showInvoiceView() {
  document.getElementById('invView').hidden = INV.view !== 'invoices';
  document.getElementById('custView').hidden = INV.view !== 'customers';
  document.getElementById('invStatus').hidden = INV.view !== 'invoices';
  document.querySelectorAll('#invViewSwitch .route-opt').forEach(b => b.classList.toggle('on', b.dataset.view === INV.view));
}

// Admin: Invoices list or Customers (balances, payments)
function setInvoiceView(view) {
  if (view === INV.view || !isAdmin()) return;
  INV.view = view;
  showInvoiceView();
  if (view === 'customers') loadCustomers(); else renderInvoiceList();
}

function renderInvoicesView() {
  if (INV.view === 'customers') renderCustomers(); else renderInvoiceList();
}

async function loadInvoicesPage() {
  const from = document.getElementById('invFrom').value, to = document.getElementById('invTo').value;
  const list = document.getElementById('invList');
  if (!from || !to) return;
  if (from > to) { showToast('"From" must be before "To"'); return; }
  INV.from = from; INV.to = to;
  const seq = ++INV.seq;
  if (!INV.rows.length) list.innerHTML = '<div class="inv-empty">Loading…</div>';
  const results = await Promise.all([
    sb.from('business_settings').select('accounts_start').eq('id', 1).maybeSingle(),
    sb.from('invoices').select('*').gte('delivery_date', from).lte('delivery_date', to),
    sb.from('invoice_credits').select('*').gte('delivery_date', from).lte('delivery_date', to),
    sb.from('invoice_credits').select('*').is('delivery_date', null),
    sb.rpc('store_day_totals', { p_from: from, p_to: to }),
    isAdmin() ? sb.rpc('invoice_balances', { p_from: from, p_to: to, p_store: null }) : Promise.resolve({ data: [], error: null }),
  ]);
  if (seq !== INV.seq) return;
  const failed = results.find(r => r.error);
  if (failed) {
    console.warn('Invoices unavailable:', failed.error.message);
    INV.rows = [];
    document.getElementById('invSummary').textContent = '';
    list.innerHTML = '<div class="inv-empty">⚠️ Invoices need the latest database update: re-run supabase/schema.sql.</div>';
    return;
  }
  const [st, inv, cr, wt, dt, bal] = results.map(r => r.data);
  const balById = new Map((bal || []).filter(b => b.invoice_id != null).map(b => [Number(b.invoice_id), b]));
  ACCOUNTS_START = st?.accounts_start || null;

  const map = new Map();
  const row = (s, d) => {
    const k = invKey(s, d);
    if (!map.has(k)) map.set(k, { key: k, storeId: Number(s), date: d, inv: null, live: null, unpriced: 0, credits: [] });
    return map.get(k);
  };
  (dt || []).forEach(r => Object.assign(row(r.store_id, r.delivery_date), { live: Number(r.subtotal), unpriced: Number(r.unpriced) || 0 }));
  (inv || []).forEach(i => { row(i.store_id, i.delivery_date).inv = i; });
  (cr || []).forEach(c => row(c.store_id, c.delivery_date).credits.push(creditOf(c)));
  // Waiting credits show on the store's earliest invoice here that isn't saved
  // yet (from the day given): that's where they'll come off
  INV.waiting = (wt || []).map(creditOf);
  const drafts = [...map.values()].filter(x => !x.inv && x.live != null && isTracked(x.date));
  INV.waiting.forEach(c => { waitingTarget(c, drafts)?.credits.push(c); });
  const order = new Map([...STORES].sort((a, b) => routeOf(a) - routeOf(b) || bySeq(a, b)).map((s, i) => [s.id, i]));
  INV.rows = [...map.values()].map(x => {
    x.store = storeById(x.storeId);
    x.no = x.inv?.number || invoiceNumber(x.date, x.storeId);
    x.total = x.inv ? Number(x.inv.total)
      : x.live == null ? 0 : cents(chargesFor(x.live, x.store).reduce((t, c) => t + c.amount, x.live));
    x.credit = cents(x.credits.reduce((t, c) => t + c.amount, 0));
    x.net = cents(x.total - x.credit);
    x.status = x.inv ? 'issued' : isTracked(x.date) ? 'draft' : 'untracked';
    x.changed = !!x.inv && Math.abs((x.live ?? 0) - Number(x.inv.subtotal)) > 0.004;
    // Admin: what's been paid off this invoice (payments go to the oldest first)
    const b = x.inv && balById.get(Number(x.inv.id));
    x.paid = b ? Number(b.paid) : 0;
    x.balance = b ? Number(b.balance) : x.net;
    x.payStatus = !b ? null : x.balance <= 0.004 ? 'paid' : x.paid > 0.004 ? 'part' : 'unpaid';
    return x;
  }).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)
    || (order.get(a.storeId) ?? 1e9) - (order.get(b.storeId) ?? 1e9));
  renderInvoiceStart();
  if (INV.view === 'customers') await loadCustomers(); else renderInvoiceList();
}

function filteredInvoiceRows() {
  const terms = normalizeSearch(document.getElementById('invoices-search').value).split(' ').filter(Boolean);
  const status = document.getElementById('invStatus').value;
  return INV.rows.filter(x => terms.every(t => storeSearchText(x.store).includes(t))
    && (status === 'all' || (status === 'changed' ? x.changed
      : status === 'unpaid' ? x.payStatus === 'unpaid' || x.payStatus === 'part'
      : status === 'paid' ? x.payStatus === 'paid'
      : status === 'sent' ? !!x.inv?.sent_at
      : status === 'notsent' ? !x.inv?.sent_at && x.status !== 'untracked' : x.status === status)));
}

function renderInvoiceStart() {
  const box = document.getElementById('invStart');
  if (isAdmin()) {
    box.className = 'inv-start' + (ACCOUNTS_START ? '' : ' warn');
    box.innerHTML = `${ACCOUNTS_START ? 'Tracking invoices from'
      : 'Choose the date invoice tracking starts (your cut-over from MYOB). From that date invoices are saved when printed; earlier days count as settled.'}
      <span class="inv-start-row"><input type="date" id="invStartDate" value="${ACCOUNTS_START || ''}">
      <button class="inv-btn" onclick="saveAccountsStart()">${ACCOUNTS_START ? 'Change' : 'Start'}</button></span>`;
  } else {
    box.className = 'inv-start' + (ACCOUNTS_START ? '' : ' warn');
    box.textContent = ACCOUNTS_START ? `Tracking invoices from ${auDate(ACCOUNTS_START)}`
      : 'Invoice tracking starts once the admin sets a start date.';
  }
}

async function saveAccountsStart() {
  const v = document.getElementById('invStartDate').value;
  if (!v) { showToast('Pick a date'); return; }
  if (v === ACCOUNTS_START) return;
  if (ACCOUNTS_START && !confirm(`Change the start of invoice tracking from ${auDate(ACCOUNTS_START)} to ${auDate(v)}? `
    + 'Saved invoices stay saved; days before the new date are no longer issued.')) return;
  const res = await dbCall(sb.from('business_settings').update({ accounts_start: v }).eq('id', 1).select('id'), true);
  if (!res.ok) return;
  ACCOUNTS_START = v;
  showToast('Invoice tracking start saved ✓');
  await loadInvoicesPage();
}

function renderInvoiceList() {
  const rows = filteredInvoiceRows();
  const list = document.getElementById('invList');
  const search = document.getElementById('invoices-search');
  search.nextElementSibling.hidden = !search.value;
  const drafts = rows.filter(x => x.status === 'draft').length;
  const changed = rows.filter(x => x.changed).length;
  const sent = rows.filter(x => x.inv?.sent_at).length;
  const unsent = rows.filter(x => !x.inv?.sent_at && x.status !== 'untracked').length;
  document.getElementById('invSummary').textContent = rows.length
    ? `${rows.length} invoice${rows.length > 1 ? 's' : ''} · ${money(rows.reduce((t, x) => t + x.net, 0))}`
      + (sent ? ` · ${sent} sent` : '') + (unsent ? ` · ${unsent} not sent` : '')
      + (drafts ? ` · ${drafts} not issued` : '') + (changed ? ` · ${changed} order${changed > 1 ? 's' : ''} changed` : '')
      + (isAdmin() ? ` · ${money(rows.reduce((t, x) => t + (x.payStatus ? x.balance : 0), 0))} unpaid` : '')
    : '';
  if (!rows.length) {
    list.innerHTML = `<div class="inv-empty">${INV.rows.length ? 'No invoices match' : 'No orders in these dates'}</div>`;
    return;
  }
  let html = '', day = '';
  for (const x of rows) {
    if (x.date !== day) { day = x.date; html += `<div class="inv-day">${dayLabel(day)}</div>`; }
    const st = INV_STATUS[x.inv?.sent_at ? 'sent' : x.status];
    html += `<div class="inv-item${INV.open === x.key ? ' open' : ''}" data-key="${x.key}">
      <div class="inv-row" onclick="toggleInvoice('${x.key}')">
        <div class="inv-main">
          <div class="inv-store">${safeText(x.store.name)}</div>
          <div class="inv-sub">${safeText(x.no)} <span class="inv-chip ${st.cls}">${st.label}</span>${x.changed
            ? ' <span class="inv-chip bad">Order changed</span>' : ''}${x.payStatus
            ? ` <span class="inv-chip ${PAY_STATUS[x.payStatus].cls}">${PAY_STATUS[x.payStatus].label}</span>` : ''}</div>
        </div>
        <div class="inv-amt">${money(x.net)}${x.credit ? `<small>incl. −${money(x.credit)} credit</small>` : ''}</div>
      </div>
      ${INV.open === x.key ? invoiceDetail(x) : ''}
    </div>`;
  }
  list.innerHTML = html;
}

function invoiceDetail(x) {
  const canCredit = isAdmin() || profile.role === 'baker';
  const shown = new Set(x.credits.map(c => c.id));
  const waitingElsewhere = (INV.waiting || []).filter(c => c.storeId === x.storeId && !shown.has(c.id));
  const notes = [];
  if (x.changed) notes.push('⚠️ The order changed after this invoice was issued; it keeps the saved amounts. Add a credit'
    + (isAdmin() ? ', or unlock it so it follows the order again.' : ', or ask an admin to unlock it.'));
  if (x.live == null && !x.inv) notes.push('No order on this day any more.');
  if (!x.inv && x.unpriced) notes.push(`⚠️ ${x.unpriced} line${x.unpriced > 1 ? 's have' : ' has'} no price.`);
  if (!x.inv && x.status === 'draft') notes.push('Not issued yet: it follows the order until it\'s printed or saved.');
  const sentAt = x.inv?.sent_at ? new Date(x.inv.sent_at) : null;
  return `<div class="inv-detail">
    ${notes.map(n => `<div class="inv-note">${n}</div>`).join('')}
    ${x.status === 'untracked' ? '' : `<div class="inv-sent${sentAt ? ' yes' : ''}">${sentAt
      ? `✓ Sent to the store ${dayLabel(isoDate(sentAt))}, ${sentAt.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' })}`
      : 'Not sent to the store yet'}</div>`}
    <div class="inv-lines">
      <div><span>Total</span><span>${money(x.total)}</span></div>
      ${x.credits.map(c => `<div class="inv-credit"><span>Credit${c.reason ? ': ' + safeText(c.reason) : ''}${c.forNo
        ? ` <span class="m">(inv ${safeText(c.forNo)})</span>` : ''}${c.waiting ? ' <span class="m">· comes off when this is saved</span>' : ''}</span>
        <span>−${money(c.amount)}${isAdmin() ? ` <button class="inv-x" onclick="deleteCredit(${Number(c.id)})" aria-label="Remove credit">✕</button>` : ''}</span></div>`).join('')}
      ${x.payStatus ? `<div><span>Paid</span><span>−${money(x.paid)}</span></div>` : ''}
      <div class="inv-net"><span>Balance</span><span>${money(x.payStatus ? x.balance : x.net)}</span></div>
    </div>
    ${waitingElsewhere.length ? `<div class="inv-note">Credit waiting for this store's next invoice: ${waitingElsewhere
      .map(c => `${money(c.amount)}${c.reason ? ' ' + safeText(c.reason) : ''}`).join(', ')}</div>` : ''}
    ${canCredit ? `<div class="inv-h">Give a credit</div>
    <div class="inv-hint">It comes off this store's next invoice that isn't printed or sent yet.</div>
    <div class="inv-credit-form">
      <input type="number" inputmode="decimal" step="0.01" min="0" id="crAmount" placeholder="Credit $">
      <input type="text" id="crReason" maxlength="200" placeholder="Reason, e.g. 2 packs returned">
      <button class="inv-btn" onclick="addCredit('${x.key}')">Give credit</button>
    </div>` : ''}
    ${isAdmin() && x.inv && INV.charges === x.key ? invoiceChargesForm(x) : ''}
    <div class="inv-actions">
      ${x.live != null || x.inv ? `${sendButtons(x)}<button class="inv-btn" onclick="previewInvoice('${x.key}')">👁 Preview &amp; send</button>
        <button class="inv-btn" onclick="invoicePdf('${x.key}')">📄 Save PDF</button>` : ''}
      ${isAdmin() && (x.payStatus === 'unpaid' || x.payStatus === 'part')
        ? `<button class="inv-btn" onclick="markInvoicePaid('${x.key}')">✓ Mark paid</button>` : ''}
      ${isAdmin() && x.inv && INV.charges !== x.key ? `<button class="inv-btn" onclick="openInvoiceCharges('${x.key}')">🚚 Freight / fuel levy</button>` : ''}
      ${isAdmin() && x.inv ? `<button class="inv-btn" onclick="unlockInvoice('${x.key}')">🔓 Unlock</button>` : ''}
      ${isAdmin() && (x.live != null || x.inv) ? `<button class="inv-btn inv-del" onclick="deleteInvoice('${x.key}')">🗑 Delete</button>` : ''}
    </div>
  </div>`;
}

// 💬 WhatsApp / ✉️ Email buttons (faded when the store has no number / email)
const sendButtons = x => Object.entries(CHANNELS).map(([ch, c]) => {
  const to = sendAddress(x.store, ch);
  return `<button class="inv-btn${to ? '' : ' off'}" onclick="sendInvoice('${x.key}', '${ch}')"
    title="${to ? safeText(ch === 'whatsapp' ? '+' + to : to) : `No ${ch === 'whatsapp' ? 'phone number' : 'email'} for this store`}">${c.icon} ${c.name}</button>`;
}).join('');

function toggleInvoice(key) {
  INV.open = INV.open === key ? null : key;
  INV.charges = null;
  renderInvoiceList();
}

// Admin: switch a saved invoice's freight / fuel levy off, or change the amount
const INV_CHARGES = [['freight', 'Freight', 'icFreight'], ['fuel_levy', 'Fuel levy', 'icFuel']];
function invoiceChargesForm(x) {
  const usual = { freight: storeFreight(x.store) || 0, fuel_levy: storeFuelLevy(x.store) || 0 };
  return `<div class="inv-h">Freight and fuel levy on this invoice</div>
    <div class="store-charges">${INV_CHARGES.map(([k, label, id]) => {
      const amt = Number(x.inv[k]) || 0, on = amt > 0;
      return `<div class="sc-row${on ? '' : ' off'}">
        <label class="sc-toggle"><input type="checkbox" id="${id}On"${on ? ' checked' : ''}
          onchange="invChargeSwitch('${id}', this.checked, ${usual[k]})" aria-label="Charge ${label.toLowerCase()}">${label}</label>
        <span class="sc-amt">$<input type="number" inputmode="decimal" step="0.01" min="0" id="${id}"
          value="${on ? amt.toFixed(2) : ''}" placeholder="${usual[k].toFixed(2)}"${on ? '' : ' disabled'} aria-label="${label} amount"></span>
      </div>`;
    }).join('')}</div>
    <div class="inv-actions">
      <button class="inv-btn btn-dark" onclick="saveInvoiceCharges('${x.key}')">Save charges</button>
      <button class="inv-btn" onclick="INV.charges = null; renderInvoiceList()">Cancel</button>
    </div>`;
}

function openInvoiceCharges(key) {
  INV.charges = key;
  renderInvoiceList();
}

// Switching a charge on fills in the store's usual amount
function invChargeSwitch(id, on, usual) {
  const input = document.getElementById(id);
  input.closest('.sc-row').classList.toggle('off', !on);
  input.disabled = !on;
  if (on && !(Number(input.value) > 0)) input.value = usual > 0 ? usual.toFixed(2) : '';
  if (on) input.focus();
}

async function saveInvoiceCharges(key) {
  const x = invRow(key);
  if (!x?.inv || INV.busy) return;
  const val = {};
  for (const [k, label, id] of INV_CHARGES) {
    if (!document.getElementById(`${id}On`).checked) { val[k] = 0; continue; }
    const n = Number(document.getElementById(id).value);
    if (!(n >= 0 && n < 100000) || document.getElementById(id).value.trim() === '') { showToast(`Enter the ${label.toLowerCase()} amount, or switch it off`); return; }
    val[k] = cents(n);
  }
  INV.busy = true;
  try {
    const res = await dbCall(sb.rpc('set_invoice_charges', { p_id: x.inv.id, p_freight: val.freight, p_fuel_levy: val.fuel_levy }));
    if (!res.ok) return;
    INV.charges = null;
    const total = cents(Number(x.inv.subtotal) + val.freight + val.fuel_levy);
    showToast(`${x.no}: charges saved, total now ${money(total)} ✓`);
    await loadInvoicesPage();
    const biz = await loadBusiness();  // its updated PDF for Google Drive
    if (biz) archiveInvoices(await invoiceRecs([{ storeId: x.storeId, date: x.date }], false), biz);
  } finally { INV.busy = false; }
}

const invRow = key => INV.rows.find(x => x.key === key);

async function addCredit(key) {
  const x = invRow(key);
  if (!x || INV.busy) return;
  const amount = cents(parseFloat(document.getElementById('crAmount').value));
  const reason = document.getElementById('crReason').value.trim();
  if (!(amount > 0)) { showToast('Enter the credit amount'); return; }
  if (amount > x.total + 0.004) { showToast(`A credit can't be more than this invoice (${money(x.total)})`); return; }
  INV.busy = true;
  try {
    // Waiting until the store's next invoice is saved (see issue_invoices)
    const res = await dbCall(sb.from('invoice_credits').insert({ store_id: x.storeId, amount, reason, for_number: x.no }));
    if (!res.ok) return;
    showToast(`Credit of ${money(amount)} saved: it comes off ${x.store.name}'s next invoice ✓`);
    await loadInvoicesPage();
  } finally { INV.busy = false; }
}

// Admin: this invoice's balance paid today, by the store's usual method
async function markInvoicePaid(key) {
  const x = invRow(key);
  if (!x || INV.busy || !(x.balance > 0.004)) return;
  if (!confirm(`Mark ${x.no} (${x.store.name}) paid: ${money(x.balance)} today?`)) return;
  INV.busy = true;
  try {
    const res = await dbCall(sb.from('customer_payments').insert({ store_id: x.storeId, paid_on: isoDate(new Date()), amount: cents(x.balance),
      method: x.store.payment_mode === 'online' ? 'online' : 'cash', reference: '', invoice_date: x.date }));
    if (!res.ok) return;
    showToast(`${x.no} marked paid (${money(x.balance)}) ✓`);
    await loadInvoicesPage();
  } finally { INV.busy = false; }
}

async function deleteCredit(id) {
  if (!confirm('Remove this credit?')) return;
  const res = await dbCall(sb.from('invoice_credits').delete().eq('id', id).select('id'), true);
  if (!res.ok) return;
  showToast('Credit removed');
  await loadInvoicesPage();
}

async function unlockInvoice(key) {
  const x = invRow(key);
  if (!x?.inv) return;
  if (!confirm(`Unlock invoice ${x.no} (${x.store.name})? It will follow the order again`
    + `${x.live != null ? ` (now ${money(x.live)} before charges)` : ''} until it's printed or saved. Credits are kept.`)) return;
  const res = await dbCall(sb.rpc('unlock_invoice', { p_id: x.inv.id }));
  if (!res.ok) return;
  showToast(`Invoice ${x.no} unlocked`);
  await loadInvoicesPage();
}

// Admin: delete an invoice made by mistake, with its order for that day
async function deleteInvoice(key) {
  const x = invRow(key);
  if (!x || INV.busy) return;
  const sent = x.inv?.sent_at ? '\n\n⚠️ It was already sent to the store.' : '';
  const credits = x.credits.some(c => !c.waiting) ? '\nCredits that came off it go back to waiting for the store\'s next invoice.' : '';
  if (!confirm(`Delete invoice ${x.no} for ${x.store.name} (${dayLabel(x.date)})?\n\n`
    + `Its order for that day is removed too (quantities set to 0).${credits}${sent}`)) return;
  INV.busy = true;
  try {
    const res = await dbCall(sb.rpc('delete_invoice', { p_store: x.storeId, p_date: x.date }));
    if (!res.ok) return;
    if (INV.open === key) INV.open = null;
    showToast(`Invoice ${x.no} deleted`);
    if (x.date === currentDate) await reloadDay();
    await loadInvoicesPage();
  } finally { INV.busy = false; }
}

// PDF of some Invoices-tab rows (issued first if tracked); 'save' or 'print'
async function invoiceRowsPdf(rows, mode, filename, title) {
  if (typeof window.jspdf === 'undefined') { showToast('PDF library loading, try again in a moment...'); return; }
  rows = rows.filter(x => x.live != null || x.inv);
  if (!rows.length) { showToast('No invoices to print'); return; }
  if (!unpricedConfirm(rows.reduce((n, x) => n + (x.inv ? 0 : x.unpriced), 0))) return;
  const biz = await loadBusiness();
  if (!biz) return;
  const recs = await invoiceRecs(rows.map(x => ({ storeId: x.storeId, date: x.date })), true);
  await deliverPdf(await invoicesPdf(recs, biz, title), filename, mode);
  archiveInvoices(recs, biz);
}

async function invoicePdf(key) {
  const x = invRow(key);
  if (!x || INV.busy) return;
  INV.busy = true;
  try {
    await invoiceRowsPdf([x], 'save', `invoice-${x.no}.pdf`, `Invoice ${x.no}`);
    await loadInvoicesPage();
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally { INV.busy = false; }
}

// Save / print every invoice in the list (as filtered)
async function invoicesBulk(mode) {
  if (INV.busy) return;
  const rows = filteredInvoiceRows();
  INV.busy = true;
  try {
    // Oldest day first; each day in delivery order (the list shows newest first)
    const days = [...new Set(rows.map(x => x.date))].sort();
    const ordered = days.flatMap(d => rows.filter(x => x.date === d));
    const title = `Invoices ${auDate(INV.from)} – ${auDate(INV.to)}`;
    if (mode === 'preview') {  // nothing is saved until Save or Print
      const withOrders = ordered.filter(x => x.live != null || x.inv);
      if (!withOrders.length) { showToast('No invoices to show'); return; }
      const biz = await loadBusiness();
      if (!biz) return;
      const recs = await invoiceRecs(withOrders.map(x => ({ storeId: x.storeId, date: x.date })), false);
      const unsaved = recs.filter(r => !r.invoiceId && isTracked(r.date)).length;
      showPreview(await invoicesPdf(recs, biz, title), `${recs.length} invoice${recs.length === 1 ? '' : 's'}`,
        unsaved ? `Preview: ${unsaved} not saved yet. Saving or printing saves them.` : '', [
          { label: '🖨 Print', run: () => { closePreview(); invoicesBulk('print'); } },
          { label: '📄 Save', run: () => { closePreview(); invoicesBulk('save'); } },
          { label: 'Close', run: closePreview },
        ]);
      return;
    }
    await invoiceRowsPdf(ordered, mode, `invoices-${INV.from}-to-${INV.to}.pdf`, title);
    await loadInvoicesPage();
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally { INV.busy = false; }
}

function clearInvoiceSearch() {
  const input = document.getElementById('invoices-search');
  input.value = '';
  renderInvoicesView();
  input.focus();
}

// ── NEW INVOICE ON THE GO (admin) ────────────────────────────────────────────
// ＋ on the Invoices tab: choose a store, a date and quantities. Saves that
// store's order for the day (an existing order is shown and changed), then
// saves its invoice, ready to send. A saved (locked) invoice isn't changed.
// charge: freight / fuel levy typed in for this invoice (null = the standard charge)
const NEWINV = { seq: 0, qty: {}, price: {}, existing: new Set(), locked: null, busy: false, charge: { freight: null, fuel: null } };
const NI_CHARGES = [['freight', 'Freight'], ['fuel', 'Fuel levy']];

function openNewInvoice() {
  if (!isAdmin()) return;
  const keep = storeById(document.getElementById('niStore').value);
  const active = keep && sortedStores().some(s => s.id === keep.id);
  document.getElementById('niStore').value = active ? keep.id : '';
  document.getElementById('niSearch').value = active ? niStoreLabel(keep) : '';
  document.getElementById('niResults').hidden = true;
  document.getElementById('niDate').value ||= isoDate(new Date());
  document.getElementById('newInvSheet').hidden = false;
  loadNewInvoice();
  if (!active) setTimeout(() => document.getElementById('niSearch').focus(), 50);
}

function closeNewInvoice() {
  NEWINV.seq++;
  document.getElementById('newInvSheet').hidden = true;
}

// Store search: every word typed must appear in the name, area or address
const niStoreLabel = s => `${s.name}${s.area ? ` · ${s.area}` : ''}`;
function niMatches() {
  const terms = normalizeSearch(document.getElementById('niSearch').value).split(' ').filter(Boolean);
  return [...sortedStores()].sort((a, b) => routeOf(a) - routeOf(b) || bySeq(a, b))
    .filter(s => terms.every(t => storeSearchText(s).includes(t)));
}

function niSearchStores(focusing) {
  const input = document.getElementById('niSearch'), box = document.getElementById('niResults');
  const chosen = storeById(document.getElementById('niStore').value);
  if (chosen && input.value === niStoreLabel(chosen)) {
    if (!focusing) return;
    input.select();  // tap on the chosen store: ready to search again
  } else if (chosen) {
    document.getElementById('niStore').value = '';  // typing again: choose again
    loadNewInvoice();
  }
  const list = chosen && input.value === niStoreLabel(chosen) ? [...sortedStores()] : niMatches();
  box.innerHTML = list.length ? list.slice(0, 30).map(s => `<button type="button" onclick="niPickStore(${s.id})">${safeText(s.name)}
      <small>${safeText([s.area, s.address].filter(Boolean).join(' · ') || ROUTES[routeOf(s)].label)}</small></button>`).join('')
    : '<div class="ni-none">No store matches</div>';
  box.hidden = false;
}

function niPickStore(id) {
  const s = storeById(id);
  if (!s) return;
  document.getElementById('niStore').value = s.id;
  document.getElementById('niSearch').value = niStoreLabel(s);
  document.getElementById('niResults').hidden = true;
  document.getElementById('niSearch').blur();
  loadNewInvoice();
}

function niPickFirst() {
  const first = niMatches()[0];
  if (first) niPickStore(first.id);
}

// The chosen store's order, prices and invoice on the chosen date
async function loadNewInvoice() {
  const storeId = Number(document.getElementById('niStore').value), date = document.getElementById('niDate').value;
  const seq = ++NEWINV.seq;
  Object.assign(NEWINV, { qty: {}, price: {}, existing: new Set(), locked: null, charge: { freight: null, fuel: null } });
  if (storeId && date) {
    const [oi, lp, inv] = await Promise.all([
      sb.from('order_items').select('product_id,qty').eq('delivery_date', date).eq('store_id', storeId),
      sb.from('order_item_prices').select('product_id,unit_price').eq('delivery_date', date).eq('store_id', storeId),
      sb.from('invoices').select('id,number').eq('delivery_date', date).eq('store_id', storeId),
      loadAccountsStart(),
    ]);
    if (seq !== NEWINV.seq) return;
    (oi.data || []).forEach(r => { NEWINV.existing.add(Number(r.product_id)); NEWINV.qty[r.product_id] = sanitizeQty(r.qty); });
    (lp.data || []).forEach(r => { NEWINV.price[r.product_id] = r.unit_price == null ? null : Number(r.unit_price); });
    NEWINV.locked = inv.error ? null : inv.data?.[0] || null;
  }
  renderNewInvoice();
}

// Price per unit: the one saved with the order line, else the store's price now
const niPrice = (storeId, pid) => (pid in NEWINV.price ? NEWINV.price[pid] : effectivePrice(storeId, pid));

function renderNewInvoice() {
  const storeId = Number(document.getElementById('niStore').value);
  const note = document.getElementById('niNote');
  const notes = [];
  if (NEWINV.locked) notes.push(`Invoice ${NEWINV.locked.number} for this store and day is already saved, so it can't change here. `
    + 'Give a credit on it, or unlock it in the list first.');
  else if (NEWINV.existing.size) notes.push('This store already has an order on this day: its quantities are shown, and saving changes that order.');
  note.textContent = notes.join(' ');
  note.hidden = !notes.length;
  const off = !storeId || !!NEWINV.locked;
  document.getElementById('niProducts').innerHTML = !storeId ? '' : PRODUCTS.map(p => {
    const price = niPrice(storeId, p.id), q = NEWINV.qty[p.id] || 0;
    return `<div class="ni-row"><span class="ni-name">${safeText(p.icon)} ${safeText(p.name)}<small>${price == null ? '⚠️ no price' : money(price) + ' each'}</small></span>
      <div class="qty-control">
        <button class="qty-btn" onclick="niChange('${safeText(p.id)}', -1)"${off ? ' disabled' : ''} aria-label="Less ${safeText(p.name)}">−</button>
        <input class="qty-input" type="number" inputmode="numeric" min="0" id="ni-${safeText(p.id)}" value="${q || ''}" placeholder="0"
          oninput="niSet('${safeText(p.id)}', this.value)"${off ? ' disabled' : ''} aria-label="${safeText(p.name)} quantity">
        <button class="qty-btn" onclick="niChange('${safeText(p.id)}', 1)"${off ? ' disabled' : ''} aria-label="More ${safeText(p.name)}">+</button>
      </div></div>`;
  }).join('');
  // Freight and fuel levy: the standard charge to start with; change it, or ✕ removes it
  document.getElementById('niCharges').innerHTML = !storeId ? '' : NI_CHARGES.map(([k, label]) => `<div class="ni-row ni-charge">
      <span class="ni-name">${label}<small id="niStd-${k}"></small></span>
      <div class="ni-charge-ctl"><span>$</span>
        <input type="number" inputmode="decimal" step="0.01" min="0" id="niCh-${k}" oninput="niCharge('${k}', this.value)"
          onblur="renderNewInvoiceSums()"${off ? ' disabled' : ''} aria-label="${label} ($)">
        <button class="qty-btn" onclick="niCharge('${k}', '0', true)"${off ? ' disabled' : ''} aria-label="Remove ${label.toLowerCase()}" title="Remove">✕</button>
      </div></div>`).join('');
  renderNewInvoiceSums();
}

// Typed charge: empty = back to the standard charge
function niCharge(k, v, fill) {
  const n = String(v).trim() === '' ? null : cents(parseFloat(v));
  NEWINV.charge[k] = n == null || !(n >= 0) ? null : Math.min(n, 99999.99);
  if (fill) document.getElementById(`niCh-${k}`).value = NEWINV.charge[k].toFixed(2);
  renderNewInvoiceSums();
}

// The store's usual charges for a sub-total (as on its invoices; see chargesFor)
function standardCharges(subtotal, store) {
  const freight = storeFreight(store), fuel = storeFuelLevy(store);
  return { freight: freight > 0 && subtotal < CHARGES.freight_under ? freight : 0, fuel: fuel > 0 ? fuel : 0 };
}

function niChange(pid, delta) {
  niSet(pid, (NEWINV.qty[pid] || 0) + delta);
  const input = document.getElementById(`ni-${pid}`);
  if (input) input.value = NEWINV.qty[pid] || '';
}

function niSet(pid, v) {
  NEWINV.qty[pid] = Math.min(sanitizeQty(v), 100000);
  renderNewInvoiceSums();
}

// Sub-total, charges and total as the invoice will have them
function newInvoiceTotals() {
  const storeId = Number(document.getElementById('niStore').value);
  const lines = PRODUCTS.filter(p => NEWINV.qty[p.id] > 0)
    .map(p => ({ p, qty: NEWINV.qty[p.id], price: niPrice(storeId, p.id) }));
  const subtotal = cents(lines.reduce((t, l) => t + l.qty * (l.price || 0), 0));
  const std = standardCharges(subtotal, storeById(storeId));
  const ch = { freight: NEWINV.charge.freight ?? std.freight, fuel: NEWINV.charge.fuel ?? std.fuel };
  const custom = NEWINV.charge.freight != null || NEWINV.charge.fuel != null;
  const charges = !lines.length ? [] : NI_CHARGES.filter(([k]) => ch[k] > 0).map(([k, label]) => ({ label, amount: ch[k] }));
  return { lines, subtotal, std, ch, custom, charges, total: cents(charges.reduce((t, c) => t + c.amount, subtotal)) };
}

function renderNewInvoiceSums() {
  const { lines, subtotal, charges, total, std } = newInvoiceTotals();
  const unpriced = lines.filter(l => l.price == null).length;
  NI_CHARGES.forEach(([k]) => {
    const input = document.getElementById(`niCh-${k}`), hint = document.getElementById(`niStd-${k}`);
    if (!input) return;
    const own = NEWINV.charge[k] != null;
    if (!own && document.activeElement !== input) input.value = std[k].toFixed(2);
    hint.textContent = own ? `changed · standard ${money(std[k])}` : 'standard';
    input.classList.toggle('changed', own);
  });
  document.getElementById('niSums').innerHTML = lines.length ? `<div><span>Sub-total</span><span>${money(subtotal)}</span></div>
    ${charges.map(c => `<div><span>${safeText(c.label)}</span><span>${money(c.amount)}</span></div>`).join('')}
    <div class="ni-total"><span>Total</span><span>${money(total)}</span></div>
    ${unpriced ? `<div><span>⚠️ ${unpriced} product${unpriced > 1 ? 's have' : ' has'} no price (counted as $0)</span></div>` : ''}` : '';
  document.getElementById('niCreate').disabled = !lines.length || !!NEWINV.locked || NEWINV.busy;
}

async function createInvoice() {
  const storeId = Number(document.getElementById('niStore').value), date = document.getElementById('niDate').value;
  const store = storeById(storeId);
  if (!storeId) { showToast('Choose a store'); return; }
  if (!date) { showToast('Choose the delivery date'); return; }
  if (NEWINV.locked || NEWINV.busy) return;
  const { lines, ch, custom } = newInvoiceTotals();
  if (!lines.length) { showToast('Add at least one product'); return; }
  if (!unpricedConfirm(lines.filter(l => l.price == null).length)) return;
  NEWINV.busy = true;
  renderNewInvoiceSums();
  try {
    // The order: every product with a quantity, and 0 for lines taken off
    const rows = PRODUCTS.filter(p => NEWINV.qty[p.id] > 0 || NEWINV.existing.has(Number(p.id)))
      .map(p => ({ delivery_date: date, store_id: storeId, product_id: Number(p.id), qty: NEWINV.qty[p.id] || 0 }));
    const saved = await dbCall(sb.from('order_items').upsert(rows));
    if (!saved.ok) return;
    if (date === currentDate) await reloadDay();
    // The invoice: saved now if tracking has started on that date
    await loadAccountsStart();
    let recs = await invoiceRecs([{ storeId, date }], true);
    const rec = recs[0];
    // Freight / fuel levy changed in the form: set on the saved invoice
    let chargesFailed = false;
    if (rec?.invoiceId && custom) {
      const { error } = await sb.rpc('set_invoice_charges', { p_id: rec.invoiceId, p_freight: ch.freight, p_fuel_levy: ch.fuel });
      if (error) { chargesFailed = true; console.warn('Charges not changed:', error.message); }
      else recs = await invoiceRecs([{ storeId, date }], false);
    }
    closeNewInvoice();
    if (rec?.invoiceId) {
      const biz = await loadBusiness();
      if (biz) archiveInvoices(recs, biz);  // its PDF for Google Drive
    }
    showToast(!rec?.invoiceId
      ? `Order saved for ${store.name} ✓ (invoices before ${ACCOUNTS_START ? auDate(ACCOUNTS_START) : 'the tracking start'} aren't saved${
        custom ? ', so the charges typed in weren\'t kept' : ''})`
      : chargesFailed ? `⚠️ Invoice ${rec.no} created, but its freight / fuel levy couldn't be changed (re-run supabase/schema.sql?)`
      : `Invoice ${rec.no} created for ${store.name} ✓ Send it with 💬 or ✉️`);
    // Show it in the list, opened
    if (!(INV.from <= date && date <= INV.to)) {
      document.getElementById('invFrom').value = date;
      document.getElementById('invTo').value = date;
    }
    document.getElementById('invoices-search').value = '';
    document.getElementById('invStatus').value = 'all';
    INV.open = invKey(storeId, date);
    await loadInvoicesPage();
    document.querySelector(`#invList [data-key="${INV.open}"]`)?.scrollIntoView({ block: 'center' });
    NEWINV.qty = {};
  } catch (error) {
    showToast('⚠️ ' + friendlyError(error));
  } finally {
    NEWINV.busy = false;
    renderNewInvoiceSums();
  }
}

// ── CUSTOMERS (admin): balances, payments, opening balances ─────────────────
const CUST = { rows: [], open: null, detail: null, seq: 0 };

async function loadCustomers() {
  const seq = ++CUST.seq;
  const list = document.getElementById('custList');
  if (!CUST.rows.length) list.innerHTML = '<div class="inv-empty">Loading…</div>';
  const { data, error } = await sb.rpc('store_accounts');
  if (seq !== CUST.seq) return;
  if (error) {
    console.warn('Customer balances unavailable:', error.message);
    list.innerHTML = '<div class="inv-empty">⚠️ Balances need the latest database update: re-run supabase/schema.sql.</div>';
    return;
  }
  const acct = new Map((data || []).map(a => [Number(a.store_id), a]));
  const n = v => Number(v) || 0;
  const order = new Map([...STORES].sort((a, b) => routeOf(a) - routeOf(b) || bySeq(a, b)).map((s, i) => [s.id, i]));
  // Every active store (to record a payment or opening balance), plus archived ones with a balance
  CUST.rows = STORES.filter(s => !s.archived || acct.has(s.id)).map(s => {
    const a = acct.get(s.id) || {};
    return { store: s, storeId: s.id, opening: n(a.opening), invoiced: n(a.invoiced), credits: n(a.credits), paid: n(a.paid),
      owing: cents(n(a.owing)), oldestUnpaid: a.oldest_unpaid || null, lastPayment: a.last_payment || null, waitingCredits: n(a.waiting_credits) };
  }).sort((a, b) => b.owing - a.owing || (order.get(a.storeId) ?? 1e9) - (order.get(b.storeId) ?? 1e9));
  if (CUST.open) await loadCustomerDetail(CUST.open);
  renderCustomers();
}

function renderCustomers() {
  const terms = normalizeSearch(document.getElementById('invoices-search').value).split(' ').filter(Boolean);
  const search = document.getElementById('invoices-search');
  search.nextElementSibling.hidden = !search.value;
  const rows = CUST.rows.filter(x => terms.every(t => storeSearchText(x.store).includes(t)));
  const owing = CUST.rows.filter(x => x.owing > 0.004);
  document.getElementById('custSummary').textContent = CUST.rows.length
    ? `Owed to you: ${money(owing.reduce((t, x) => t + x.owing, 0))} · ${owing.length} store${owing.length === 1 ? '' : 's'} owe` : '';
  const list = document.getElementById('custList');
  if (!rows.length) { list.innerHTML = `<div class="inv-empty">${CUST.rows.length ? 'No stores match' : 'No stores'}</div>`; return; }
  list.innerHTML = rows.map(x => {
    const sub = x.owing > 0.004 ? `Owes${x.oldestUnpaid ? ` since ${dayLabel(x.oldestUnpaid)}` : ' (opening balance)'}`
      : x.owing < -0.004 ? `In credit ${money(-x.owing)}` : x.invoiced || x.opening ? 'Paid up' : 'No invoices yet';
    return `<div class="inv-item${CUST.open === x.storeId ? ' open' : ''}" data-store="${x.storeId}">
      <div class="inv-row" onclick="toggleCustomer(${x.storeId})">
        <div class="inv-main">
          <div class="inv-store">${safeText(x.store.name)}</div>
          <div class="inv-sub">${sub}${x.lastPayment ? ` · last paid ${dayLabel(x.lastPayment)}` : ''}</div>
        </div>
        <div class="inv-amt${x.owing > 0.004 ? ' inv-owes' : ''}">${money(Math.max(x.owing, 0))}</div>
      </div>
      ${CUST.open === x.storeId ? customerDetail(x) : ''}
    </div>`;
  }).join('');
}

async function loadCustomerDetail(storeId) {
  const [b, p, inv] = await Promise.all([
    sb.rpc('invoice_balances', { p_from: null, p_to: null, p_store: storeId }),
    sb.from('customer_payments').select('*').eq('store_id', storeId),
    sb.from('invoices').select('delivery_date,number,sent_at').eq('store_id', storeId),
  ]);
  const invs = new Map((inv.data || []).map(i => [i.delivery_date, i]));
  const unpaid = (b.data || []).filter(r => Number(r.balance) > 0.004);
  const keep = CUST.detail?.storeId === storeId ? CUST.detail.ticked : new Set();  // ticks survive a refresh
  CUST.detail = {
    storeId, invs, unpaid, ticked: new Set(unpaid.map(r => r.number).filter(n => keep.has(n))),
    payments: (p.data || []).sort((x, y) => (x.paid_on < y.paid_on ? 1 : x.paid_on > y.paid_on ? -1 : y.id - x.id)),
  };
}

function customerDetail(x) {
  const d = CUST.detail?.storeId === x.storeId ? CUST.detail : { unpaid: [], payments: [], invs: new Map(), ticked: new Set() };
  const mode = x.store.payment_mode === 'online' ? 'online' : 'cash';
  const sentMark = r => !r.delivery_date ? '' : d.invs.get(r.delivery_date)?.sent_at
    ? ' <span class="m sent">✓ sent</span>' : ' <span class="m">· not sent</span>';
  return `<div class="inv-detail">
    <div class="inv-lines">
      ${x.opening ? `<div><span>Opening balance</span><span>${money(x.opening)}</span></div>` : ''}
      <div><span>Invoiced</span><span>${money(x.invoiced)}</span></div>
      ${x.credits ? `<div class="inv-credit"><span>Credits</span><span>−${money(x.credits)}</span></div>` : ''}
      ${x.waitingCredits ? `<div class="inv-credit"><span>Credit waiting for the next invoice</span><span>${money(x.waitingCredits)}</span></div>` : ''}
      <div><span>Paid</span><span>−${money(x.paid)}</span></div>
      <div class="inv-net"><span>${x.owing < -0.004 ? 'In credit' : 'Owing'}</span><span>${money(Math.abs(x.owing))}</span></div>
    </div>
    ${d.unpaid.length ? `<div class="inv-h">Unpaid: tick the ones paid</div><div class="inv-small" id="custUnpaid">${d.unpaid.map((r, i) => `<div${d.ticked.has(r.number) ? ' class="ticked"' : ''}>
      <label class="pay-tick"><input type="checkbox" data-i="${i}"${d.ticked.has(r.number) ? ' checked' : ''} onchange="tickUnpaid(${i}, this.checked)">
      <span>${safeText(r.number)}${r.delivery_date ? ` <span class="m">· ${dayLabel(r.delivery_date)}</span>` : ''}${sentMark(r)}</span></label>
      <span>${money(r.balance)}${Number(r.paid) > 0 ? ` <span class="m">of ${money(Number(r.total) - Number(r.credits))}</span>` : ''}</span></div>`).join('')}</div>
      <button class="inv-btn tick-pay" id="tickPayBtn" onclick="markTickedPaid(${x.storeId})"${d.ticked.size ? '' : ' disabled'}>${tickPayLabel(d)}</button>
      <div class="inv-hint">Paid on the date, by the method and with the reference set below.</div>` : ''}
    <div class="inv-h">Record a payment</div>
    <div class="inv-pay-form">
      <input type="number" inputmode="decimal" step="0.01" min="0" id="payAmount" placeholder="Amount $"
        value="${x.owing > 0.004 ? x.owing.toFixed(2) : ''}">
      <input type="date" id="payDate" value="${isoDate(new Date())}">
      <select id="payMethod">${Object.entries(PAY_MODE_NAMES).map(([v, l]) => `<option value="${v}"${v === mode ? ' selected' : ''}>${l}</option>`).join('')}</select>
      <input type="text" id="payRef" maxlength="120" placeholder="Reference (optional)">
      <button class="inv-btn" onclick="recordPayment(${x.storeId})">Record payment</button>
    </div>
    ${d.payments.length ? `<div class="inv-h">Payments</div><div class="inv-small">${d.payments.slice(0, 30).map(p => `<div>
      <span>${dayLabel(p.paid_on)} <span class="m">· ${PAY_MODE_NAMES[p.method] || p.method}${p.reference ? ' · ' + safeText(p.reference) : ''}${p.invoice_date
        ? ` · for ${safeText(d.invs.get(p.invoice_date)?.number || invoiceNumber(p.invoice_date, x.storeId))}` : ''}</span></span>
      <span>${money(p.amount)} <button class="inv-x" onclick="deletePayment(${Number(p.id)})" aria-label="Delete payment">✕</button></span></div>`).join('')}</div>` : ''}
    <div class="inv-opening">Opening balance (owed on ${ACCOUNTS_START ? auDate(ACCOUNTS_START) : 'the start date'})
      <input type="number" inputmode="decimal" step="0.01" min="0" id="openingAmount" value="${x.opening ? x.opening.toFixed(2) : ''}" placeholder="$0.00">
      <button class="inv-btn" onclick="saveOpening(${x.storeId})">Save</button></div>
    <div class="inv-h">Statement for the dates above</div>
    <div class="inv-actions">${Object.entries(CHANNELS).map(([ch, c]) => {
      const to = sendAddress(x.store, ch);
      return `<button class="inv-btn${to ? '' : ' off'}" onclick="sendStatement(${x.storeId}, '${ch}')"
        title="${to ? safeText(ch === 'whatsapp' ? '+' + to : to) : `No ${ch === 'whatsapp' ? 'phone number' : 'email'} for this store`}">${c.icon} ${c.name}</button>`;
    }).join('')}<button class="inv-btn" onclick="sendStatements(${x.storeId})">📄 Preview / save</button></div>
  </div>`;
}

// Ticking unpaid invoices off as paid (one payment each, for that invoice)
const tickedRows = d => d.unpaid.filter(r => d.ticked.has(r.number));
function tickPayLabel(d) {
  const rows = tickedRows(d);
  return rows.length ? `✓ Mark ${rows.length} paid · ${money(rows.reduce((t, r) => t + Number(r.balance), 0))}` : '✓ Mark ticked invoices paid';
}

function tickUnpaid(i, on) {
  const d = CUST.detail, r = d?.unpaid[i];
  if (!r) return;
  if (on) d.ticked.add(r.number); else d.ticked.delete(r.number);
  document.querySelector(`#custUnpaid input[data-i="${i}"]`)?.closest('#custUnpaid > div')?.classList.toggle('ticked', on);
  const btn = document.getElementById('tickPayBtn');
  btn.textContent = tickPayLabel(d);
  btn.disabled = !d.ticked.size;
}

async function markTickedPaid(storeId) {
  const d = CUST.detail;
  if (!d || d.storeId !== storeId || INV.busy) return;
  const rows = tickedRows(d);
  const paid_on = document.getElementById('payDate').value;
  const method = document.getElementById('payMethod').value === 'online' ? 'online' : 'cash';
  const reference = document.getElementById('payRef').value.trim();
  if (!rows.length) { showToast('Tick the invoices that were paid'); return; }
  if (!paid_on) { showToast('Enter the payment date'); return; }
  INV.busy = true;
  try {
    const total = cents(rows.reduce((t, r) => t + Number(r.balance), 0));
    const res = await dbCall(sb.from('customer_payments').insert(rows.map(r => ({
      store_id: storeId, paid_on, method, reference, amount: cents(Number(r.balance)), invoice_date: r.delivery_date || null }))));
    if (!res.ok) return;
    d.ticked.clear();
    showToast(`${rows.length === 1 ? rows[0].number : rows.length + ' invoices'} marked paid (${money(total)}) ✓`);
    await loadCustomers();
  } finally { INV.busy = false; }
}

async function toggleCustomer(storeId) {
  CUST.open = CUST.open === storeId ? null : storeId;
  if (CUST.open) await loadCustomerDetail(storeId);
  renderCustomers();
}

async function recordPayment(storeId) {
  if (INV.busy) return;
  const amount = cents(parseFloat(document.getElementById('payAmount').value));
  const paid_on = document.getElementById('payDate').value;
  const method = document.getElementById('payMethod').value === 'online' ? 'online' : 'cash';
  const reference = document.getElementById('payRef').value.trim();
  if (!(amount > 0)) { showToast('Enter the amount paid'); return; }
  if (!paid_on) { showToast('Enter the payment date'); return; }
  INV.busy = true;
  try {
    const res = await dbCall(sb.from('customer_payments').insert({ store_id: storeId, paid_on, amount, method, reference }));
    if (!res.ok) return;
    showToast(`Payment of ${money(amount)} recorded ✓`);
    await loadCustomers();
  } finally { INV.busy = false; }
}

async function deletePayment(id) {
  if (!confirm('Delete this payment?')) return;
  const res = await dbCall(sb.from('customer_payments').delete().eq('id', id).select('id'), true);
  if (!res.ok) return;
  showToast('Payment deleted');
  await loadCustomers();
}

async function saveOpening(storeId) {
  const raw = document.getElementById('openingAmount').value.trim();
  const amount = raw === '' ? 0 : cents(parseFloat(raw));
  if (!(amount >= 0)) { showToast('Enter the opening balance (0 or more)'); return; }
  const res = await dbCall(sb.from('opening_balances').upsert({ store_id: storeId, amount }));
  if (!res.ok) return;
  showToast('Opening balance saved ✓');
  await loadCustomers();
}
