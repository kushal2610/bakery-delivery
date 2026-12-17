# bakery-delivery

Order entry, delivery route and production totals for GJ 06, as a single
page (`index.html`). Data is shared between devices through Supabase.

## Supabase setup (once)

1. **Create a project** at [supabase.com](https://supabase.com). Choose the
   **Sydney (ap-southeast-2)** region. It can't be changed later, and a
   distant region makes every request slower.
2. **Create the tables:** Dashboard → **SQL Editor** → New query → paste all
   of [`supabase/schema.sql`](supabase/schema.sql) → **Run**. It's safe to run
   again later; it never deletes data.
3. **Turn off public sign-ups:** Authentication → Sign In / Providers →
   switch off **Allow new users to sign up**. Leave the **Email** provider on.
4. **Create a login per person:** Authentication → Users → **Add user** →
   Create new user (email + password, tick **Auto Confirm User**).
5. **Give each person a role** (`admin`, `baker` or `driver`). New accounts
   have no role and see nothing until you set one. Run in the SQL Editor:
   ```sql
   update public.profiles set role = 'admin'
   where id = (select id from auth.users where email = 'you@example.com');

   update public.profiles set role = 'driver'   -- or 'baker'
   where id = (select id from auth.users where email = 'dan@example.com');
   ```
   Optional display name (shown as the initial in the top bar):
   ```sql
   update public.profiles set full_name = 'Dan'
   where id = (select id from auth.users where email = 'dan@example.com');
   ```
6. **Connect the app:** Project Settings → API Keys, then copy the
   **Project URL** and the **anon** (or **publishable**) key into the two
   constants at the top of the script in `index.html`:
   ```js
   const SUPABASE_URL      = 'https://xxxx.supabase.co';
   const SUPABASE_ANON_KEY = '...';
   ```
   These two values are meant to be public. Access is protected by the
   database rules in `schema.sql` plus each person's login. **Never** put the
   `service_role` / secret key in this file.
7. **Business details for invoices:** run `business_details.sql` (kept next
   to this folder, **not** in this public repository, because it holds your
   bank details) in the SQL Editor. Re-run it after changing any detail.
8. **Moving from the old version:** sign in as an admin on the device that
   has the correct stores/products. The Orders page offers a one-time
   **Upload to shared data**.

**Updating:** when `supabase/schema.sql` changes, paste and run it again.
It upgrades the existing database in place (for example, accounts with the
old `staff` role become `driver`) and keeps all data.

## Roles

| | admin | baker | driver |
|---|:---:|:---:|:---:|
| See order quantities, route, Save PDF | ✓ | ✓ | ✓ |
| Print invoices (Route tab) | ✓ | ✓ | ✓ |
| **Invoices** tab: find, save and print invoices, give credits | ✓ | ✓ | |
| Set when invoice tracking starts, unlock an invoice, remove a credit | ✓ | | |
| **Customers**: balances owing, record payments, opening balances, statements, CSV export | ✓ | | |
| Share an invoice (WhatsApp, email, …) | ✓ | ✓ | |
| Enter / change order quantities | ✓ | | |
| Record what was baked (**Bake** tab) | ✓ | ✓ | |
| Store invoices: each store's products, prices and total, plus the day total (**Bake** tab) | ✓ | ✓ | |
| Amount per stop and total for the day | ✓ | | ✓ |
| Prices, each store's payment mode (Cash / Online), sales totals | ✓ | | |
| Add / edit / remove stores and products, reorder stores | ✓ | | |
| Clear all quantities for a date | ✓ | | |

Tabs: the admin sees all seven (on a phone the tab bar scrolls sideways).
The baker starts on **Bake** and also gets Orders, Route (read-only), Totals
and Invoices. The driver gets Route and Totals.

If someone sees the wrong tabs, check their role: tap the initial in the top
bar, or run `select u.email, p.role from auth.users u join public.profiles p
on p.id = u.id;`. Accounts with the first version's `staff` role became
`driver`.

The database enforces these rules, so hiding a button is not the only
protection. Money is kept in admin-only tables, and drivers only get a total
per stop. Removing a store or product archives it, so past orders keep their
names. Every change records who made it (`updated_by`).

## Prices

- All products are **GST-free**. Set a product's **normal price** in Products. Give a store a
  **special price** in Stores → edit store; leave it blank to use the normal
  price.
- Each order line keeps the price it was entered at. When you change a price,
  orders for **today and later** follow it, while **past days keep their
  price**. "Today" uses Sydney time (in `reprice_open_orders()` in
  `schema.sql`).
- Totals warns if any order line has no price (counted as $0).
- The delivery PDF (Save PDF) never shows prices.
- **Bake → Store Invoices** lists every store that ordered, in delivery
  order, with one line per product: `qty × product @ price = amount`
  (using that store's special price if it has one). Each store shows its
  total, and the list ends with the overall total. An item without a price is
  flagged and counted as $0. The baker sees this for invoicing; the price
  lists stay admin-only. Totals still shows the value per
  product on the product cards.

## Invoices

**Route → 🖨 Print invoices** makes one PDF with an **A4 invoice per store**
with orders on the selected date, in delivery order.

- **Computer:** the print dialog opens with the PDF (if the browser can't, the
  PDF is downloaded instead).
- **iPhone / iPad / Android:** the PDF is saved. Open it, then **Share →
  Print**.

Printing a PDF (not the web page) means Safari doesn't add the web address,
date and page numbers.

- **Invoice number** = delivery date + store number: 25 Nov 2026 for store #3
  is `261125-003`. It's unique per store and day, and a reprint gets the same
  number.
- **Your details** (name, address, phone, ABN, bank) come from the database
  (see setup step 7). The logo is `gj06-logo.png`; replace that file to change
  it.
- **Billed To** uses the store's contact name, name, address, phone and ABN.
  Fill these in at Stores → edit store. An ABN must be 11 digits.
- **Delivery charges** (GST-free) are added after the sub-total, and are part
  of each stop's amount on the Route, Totals and Bake tabs:
  - **Freight** (`freight_fee`, default $5) when a store's products come to
    less than `freight_under` (default $50)
  - **Fuel levy** (`fuel_levy`, default off) on every delivery

  Change them in Supabase → SQL Editor, for example to stop the fuel levy:
  `update public.business_settings set fuel_levy = 0 where id = 1;`
  (0 turns a charge off). The app picks up the change when it's next opened.
  An invoice not yet saved uses the current setting; a saved invoice keeps
  the charges it was saved with (see Saved invoices below).
- **A store's own charges:** Stores → edit store → **Delivery charges on
  invoices**. Switch Freight or Fuel levy off to never charge that store, or
  type the store's own amount (empty = the standard charge). Its invoices,
  stop amounts and totals use them from then on. Freight still only applies
  under the freight threshold. Saved invoices keep what they were saved with.
- **Change charges on one saved invoice** (admin): open it in the Invoices
  list → **🚚 Freight / fuel levy**, switch either off or change the amount,
  then **Save charges**. The total, balance and PDF follow.
- **Tax** prints as "Tax (GST-free) $0.00", and the due date is **C.O.D.**
- **Payment mode:** each store is Cash or Online (Stores → edit store; new
  and existing stores start on Cash). It prints in a dark bar under Balance
  due. The balance due is always the full amount; Totals splits the day's
  sales into Cash and Online by each store's payment mode.
- If any line has no price, the app asks before printing (it prints as $0.00).

### Saved invoices and the Invoices tab

- **Start date.** In **Invoices**, the admin sets the date invoice tracking
  starts (the cut-over from MYOB). Days before it are never saved and count as
  settled.
- **Saving ("issued").** From the start date, an invoice is saved the first
  time it's printed or saved as a PDF (from Route or Invoices). Until then it
  follows the order (**Not issued**). Once saved (**Issued**) it keeps its
  lines, prices and charges, even if the order, a price or a product name
  changes later.
- **Order changed.** If an order changes after its invoice was saved, the
  invoice is flagged **Order changed** and still prints as saved. Fix it with
  a credit, or (admin) **Unlock** it so it follows the order again until it's
  next printed. Route → Print invoices also warns before printing these.
- **Delete** (admin): open an invoice made by mistake and tap **🗑 Delete**.
  It removes the invoice and that store's order for the day (quantities back
  to 0), so it doesn't come back as Not issued. Credits that came off it go
  back to waiting for the store's next invoice. If a payment is ticked off
  against it, delete that payment in Customers first. A PDF already sent or
  copied to Google Drive isn't removed.
- **Credits** (admin and baker): open the invoice the credit is for, type the
  amount and a reason (e.g. "2 packs returned") and tap **Give credit**. The
  credit comes off the store's **next invoice that isn't printed or sent
  yet**: if that day's invoice is already printed, it waits for the next
  delivery. It prints there as "Credit: 2 packs returned (inv 261125-003)" and
  reduces that invoice's balance. Until then it shows as **waiting** (on the
  store's next unprinted invoice in the list, and in Customers). A credit
  can't be more than the invoice it's for. Only the admin can remove one.
  Unlocking an invoice keeps the credits that came off it.
- **Sent to the store?** Each invoice shows **✓ Sent** once it has gone to the
  store (💬 WhatsApp, ✉️ Email or Send from the preview), or **Not sent**.
  The top line counts them (e.g. "3 sent · 1 not sent"), the status filter
  has **Sent to the store** / **Not sent yet**, and an opened invoice says
  when it was sent. Customers → Unpaid shows ✓ sent / not sent too.
- **Find invoices** by date range (**Last week**, **Last month**, **Till
  date** = from the tracking start to today, or any dates; it opens on Till
  date), store name and status. **Preview** / **Save PDF** / **Print** make
  one PDF of the whole list as shown (oldest day first, each day in delivery
  order); the buttons on one invoice do just that invoice.
- **＋ New invoice on the go** (admin): the round **＋** button at the bottom
  right of the Invoices tab. Search for the store (name, area or address; tap
  it, or Enter picks the first match), choose the delivery date (today to
  start with) and the quantities, then **Create invoice**. It saves that
  store's order for the day (an order that's already there is shown and
  changed; a product set to 0 comes off it) and then saves the invoice, which
  opens in the list ready for 💬 / ✉️. Prices are the store's own prices, or
  the ones already saved with the order. If the invoice for that store and day
  is already saved, the form says so: give a credit, or unlock it first.
  **Freight** and **Fuel levy** start at the store's usual charges. Type a
  different amount, or tap ✕ to remove one (empty puts the standard charge
  back). The total updates as you go, and the saved invoice keeps those
  charges. Unlocking it later puts the standard charges back when it's next
  saved.
  Before the tracking start date only the order is saved.

### Payments and balances (admin)

- **Invoices → 👥 Customers** lists every store with what it owes (most
  first), since when, and its last payment. The top line shows the total owed
  to you.
- Open a store to **record a payment** (amount, date, cash/online,
  reference). The amount starts filled in with what's owing. Delete a payment
  with ✕ if it was entered by mistake.
- **Tick off paid invoices.** In a store's **Unpaid** list, tick the
  invoices it paid (e.g. 16 and 18 November) and tap **✓ Mark 2 paid**. Each
  gets its own payment for its balance, using the date, cash/online and
  reference in the **Record a payment** form below the list. The payments
  list shows which invoice each one was for. In the Invoices list, an unpaid
  invoice also has **✓ Mark paid** (its balance, today, the store's usual
  method).
- **Payments without a tick** (typed in **Record a payment**) pay off the
  opening balance first, then the oldest invoices. So does anything paid over
  a ticked invoice's balance. Editing or deleting a payment just
  recalculates. An invoice shows **Paid**, **Part paid** or **Unpaid** in the
  Invoices list (filter by Unpaid / Paid). A store that paid more than it owes
  shows **In credit**.
- **Opening balance:** what a store still owed you in MYOB on the start date.
  Type it once per store; 0 removes it.
- Only saved (issued) invoices count towards balances, so print or save each
  day's invoices. Credits on an invoice reduce what's owed.

### Sending invoices and statements

- **👁 Preview & send** on an invoice (Invoices tab) shows the invoice on
  screen, every page, **without saving it**. From the preview: **📤 Share**
  (phone: the Share sheet for WhatsApp, email, Messages, …; computer: the PDF
  is saved for you to attach), **📄 Save** or **🖨 Print**. Sending saves the
  invoice and marks it **Sent**. The file sent is exactly the one previewed;
  if the order changed in the meantime, the app warns you to send it again.
- **💬 WhatsApp / ✉️ Email** on an invoice sends it straight to that store:
  WhatsApp to the store's **Phone**, email to the store's **Email** (both set in
  Stores → edit store; Australian mobiles like 0412 345 678 work as they are).
  The app saves the invoice, puts its PDF in private Supabase storage and shows
  the message from your template, which you can change. **Open WhatsApp** /
  **Open email** opens that store's chat or a new email with everything filled
  in; you press Send. The invoice is then marked **Sent**.
  - A web app can't attach a file in WhatsApp or email, so the message carries
    a short link to the invoice PDF, on the app's own address:
    `…/i.html#261210-045-k3m9qzx2ab` (the invoice number plus 10 random
    characters, so links can't be guessed). It works for **60 days**; anyone
    with the link can open that one invoice, nothing else. Sending the same
    invoice again reuses its link (a new one is made if its amount changed or
    it has under 30 days left). Unlocking an invoice switches its links off.
  - The buttons are faded for a store with no phone / email (tapping says so).
    The preview offers them too.
  - **✉️ Message templates** (Invoices tab, admin): the WhatsApp message and the
    email subject and message. These are filled in: `{contact}` (contact name,
    or the store name), `{store}`, `{number}`, `{date}`, `{amount}` (balance
    due), `{payment}` (Cash / Online), `{business}`, `{link}`. If a template
    has no `{link}`, the link is added at the end. **Use default** puts the
    standard text back.
  - The admin and the baker can send; only the admin edits templates and store
    contacts.
- **👁 Preview** above the list shows all the invoices in the list on screen
  without saving them, with Print / Save from there.
- **Statements** (Customers): a statement lists a store's **unpaid invoices
  in the dates chosen at the top**, with credits, what's been paid and the
  amount due, plus your bank details. It's one page: each invoice number on it
  is a link that opens that invoice's PDF (same short links as above, 60
  days). Tick "Add the invoices as pages (instead of links)" to put the
  invoices themselves after the statement in the same PDF instead.
  - On a store: **💬 WhatsApp / ✉️ Email** sends its statement for the dates
    above straight to the store, like invoices: your statement template filled
    in (`{contact}` `{store}` `{period}` `{amount}` `{count}` `{business}`
    `{link}`) and a short link to the statement PDF (`…/i.html#st…`, 60
    days). **📄 Preview / save** shows or saves it instead.
  - Links always use the app's public address (`APP_URL` near the top of the
    script in index.html, now `https://kushal2610.github.io/bakery-delivery/`),
    even when you send from a copy opened on your computer.
  - **📤 Statements** at the top: one for every store that owes something in
    those dates, each with its own **💬 / ✉️**, **Preview** and Share/Save
    buttons (phones only open the Share sheet one file per tap).
- **⬇ Invoices CSV / ⬇ Payments CSV** (Customers): the invoices or payments in
  the chosen dates, for your accountant or as a backup. Opens in Excel.

**Keep records.** Australian businesses must keep invoices for 5 years. The
Supabase free plan has no automatic backups: set up the monthly Google Drive
backup below.

## Monthly backup to Google Drive

[backup/drive-backup.gs](backup/drive-backup.gs) is a Google Apps Script that
runs in your own Google account. It does two things:

- **Invoice PDFs, every night (2 am Sydney time):** each saved invoice goes
  into **Bakery invoices / <Store> / <month> / <invoice no>.pdf**, e.g.
  `Bakery invoices / Uma Mart / 2026-12 / 261210-007.pdf`. When an invoice is
  saved (printed, saved as PDF or sent, by anyone), the app also stores its PDF
  in Supabase in the background; the script copies the new ones. If an
  invoice is saved again with a different amount (after an admin unlocked it),
  the new PDF replaces the old file. PDFs copied more than 62 days ago are
  then removed from Supabase so its free storage doesn't fill up (their links
  have expired by then); Drive keeps them.
- **Every table, on the 1st of every month (3 am):** stores, orders, prices,
  invoices, credits, payments, … into a new folder **Bakery backups / Backup
  YYYY-MM-DD**, one CSV file per table, and an email with a short summary. Old
  backups are kept.

If a run fails, Google emails you the error.

Set up once (about 10 minutes):

1. **Make a key for the backup.** Supabase → **Project Settings → API Keys** →
   **Secret keys** → **Add new secret key**, name it `drive-backup`, and copy
   it (it starts with `sb_secret_`). Older projects without "Secret keys" use
   the `service_role` key on the same page. This key can read everything:
   never put it in `index.html`, on GitHub or in a message.
2. **Make the script.** Go to [script.google.com](https://script.google.com),
   signed in to the Google account whose Drive should hold the backups →
   **New project**. Name it "Bakery backup", delete what's in the editor,
   paste the whole of `backup/drive-backup.gs`, and press **Save** (💾).
3. **Add the settings.** **Project Settings** (⚙, left) → **Script
   properties** → **Add script property** twice:
   - `SUPABASE_URL` = your project URL (the one in `index.html`, e.g.
     `https://abcd.supabase.co`)
   - `SUPABASE_SECRET_KEY` = the key from step 1

   Then **Save script properties**.
4. **Start it.** Back in the **Editor** (‹›), choose `setUpMonthlyBackup` in
   the function list at the top → **Run**. Google asks you to allow access to
   Drive, email and outside connections. If it says "Google hasn't verified
   this app", that's because it's your own script: **Advanced → Go to Bakery
   backup**. It makes the first backup and copies the invoices straight away;
   check your Drive and email.

**Already set up the backup before?** Paste the new `backup/drive-backup.gs`
over the old one, **Save**, and run `setUpMonthlyBackup` once more: that adds
the nightly invoice copy (the first run copies every invoice stored so far).

To back up at any other time, run `backupNow`; to copy invoices now, run
`copyInvoicesNow`. To stop, delete the triggers (⏰ **Triggers**, left) or
delete the `drive-backup` key in Supabase.

**Restoring:** each backup folder has a README.txt with the steps: run
`supabase/schema.sql` on an empty database, then import the CSV files in
Supabase → Table Editor in the order listed.

## Production check

The baker enters what was made on the **Bake** tab. Each product turns
**green** when baked ≥ ordered and **red** when short (with the difference),
and the line above sums it up: "✅ Production covers all orders", "⚠️ Short:
9 Pack -2", or what's still waiting to be entered. It updates live when an
order changes.

## Routes

- **Route 1** runs Mon · Wed · Fri, **Route 2** Tue · Thu · Sat. Set a
  store's route in Stores → edit store. Existing stores start on Route 1.
- The toggle on **Orders** and **Stores** shows one route's stores. It
  follows the delivery date (a Thursday shows Route 2). Tap it to switch;
  Sunday keeps the current one.
- Stops are numbered per route. "Edit order" and "Position in route" only
  reorder within that route.
- The **Route** tab and the PDF list every store with orders on the date,
  route 1's stops first.
- Route days are set in `ROUTES` in `index.html`.

## Notes

- **Delivery date:** the app opens on today's deliveries before 12:00 and on
  tomorrow's after (`NEXT_DAY_FROM_HOUR` in `index.html`). Use ‹ › or tap the
  date to see or fix any other day. All days are kept. Baked quantities are
  kept per date too.
- **Drivers' amounts** update when an order changes. After a price change
  they refresh within a minute, or when the app is reopened.
- **Sync dot** on the account button: green = saved, amber = saving,
  red = retrying.
- **Free plan:** Supabase pauses a free project after about a week with no
  activity. Restore it from the dashboard, or use a paid plan.
- **Passwords:** reset or change them in Authentication → Users.
