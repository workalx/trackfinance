// Family uses the original expense documents. Only the sanitized view below leaves the owner's account.
const MAX_MEMBERS = 8;
const INVITE_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const CURRENCIES = /^[A-Z]{3}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CODE = /^[a-f0-9]{32}$/;
const familyPath = (id) => `families/${id}`;
const membershipPath = (uid) => `familyMemberships/${uid}`;
const invitePath = (code) => `familyInvites/${code}`;
const incomeCollection = (uid) => `users/${uid}/familyIncome`;
const entryPath = (uid, id) => `users/${uid}/entries/${id}`;
const randomId = () => crypto.randomUUID().replaceAll('-', '');
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const currencyOf = (value, fallback = 'USD') => matches(value, CURRENCIES) ? value : fallback;
const amountInCents = (amount) => typeof amount === 'number' ? Math.round(amount * 100) : NaN;
const validCents = (cents) => Number.isSafeInteger(cents) && cents > 0 && cents <= 100_000_000_000;
const saveFamily = (tx, id, family, fields) => tx.set(familyPath(id), { ...family, ...fields, revision: randomId() });

function dateParts(date) {
  if (!matches(date, /^\d{4}-\d{2}-\d{2}$/)) return null;
  const parsed = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) return null;
  const [year, month, day] = date.split('-').map(Number);
  return { year, month, day };
}

function monthRows(docs, type, member, month, fallbackCurrency, include, editable = false) {
  return docs.flatMap(({ id, data }) => {
    const cents = amountInCents(data.amount);
    if (data.month !== month || !validCents(cents) || !include(data)) return [];
    return [{
      ...(editable ? { id } : {}), type, member: member.id, day: data.day, cents,
      currency: currencyOf(data.currency, fallbackCurrency),
      label: text(type === 'income' ? data.label : data.store, 120),
    }];
  });
}

export function familyHandler(HttpError) {
  const fail = (status, code) => { throw new HttpError(status, code); };
  const invalid = () => fail(400, 'invalid-argument');
  const denied = () => fail(403, 'permission-denied');
  const conflict = (code = 'family-conflict') => fail(409, code);

  async function membership(db, uid) {
    const link = await db.get(membershipPath(uid));
    if (!link) return null;
    const family = await db.get(familyPath(link.familyId));
    const member = family?.members.find((m) => m.uid === uid && m.id === link.memberId);
    if (!member) denied();
    return { ...link, family, member };
  }

  async function state(db, uid, data, now) {
    const { year, month } = data;
    if (!Number.isInteger(year) || year < 1 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) invalid();
    const access = await membership(db, uid);
    if (!access) return { family: null };
    const { familyId, family, member } = access;
    const owner = family.owner === uid;
    const profiles = await db.getAll(family.members.map((m) => `users/${m.uid}`));
    const views = await Promise.all(family.members.map(async (m) => {
      const currency = currencyOf(profiles.get(`users/${m.uid}`)?.currency);
      const [expenses, income] = await Promise.all([
        db.queryEqual(`users/${m.uid}/entries`, 'year', year),
        db.queryEqual(incomeCollection(m.uid), 'year', year),
      ]);
      return {
        sharedExpenseIds: m.uid === uid ? expenses.filter(({ data }) => data.month === month && data.familyShare === m.id)
          .map(({ id }) => id) : [],
        rows: [
          ...monthRows(expenses, 'expense', m, month, currency, (row) => m.mode === 'all' || row.familyShare === m.id),
          ...monthRows(income, 'income', m, month, currency, (row) => row.memberId === m.id, m.uid === uid),
        ],
      };
    }));
    // Recheck permissions after reading source records. A concurrent leave, removal or consent change invalidates the view.
    const latest = await membership(db, uid);
    if (!latest || latest.familyId !== familyId || latest.family.revision !== family.revision) conflict();
    return {
      family: { name: family.name, owner, memberId: member.id, mode: member.mode, members: family.members.map((m) => ({
        id: m.id, name: m.name, owner: m.uid === family.owner,
      })) },
      invite: owner && family.invite?.expires > now ? family.invite.code : null,
      sharedExpenseIds: views.flatMap((view) => view.sharedExpenseIds),
      rows: views.flatMap((view) => view.rows).sort((a, b) => b.day - a.day || a.label.localeCompare(b.label)),
    };
  }

  return async (uid, data, { db, now = Date.now }) => {
    if (!matches(uid, ID) || !data || typeof data !== 'object') invalid();
    const { action } = data;
    const timestamp = now();
    if (action === 'state') return state(db, uid, data, timestamp);
    if (action === 'personalData') {
      const access = await membership(db, uid);
      const income = await db.queryEqual(incomeCollection(uid), 'author', uid);
      return {
        membership: access ? { name: access.family.name, mode: access.member.mode, owner: access.family.owner === uid } : null,
        income: income.map(({ id, data: { day, month, year, label, currency, amount } }) => ({
          id, day, month, year, label, currency, amount,
        })),
      };
    }
    return db.runTransaction(async (tx) => {
      const access = await membership(tx, uid);
      if (action === 'create' || action === 'join') {
        if (access) conflict('already-in-family');
        const name = text(data.memberName, 60);
        if (!name) invalid();
        const member = { uid, id: randomId(), name, mode: 'selected' };
        let familyId;
        if (action === 'create') {
          const familyName = text(data.name, 60);
          if (!familyName) invalid();
          familyId = randomId();
          saveFamily(tx, familyId, {}, { owner: uid, name: familyName, members: [member], invite: null });
        } else {
          const code = text(data.code, 64).toLowerCase();
          if (!matches(code, CODE)) invalid();
          const invite = await tx.get(invitePath(code));
          if (!invite || invite.expires <= timestamp) fail(404, 'invite-unavailable');
          familyId = invite.familyId;
          const family = await tx.get(familyPath(familyId));
          if (!family || family.invite?.code !== code) fail(404, 'invite-unavailable');
          if (family.members.length >= MAX_MEMBERS) conflict('family-full');
          saveFamily(tx, familyId, family, { members: [...family.members, member], invite: null });
          tx.delete(invitePath(code));
        }
        tx.set(membershipPath(uid), { familyId, memberId: member.id });
        return { ok: true };
      }

      if (action === 'accountCleanup' && !access) return { ok: true };
      if (!access) denied();
      const { family, familyId, member } = access;
      if (action !== 'accountCleanup' && data.memberIdExpected !== member.id) conflict();
      const owner = family.owner === uid;

      if (action === 'invite' || action === 'revokeInvite') {
        if (!owner) denied();
        if (family.invite) {
          await tx.get(invitePath(family.invite.code));
          tx.delete(invitePath(family.invite.code));
        }
        let invite = null;
        if (action === 'invite') {
          if (family.members.length >= MAX_MEMBERS) conflict('family-full');
          invite = { code: randomId(), expires: timestamp + INVITE_LIFETIME };
          tx.set(invitePath(invite.code), { familyId, expires: invite.expires });
        }
        saveFamily(tx, familyId, family, { invite });
      } else if (action === 'leave' || action === 'remove' || action === 'accountCleanup') {
        if (action === 'remove' && !owner) denied();
        const departing = action === 'remove' ? family.members.find((m) => m.id === data.memberId) : member;
        if (!departing || (action === 'remove' && departing.uid === uid)) invalid();
        if (departing.uid === family.owner) {
          for (const m of family.members) {
            if (m.uid !== uid) await tx.get(membershipPath(m.uid));
            tx.delete(membershipPath(m.uid));
          }
          if (family.invite) {
            await tx.get(invitePath(family.invite.code));
            tx.delete(invitePath(family.invite.code));
          }
          tx.delete(familyPath(familyId));
        } else {
          if (departing.uid !== uid) await tx.get(membershipPath(departing.uid));
          tx.delete(membershipPath(departing.uid));
          saveFamily(tx, familyId, family, { members: family.members.filter((m) => m.id !== departing.id) });
        }
      } else if (action === 'mode') {
        if (!['selected', 'all'].includes(data.mode)) invalid();
        saveFamily(tx, familyId, family, { members: family.members.map((m) => m.id === member.id ? { ...m, mode: data.mode } : m) });
      } else if (action === 'share') {
        if (!matches(data.id, ID) || typeof data.shared !== 'boolean') invalid();
        if (member.mode !== 'selected') conflict();
        const path = entryPath(uid, data.id);
        if (!await tx.get(path)) fail(404, 'expense-not-found');
        tx.update(path, { familyShare: data.shared ? member.id : null });
        saveFamily(tx, familyId, family, {});
      } else if (action === 'income') {
        const date = dateParts(data.date);
        const label = text(data.label, 120);
        const cents = amountInCents(data.amount);
        if (!date || !label || !validCents(cents) || !matches(data.currency, CURRENCIES) || !matches(data.id, CODE)) invalid();
        const path = `${incomeCollection(uid)}/${data.id}`;
        const existing = await tx.get(path);
        if ((existing && existing.memberId !== member.id) || (data.edit && !existing)) conflict();
        // A retry with the same ID replaces the record, and edits keep the same ID.
        tx.set(path, { ...date, author: uid, memberId: member.id, amount: cents / 100, currency: data.currency, label });
        saveFamily(tx, familyId, family, {});
      } else if (action === 'deleteIncome') {
        if (!matches(data.id, CODE)) invalid();
        const path = `${incomeCollection(uid)}/${data.id}`;
        if ((await tx.get(path))?.memberId !== member.id) denied();
        tx.delete(path);
        saveFamily(tx, familyId, family, {});
      } else {
        invalid();
      }
      return { ok: true };
    });
  };
}
