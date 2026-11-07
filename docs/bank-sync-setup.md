# Підключення банків (Plaid): налаштування

Серверна частина — це Cloudflare Worker у папці `server/` (тариф Free, без картки).
Firebase залишається на безкоштовному тарифі Spark (вхід + Firestore).
Секрети Plaid, ключі доступу до банків і пароль службового користувача Firebase ніколи не потрапляють у браузер чи git.

## Один раз

Усі команди виконуються в папці `server/`:

```bash
cd server
```
```bash
npm install
```

1. **Акаунт Cloudflare**: зареєструйтеся на dash.cloudflare.com (безкоштовно), потім:
   ```bash
   npx wrangler login
   ```
   У браузері підтвердіть доступ.
2. **Перше викладання** (створює Worker):
   ```bash
   npx wrangler deploy
   ```
   Якщо Cloudflare попросить вибрати піддомен `workers.dev`, придумайте будь-який.
   У кінці буде адреса на кшталт `https://trackfinance-bank.<ваш-піддомен>.workers.dev`. Вона знадобиться в кроці 5.
3. **Службовий користувач Firebase для Worker'а.** Google забороняє в цьому проєкті ключі сервісних
   акаунтів (політика `iam.disableServiceAccountKeyCreation`), тому Worker входить у Firebase як окремий
   користувач, якому правила Firestore дають доступ до банківських даних.
   1. console.firebase.google.com → проєкт → **Authentication** → **Sign-in method** → **Add new provider** →
      **Email/Password** → увімкніть перший перемикач → **Save**.
   2. **Authentication** → **Users** → **Add user**: email, наприклад `bank-sync@trackfinance.app`, і довгий
      випадковий пароль. Згенерувати його можна так:
      ```bash
      node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
      ```
   3. Скопіюйте **User UID** цього користувача і вставте його у `firestore.rules` замість `BANK_SYNC_UID`
      (UID не секрет).
   4. Передайте Worker'у email і пароль:
      ```bash
      npx wrangler secret put BANK_SYNC_EMAIL
      ```
      ```bash
      npx wrangler secret put BANK_SYNC_PASSWORD
      ```
   5. Викладіть правила Firestore (команда нижче, у розділі «Викладання змін»).

   Якщо ключі сервісних акаунтів у проєкті дозволені, замість цього можна передати ключ:
   `Get-Content "<шлях до ключа>.json" -Raw | npx wrangler secret put FIREBASE_SERVICE_ACCOUNT`.
4. **Ключі Plaid** (dashboard.plaid.com → Developers → Keys). Кожна команда спитає значення, і ви вводите його самі:
   ```bash
   npx wrangler secret put PLAID_CLIENT_ID
   ```
   ```bash
   npx wrangler secret put PLAID_SECRET
   ```
   ```bash
   npx wrangler secret put TOKEN_KEY
   ```
   Для `PLAID_SECRET` вставте **Sandbox secret**. `TOKEN_KEY` — випадковий ключ шифрування, згенеруйте його так:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
   ⚠️ Якщо `TOKEN_KEY` змінити, уже підключені банки доведеться підключити заново.
5. **Адреса Worker'а в застосунку**: у `bank.js` замініть `BANK_API_URL` на адресу з кроку 2.

## Викладання змін

```bash
npx wrangler deploy
```

Логи в реальному часі:
```bash
npx wrangler tail
```

Правила Firestore (`firestore.rules`) викладаються окремо через Firebase CLI (працює на тарифі Spark):
```bash
npx -y firebase-tools@15.34.2 deploy --only firestore:rules --project trackfinance-505602
```

Сайт (GitHub Pages) оновлюється сам після злиття в `main`.

## Перевірка в Sandbox

1. Відкрийте застосунок, увійдіть → Налаштування → Банки → «+ Підключити банк».
2. У вікні Plaid виберіть будь-який тестовий банк і увійдіть з логіном `user_transactions_dynamic`
   (пароль будь-який). Зі звичайним тестовим логіном `user_good` / `pass_good` додати нові покупки не можна.
3. Покупки імпортуються лише з дня підключення, а тестова історія Plaid старіша. Тому відразу після
   підключення витрат не буде, і це нормально.
4. Додайте «сьогоднішні» тестові покупки. Для цього в консолі браузера на сторінці застосунку виконайте
   (`<itemId>` — id підключення з колекції `users/<uid>/bankConnections`, `<URL>` — адреса Worker'а):
   ```js
   const { auth } = await import('./firebase-config.js?v=2');
   await fetch('<URL>/api/sandboxAddPurchases', {
     method: 'POST',
     headers: { authorization: `Bearer ${await auth.currentUser.getIdToken()}`, 'content-type': 'application/json' },
     body: JSON.stringify({ itemId: '<itemId>' }),
   }).then((r) => r.json());
   ```
   Через кілька секунд мають з'явитися Costco, рахунок Rogers та e-Transfer зі значком банку.
   Зарплата з'явитися не повинна.

## Ліміти безкоштовного тарифу Cloudflare

- 100 000 запитів на день, ~10 мс процесорного часу на запит (очікування мережі не рахується).
- До 50 зовнішніх запитів за один виклик і до 32 викликів через service binding, тому синхронізація за розкладом (щогодини) запускає
  окремий виклик на кожен банк — до 25 банків, які найдовше чекали, за раз.
- Коли користувачів стане багато: тариф Workers Paid (~$5/міс), код міняти не треба.

## Перехід на справжні банки (пізніше)

1. У Plaid Dashboard подайте заявку на Production і отримайте Production secret.
2. `npx wrangler secret put PLAID_SECRET` (Production secret).
3. У `server/wrangler.toml` змініть `PLAID_ENV = "production"`.
4. Для банків з входом через OAuth (більшість великих канадських банків) зареєструйте redirect URI
   у Plaid Dashboard → Developers → API → Allowed redirect URIs.
5. `npx wrangler deploy`.

Ендпоінт `sandboxAddPurchases` у Production сам відмовляє, тож його можна не видаляти.
