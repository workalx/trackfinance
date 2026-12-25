# Family budget

Open **Family** after signing in with Google. Create a budget, then create an invitation and give its code to the person you want to invite. They use **Join with a code** from their own Google account. Codes work once and expire after seven days. The owner can revoke an unused code, remove participants, or close the budget. Each account can belong to one budget at a time, and a budget can have up to eight members.

By default, expenses stay private until you use **Share expense** in **My expenses this month**. Turning on **All expenses** requires confirmation and makes your past and future expenses, including bank imports, visible in the corresponding months. Turning it off restores your selected expenses. You can also unmark a single expense or leave the budget to revoke sharing. Other members cannot change your sharing choices. They see the shared date, store, amount and currency, plus your chosen member name.

Any member can add income. Only its author can edit or delete it. Balance is shared income minus shared spending for the selected month, calculated separately for each currency. An expense without a stored currency uses its owner's current currency setting. Refresh to pick up other members' changes. One source expense is counted once per account regardless of sharing mode. If two people separately record the same purchase, select only one if you want it counted once.

Family requires an internet connection. It does not cache the shared ledger for offline viewing. Leaving, removal and closure end access to the corresponding shared records. Personal expenses remain in their owners' accounts. After leaving, the account's previously entered income remains available in its personal data export. Deleting the account removes its Family membership and private income records. If the departing account owns the budget, the budget closes and the other accounts retain their personal expenses.

## Verify

```sh
cd server
npm ci
npm test
```

The Family tests use an in-memory Firestore substitute and synthetic accounts. They cover invite lifecycle, consent, record visibility, role checks, income ownership, removal, account cleanup, and the authenticated Worker route.

For an end-to-end staging preview, use a test Firebase project and test Google accounts. Configure the staging project in `firebase-config.js`, point `BANK_API_URL` in `bank.js` at the staging Worker, and allow your local origin in the Worker. The staging Worker must use credentials for that same test project. If using the dedicated Firebase user rather than a service account, set its test UID in the staging copy of `firestore.rules`. Apply the staging rules and run the updated Worker against the test project before opening the page. From the repository root serve it with `python -m http.server 5500` and open `http://localhost:5500`. No Plaid connection is needed to exercise Family with manual expenses.

Publishing the frontend alone will not enable Family. A release needs the updated Firestore rules and Worker before the new frontend.
