# Student Fee Dashboard

A live dashboard for the **Student Fee Register** Google Sheet. It runs on three static files:

| File | Purpose |
|------|---------|
| `index.html` | Page layout: KPIs, charts, pending-fees list, student table, dialogs |
| `styles.css` | Design: light and dark themes, responsive layout |
| `script.js`  | Reads the sheet, draws the charts and table, writes changes back |

`apps-script/Code.gs` is a small Google Apps Script backend. It is needed only for **writing** to the sheet. Browsers can't write to Google Sheets directly.

## Features

- **KPIs**: student count, expected fees, amount collected, amount outstanding and collection rate, for any month or all months together.
- **Charts**: collection by month, collection by class, students by class day. Hover any bar for exact figures.
- **Pending fees**: unpaid students sorted by amount, each with a one-click **WhatsApp reminder**.
- **Student table**: search, filter (class, day, paid or unpaid), sort, CSV export. Phone numbers are masked until you press "Show phones".
- **Sheet → website**: the dashboard re-reads the sheet every 20 s by default. An edit made in Google Sheets shows up on the site by itself.
- **Website → sheet** (with Apps Script connected):
  - tick or untick a month's box to mark a fee paid or unpaid
  - **Edit** a student (name, class, day, phone, fee, note, months)
  - **+ Add student** adds a **new numbered row** to the sheet. If the tab has empty numbered rows (like the 2027 template), it fills the first one.
  - every change also adds a new row to an **Activity Log** tab (timestamp, what changed)
- Works with every register tab (`2026 Fee Register`, `2027 Fee Register`, …). Columns are found by header name, so the January–December layout works too.

## Setup

### 1. Publish the website (GitHub Pages)

Repo **Settings → Pages → Build and deployment → Deploy from a branch → `main` / root → Save**.
After a minute the site is live at `https://<user>.github.io/NewStudentVisibilityTrackerUpdater/`.

Without step 2 the site works in **read-only** mode. The sheet's sharing must be "Anyone with the link can view".

### 2. Turn on editing (two-way sync), about 2 minutes

1. Open the Google Sheet → **Extensions → Apps Script**.
2. Delete the sample code, paste in all of `apps-script/Code.gs`, and save.
3. **Project Settings** (gear icon) → **Script Properties** → *Add script property*:
   `ADMIN_KEY` = a password of your choice. Only people who know it can edit from the website.
4. **Deploy → New deployment** → type **Web app**
   - *Execute as*: **Me**
   - *Who has access*: **Anyone**
   → **Deploy** → authorise → copy the **Web app URL** (ends in `/exec`).
5. On the dashboard click **⚙ Settings**, paste the URL and your admin key, and save.

The URL and key are stored only in that browser. To give every visitor read access through Apps Script, you can also put the URL in `CONFIG.APPS_SCRIPT_URL` at the top of `script.js`. Do **not** put the admin key in the repo.

> After changing `Code.gs`, use **Deploy → Manage deployments → Edit → New version** so the same URL serves the new code.

## Privacy note

The sheet holds students' names and phone numbers. Anyone with the site link can read what the sheet shares publicly. Phones are masked by default, but they are still in the data. If that's a concern, set the sheet's sharing to *Restricted* and rely on the Apps Script URL for reads. Apps Script runs as you, so the site still loads.

## Local preview

```bash
python3 -m http.server 8000
```
Then open http://localhost:8000.
