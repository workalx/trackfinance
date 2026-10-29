# Підключення банків (Plaid): налаштування

Серверна частина живе в `functions/` (Cloud Functions, регіон `northamerica-northeast1`).
Секрети Plaid і ключі доступу до банків ніколи не потрапляють у браузер чи git.

## Один раз

1. **Firebase на тарифі Blaze**: console.firebase.google.com → проєкт `trackfinance-505602` →
   Upgrade → Blaze. Додайте budget alert (наприклад, $5).
2. **Ключі Plaid**: dashboard.plaid.com → Developers → Keys. Потрібні `client_id` і `Sandbox secret`.
3. **Firebase CLI**:
   ```bash
   npm install -g firebase-tools
   firebase login
   ```
4. **Залежності функцій** (з кореня репозиторію):
   ```bash
   npm install --prefix functions
   ```
5. **Секрети.** Кожна команда спитає значення, і ви вводите його самі:
   ```bash
   firebase functions:secrets:set PLAID_CLIENT_ID
   firebase functions:secrets:set PLAID_SECRET
   firebase functions:secrets:set TOKEN_KEY
   ```
   `TOKEN_KEY` — випадковий ключ шифрування. Згенеруйте його так і вставте результат:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
   ⚠️ Якщо `TOKEN_KEY` змінити, уже підключені банки доведеться підключити заново.

## Викладання

```bash
firebase deploy --only functions
```

Правила Firestore (`firestore.rules`) викладаються окремо:

```bash
firebase deploy --only firestore:rules
```

Сайт (GitHub Pages) оновлюється сам після злиття в `main`.

## Перевірка в Sandbox

1. Відкрийте застосунок, увійдіть → Налаштування → Банки → «+ Підключити банк».
2. У вікні Plaid виберіть будь-який тестовий банк і увійдіть з логіном
   `user_transactions_dynamic` (пароль будь-який). У звичайному тестовому логіні `user_good` /
   `pass_good` не можна додавати нові покупки.
3. Покупки імпортуються лише з дня підключення, а тестова історія Plaid старіша. Тому відразу після
   підключення витрат не буде, і це нормально.
4. Додайте «сьогоднішні» тестові покупки. Для цього в консолі браузера на сторінці застосунку виконайте
   (`<itemId>` — id підключення з колекції `users/<uid>/bankConnections`):
   ```js
   const { httpsCallable } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-functions.js');
   const { functions } = await import('./firebase-config.js');
   await httpsCallable(functions, 'sandboxAddPurchases')({ itemId: '<itemId>' });
   ```
   Через кілька секунд мають з'явитися Costco, рахунок Rogers та e-Transfer зі значком банку.
   Зарплата з'явитися не повинна.
5. Логи сервера:
   ```bash
   firebase functions:log
   ```

## Перехід на справжні банки (пізніше)

1. У Plaid Dashboard подайте заявку на Production і отримайте Production secret.
2. `firebase functions:secrets:set PLAID_SECRET` (Production secret).
3. У `functions/.env` змініть `PLAID_ENV=production`.
4. Для банків з входом через OAuth (більшість великих канадських банків) зареєструйте redirect URI
   у Plaid Dashboard → Developers → API → Allowed redirect URIs.
5. `firebase deploy --only functions`.

Функція `sandboxAddPurchases` у Production сама відмовляє, тож її можна не видаляти.
