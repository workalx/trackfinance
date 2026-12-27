import {
  inviteId, inviteUrl, clearInvite, createInvite, previewInvite, acceptInvite, updateSharing,
  removeFamily, watchLink, watchFamily, watchSharedExpenses, MAX_FAMILY_SELECTION,
} from './family-data.js?v=3';

const DAY = 86400000;
const byId = (id) => document.getElementById(id);

function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

export function setupFamily({ t, tf, entries, folders, displayName, currency, folderLabel, navigate, onChange, confirm, toast }) {
  let uid = '';
  let link;
  let family = null;
  let peer = null;
  let peerExpenses = [];
  let peerLoading = false;
  let problem = false;
  let busy = false;
  let inviteCheck = null;
  let inviteState = '';
  let generateAfterLoad = false;
  let draft = null;
  let stopLink = () => {};
  let stopFamily = () => {};
  let stopPeer = () => {};
  let stopExpenses = () => {};

  const isActive = () => Boolean(link && family?.guestUid);
  const isCombined = () => isActive() && link.mode === 'all';
  const canConfigure = () => Boolean(link && family);
  const show = (id, visible) => { byId(id).hidden = !visible; };
  const label = (id, text) => { byId(id).textContent = text; };

  function peerFolderAccess(folder) {
    if (!isActive() || !peer) return null;
    if (peer.mode === 'all') return true;
    if (peer.mode === 'folders') return peer.selectedFolders.includes(folder);
    if (peer.mode === 'selected') {
      return peerLoading ? null : peerExpenses.some((entry) => entry.folder === folder);
    }
    return false;
  }

  function sharedEntries() {
    if (!isActive()) return [];
    let own = [];
    if (link.mode === 'all') own = entries();
    if (link.mode === 'selected') {
      const selected = new Set(link.selectedIds);
      own = entries().filter((entry) => selected.has(entry.id));
    }
    if (link.mode === 'folders') {
      const selected = new Set(link.selectedFolders);
      own = entries().filter((entry) => selected.has(entry.folder));
    }
    const ownName = displayName();
    const ownAuthor = ownName ? tf('familyAuthorSelf', { name: ownName }) : t('familyMine');
    const peerAuthor = peer?.displayName || t('familyPartner');
    const annotate = (entry, author, fromPeer, fallbackCurrency) => ({
      ...entry, author, fromPeer, currency: /^[A-Z]{3}$/.test(entry.currency || '') ? entry.currency : fallbackCurrency,
    });
    return [
      ...own.map((entry) => annotate(entry, ownAuthor, false, currency())),
      ...peerExpenses.map((entry) => annotate(entry, peerAuthor, true, peer?.currency || currency())),
    ].filter((entry) => Number.isFinite(entry.amount));
  }

  function rule() {
    return draft || {
      mode: link?.mode === 'all' ? 'all' : 'folders',
      selectedFolders: new Set(link?.selectedFolders),
    };
  }

  function renderRule() {
    if (!canConfigure()) return;
    const current = rule();
    byId('family-all').checked = current.mode === 'all';
    byId('family-folders').checked = current.mode === 'folders';
    show('family-folder-list', current.mode === 'folders');
    show('family-legacy-hint', link.mode === 'selected');
    const list = byId('family-folder-list');
    const focused = list.contains(document.activeElement) ? document.activeElement.value : null;
    const items = folders().map((folder) => {
      const row = element('label', '', 'family-folder-choice');
      const check = element('input');
      check.type = 'checkbox';
      check.value = folder;
      check.checked = current.selectedFolders.has(folder);
      check.disabled = busy;
      check.addEventListener('change', () => {
        draft ||= rule();
        if (check.checked && draft.selectedFolders.size >= MAX_FAMILY_SELECTION) {
          check.checked = false;
          toast(tf('familyFolderLimit', { count: MAX_FAMILY_SELECTION }), 'warn');
          return;
        }
        if (check.checked) draft.selectedFolders.add(folder);
        else draft.selectedFolders.delete(folder);
      });
      row.append(check, element('span', folderLabel(folder)));
      return row;
    });
    list.replaceChildren(...items);
    if (focused !== null) items.find((row) => row.firstChild.value === focused)?.firstChild.focus();
  }

  function render() {
    const invite = inviteId();
    const active = isActive();
    const pending = Boolean(link && family && !active);
    const expired = pending && Date.now() >= family.createdAt?.toMillis() + 7 * DAY;
    const status = active ? 'familyConnected' : pending ? (expired ? 'familyExpired' : 'familyWaiting')
      : problem ? 'familyFailed' : uid && (link === undefined || link) ? 'familyLoading' : 'familyIntro';
    show('family-signin-hint', !uid && Boolean(invite));
    label('family-status', t(status));
    show('family-generate', uid && link === null && !invite);
    show('family-invitation', pending && !expired);
    if (pending && !expired) byId('family-invite-link').value = inviteUrl(link.familyId);
    else byId('family-invite-link').value = '';
    show('family-sharing', canConfigure() && !expired);
    show('family-remove', active || pending);
    label('family-remove', t(active ? 'familyLeave' : 'familyCancelInvite'));
    show('family-join', Boolean(uid && invite));
    if (uid && invite) {
      label('family-join-text', t(inviteState || 'familyLoading'));
      show('family-accept', inviteState === 'familyInviteReady');
    }
    byId('family-manage').setAttribute('aria-expanded', String(!byId('family-controls').hidden));
    document.querySelectorAll('[data-family-action]').forEach((button) => { button.disabled = busy; });
    onChange();
    renderRule();
  }

  function clearPeer() {
    stopPeer();
    stopExpenses();
    peer = null;
    peerExpenses = [];
    peerLoading = false;
  }

  function receiveFamily(next) {
    const partner = isActive() && (family.hostUid === uid ? family.guestUid : family.hostUid);
    family = next;
    const nextPartner = isActive() && (family.hostUid === uid ? family.guestUid : family.hostUid);
    if (partner !== nextPartner) {
      clearPeer();
      if (nextPartner) {
        peerLoading = true;
        stopPeer = watchLink(nextPartner, (nextPeer) => {
          const previous = peer;
          peer = nextPeer;
          if (previous && peer && previous.mode === peer.mode
            && JSON.stringify(previous.selectedIds) === JSON.stringify(peer.selectedIds)
            && JSON.stringify(previous.selectedFolders) === JSON.stringify(peer.selectedFolders)) {
            onChange();
            return;
          }
          stopExpenses();
          peerExpenses = [];
          peerLoading = Boolean(peer && peer.mode !== 'private');
          onChange();
          if (!peerLoading) return;
          function receiveExpenses(nextExpenses) {
            peerExpenses = nextExpenses;
            peerLoading = false;
            onChange();
          }
          stopExpenses = watchSharedExpenses(nextPartner, peer, receiveExpenses, () => receiveExpenses([]));
        }, () => {
          clearPeer();
          onChange();
        });
      }
    }
    render();
  }

  function receiveLink(next) {
    if (link?.familyId !== next?.familyId) {
      stopFamily();
      clearPeer();
      family = null;
      draft = null;
      if (next) stopFamily = watchFamily(next.familyId, receiveFamily, () => receiveFamily(null));
    }
    link = next;
    const generate = generateAfterLoad && next === null && !inviteId() && !byId('family-controls').hidden;
    generateAfterLoad = false;
    if (generate) {
      action(() => createInvite(uid, currency(), displayName()));
      return;
    }
    render();
  }

  async function openInvite() {
    const id = inviteId();
    inviteState = '';
    const check = {};
    inviteCheck = check;
    if (!id || !uid) {
      render();
      return;
    }
    byId('family-controls').hidden = false;
    navigate('settings');
    render();
    try {
      await previewInvite(id, uid);
      if (inviteCheck === check) inviteState = 'familyInviteReady';
    } catch (error) {
      if (inviteCheck === check) inviteState = error.message === 'familyOwnInvite'
        ? 'familyOwnInvite' : 'familyInviteUnavailable';
    }
    render();
  }

  function stop() {
    stopLink();
    stopFamily();
    clearPeer();
    uid = '';
    link = undefined;
    family = null;
    draft = null;
    problem = false;
    busy = false;
    inviteCheck = null;
    inviteState = '';
    generateAfterLoad = false;
    byId('family-controls').hidden = true;
    render();
  }

  function start(nextUid) {
    stop();
    uid = nextUid;
    stopLink = watchLink(uid, receiveLink, () => {
      problem = true;
      receiveLink(undefined);
    });
    openInvite();
  }

  async function action(task, failed = 'familyFailed') {
    if (busy || !uid) return;
    const account = uid;
    busy = true;
    render();
    try {
      await task();
    } catch (error) {
      if (uid !== account) return;
      const message = ['familyAlreadyLinked', 'familyOwnInvite', 'familyInviteUnavailable'].includes(error.message)
        ? error.message : failed;
      toast(t(message), 'warn');
    } finally {
      if (uid === account) {
        busy = false;
        render();
      }
    }
  }

  function save() {
    if (!canConfigure()) return;
    const id = link.familyId;
    const account = uid;
    const { mode, selectedFolders } = rule();
    const fields = {
      mode, selectedIds: [], currency: currency(),
      selectedFolders: mode === 'folders' ? folders().filter((folder) => selectedFolders.has(folder)) : [],
    };
    return action(async () => {
      await updateSharing(account, id, fields);
      if (uid !== account || link?.familyId !== id) return;
      link = { ...link, ...fields };
      draft = null;
      toast(t('familySaved'), 'success');
    });
  }

  byId('family-manage').addEventListener('click', () => {
    const controls = byId('family-controls');
    controls.hidden = !controls.hidden;
    if (!controls.hidden && !inviteId()) {
      if (link === null) {
        action(() => createInvite(uid, currency(), displayName()));
        return;
      }
      generateAfterLoad = !problem && link === undefined;
    }
    render();
  });
  byId('family-generate').addEventListener('click', () => action(() => createInvite(uid, currency(), displayName())));
  byId('family-invite-link').addEventListener('focus', (event) => event.target.select());
  byId('family-copy').addEventListener('click', async () => {
    const input = byId('family-invite-link');
    try {
      await navigator.clipboard.writeText(input.value);
      toast(t('familyCopied'), 'success');
    } catch {
      input.focus();
      input.select();
      toast(t('familyCopyManually'));
    }
  });
  byId('family-accept').addEventListener('click', () => {
    const account = uid;
    action(async () => {
      await acceptInvite(inviteId(), account, currency(), displayName());
      if (uid !== account) return;
      clearInvite();
      inviteCheck = null;
      inviteState = '';
      toast(t('familyJoined'), 'success');
    }, 'familyInviteUnavailable');
  });
  byId('family-dismiss').addEventListener('click', () => {
    clearInvite();
    openInvite();
  });
  byId('family-sharing').addEventListener('change', (event) => {
    if (event.target.name !== 'family-rule') return;
    draft = { ...rule(), mode: event.target.value };
    renderRule();
  });
  byId('family-sharing').addEventListener('submit', (event) => {
    event.preventDefault();
    save();
  });
  byId('family-remove').addEventListener('click', async () => {
    const account = uid;
    const id = link?.familyId;
    const active = isActive();
    if (await confirm(active ? 'familyLeave' : 'familyCancelInvite',
      active ? 'familyLeaveConfirm' : 'familyCancelConfirm') && uid === account) {
      action(() => removeFamily(account, id));
    }
  });
  window.addEventListener('hashchange', openInvite);

  return {
    start, stop, render, isActive, isCombined, sharedEntries, peerFolderAccess,
    isLoadingShared: () => peerLoading,
    remove: (account) => removeFamily(account),
    setCurrency: (code) => {
      if (isActive()) updateSharing(uid, link.familyId, { currency: code }).catch((error) => {
        console.error('[family] currency update failed:', error);
      });
    },
  };
}
