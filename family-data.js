import { db } from './firebase-config.js?v=2';
import {
  collection, doc, getDocFromServer, onSnapshot, query, runTransaction, serverTimestamp, where,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

export const MAX_FAMILY_SELECTION = 1000;
export const DISPLAY_NAME_LIMIT = 60;
const familyRef = (id) => doc(db, 'families', id);
const linkRef = (uid) => doc(db, 'familyLinks', uid);
const profileRef = (uid) => doc(db, 'users', uid);
const entryCollection = (uid) => collection(db, 'users', uid, 'entries');
const privateLink = (familyId, currency, displayName) => ({
  familyId, currency, displayName, mode: 'private', selectedIds: [],
});

export function normalizeDisplayName(name) {
  return typeof name === 'string' ? name.trim().slice(0, DISPLAY_NAME_LIMIT) : '';
}

export async function saveDisplayName(uid, displayName) {
  await runTransaction(db, async (tx) => {
    const link = await tx.get(linkRef(uid));
    tx.set(profileRef(uid), { displayName, nameSetupPending: false }, { merge: true });
    if (link.exists()) tx.update(link.ref, { displayName });
  });
}

export async function saveFolderChange(uid, from, renamedTo, rekey, entries, moveTo) {
  await runTransaction(db, async (tx) => {
    const profile = await tx.get(profileRef(uid));
    const link = await tx.get(linkRef(uid));
    const data = profile.data();
    const folders = data.customFolders || [];
    if (!folders.includes(from) || (renamedTo && folders.includes(renamedTo))) throw new Error('Folder changed');
    const customFolders = folders.flatMap((folder) => folder === from ? (renamedTo ? [renamedTo] : []) : [folder]);
    const sharing = link.data();
    tx.update(profile.ref, { ...rekey(data), customFolders });
    entries.forEach((entry) => tx.update(entry, { folder: moveTo }));
    if (sharing?.mode === 'folders' && sharing.selectedFolders.includes(from)) {
      const selectedFolders = sharing.selectedFolders.filter((folder) => folder !== from);
      if (renamedTo && !selectedFolders.includes(renamedTo)) selectedFolders.push(renamedTo);
      tx.update(link.ref, { selectedFolders });
    }
  });
}

export function inviteId(hash = location.hash) {
  return /^#family=([A-Za-z0-9]{20})$/.exec(hash)?.[1] || '';
}

export function inviteUrl(id) {
  const url = new URL(location.href);
  url.search = '';
  url.hash = 'family=' + id;
  return url.href;
}

export function clearInvite() {
  if (!inviteId()) return;
  history.replaceState(history.state, '', location.pathname + location.search);
}

export async function createInvite(uid, currency, fallbackName) {
  const invite = doc(collection(db, 'families'));
  await runTransaction(db, async (tx) => {
    if ((await tx.get(linkRef(uid))).exists()) throw new Error('familyAlreadyLinked');
    const profile = await tx.get(profileRef(uid));
    tx.set(invite, { hostUid: uid, guestUid: null, createdAt: serverTimestamp() });
    tx.set(linkRef(uid), privateLink(invite.id, currency, normalizeDisplayName(profile.data()?.displayName ?? fallbackName)));
  });
  return invite.id;
}

export async function previewInvite(id, uid) {
  const snapshot = await getDocFromServer(familyRef(id));
  const family = snapshot.data();
  if (!family || family.guestUid) throw new Error('familyInviteUnavailable');
  if (family.hostUid === uid) throw new Error('familyOwnInvite');
}

export async function acceptInvite(id, uid, currency, fallbackName) {
  await runTransaction(db, async (tx) => {
    if ((await tx.get(linkRef(uid))).exists()) throw new Error('familyAlreadyLinked');
    const invite = await tx.get(familyRef(id));
    if (!invite.exists() || invite.data().guestUid) throw new Error('familyInviteUnavailable');
    if (invite.data().hostUid === uid) throw new Error('familyOwnInvite');
    const profile = await tx.get(profileRef(uid));
    tx.update(invite.ref, { guestUid: uid });
    tx.set(linkRef(uid), privateLink(id, currency, normalizeDisplayName(profile.data()?.displayName ?? fallbackName)));
  });
}

export async function updateSharing(uid, familyId, fields) {
  await runTransaction(db, async (tx) => {
    const link = await tx.get(linkRef(uid));
    if (link.data()?.familyId !== familyId) throw new Error('familyInviteUnavailable');
    tx.update(link.ref, fields);
  });
}

export async function removeFamily(uid, expectedId) {
  await runTransaction(db, async (tx) => {
    const link = await tx.get(linkRef(uid));
    if (!link.exists()) return;
    const id = link.data().familyId;
    if (expectedId && id !== expectedId) throw new Error('familyInviteUnavailable');
    const family = await tx.get(familyRef(id));
    const { hostUid, guestUid } = family.data();
    tx.delete(family.ref);
    tx.delete(linkRef(hostUid));
    if (guestUid) tx.delete(linkRef(guestUid));
  });
}

function watchServer(ref, change, failed) {
  return onSnapshot(ref, { includeMetadataChanges: true }, (snap) => {
    // Access can change on another device. Never render another account's cached records.
    if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites) change(snap);
  }, failed);
}

export const watchLink = (uid, change, failed) =>
  watchServer(linkRef(uid), (snap) => change(snap.data() || null), failed);
export const watchFamily = (id, change, failed) =>
  watchServer(familyRef(id), (snap) => change(snap.data() || null), failed);

export function watchSharedExpenses(uid, sharing, change, failed) {
  const entries = entryCollection(uid);
  if (sharing.mode === 'all') {
    return watchServer(entries, (snap) => change(snap.docs.map(readEntry)), failed);
  }
  if (sharing.mode === 'folders') {
    const folders = [...new Set(sharing.selectedFolders)].filter((folder) => typeof folder === 'string');
    const results = new Map();
    const emit = () => {
      const visible = new Map();
      results.forEach((rows) => rows.forEach((entry) => visible.set(entry.id, entry)));
      change([...visible.values()]);
    };
    const stops = folders.map((folder) => watchServer(query(entries, where('folder', '==', folder)), (snap) => {
      results.set(folder, snap.docs.map(readEntry));
      emit();
    }, () => {
      results.delete(folder);
      emit();
    }));
    if (!stops.length) change([]);
    return () => stops.forEach((stop) => stop());
  }
  // Accounts that shared individual expenses keep that grant until they save a folder rule.
  const selected = new Map();
  const ids = sharing.mode === 'selected' ? [...new Set(sharing.selectedIds)] : [];
  const stops = ids.filter((id) => typeof id === 'string' && id.length && !id.includes('/'))
    .map((id) => watchServer(doc(entries, id), (snap) => {
      if (snap.exists()) selected.set(id, readEntry(snap));
      else selected.delete(id);
      change([...selected.values()]);
    }, () => {
      selected.delete(id);
      change([...selected.values()]);
    }));
  if (!stops.length) change([]);
  return () => stops.forEach((stop) => stop());
}

function readEntry(snap) {
  return { ...snap.data(), id: snap.id };
}
