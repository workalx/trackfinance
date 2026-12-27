# TrackFinance

A personal expense tracker PWA — add spending by folder and store, review it as monthly/yearly/period reports, and print it. Signs in with Google, syncs across every device via Firestore, and supports Ukrainian, English, and Russian with a manual light/dark theme.

**Live app:** https://workalx.github.io/trackfinance/

## Features

- **Google sign-in, synced everywhere** — mandatory sign-in, session persists on the device, all data (expenses, folders, stores, settings) syncs across devices through Firestore
- **Folders & stores** — three built-in folders (Products, Mandatory payments, Other) plus custom folders; add stores from the entry form, the manage-stores screen, or an explicit "Add store" button
- **Reports** — Month / Year / custom Period views, per-folder totals, per-store breakdown, and a print-friendly layout
- **Settings sidebar** — switch language (Українська / English / Русский) and theme (light / dark) instantly, no reload; both sync to your account
- **Family mode** — invite one other account with a one-time link. Each account can share all expenses or only selected folders. All-expenses mode uses one Expenses tab. Folder sharing keeps Personal and Shared tabs, and reports can use either scope. Shared entries display the author's account name, which can be changed in Settings.
- **Bank sync (Plaid)** — connect a bank in Settings and card purchases are added automatically, sorted into folders by category; moving one teaches the folder for that shop. Server side is a Cloudflare Worker in `server/`; setup in `docs/bank-sync-setup.md`
- **PWA** — installable, works offline for previously loaded data via a service worker and Firestore's local cache

## Tech stack

Vanilla JavaScript (ES modules), no build step or framework. Firebase Authentication + Firestore for auth and data, a Cloudflare Worker + Plaid for bank sync. Hosted on GitHub Pages.

## Family mode testing

Run the Firestore and Auth emulator tests from the project root with the Firebase CLI:

```sh
firebase emulators:exec --project demo-trackfinance-family --only auth,firestore "node --test tests/family-rules.test.mjs"
```

A hosted preview needs the branch's `firestore.rules` deployed to the Firebase project used by that preview. Open the preview with two Google accounts in separate browser profiles. Open **Settings → Family mode** to generate a link and choose a sharing rule. Accept it in the second profile. Share one folder, then add a purchase to it and one to another folder. Check **Shared expenses** before switching to all expenses, then check the single **Expenses** tab. Use the menu beside a purchase to move, duplicate, or delete it. In **Reports**, switch between personal and shared expenses.

## Author

Built by [Alex](https://github.com/alexITworks-as).
