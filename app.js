import { auth } from './firebase-config.js?v=2';
import {
  onAuthStateChanged, signInWithPopup, signOut, GoogleAuthProvider, reauthenticateWithPopup, deleteUser,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { db } from './firebase-config.js?v=2';
import {
  collection, doc, query, orderBy, onSnapshot, addDoc, updateDoc, deleteDoc, setDoc, serverTimestamp, writeBatch, getDocs,
  getDocsFromServer, where,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { translations, MONTH_NAMES, MONTH_NAMES_GENITIVE, FIXED_FOLDER_LABELS } from './i18n.js?v=9';
import { setupFamily } from './family.js?v=4';
import { inviteId, normalizeDisplayName, saveDisplayName, saveFolderChange, DISPLAY_NAME_LIMIT } from './family-data.js?v=3';
import { playLandingMotion, refreshLandingMotion, stopLandingMotion, isLandingMotionRunning } from './landing-motion.js?v=7';
import { setReceiptLines } from './landing-hero.js?v=1';
import { openDialog, setupDialog } from './dialog.js';
import {
  setupBanks, startBankSubscriptions, stopBankSubscriptions, renderBanks, disconnectAllBanks, ICON_BANK,
} from './bank.js';
import { learnFolderRule, rekeyFolderRules } from './merchant.js';

let currentUser = null;
let family;
let automaticNameUid = '';
let activeTab = 'add';
let reportSource = 'personal';

function automaticName(user) {
  return normalizeDisplayName(user.displayName || user.email?.split('@')[0]) || t('accountDefaultName');
}

function showLoginScreen() {
  showLanding();
  document.getElementById('app-header').hidden = true;
  document.querySelector('main').hidden = true;
  document.querySelector('.tab-bar').hidden = true;
  document.getElementById('sign-out-btn').hidden = true;
}

function showApp() {
  hideLanding();
  document.getElementById('app-header').hidden = false;
  document.querySelector('main').hidden = false;
  document.querySelector('.tab-bar').hidden = false;
  document.getElementById('sign-out-btn').hidden = false;
  updateAppChrome();
}

function startDataSubscriptions() {
  const joiningFamily = Boolean(inviteId());
  const uid = currentUser.uid;
  const entriesQuery = query(collection(db, 'users', currentUser.uid, 'entries'), orderBy('createdAt'));
  entriesUnsub = onSnapshot(entriesQuery, (snapshot) => {
    entries = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
    render();
    renderSettingsFolders();
    family?.render();
    if (!document.getElementById('reports-screen').hidden) renderReports();
  }, (err) => console.error('[entries] subscription failed:', err));

  const profileRef = doc(db, 'users', currentUser.uid);
  profileUnsub = onSnapshot(profileRef, (snap) => {
    if (currentUser?.uid !== uid) return;
    if (!snap.exists()) {
      setDoc(profileRef, {
        customFolders: [], storesByFolder: {}, removedDefaultStores: {},
        language: profileData.language || 'en', theme: 'light', onboardingDone: false,
        displayName: automaticName(currentUser),
      }, { merge: true }).catch((err) => console.error('[profile] init failed:', err));
      return;
    }
    const data = snap.data();
    profileData = {
      customFolders: data.customFolders || [],
      storesByFolder: data.storesByFolder || {},
      removedDefaultStores: data.removedDefaultStores || {},
      language: data.language || 'en',
      theme: data.theme || 'light',
      style: STYLES.includes(data.style) ? data.style : 'classic',
      photo: typeof data.photo === 'string' ? data.photo : '',
      displayName: normalizeDisplayName(data.displayName),
      currency: CURRENCIES.includes(data.currency) ? data.currency : DEFAULT_CURRENCY,
      budgets: data.budgets && typeof data.budgets === 'object' ? data.budgets : {},
      bankFolderRules: data.bankFolderRules && typeof data.bankFolderRules === 'object' ? data.bankFolderRules : {},
      onboardingDone: data.onboardingDone,
    };
    if (!allFolders().includes(selectedFolder)) selectedFolder = FIXED_FOLDERS[0];
    applyTranslations();
    applyTheme();
    renderAccount();
    refreshCurrencyPrefixes();
    renderSettingsFolders();
    renderFolderTabs();
    refreshAllStoreSelects();
    render();
    if (!document.getElementById('manage-stores-screen').hidden) renderManageStores();
    if (!document.getElementById('reports-screen').hidden) renderReports();
    if (automaticNameUid !== uid && (data.nameSetupPending === true || typeof data.displayName !== 'string')) {
      automaticNameUid = uid;
      saveDisplayName(uid, automaticName(currentUser)).catch((error) => console.error('[profile] initial name failed:', error));
    }
    if (data.onboardingDone === false && !joiningFamily && !family?.isActive()) startOnboarding();
  }, (err) => console.error('[profile] subscription failed:', err));

  startBankSubscriptions(currentUser.uid);
}

function stopDataSubscriptions() {
  if (entriesUnsub) { entriesUnsub(); entriesUnsub = null; }
  if (profileUnsub) { profileUnsub(); profileUnsub = null; }
  stopBankSubscriptions();
  finishOnboarding({ restore: false });
  document.getElementById('user-guide').close();
  automaticNameUid = '';
  entries = [];
  profileData = visitorProfile();
  selectedFolder = FIXED_FOLDERS[0];
  peerHistoryFolder = null;
  applyTranslations();
  applyTheme();
  render();
  renderFolderTabs();
  refreshAllStoreSelects();
  if (!document.getElementById('manage-stores-screen').hidden) closeManageStores();
  if (!document.getElementById('reports-screen').hidden) switchTab('add');
}

// Who is signed in, shown in the sidebar above the sign-out button.
// The photo is the one uploaded here, else the Google account's, else the name's first letter.
function renderAccount() {
  const block = document.getElementById('sidebar-account');
  block.hidden = !currentUser;
  if (!currentUser) return;
  const displayName = profileData.displayName || currentUser.displayName;
  const name = displayName || currentUser.email || '';
  document.getElementById('account-name').textContent = name;
  document.getElementById('account-email').textContent = displayName ? (currentUser.email || '') : '';
  document.getElementById('account-initial').textContent = name.trim().charAt(0).toUpperCase();

  const photoSrc = profileData.photo || currentUser.photoURL || '';
  const photo = document.getElementById('account-photo');
  if (photoSrc && photo.getAttribute('src') !== photoSrc) photo.src = photoSrc;
  photo.hidden = !photoSrc;
  document.getElementById('account-initial').hidden = Boolean(photoSrc);

  const change = document.getElementById('account-photo-change');
  change.dataset.i18n = photoSrc ? 'accountPhotoChange' : 'accountPhotoAdd';
  change.textContent = t(change.dataset.i18n);
  document.getElementById('account-photo-remove').hidden = !profileData.photo;
}

async function editDisplayName() {
  const user = currentUser;
  if (!user) return;
  const result = await openDialog({
    title: t('accountNameEdit'),
    message: t('accountNameHint'),
    fields: [{
      name: 'displayName',
      label: t('accountNameLabel'),
      value: profileData.displayName || '',
      maxlength: DISPLAY_NAME_LIMIT,
    }],
    confirmLabel: t('accountNameSave'),
    cancelLabel: t('dialogCancel'),
  });
  if (currentUser?.uid !== user.uid || !result) return;
  try {
    await saveDisplayName(user.uid, normalizeDisplayName(result.displayName));
    if (currentUser?.uid === user.uid) showToast(t('accountNameSaved'), 'success');
  } catch (error) {
    console.error('[profile] name update failed:', error);
    if (currentUser?.uid === user.uid) showToast(t('accountNameFailed'), 'warn');
  }
}

// Uploaded photos are cropped to a square and shrunk, so they fit in the profile document (Firestore caps it at 1 MB).
const PHOTO_SIZE = 256;
const PHOTO_MAX_CHARS = 200000;

async function photoToDataUrl(file) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = PHOTO_SIZE;
  canvas.height = PHOTO_SIZE;
  canvas.getContext('2d').drawImage(
    bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE,
  );
  bitmap.close();
  let url = canvas.toDataURL('image/jpeg', 0.85);
  if (url.length > PHOTO_MAX_CHARS) url = canvas.toDataURL('image/jpeg', 0.6);
  return url;
}

function setPhoto(photo) {
  profileData = { ...profileData, photo };
  renderAccount();
  saveProfileFields({ photo: photo || null });
}

function openPhotoDialog() {
  if (!currentUser) return;
  document.getElementById('account-photo-error').hidden = true;
  document.getElementById('photo-dialog').hidden = false;
  document.getElementById('photo-dialog-pick').focus();
}

function closePhotoDialog() {
  document.getElementById('photo-dialog').hidden = true;
  document.getElementById('photo-drop').classList.remove('dragging');
}

async function usePhotoFile(file) {
  const dialog = document.querySelector('.photo-dialog');
  const errorEl = document.getElementById('account-photo-error');
  const pickBtn = document.getElementById('photo-dialog-pick');
  errorEl.hidden = true;
  dialog.classList.add('busy');
  pickBtn.disabled = true;
  try {
    if (!file || !file.type.startsWith('image/')) throw new Error(`not an image: ${file && file.type}`);
    setPhoto(await photoToDataUrl(file));
    closePhotoDialog();
  } catch (err) {
    console.error('[account] photo failed:', err);
    errorEl.textContent = t('accountPhotoError');
    errorEl.hidden = false;
  } finally {
    dialog.classList.remove('busy');
    pickBtn.disabled = false;
  }
}

function setupAccountPhoto() {
  const input = document.getElementById('account-photo-input');
  const backdrop = document.getElementById('photo-dialog');
  const drop = document.getElementById('photo-drop');

  // A Google photo that fails to load (offline, blocked) falls back to the initial.
  document.getElementById('account-photo').addEventListener('error', (e) => {
    e.target.hidden = true;
    document.getElementById('account-initial').hidden = false;
  });

  document.getElementById('account-avatar-btn').addEventListener('click', openPhotoDialog);
  document.getElementById('account-photo-change').addEventListener('click', openPhotoDialog);
  document.getElementById('photo-dialog-close').addEventListener('click', closePhotoDialog);
  document.getElementById('photo-dialog-pick').addEventListener('click', () => input.click());
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closePhotoDialog(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !backdrop.hidden) closePhotoDialog(); });

  input.addEventListener('change', () => {
    const file = input.files[0];
    input.value = '';
    if (file) usePhotoFile(file);
  });

  // Drag and drop. Anywhere in the dialog swallows the drop, so a near miss never opens the image in the tab.
  let dragDepth = 0;
  drop.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth += 1; drop.classList.add('dragging'); });
  drop.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) drop.classList.remove('dragging'); });
  backdrop.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = drop.contains(e.target) ? 'copy' : 'none'; });
  backdrop.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    drop.classList.remove('dragging');
    if (drop.contains(e.target)) usePhotoFile(e.dataTransfer.files[0]);
  });

  document.getElementById('account-photo-remove').addEventListener('click', () => setPhoto(''));
}

function signInWithGoogle() {
  const errorEl = document.getElementById('login-error');
  errorEl.hidden = true;
  signInWithPopup(auth, new GoogleAuthProvider()).catch((err) => {
    console.error('[auth] sign-in failed:', err);
    errorEl.textContent = t('signInError');
    errorEl.hidden = false;
  });
}

// Signed-in users press "Start" on the home page: take them straight to adding expenses.
function startFromLanding() {
  hideLanding();
  switchTab('add');
}

function setupAuth() {
  document.querySelectorAll('.landing-cta').forEach((btn) => {
    btn.addEventListener('click', () => (currentUser ? startFromLanding() : signInWithGoogle()));
  });

  document.getElementById('sign-out-btn').addEventListener('click', () => {
    signOut(auth).catch((err) => console.error('[auth] sign-out failed:', err));
  });

  onAuthStateChanged(auth, (user) => {
    if (!user || (currentUser && currentUser.uid !== user.uid)) {
      currentUser = null;
      family?.stop();
      stopDataSubscriptions();
    }
    currentUser = user;
    renderAccount();
    if (user) {
      showApp();
      startDataSubscriptions();
      family?.start(user.uid);
    } else {
      showLoginScreen();
    }
  });
}

const CUSTOM_STORES_KEY = 'expenseTracker.customStores';

const FIXED_FOLDERS = ['Продукти', "Обов'язкові платежі", 'Інше'];
const DEFAULT_STORES_BY_FOLDER = { 'Продукти': ['Walmart', 'Dollarama', 'Freshco', 'Costco'] };

function t(key) {
  const lang = profileData.language || 'en';
  return (translations[lang] && translations[lang][key]) || translations.en[key] || key;
}

function folderLabel(folderName) {
  const lang = profileData.language || 'en';
  const entry = FIXED_FOLDER_LABELS[folderName];
  return entry ? (entry[lang] || entry.en) : folderName;
}

function applyTranslations() {
  const lang = profileData.language || 'en';
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  document.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
    el.setAttribute('aria-label', t(el.dataset.i18nAriaLabel));
  });
  document.title = t('appTitle');
  document.getElementById('settings-account-name').textContent = profileData.displayName || t('accountNameMissing');
  updateDateFieldLabel();
  updateSidebarSelection();
  renderSettingsFolders();
  renderBanks();
  refreshCurrencyPrefixes();
  renderLandingDemo();
  family?.render();
  // The privacy and terms pages open in the interface language
  document.querySelectorAll('a[href^="privacy.html"], a[href^="terms.html"]').forEach((a) => {
    a.href = `${a.getAttribute('href').split('?')[0]}?lang=${lang}`;
  });
}

// Visual styles defined in themes.css; each works with both the light and the dark theme.
const STYLES = ['classic', 'bank', 'minimal', 'ledger', 'graphite', 'nordic', 'sunny'];

function applyTheme() {
  document.documentElement.dataset.theme = profileData.theme || 'light';
  document.documentElement.dataset.style = profileData.style || 'classic';
  updateSidebarSelection();
  refreshLandingMotion();
  updateAppChrome();
}

// The tab icon, the home-screen icon and the browser's title bar follow the chosen style and theme:
// the icon is the receipt mark on the style's accent, the bar takes the colour of whatever sits at the top.
const ICON_GLYPH = '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>';
let appIconColors = '';
let colorProbeCtx = null;

// Any CSS colour (including color-mix and var()) as #rrggbb, which every browser accepts for theme-color.
function cssColorToHex(color) {
  if (!colorProbeCtx) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    colorProbeCtx = canvas.getContext('2d', { willReadFrequently: true });
  }
  colorProbeCtx.clearRect(0, 0, 1, 1);
  colorProbeCtx.fillStyle = '#000';
  colorProbeCtx.fillStyle = color;
  colorProbeCtx.fillRect(0, 0, 1, 1);
  const [r, g, b] = colorProbeCtx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

// Resolves a token as seen by `el` (the home page re-points the app's tokens at its night stage).
function tokenColor(el, token) {
  const probe = document.createElement('span');
  probe.style.cssText = `position:absolute;visibility:hidden;color:var(${token})`;
  el.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return cssColorToHex(color);
}

function appIconSvg(fill, ink, { rounded, inset }) {
  const scale = (32 - inset * 2) / 24;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">`
    + `<rect width="32" height="32"${rounded ? ' rx="7"' : ''} fill="${fill}"/>`
    + `<g transform="translate(${inset} ${inset}) scale(${scale})" fill="none" stroke="${ink}" stroke-width="2.3" `
    + `stroke-linecap="round" stroke-linejoin="round">${ICON_GLYPH}</g></svg>`;
}

function svgToPng(svg, size) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      canvas.getContext('2d').drawImage(img, 0, 0, size, size);
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = reject;
    img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  });
}

function setHeadLink(rel, href, attrs = {}) {
  let link = document.head.querySelector(`link[rel="${rel}"][data-themed]`);
  if (!link) {
    link = document.createElement('link');
    link.rel = rel;
    link.dataset.themed = '';
    document.head.appendChild(link);
  }
  Object.entries(attrs).forEach(([k, v]) => link.setAttribute(k, v));
  link.href = href;
}

function topBarColor() {
  const landing = document.getElementById('landing-screen');
  if (landing && !landing.hidden) return tokenColor(landing, '--stage');
  const header = document.getElementById('app-header');
  if (header && !header.hidden && getComputedStyle(header).backgroundColor !== 'rgba(0, 0, 0, 0)') {
    return tokenColor(header, '--surface');
  }
  return tokenColor(document.body, '--bg');
}

// The installed app's icon and splash colours come from the manifest, so each style and theme has its own
// (built by scripts/build-theme-icons.mjs). The inline script in index.html picks the last one before this loads.
const MANIFEST_VERSION = 1;
const LOOK_KEY = 'trackfinance-look';

function updateManifest() {
  const { style, theme } = document.documentElement.dataset;
  const look = `${style}-${theme}`;
  if (!STYLES.includes(style) || !['light', 'dark'].includes(theme)) return;
  let stored = null;
  try { stored = localStorage.getItem(LOOK_KEY); } catch { /* storage blocked */ }
  // Until someone signs in, keep the look of whoever installed the app on this device.
  if (!currentUser && stored) return;
  if (currentUser && stored !== look) {
    try { localStorage.setItem(LOOK_KEY, look); } catch { /* storage blocked */ }
  }
  const link = document.querySelector('link[rel="manifest"]');
  const href = `manifests/${look}.json?v=${MANIFEST_VERSION}`;
  if (link && link.getAttribute('href') !== href) link.setAttribute('href', href);
}

function updateAppChrome() {
  if (!document.body) return;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', topBarColor());
  updateManifest();

  const accent = tokenColor(document.body, '--accent');
  const ink = tokenColor(document.body, '--accent-ink');
  const colors = `${accent}|${ink}`;
  if (colors === appIconColors) return;
  appIconColors = colors;

  // One themed icon replaces the static purple ones; it starts as SVG and becomes a PNG for browsers without SVG favicons.
  document.head.querySelectorAll('link[rel="icon"]:not([data-themed])').forEach((l) => l.remove());
  const tabSvg = appIconSvg(accent, ink, { rounded: true, inset: 4.48 });
  setHeadLink('icon', `data:image/svg+xml,${encodeURIComponent(tabSvg)}`, { type: 'image/svg+xml' });
  svgToPng(tabSvg, 64).then((png) => {
    if (appIconColors === colors) setHeadLink('icon', png, { type: 'image/png' });
  }).catch(() => {});

  // iOS rounds the home-screen icon itself, so this one is a full square with a smaller mark.
  document.head.querySelectorAll('link[rel="apple-touch-icon"]:not([data-themed])').forEach((l) => l.remove());
  svgToPng(appIconSvg(accent, ink, { rounded: false, inset: 8 }), 180).then((png) => {
    if (appIconColors === colors) setHeadLink('apple-touch-icon', png);
  }).catch(() => {});
}

// The mobile header is a solid bar and the desktop one is transparent, so the title bar colour depends on width.
window.addEventListener('resize', () => {
  clearTimeout(updateAppChrome.timer);
  updateAppChrome.timer = setTimeout(updateAppChrome, 150);
});

// Signed-out visitors have no profile yet: use the language they picked on the home page, else the browser's.
// What a signed-out visitor sees: the home page always opens in English in the Graphite style.
// The language and style buttons on the page still switch it for the rest of the visit.
function visitorProfile() {
  return { customFolders: [], storesByFolder: {}, removedDefaultStores: {}, language: 'en', theme: 'light', style: 'graphite' };
}

function showLanding() {
  const landing = document.getElementById('landing-screen');
  const alreadyShown = !landing.hidden && isLandingMotionRunning();
  landing.hidden = false;
  updateLandingMode();
  updateAppChrome();
  // The page is open from the first paint; the auth check that follows must not restart its intro.
  if (alreadyShown) return;
  landing.scrollTop = 0;
  playLandingMotion({ formatAmount });
}

function hideLanding() {
  stopLandingMotion();
  document.getElementById('landing-screen').hidden = true;
  updateAppChrome();
}

// Signed-in users reach the home page from the sidebar, so its buttons lead back into the app.
function updateLandingMode() {
  const signedIn = Boolean(currentUser);
  document.getElementById('landing-screen').classList.toggle('signed-in', signedIn);
  document.querySelectorAll('.landing-cta').forEach((btn) => {
    const label = btn.querySelector('.landing-cta-label');
    const signInKey = btn.classList.contains('landing-nav-cta') ? 'landingNavSignIn' : 'signInButton';
    label.dataset.i18n = signedIn ? 'landingStart' : signInKey;
    label.textContent = t(label.dataset.i18n);
  });
}

// The hero's endless receipt: a few weeks of purchases up to today, so it never looks stale.
// Oldest first: the paper prints in this order, so the newest day ends up on top, nearest the printer.
function landingReceiptLines(today) {
  const shops = [['Costco', 86.4], ['Walmart', 23.15], ['Freshco', 41.8], ['Dollarama', 12.5], ['Tim Hortons', 6.75],
    ['Shoppers', 18.9], ['Costco', 154.3], ['Hydro One', 72.4], ['Walmart', 9.99], ['Freshco', 27.35], ['Rogers', 65], ['Dollarama', 8.25]];
  const lines = [{ kind: 'brand', left: 'TrackFinance' }];
  let next = 0;
  for (let back = 12; back >= 0; back--) {
    const date = new Date(today.year, today.month - 1, today.day - back * 2);
    const rows = Array.from({ length: 1 + ((back * 5) % 3) }, () => shops[next++ % shops.length]);
    const sum = rows.reduce((total, [, amount]) => total + amount, 0);
    lines.push({ kind: 'gap' });
    // On paper a day's rows hang below its date line, so they are printed before it.
    rows.slice().reverse().forEach(([store, amount]) => lines.push({ kind: 'row', left: store, right: formatAmount(amount) }));
    lines.push({ kind: 'day', left: formatFullDate(date.getDate(), date.getMonth() + 1, date.getFullYear()), right: formatAmount(sum) });
  }
  return lines;
}

function renderLandingDemo() {
  const today = todayDate();
  document.getElementById('landing-demo-month').textContent = MONTH_NAMES[profileData.language || 'en'][today.month - 1];
  setReceiptLines(landingReceiptLines(today));

  // Folder shares for the reports tile; they add up to the receipt's monthly total.
  const shares = [[FIXED_FOLDERS[0], 744.8], [FIXED_FOLDERS[1], 398.2], [FIXED_FOLDERS[2], 141.6]];
  const grandTotal = shares.reduce((sum, [, amount]) => sum + amount, 0);
  document.getElementById('landing-demo-report').innerHTML = `
    <div class="bento-report-head"><span>${escapeHtml(MONTH_NAMES[profileData.language || 'en'][today.month - 1])} ${today.year}</span>${formatAmount(grandTotal)}</div>
    ${shares.map(([folder, amount]) => `
      <div class="bento-bar-row">
        <div class="bento-bar-label"><span>${escapeHtml(folderLabel(folder))}</span><span>${formatAmount(amount)}</span></div>
        <div class="bento-bar"><span style="width: ${Math.round((amount / grandTotal) * 100)}%"></span></div>
      </div>`).join('')}`;

  const folderChips = FIXED_FOLDERS.map((folder, i) => `<span class="bento-chip folder${i === 0 ? ' selected' : ''}">${escapeHtml(folderLabel(folder))}</span>`);
  const storeChips = ['Costco', 'Walmart', 'Freshco', 'Dollarama'].map((store) => `<span class="bento-chip">${store}</span>`);
  document.getElementById('landing-demo-chips').innerHTML = [
    ...folderChips,
    `<span class="bento-chip add">+ ${escapeHtml(t('addFolderChip'))}</span>`,
    ...storeChips,
  ].join('');

  // Bank panel: card purchases arriving already sorted into folders.
  const bankRows = [['Tim Hortons', 6.75, FIXED_FOLDERS[2]], ['Freshco', 41.8, FIXED_FOLDERS[0]], ['Hydro One', 72.4, FIXED_FOLDERS[1]]];
  document.getElementById('landing-demo-bank').innerHTML = `
    <div class="bank-card"><span class="bank-card-chip"></span><span class="bank-card-num">&bull;&bull;&bull;&bull; 4021</span></div>
    ${bankRows.map(([store, amount, folder]) => `
      <div class="bank-row">
        <span class="bank-row-store">${store}</span>
        <span class="bank-row-folder">${escapeHtml(folderLabel(folder))}</span>
        <span class="bank-row-amount">${formatAmount(amount)}</span>
      </div>`).join('')}`;

  // Till tape: purchases and what the app promises, each set doubled so the loop is seamless.
  const tapeMark = '<svg class="mq-sep" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M9 8h6M9 12h6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';
  const tape = [['Costco', 86.4, 'landingFactFree'], ['Walmart', 23.15, 'landingFactOffline'], ['Freshco', 41.8, 'landingFactSync']]
    .map(([store, amount, key]) => `<span class="mq-item">${store}</span><span class="mq-item amount">${formatAmount(amount)}</span>${tapeMark}<span class="mq-item">${escapeHtml(t(key))}</span>${tapeMark}`)
    .join('');
  document.getElementById('landing-marquee').innerHTML = tape + tape;

  document.getElementById('landing-demo-total').textContent = formatAmount(grandTotal);
  document.getElementById('landing-demo-total').dataset.value = String(grandTotal);
  refreshLandingMotion();
}

let profileData = visitorProfile();
let profileUnsub = null;

function allFolders() {
  return [...FIXED_FOLDERS, ...profileData.customFolders];
}

function storesForFolder(folder) {
  const custom = profileData.storesByFolder[folder] || [];
  const defaults = DEFAULT_STORES_BY_FOLDER[folder] || [];
  const removed = profileData.removedDefaultStores[folder] || [];
  return [...defaults.filter((d) => !removed.includes(d)), ...custom];
}

function saveProfileFields(fields) {
  if (!currentUser) return;
  updateDoc(doc(db, 'users', currentUser.uid), fields).catch((err) => console.error('[profile] update failed:', err));
}

function removeStoreFromFolder(folder, store) {
  const storesByFolder = { ...profileData.storesByFolder };
  if (storesByFolder[folder]) {
    storesByFolder[folder] = storesByFolder[folder].filter((s) => s !== store);
  }
  const updates = { storesByFolder };
  const defaults = DEFAULT_STORES_BY_FOLDER[folder] || [];
  if (defaults.includes(store)) {
    const removedDefaultStores = { ...profileData.removedDefaultStores };
    removedDefaultStores[folder] = [...new Set([...(removedDefaultStores[folder] || []), store])];
    updates.removedDefaultStores = removedDefaultStores;
  }
  profileData = { ...profileData, ...updates };
  saveProfileFields(updates);
}

function addStoreToFolder(folder, store) {
  const storesByFolder = { ...profileData.storesByFolder };
  storesByFolder[folder] = storesByFolder[folder] ? [...storesByFolder[folder]] : [];
  if (!storesByFolder[folder].includes(store)) {
    storesByFolder[folder].push(store);
  }
  profileData = { ...profileData, storesByFolder };
  saveProfileFields({ storesByFolder });
}

function getCurrentMonthYear() {
  const now = new Date();
  return { month: now.getMonth() + 1, year: now.getFullYear() };
}

let entries = [];
let entriesUnsub = null;
let selectedFolder = FIXED_FOLDERS[0];
let peerHistoryFolder = null;

// Amounts are stored as plain numbers; the currency only changes how they are shown.
const CURRENCIES = ['UAH', 'USD', 'EUR', 'PLN', 'GBP', 'CAD'];
const DEFAULT_CURRENCY = 'USD';
const NUMBER_LOCALES = { uk: 'uk-UA', en: 'en-US', ru: 'ru-RU' };
const amountFormatters = new Map();

function amountFormatter(currency = profileData.currency || DEFAULT_CURRENCY) {
  const locale = NUMBER_LOCALES[profileData.language] || 'en-US';
  const key = `${locale}|${currency}`;
  if (!amountFormatters.has(key)) {
    amountFormatters.set(key, new Intl.NumberFormat(locale, {
      style: 'currency', currency, currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2,
    }));
  }
  return amountFormatters.get(key);
}

function formatAmount(n) {
  return amountFormatter().format(n);
}

function currencySymbol(currency) {
  const part = amountFormatter(currency).formatToParts(0).find((p) => p.type === 'currency');
  return part ? part.value : currency;
}

// Amount typed by the user: accepts "12.5", "12,50" and spaces as thousands separators.
function parseAmount(raw) {
  const value = Number(String(raw).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : NaN;
}

function refreshCurrencyPrefixes() {
  const symbol = currencySymbol();
  document.querySelectorAll('.amount-prefix').forEach((el) => { el.textContent = symbol; });
}

function setCurrency(currency) {
  profileData = { ...profileData, currency };
  saveProfileFields({ currency });
  family?.setCurrency(currency);
  refreshCurrencyPrefixes();
  updateSidebarSelection();
  render();
  renderSettingsBudgets();
  renderLandingDemo();
  if (!document.getElementById('reports-screen').hidden) renderReports();
}

const ICON_EDIT = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const ICON_REPEAT = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M17 3l3 3-3 3M4 11V9a3 3 0 0 1 3-3h13M7 21l-3-3 3-3M20 13v2a3 3 0 0 1-3 3H4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_MORE = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor"><circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/></svg>';
const ICON_DELETE = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let listSortMode = 'date';

function groupEntriesByDay(list) {
  const map = new Map();
  list.forEach((entry, idx) => {
    const key = `${entry.year}-${entry.month}-${entry.day}`;
    if (!map.has(key)) {
      map.set(key, { day: entry.day, month: entry.month, year: entry.year, entries: [], maxIndex: idx });
    }
    const block = map.get(key);
    block.entries.push(entry);
    block.maxIndex = Math.max(block.maxIndex, idx);
  });
  return [...map.values()];
}

function historyView() {
  const shared = Boolean(family?.isActive() && (activeTab === 'family' || (activeTab === 'add' && family.isCombined())));
  const source = shared ? family.sharedEntries() : entries;
  const folders = new Set(allFolders());
  if (shared) {
    source.forEach((entry) => {
      if (entry.fromPeer && typeof entry.folder === 'string' && entry.folder) folders.add(entry.folder);
    });
  }
  const folder = shared && folders.has(peerHistoryFolder) ? peerHistoryFolder : selectedFolder;
  return { shared, source, folders: [...folders], folder };
}

function render() {
  const { month, year } = getCurrentMonthYear();
  const hasFamily = Boolean(family?.isActive());
  const view = historyView();
  const { shared, source, folder } = view;
  renderFolderTabs(false, view);
  document.getElementById('month-name').textContent = MONTH_NAMES[profileData.language || 'en'][month - 1];
  document.getElementById('summary-folder').textContent = folderLabel(folder);
  document.getElementById('entry-form-title').textContent = folder === selectedFolder
    ? t('newExpenseTitle') : tf('newExpenseInFolder', { folder: folderLabel(selectedFolder) });
  document.getElementById('empty-state-title').textContent = t(shared ? 'familyNoShared' : 'emptyState');
  document.getElementById('empty-state-hint').hidden = Boolean(shared);
  document.getElementById('receipt-title').textContent = t(hasFamily ? expenseTabTitle() : 'listHeaderTitle');
  const sharedStatus = document.getElementById('family-shared-status');
  const denied = shared && FIXED_FOLDERS.includes(folder) && family.peerFolderAccess(folder) === false;
  const status = denied ? 'familyFolderNoAccess' : shared && family.isLoadingShared() ? 'familyLoading' : '';
  sharedStatus.hidden = !status;
  sharedStatus.textContent = status ? t(status) : '';

  const timestamp = (entry) => entry.createdAt?.seconds || 0;
  const visibleEntries = source.filter((entry) => entry.folder === folder);
  if (shared) visibleEntries.sort((a, b) => timestamp(a) - timestamp(b));

  const monthEntries = visibleEntries.filter((e) => e.month === month && e.year === year);
  const total = monthEntries.reduce((sum, e) => sum + e.amount, 0);
  document.getElementById('monthly-total').textContent = hasFamily ? formatPersonalTotal(monthEntries) : formatAmount(total);
  const limit = shared ? 0 : folderBudget(folder);
  const meter = document.getElementById('budget-meter');
  meter.hidden = !limit;
  meter.innerHTML = limit ? budgetMeterHtml(total, limit) : '';

  const blocks = groupEntriesByDay(visibleEntries);
  blocks.sort((a, b) => {
    if (listSortMode === 'order') return b.maxIndex - a.maxIndex;
    if (a.year !== b.year) return b.year - a.year;
    if (a.month !== b.month) return b.month - a.month;
    return b.day - a.day;
  });

  const list = document.getElementById('entries-list');
  const emptyState = document.getElementById('empty-state');
  list.innerHTML = '';

  if (blocks.length === 0) {
    emptyState.hidden = !sharedStatus.hidden;
    return;
  }
  emptyState.hidden = true;

  blocks.forEach((block) => {
    const blockEl = document.createElement('div');
    blockEl.className = 'day-block';

    const header = document.createElement('div');
    header.className = 'day-block-header';
    const dayTotal = block.entries.reduce((sum, e) => sum + e.amount, 0);
    header.innerHTML = `
      <span>${escapeHtml(formatFullDate(block.day, block.month, block.year))}</span>
      <span class="day-block-total">${hasFamily ? formatPersonalTotal(block.entries) : formatAmount(dayTotal)}</span>
    `;
    blockEl.appendChild(header);

    block.entries
      .slice()
      .reverse()
      .forEach((entry) => {
        const row = document.createElement('div');
        row.className = 'entry-row';
        const mayEdit = !shared || !entry.fromPeer;
        if (mayEdit) row.dataset.id = entry.id;
        const detail = [
          shared && entry.author ? tf('familyAuthor', { name: entry.author }) : '',
          entry.note,
        ].filter(Boolean).join(' · ');
        row.innerHTML = `
          <div class="entry-main">
            ${entry.recurringId ? `<span class="entry-recurring" title="${escapeHtml(t('recurringBadge'))}" aria-label="${escapeHtml(t('recurringBadge'))}">${ICON_REPEAT}</span>` : ''}
            ${entry.source === 'bank' ? `<span class="entry-recurring" title="${escapeHtml(t('bankBadge'))}" aria-label="${escapeHtml(t('bankBadge'))}">${ICON_BANK}</span>` : ''}
            <span class="entry-store">${escapeHtml(entry.store)}</span>
            ${entry.currency && entry.currency !== (profileData.currency || DEFAULT_CURRENCY) ? `<span class="entry-currency">${escapeHtml(entry.currency)}</span>` : ''}
          </div>
          <span class="entry-amount">${hasFamily ? amountFormatter(personalCurrency(entry)).format(entry.amount) : formatAmount(entry.amount)}</span>
          ${mayEdit ? entryActionsHtml() : ''}
          ${detail ? `<p class="entry-note${shared ? ' family-author' : ''}">${escapeHtml(detail)}</p>` : ''}
        `;
        blockEl.appendChild(row);
      });

    list.appendChild(blockEl);
  });
}

function entryActionsHtml() {
  return `
    <div class="entry-actions">
      <button type="button" class="edit-btn" aria-label="${escapeHtml(t('editAria'))}" title="${escapeHtml(t('editAria'))}">${ICON_EDIT}</button>
      <details class="entry-menu">
        <summary aria-label="${escapeHtml(t('entryMore'))}" title="${escapeHtml(t('entryMore'))}">${ICON_MORE}</summary>
        <div class="entry-menu-options">
          <button type="button" class="entry-menu-delete" data-entry-action="delete">${escapeHtml(t('deleteButton'))}</button>
          <button type="button" data-entry-action="duplicate">${escapeHtml(t('entryDuplicateFolder'))}</button>
          <button type="button" data-entry-action="move">${escapeHtml(t('entryMoveFolder'))}</button>
        </div>
      </details>
    </div>`;
}

function personalCurrency(entry) {
  return /^[A-Z]{3}$/.test(entry.currency || '') ? entry.currency : profileData.currency || DEFAULT_CURRENCY;
}

function formatPersonalTotal(list) {
  if (!list.length) return formatAmount(0);
  const totals = sumBy(list, personalCurrency);
  return [...totals].map(([currency, amount]) =>
    amountFormatter(currency).format(amount) + (totals.size > 1 ? ' ' + currency : '')).join(' · ');
}

function setupSortToggle() {
  document.getElementById('sort-toggle-btn').addEventListener('click', () => {
    listSortMode = listSortMode === 'date' ? 'order' : 'date';
    const btn = document.getElementById('sort-toggle-btn');
    btn.dataset.i18n = listSortMode === 'date' ? 'sortByDate' : 'sortByOrder';
    btn.textContent = t(btn.dataset.i18n);
    render();
  });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function daysInMonth(month, year) {
  return new Date(year, month, 0).getDate();
}

const STORE_OPTION_SENTINEL = '__add_custom__';
const MONTHS_BACK_LIMIT = 20;

function formatFullDate(day, month, year) {
  const lang = profileData.language || 'en';
  return `${day} ${MONTH_NAMES_GENITIVE[lang][month - 1]} ${year}`;
}

function todayDate() {
  const now = new Date();
  return { day: now.getDate(), month: now.getMonth() + 1, year: now.getFullYear() };
}

function addMonths(month, year, delta) {
  const d = new Date(year, month - 1 + delta, 1);
  return { month: d.getMonth() + 1, year: d.getFullYear() };
}

function isSameMonth(a, b) {
  return a.month === b.month && a.year === b.year;
}

let selectedDate = todayDate();
let calCursor = { month: selectedDate.month, year: selectedDate.year };

function updateDateFieldLabel() {
  const today = todayDate();
  const label = document.getElementById('date-field-label');
  if (selectedDate.day === today.day && selectedDate.month === today.month && selectedDate.year === today.year) {
    label.textContent = `${t('todayPrefix')}, ${formatFullDate(selectedDate.day, selectedDate.month, selectedDate.year)}`;
  } else {
    label.textContent = formatFullDate(selectedDate.day, selectedDate.month, selectedDate.year);
  }
}

function renderCalendarGrid() {
  const today = todayDate();
  document.getElementById('cal-month-label').textContent = `${MONTH_NAMES[profileData.language || 'en'][calCursor.month - 1]} ${calCursor.year}`;

  const earliest = addMonths(today.month, today.year, -MONTHS_BACK_LIMIT);
  document.getElementById('cal-prev').disabled = isSameMonth(calCursor, earliest);
  document.getElementById('cal-next').disabled = isSameMonth(calCursor, today);

  const grid = document.getElementById('cal-grid');
  grid.innerHTML = '';

  const firstOfMonth = new Date(calCursor.year, calCursor.month - 1, 1);
  const leadingBlanks = (firstOfMonth.getDay() + 6) % 7; // Monday-first offset
  for (let i = 0; i < leadingBlanks; i++) {
    const blank = document.createElement('span');
    blank.className = 'cal-day blank';
    grid.appendChild(blank);
  }

  const totalDays = daysInMonth(calCursor.month, calCursor.year);
  for (let day = 1; day <= totalDays; day++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cal-day';
    btn.textContent = String(day);

    const isFuture = calCursor.year === today.year && calCursor.month === today.month && day > today.day;
    if (isFuture) btn.disabled = true;

    if (calCursor.year === today.year && calCursor.month === today.month && day === today.day) {
      btn.classList.add('today');
    }
    const highlightDate = calendarTarget === 'period-from' ? periodFrom
      : calendarTarget === 'period-to' ? periodTo
      : selectedDate;
    if (calCursor.year === highlightDate.year && calCursor.month === highlightDate.month && day === highlightDate.day) {
      btn.classList.add('selected');
    }

    btn.addEventListener('click', () => {
      const picked = { day, month: calCursor.month, year: calCursor.year };
      if (calendarTarget === 'period-from') {
        periodIsAllTime = false;
        periodFrom = picked;
        updatePeriodFieldLabels();
        renderReports();
      } else if (calendarTarget === 'period-to') {
        periodIsAllTime = false;
        periodTo = picked;
        updatePeriodFieldLabels();
        renderReports();
      } else {
        selectedDate = picked;
        updateDateFieldLabel();
      }
      closeCalendar();
    });

    grid.appendChild(btn);
  }
}

let calendarTarget = 'add'; // 'add' | 'period-from' | 'period-to'

function openCalendar(target) {
  calendarTarget = target || 'add';
  const base = calendarTarget === 'period-from' ? periodFrom
    : calendarTarget === 'period-to' ? periodTo
    : selectedDate;
  calCursor = { month: base.month, year: base.year };
  renderCalendarGrid();
  const backdrop = document.getElementById('calendar-backdrop');
  backdrop.hidden = false;
  requestAnimationFrame(() => backdrop.classList.add('open'));
}

function closeCalendar() {
  const backdrop = document.getElementById('calendar-backdrop');
  backdrop.classList.remove('open');
  setTimeout(() => { backdrop.hidden = true; }, 220);
}

function setupCalendar() {
  document.getElementById('date-field-btn').addEventListener('click', () => openCalendar('add'));
  document.getElementById('calendar-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'calendar-backdrop') closeCalendar();
  });
  document.getElementById('cal-close').addEventListener('click', closeCalendar);
  document.getElementById('cal-prev').addEventListener('click', () => {
    calCursor = addMonths(calCursor.month, calCursor.year, -1);
    renderCalendarGrid();
  });
  document.getElementById('cal-next').addEventListener('click', () => {
    calCursor = addMonths(calCursor.month, calCursor.year, 1);
    renderCalendarGrid();
  });
}

function populateStoreOptions(selectEl) {
  const previousValue = selectEl.value;
  selectEl.innerHTML = '';

  const blank = document.createElement('option');
  blank.value = '';
  blank.textContent = t('storeSelectBlank');
  selectEl.appendChild(blank);

  storesForFolder(selectedFolder).forEach((name) => {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = name;
    selectEl.appendChild(opt);
  });

  const addOpt = document.createElement('option');
  addOpt.value = STORE_OPTION_SENTINEL;
  addOpt.textContent = t('storeSelectAddCustom');
  selectEl.appendChild(addOpt);

  if ([...selectEl.options].some((o) => o.value === previousValue)) {
    selectEl.value = previousValue;
  }
}

function refreshAllStoreSelects() {
  document.querySelectorAll('.row-store').forEach(populateStoreOptions);
}

// Fills in "{name}"-style placeholders in a translated string.
function tf(key, vars) {
  return t(key).replace(/\{(\w+)\}/g, (_, name) => (name in vars ? vars[name] : `{${name}}`));
}

// One-field dialog for a name; resolves with the trimmed name, or null when cancelled.
async function askName({ title, label, value = '', placeholder, confirmLabel, validate }) {
  const result = await openDialog({
    title,
    fields: [{ name: 'name', label, value, placeholder, maxlength: 40 }],
    confirmLabel: confirmLabel || t('dialogSave'),
    cancelLabel: t('dialogCancel'),
    validate: ({ name }) => {
      const trimmed = name.trim();
      if (!trimmed) return t('dialogNameRequired');
      return validate ? validate(trimmed) : '';
    },
  });
  return result ? result.name.trim() : null;
}

async function askConfirm({ title, message, confirmLabel, danger = false }) {
  const result = await openDialog({ title, message, confirmLabel, cancelLabel: t('dialogCancel'), danger });
  return Boolean(result);
}

const sameName = (a, b) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

// A name clashes with a folder by its stored name or by its translated label.
function folderNameTaken(name, except) {
  return allFolders().some((f) => f !== except && (sameName(f, name) || sameName(folderLabel(f), name)));
}

async function promptNewStore(folder) {
  return askName({
    title: t('addStoreTitle'),
    label: t('storeNameLabel'),
    placeholder: t('storeNamePlaceholder'),
    confirmLabel: t('dialogAdd'),
    validate: (name) => (storesForFolder(folder).some((st) => sameName(st, name)) ? t('storeExists') : ''),
  });
}

async function createFolder() {
  const name = await askName({
    title: t('addFolderTitle'),
    label: t('folderNameLabel'),
    placeholder: t('folderNamePlaceholder'),
    confirmLabel: t('dialogAdd'),
    validate: (value) => (folderNameTaken(value) ? t('folderExists') : ''),
  });
  if (!name) return null;
  const customFolders = [...profileData.customFolders, name];
  profileData = { ...profileData, customFolders };
  saveProfileFields({ customFolders });
  renderSettingsFolders();
  return name;
}

let folderTabsKey = '';

function renderFolderTabs(revealSelected = false, view = historyView()) {
  const container = document.getElementById('folder-tabs');
  const key = JSON.stringify([profileData.language, view.folder, view.folders]);
  if (key !== folderTabsKey) {
    folderTabsKey = key;
    const scrollLeft = container.scrollLeft;
    const focused = container.contains(document.activeElement) ? document.activeElement.dataset.folder : null;
    const buttons = view.folders.map((name) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.folder = name;
      btn.className = 'folder-tab' + (name === view.folder ? ' selected' : '');
      btn.setAttribute('aria-pressed', String(name === view.folder));
      btn.textContent = folderLabel(name);
      btn.addEventListener('click', () => switchFolder(name));
      return btn;
    });
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'folder-tab add-folder';
    addBtn.textContent = `+ ${t('addFolderChip')}`;
    addBtn.addEventListener('click', async () => {
      const name = await createFolder();
      if (name) switchFolder(name);
    });
    container.replaceChildren(...buttons, addBtn);
    container.scrollLeft = scrollLeft;
    buttons.find((button) => button.dataset.folder === focused)?.focus({ preventScroll: true });
  }
  if (revealSelected && container.scrollWidth > container.clientWidth) {
    const selectedTab = container.querySelector('.selected');
    if (!selectedTab) return;
    const selected = selectedTab.getBoundingClientRect();
    const strip = container.getBoundingClientRect();
    if (selected.right > strip.right) container.scrollLeft += selected.right - strip.right;
    else if (selected.left < strip.left) container.scrollLeft += selected.left - strip.left;
  }
}

// Settings: the standard folders, then the user's own with rename and delete.
function renderSettingsFolders() {
  renderSettingsBudgets();
  const list = document.getElementById('settings-folders-list');
  if (!list) return;
  list.innerHTML = '';
  allFolders().forEach((folder) => {
    const custom = !FIXED_FOLDERS.includes(folder);
    const count = entries.filter((e) => e.folder === folder).length;
    const row = document.createElement('div');
    row.className = 'settings-folder-row';
    row.innerHTML = `
      <div class="settings-folder-text">
        <span class="settings-folder-name">${escapeHtml(folderLabel(folder))}</span>
        <span class="settings-folder-meta">${escapeHtml(tf('folderEntriesCount', { count }))}</span>
      </div>
      ${custom ? `
        <button type="button" class="icon-btn" data-folder-action="rename" aria-label="${escapeHtml(t('renameAria'))}" title="${escapeHtml(t('renameAria'))}">${ICON_EDIT}</button>
        <button type="button" class="icon-btn" data-folder-action="delete" aria-label="${escapeHtml(t('deleteFolderAria'))}" title="${escapeHtml(t('deleteFolderAria'))}">${ICON_DELETE}</button>`
        : `<span class="settings-folder-badge">${escapeHtml(t('folderStandardBadge'))}</span>`}
    `;
    row.querySelectorAll('[data-folder-action]').forEach((btn) => {
      btn.addEventListener('click', () => (btn.dataset.folderAction === 'rename' ? renameFolder(folder) : deleteFolder(folder)));
    });
    list.appendChild(row);
  });
}

// Keep the folder list, family access and the last batch of expenses in one commit.
async function applyFolderChange(uid, fromFolder, renamedTo, moveTo) {
  const matching = await getDocsFromServer(query(collection(db, 'users', uid, 'entries'), where('folder', '==', fromFolder)));
  const matches = matching.docs.map((entry) => entry.ref);
  const batchLimit = 450;
  let offset = 0;
  while (matches.length - offset > batchLimit) {
    const batch = writeBatch(db);
    matches.slice(offset, offset + batchLimit).forEach((ref) => batch.update(ref, { folder: moveTo }));
    await batch.commit();
    offset += batchLimit;
  }
  await saveFolderChange(uid, fromFolder, renamedTo, (data) => rekeyFolderSettings(fromFolder, renamedTo, data),
    matches.slice(offset), moveTo);
}

// Moves a folder's own stores to its new name, or drops them when toFolder is null.
function rekeyFolderSettings(fromFolder, toFolder, data) {
  const storesByFolder = { ...data.storesByFolder };
  const removedDefaultStores = { ...data.removedDefaultStores };
  const budgets = { ...data.budgets };
  [storesByFolder, removedDefaultStores, budgets].forEach((map) => {
    if (toFolder && map[fromFolder] !== undefined) map[toFolder] = map[fromFolder];
    delete map[fromFolder];
  });
  const bankFolderRules = rekeyFolderRules(data.bankFolderRules || {}, fromFolder, toFolder);
  return { storesByFolder, removedDefaultStores, budgets, bankFolderRules };
}

async function renameFolder(folder) {
  const uid = currentUser?.uid;
  const name = await askName({
    title: t('renameFolderTitle'),
    label: t('folderNameLabel'),
    value: folder,
    validate: (value) => (folderNameTaken(value, folder) ? t('folderExists') : ''),
  });
  if (!name || name === folder || !uid || currentUser?.uid !== uid) return;
  await changeFolder(uid, folder, name, name);
}

// Deleting a folder keeps its expenses: they move to the last standard folder ("Other").
async function deleteFolder(folder) {
  const uid = currentUser?.uid;
  const count = entries.filter((e) => e.folder === folder).length;
  const target = FIXED_FOLDERS[FIXED_FOLDERS.length - 1];
  const ok = await askConfirm({
    title: tf('deleteFolderTitle', { name: folderLabel(folder) }),
    message: count ? tf('deleteFolderMoveMessage', { count, target: folderLabel(target) }) : t('deleteFolderEmptyMessage'),
    confirmLabel: t('deleteButton'),
    danger: true,
  });
  if (!ok || !uid || currentUser?.uid !== uid) return;
  await changeFolder(uid, folder, null, target);
}

async function changeFolder(uid, folder, renamedTo, moveTo) {
  try {
    const selected = selectedFolder === folder;
    await applyFolderChange(uid, folder, renamedTo, moveTo);
    if (selected && currentUser?.uid === uid && (selectedFolder === folder || selectedFolder === FIXED_FOLDERS[0])) {
      switchFolder(renamedTo || FIXED_FOLDERS[0]);
    }
  } catch (error) {
    console.error('[folders] update failed:', error);
    if (currentUser?.uid === uid) showToast(t('folderChangeFailed'), 'warn');
  }
}

// Monthly spending limits per folder: { [folder]: amount }. No entry means no limit.
function folderBudget(folder) {
  const value = (profileData.budgets || {})[folder];
  return value > 0 ? value : 0;
}

const BUDGET_WARN_SHARE = 0.8;
const ICON_WARN = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 4l9 16H3z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M12 10v4M12 17.2v.3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';
const ICON_OVER = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M12 7.5v5.5M12 16.2v.3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';

function budgetStatus(spent, limit) {
  if (spent > limit) return 'over';
  if (spent >= limit * BUDGET_WARN_SHARE) return 'warn';
  return 'ok';
}

// A meter against the limit; the state is spelled out in words and an icon, never by colour alone.
function budgetMeterHtml(spent, limit) {
  const status = budgetStatus(spent, limit);
  const pct = Math.round((spent / limit) * 100);
  const vars = { spent: formatAmount(spent), limit: formatAmount(limit), left: formatAmount(Math.max(0, limit - spent)), over: formatAmount(spent - limit), pct };
  const text = { ok: tf('budgetLeft', vars), warn: tf('budgetWarn', vars), over: tf('budgetOver', vars) }[status];
  const icon = { ok: '', warn: ICON_WARN, over: ICON_OVER }[status];
  return `
    <div class="budget-meter budget-${status}">
      <div class="budget-meter-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(pct, 100)}" aria-label="${escapeHtml(t('budgetAria'))}">
        <span class="budget-meter-fill" style="width: ${Math.min(pct, 100)}%"></span>
      </div>
      <p class="budget-meter-text">${icon}<span>${escapeHtml(text)}</span></p>
    </div>`;
}

let toastTimer = 0;

function showToast(text, tone = 'info', action = null) {
  const toast = document.getElementById('toast');
  toast.className = `toast toast-${tone}`;
  toast.innerHTML = `${tone === 'over' ? ICON_OVER : tone === 'warn' ? ICON_WARN : ''}<span>${escapeHtml(text)}</span>`;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      toast.hidden = true;
      action.onClick();
    });
    toast.appendChild(btn);
  }
  toast.hidden = false;
  clearTimeout(toastTimer);
  // Leave longer to reach an action than to read a notice
  toastTimer = setTimeout(() => { toast.hidden = true; }, action ? 7000 : 5000);
}

function notifyBudgetCrossing(folder, date, added) {
  const limit = folderBudget(folder);
  if (!limit || !added) return;
  const before = entries
    .filter((e) => e.folder === folder && e.month === date.month && e.year === date.year)
    .reduce((sum, e) => sum + e.amount, 0);
  const after = before + added;
  const vars = { folder: folderLabel(folder), over: formatAmount(after - limit), left: formatAmount(Math.max(0, limit - after)) };
  if (before <= limit && after > limit) showToast(tf('budgetToastOver', vars), 'over');
  else if (before < limit * BUDGET_WARN_SHARE && after >= limit * BUDGET_WARN_SHARE) showToast(tf('budgetToastWarn', vars), 'warn');
}

function renderSettingsBudgets() {
  const list = document.getElementById('settings-budgets-list');
  if (!list) return;
  list.innerHTML = '';
  allFolders().forEach((folder) => {
    const limit = folderBudget(folder);
    const row = document.createElement('div');
    row.className = 'settings-folder-row';
    row.innerHTML = `
      <span class="share-swatch" style="background: ${folderColor(folder)}" aria-hidden="true"></span>
      <div class="settings-folder-text">
        <span class="settings-folder-name">${escapeHtml(folderLabel(folder))}</span>
        <span class="settings-folder-meta">${escapeHtml(limit ? tf('budgetPerMonth', { limit: formatAmount(limit) }) : t('budgetNoLimit'))}</span>
      </div>
      <button type="button" class="icon-btn" aria-label="${escapeHtml(t('budgetEditAria'))}" title="${escapeHtml(t('budgetEditAria'))}">${ICON_EDIT}</button>
    `;
    row.querySelector('button').addEventListener('click', () => editBudget(folder));
    list.appendChild(row);
  });
}

async function editBudget(folder) {
  const limit = folderBudget(folder);
  const result = await openDialog({
    title: tf('budgetDialogTitle', { folder: folderLabel(folder) }),
    message: t('budgetDialogHint'),
    fields: [{ name: 'amount', label: t('budgetLimitLabel'), value: limit ? limit.toFixed(2) : '', inputmode: 'decimal', prefix: currencySymbol(), placeholder: t('budgetNoLimit') }],
    confirmLabel: t('dialogSave'),
    cancelLabel: t('dialogCancel'),
    validate: ({ amount }) => (!amount.trim() || parseAmount(amount) > 0 ? '' : t('entryAmountInvalid')),
  });
  if (!result) return;
  const budgets = { ...(profileData.budgets || {}) };
  if (result.amount.trim()) budgets[folder] = parseAmount(result.amount);
  else delete budgets[folder];
  profileData = { ...profileData, budgets };
  saveProfileFields({ budgets });
  renderSettingsBudgets();
  render();
  if (!document.getElementById('reports-screen').hidden) renderReports();
}

// Charts. A folder keeps its colour everywhere (chart, legend, budget list), set by its place in the folder list;
// past eight folders the rest share a neutral grey.
const SERIES_COUNT = 8;

function folderColor(folder) {
  const i = allFolders().indexOf(folder);
  return i >= 0 && i < SERIES_COUNT ? `var(--series-${i + 1})` : 'var(--series-other)';
}

function sumBy(list, keyFn) {
  const totals = new Map();
  list.forEach((e) => totals.set(keyFn(e), (totals.get(keyFn(e)) || 0) + e.amount));
  return totals;
}

// Part to whole: one stacked bar of folder shares, with a legend that names every amount.
function shareChartHtml(list, money = formatAmount) {
  const totals = sumBy(list, (e) => e.folder);
  const grand = [...totals.values()].reduce((a, b) => a + b, 0);
  if (!grand) return '';
  const parts = reportFolders(list)
    .map((folder) => ({ folder, amount: totals.get(folder) || 0 }))
    .filter((part) => part.amount > 0);
  const pct = (amount) => Math.round((amount / grand) * 100);
  const label = (part) => `${folderLabel(part.folder)}: ${money(part.amount)} (${pct(part.amount)}%)`;
  return `
    <section class="report-chart">
      <h3 class="report-chart-title">${escapeHtml(t('chartShareTitle'))}</h3>
      <div class="share-bar" role="img" aria-label="${escapeHtml(parts.map(label).join('; '))}">
        ${parts.map((part) => `<span data-tip="${escapeHtml(label(part))}" style="flex-grow: ${part.amount}; background: ${folderColor(part.folder)}"></span>`).join('')}
      </div>
      <ul class="share-legend">
        ${parts.map((part) => `
          <li>
            <span class="share-swatch" style="background: ${folderColor(part.folder)}" aria-hidden="true"></span>
            <span class="share-legend-name">${escapeHtml(folderLabel(part.folder))}</span>
            <span class="share-legend-value">${money(part.amount)}, ${pct(part.amount)}%</span>
          </li>`).join('')}
      </ul>
    </section>`;
}

// Change over time: spending per day of the month, or per month of the year, in one accent colour.
function trendChartHtml(list, mode, period, money = formatAmount) {
  const lang = profileData.language || 'en';
  const buckets = mode === 'month'
    ? Array.from({ length: daysInMonth(period.month, period.year) }, (_, i) => i + 1)
    : Array.from({ length: 12 }, (_, i) => i + 1);
  const totals = sumBy(list, (e) => (mode === 'month' ? e.day : e.month));
  const values = buckets.map((b) => totals.get(b) || 0);
  const max = Math.max(...values);
  if (!max) return '';

  const name = (b) => (mode === 'month'
    ? formatFullDate(b, period.month, period.year)
    : `${MONTH_NAMES[lang][b - 1]} ${period.year}`);
  const tick = (b) => {
    if (mode === 'year') return MONTH_NAMES[lang][b - 1].slice(0, 3);
    const last = buckets.length;
    return b === 1 || (b % 5 === 0 && last - b >= 3) || b === last ? String(b) : '';
  };
  const peak = buckets[values.indexOf(max)];
  return `
    <section class="report-chart">
      <h3 class="report-chart-title">${escapeHtml(t(mode === 'month' ? 'chartDaysTitle' : 'chartMonthsTitle'))}</h3>
      <p class="trend-max">${escapeHtml(tf('chartPeak', { label: name(peak), amount: money(max) }))}</p>
      <div class="trend-plot" role="img" aria-label="${escapeHtml(tf('chartPeak', { label: name(peak), amount: money(max) }))}">
        ${buckets.map((b, i) => `<div class="trend-col"${values[i] ? ` data-tip="${escapeHtml(`${name(b)}: ${money(values[i])}`)}"` : ''}><span class="trend-bar" style="height: ${(values[i] / max) * 100}%"></span></div>`).join('')}
      </div>
      <div class="trend-axis" aria-hidden="true">${buckets.map((b) => `<span>${tick(b)}</span>`).join('')}</div>
    </section>`;
}

const ICON_UP = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_DOWN = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// "+12% vs previous month"; nothing when there is no previous spending to compare with.
function deltaHtml(current, previous, mode, money = formatAmount) {
  if (!(previous > 0)) return '';
  const pct = Math.round(((current - previous) / previous) * 100);
  const value = `${pct > 0 ? '+' : pct < 0 ? '−' : ''}${Math.abs(pct)}%`;
  return `<small class="report-delta" title="${escapeHtml(tf('reportDeltaPrevious', { amount: money(previous) }))}">${pct >= 0 ? ICON_UP : ICON_DOWN}${escapeHtml(tf(mode === 'month' ? 'reportDeltaMonth' : 'reportDeltaYear', { value }))}</small>`;
}

function grandTotalHtml(total, delta = '', money = formatAmount) {
  return `<div class="report-grand-total"><span class="report-total-label">${escapeHtml(t('reportTotalLabel'))}</span><div class="report-total-side"><span class="gradient-text">${escapeHtml(money(total))}</span>${delta}</div></div>`;
}

// ---------- My data: everything the user owns, as one file, or gone for good
function exportAllData() {
  if (!currentUser) return;
  const stamp = (value) => (value && typeof value.toDate === 'function' ? value.toDate().toISOString() : value ?? null);
  const data = {
    app: 'TrackFinance',
    exportedAt: new Date().toISOString(),
    account: { name: profileData.displayName || currentUser.displayName || '', email: currentUser.email || '' },
    profile: profileData,
    entries: entries.map((e) => ({ ...e, createdAt: stamp(e.createdAt) })),
  };
  const today = todayDate();
  downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `trackfinance-data-${today.year}-${pad2(today.month)}-${pad2(today.day)}.json`);
}

async function deleteAccount() {
  if (!currentUser) return;
  const word = t('deleteAccountWord');
  const confirmed = await openDialog({
    title: t('deleteAccountTitle'),
    message: t('deleteAccountMessage'),
    fields: [{ name: 'confirm', label: tf('deleteAccountTypeLabel', { word }), placeholder: word }],
    confirmLabel: t('deleteAccountConfirm'),
    cancelLabel: t('dialogCancel'),
    danger: true,
    validate: ({ confirm }) => (confirm.trim().toLocaleUpperCase() === word ? '' : tf('deleteAccountTypeError', { word })),
  });
  if (!confirmed) return;

  const user = currentUser;
  try {
    // Google asks to confirm first, so a stale sign-in can't stop the account deletion after the data is already gone.
    await reauthenticateWithPopup(user, new GoogleAuthProvider());
  } catch (err) {
    console.error('[account] re-auth failed:', err);
    showToast(t(/popup-closed|cancelled-popup/.test(err.code || '') ? 'deleteAccountCancelled' : 'deleteAccountFailed'), 'warn');
    return;
  }

  showToast(t('deleteAccountWorking'));
  // Cut the bank links first: if that fails nothing has been deleted yet, so the account stays whole.
  // Always asked, not only when the list shows a bank: the server knows every connection, even a half-saved one.
  try {
    await disconnectAllBanks();
  } catch (err) {
    console.error('[account] bank disconnect failed:', err);
    showToast(t('deleteAccountFailed'), 'over');
    return;
  }
  // Stop listening first, so nothing writes again while the data is removed.
  if (entriesUnsub) { entriesUnsub(); entriesUnsub = null; }
  if (profileUnsub) { profileUnsub(); profileUnsub = null; }
  stopBankSubscriptions();
  try {
    await family?.remove(user.uid);
    const snapshot = await getDocs(collection(db, 'users', user.uid, 'entries'));
    for (let i = 0; i < snapshot.docs.length; i += 450) {
      const batch = writeBatch(db);
      snapshot.docs.slice(i, i + 450).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
    await deleteDoc(doc(db, 'users', user.uid));
    await deleteUser(user);
    showToast(t('deleteAccountDone'));
  } catch (err) {
    console.error('[account] delete failed:', err);
    showToast(t('deleteAccountFailed'), 'over');
    if (auth.currentUser) startDataSubscriptions();
  }
}

// ---------- Install as an app (PWA)
let installPromptEvent = null;

const isStandaloneApp = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isAppleMobile = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function renderInstallCard() {
  const btn = document.getElementById('settings-install-btn');
  const note = document.getElementById('settings-install-note');
  if (!btn) return;
  let key = 'installUnavailable';
  if (isStandaloneApp()) key = 'installAlready';
  else if (installPromptEvent) key = 'installHint';
  else if (isAppleMobile()) key = 'installIosSteps';
  btn.hidden = !installPromptEvent || isStandaloneApp();
  note.dataset.i18n = key;
  note.textContent = t(key);
}

async function installApp() {
  if (!installPromptEvent) return;
  const promptEvent = installPromptEvent;
  installPromptEvent = null;
  promptEvent.prompt();
  await promptEvent.userChoice.catch(() => null);
  renderInstallCard();
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPromptEvent = e;
  renderInstallCard();
});

window.addEventListener('appinstalled', () => {
  installPromptEvent = null;
  renderInstallCard();
  showToast(t('installDone'));
});

function switchFolder(name) {
  if (allFolders().includes(name)) {
    selectedFolder = name;
    peerHistoryFolder = null;
    refreshAllStoreSelects();
  } else {
    const view = historyView();
    if (!view.shared || !view.folders.includes(name)) return;
    peerHistoryFolder = name;
  }
  renderFolderTabs(true);
  render();
}

function setupFolderTabs() {
  renderFolderTabs();
}

function renderManageStores() {
  document.getElementById('manage-stores-title').textContent = `${t('manageStoresTitlePrefix')} — ${folderLabel(selectedFolder)}`;
  const list = document.getElementById('manage-stores-list');
  const empty = document.getElementById('manage-stores-empty');
  list.innerHTML = '';

  const stores = storesForFolder(selectedFolder);
  if (stores.length === 0) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  stores.forEach((name) => {
    const row = document.createElement('div');
    row.className = 'manage-store-row';
    row.innerHTML = `
      <span>${escapeHtml(name)}</span>
      <button type="button" aria-label="${escapeHtml(t('deleteStoreAria'))}" title="${escapeHtml(t('deleteStoreAria'))}">${ICON_DELETE}</button>
    `;
    row.querySelector('button').addEventListener('click', () => {
      removeStoreFromFolder(selectedFolder, name);
      renderManageStores();
      refreshAllStoreSelects();
    });
    list.appendChild(row);
  });
}

function openManageStores() {
  document.getElementById('add-screen').hidden = true;
  document.getElementById('manage-stores-screen').hidden = false;
  renderManageStores();
}

function closeManageStores() {
  document.getElementById('manage-stores-screen').hidden = true;
  document.getElementById('add-screen').hidden = false;
}

function setupManageStores() {
  document.getElementById('manage-stores-back').addEventListener('click', closeManageStores);
  document.getElementById('manage-stores-add-btn').addEventListener('click', async () => {
    const trimmed = await promptNewStore(selectedFolder);
    if (!trimmed) return;
    addStoreToFolder(selectedFolder, trimmed);
    renderManageStores();
    refreshAllStoreSelects();
  });
}

function openSidebar() {
  document.getElementById('sidebar-backdrop').hidden = false;
  document.getElementById('sidebar').hidden = false;
  requestAnimationFrame(() => {
    document.getElementById('sidebar-backdrop').classList.add('open');
    document.getElementById('sidebar').classList.add('open');
  });
}

function closeSidebar() {
  document.getElementById('sidebar-backdrop').classList.remove('open');
  document.getElementById('sidebar').classList.remove('open');
  setTimeout(() => {
    document.getElementById('sidebar-backdrop').hidden = true;
    document.getElementById('sidebar').hidden = true;
  }, 250);
}

function updateSidebarSelection() {
  document.querySelectorAll('.sidebar-option-btn[data-lang], .landing-lang-btn').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset.lang === (profileData.language || 'en'));
  });
  document.querySelectorAll('.sidebar-option-btn[data-theme-choice]').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset.themeChoice === (profileData.theme || 'light'));
  });
  document.querySelectorAll('[data-currency-choice]').forEach((btn) => {
    const selected = btn.dataset.currencyChoice === (profileData.currency || DEFAULT_CURRENCY);
    btn.classList.toggle('selected', selected);
    btn.setAttribute('aria-pressed', String(selected));
  });
  document.querySelectorAll('.style-card[data-style-choice]').forEach((btn) => {
    const selected = btn.dataset.styleChoice === (profileData.style || 'classic');
    btn.classList.toggle('selected', selected);
    btn.setAttribute('aria-pressed', String(selected));
  });
}

function setupSidebar() {
  document.getElementById('sidebar-open-btn').addEventListener('click', () => {
    updateSidebarSelection();
    openSidebar();
  });
  document.getElementById('sidebar-close-btn').addEventListener('click', closeSidebar);
  document.getElementById('sidebar-backdrop').addEventListener('click', closeSidebar);

  document.querySelectorAll('.sidebar-option-btn[data-lang]').forEach((btn) => {
    btn.addEventListener('click', () => setLanguage(btn.dataset.lang));
  });

  document.querySelectorAll('.landing-lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => setLanguage(btn.dataset.lang));
  });

  document.querySelectorAll('.sidebar-option-btn[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const theme = btn.dataset.themeChoice;
      profileData = { ...profileData, theme };
      applyTheme();
      updateSidebarSelection();
      saveProfileFields({ theme });
    });
  });

  document.querySelectorAll('.style-card[data-style-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const style = btn.dataset.styleChoice;
      profileData = { ...profileData, style };
      applyTheme();
      saveProfileFields({ style });
    });
  });

  document.getElementById('settings-manage-stores-btn').addEventListener('click', () => {
    switchTab('add');
    openManageStores();
  });

  document.getElementById('settings-tour-btn').addEventListener('click', () => startOnboarding(true));
  document.getElementById('settings-guide-btn').addEventListener('click', openUserGuide);

  document.querySelectorAll('[data-currency-choice]').forEach((btn) => {
    btn.addEventListener('click', () => setCurrency(btn.dataset.currencyChoice));
  });

  document.getElementById('settings-add-folder').addEventListener('click', createFolder);
  document.getElementById('settings-edit-name').addEventListener('click', () => editDisplayName());
  document.getElementById('settings-export-all').addEventListener('click', exportAllData);
  document.getElementById('settings-delete-account').addEventListener('click', deleteAccount);
  document.getElementById('settings-install-btn').addEventListener('click', installApp);
}

function setLanguage(lang) {
  profileData = { ...profileData, language: lang };
  applyTranslations();
  renderFolderTabs();
  refreshAllStoreSelects();
  render();
  if (!document.getElementById('reports-screen').hidden) renderReports();
  updateSidebarSelection();
  saveProfileFields({ language: lang });
}

const GUIDE_SECTIONS = [
  ['Record', 3], ['Manage', 3], ['Budgets', 2], ['Banks', 3], ['Reports', 3],
  ['FamilyInvite', 2], ['FamilySharing', 3], ['FamilyViews', 3], ['Preferences', 3], ['Data', 2],
];

function openUserGuide() {
  const sections = GUIDE_SECTIONS.map(([key, count]) => {
    const section = document.createElement('details');
    const title = document.createElement('summary');
    title.dataset.i18n = `guide${key}Title`;
    title.textContent = t(title.dataset.i18n);
    section.append(title);
    for (let index = 1; index <= count; index += 1) {
      const paragraph = document.createElement('p');
      paragraph.dataset.i18n = `guide${key}${index}`;
      paragraph.textContent = t(paragraph.dataset.i18n);
      section.append(paragraph);
    }
    return section;
  });
  const guide = document.getElementById('user-guide');
  guide.scrollTop = 0;
  document.getElementById('guide-sections').replaceChildren(...sections);
  guide.showModal();
}

const TOUR_STEPS = [
  { tab: 'add', target: '#folder-tabs', key: 'tourFolders' },
  { tab: 'add', target: '#date-field-btn', key: 'tourDate' },
  { tab: 'add', target: '#add-rows .add-row', key: 'tourRow' },
  { tab: 'add', target: '.add-actions', key: 'tourSave' },
  { tab: 'add', target: '#add-screen .list-header', key: 'tourList' },
  { tab: 'add', target: '#list-search-btn', key: 'tourSearch' },
  { tab: 'add', target: '#monthly-total', key: 'tourTotal' },
  { tab: 'reports', target: '#report-mode-switch', key: 'tourReports' },
  { tab: 'reports', target: '.report-actions', key: 'tourExport' },
  { tab: 'settings', target: '#settings-budgets-title', key: 'tourBudget' },
  { tab: 'settings', target: '#settings-banks-title', key: 'tourBank' },
  { tab: 'settings', target: '#family-manage', key: 'tourFamily' },
  { tab: 'settings', target: '#settings-lang-title', key: 'tourMenu' },
  { tab: 'settings', target: '#settings-guide-btn', key: 'tourFinish' },
];
const TOUR_GAP = 12;
const TOUR_PAD = 6;

let onboardingActive = false;
let tourReplay = false;

function tourTarget(step) {
  const target = document.querySelector(step.target);
  return target?.getClientRects().length && getComputedStyle(target).visibility === 'visible' ? target : null;
}
let tourIndex = 0;

function setTourInert(inert) {
  document.querySelectorAll('main, #app-header, .tab-bar, #sidebar, #landing-screen, #toast')
    .forEach((element) => { element.inert = inert; });
}

function startOnboarding(replay = false) {
  if (onboardingActive) return;
  onboardingActive = true;
  tourReplay = replay;
  switchTab('add');
  setTourInert(true);
  if (replay) {
    startTour();
    return;
  }
  document.getElementById('onboarding-lang').hidden = false;
  document.querySelector('.onboarding-lang-btn').focus();
}

function startTour() {
  document.getElementById('onboarding-lang').hidden = true;
  document.getElementById('tour').hidden = false;
  tourIndex = 0;
  showTourStep();
}

function finishOnboarding({ restore = true } = {}) {
  document.getElementById('onboarding-lang').hidden = true;
  document.getElementById('tour').hidden = true;
  if (!onboardingActive) return;
  onboardingActive = false;
  setTourInert(false);
  if (restore) {
    switchTab(tourReplay ? 'settings' : 'add');
    window.scrollTo({ top: 0, behavior: 'instant' });
    document.getElementById(tourReplay ? 'settings-tour-btn' : 'tab-add').focus();
  }
  if (currentUser && profileData.onboardingDone !== true) {
    profileData = { ...profileData, onboardingDone: true };
    saveProfileFields({ onboardingDone: true });
  }
}

function showTourStep() {
  const step = TOUR_STEPS[tourIndex];
  if (activeTab !== step.tab) switchTab(step.tab);
  const isLast = tourIndex === TOUR_STEPS.length - 1;
  document.getElementById('tour-progress').textContent = t('tourProgress')
    .replace('{n}', tourIndex + 1).replace('{total}', TOUR_STEPS.length);
  document.getElementById('tour-title').textContent = t(`${step.key}Title`);
  document.getElementById('tour-text').textContent = t(`${step.key}Text`);
  document.getElementById('tour-skip').textContent = t('tourSkip');
  document.getElementById('tour-skip').hidden = isLast;
  document.getElementById('tour-back').textContent = t('tourBack');
  document.getElementById('tour-back').hidden = tourIndex === 0;
  document.getElementById('tour-next').textContent = isLast ? t('tourDone') : t('tourNext');

  const target = tourTarget(step);
  if (target) target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  positionTour();
  document.getElementById('tour-next').focus({ preventScroll: true });
}

function positionTour() {
  if (document.getElementById('tour').hidden) return;
  const step = TOUR_STEPS[tourIndex];
  const spotlight = document.getElementById('tour-spotlight');
  const tooltip = document.getElementById('tour-tooltip');
  const target = tourTarget(step);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const tipW = tooltip.offsetWidth;
  const tipH = tooltip.offsetHeight;
  const rect = target?.getBoundingClientRect();

  if (!rect || rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) {
    spotlight.classList.add('no-target');
    spotlight.removeAttribute('style');
    tooltip.style.left = `${(vw - tipW) / 2}px`;
    tooltip.style.top = `${(vh - tipH) / 2}px`;
    return;
  }

  spotlight.classList.remove('no-target');
  spotlight.style.top = `${rect.top - TOUR_PAD}px`;
  spotlight.style.left = `${rect.left - TOUR_PAD}px`;
  spotlight.style.width = `${rect.width + TOUR_PAD * 2}px`;
  spotlight.style.height = `${rect.height + TOUR_PAD * 2}px`;

  const centered = rect.left + rect.width / 2 - tipW / 2;
  const below = rect.bottom + TOUR_PAD + TOUR_GAP;
  const above = rect.top - TOUR_PAD - TOUR_GAP - tipH;
  const beside = rect.right + TOUR_PAD + TOUR_GAP;
  let left = Math.min(Math.max(16, centered), vw - tipW - 16);
  let top;
  if (below + tipH <= vh - 16) top = below;
  else if (above >= 16) top = above;
  else if (beside + tipW <= vw - 16) {
    left = beside;
    top = Math.min(Math.max(16, rect.top), vh - tipH - 16);
  } else top = vh - tipH - 16;
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}

function setupOnboarding() {
  document.querySelectorAll('.onboarding-lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setLanguage(btn.dataset.lang);
      startTour();
    });
  });

  document.getElementById('tour-next').addEventListener('click', () => {
    if (tourIndex === TOUR_STEPS.length - 1) { finishOnboarding(); return; }
    tourIndex += 1;
    showTourStep();
  });
  document.getElementById('tour-back').addEventListener('click', () => {
    if (tourIndex === 0) return;
    tourIndex -= 1;
    showTourStep();
  });
  document.getElementById('tour-skip').addEventListener('click', finishOnboarding);

  document.addEventListener('keydown', (e) => {
    if (!onboardingActive) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      finishOnboarding();
    }
    if (e.key === 'Tab') {
      const selector = document.getElementById('tour').hidden
        ? '#onboarding-lang button' : '.tour-actions button:not([hidden])';
      const buttons = [...document.querySelectorAll(selector)];
      const end = e.shiftKey ? buttons[0] : buttons.at(-1);
      if (document.activeElement === end || !buttons.includes(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? buttons.at(-1) : buttons[0]).focus();
      }
    }
  });
  window.addEventListener('resize', positionTour);
  window.addEventListener('scroll', positionTour, { passive: true });
}

function createRow() {
  const row = document.createElement('div');
  row.className = 'add-row';
  row.innerHTML = `
    <select class="row-store" aria-label="${escapeHtml(t('storeSelectBlank'))}"></select>
    <button type="button" class="row-add-store" aria-label="${escapeHtml(t('addStoreButtonLabel'))}" title="${escapeHtml(t('addStoreButtonLabel'))}">+</button>
    <label class="amount-field">
      <span class="amount-prefix" aria-hidden="true">${escapeHtml(currencySymbol())}</span>
      <input type="number" class="row-amount" min="0.01" step="0.01" inputmode="decimal" placeholder="0.00" aria-label="${escapeHtml(t('amountAria'))}">
    </label>
    <button type="button" class="row-remove" aria-label="${escapeHtml(t('rowRemoveAria'))}" title="${escapeHtml(t('rowRemoveAria'))}">×</button>
    <button type="button" class="row-note-toggle">${escapeHtml(t('noteAddButton'))}</button>
    <input type="text" class="row-note" maxlength="200" placeholder="${escapeHtml(t('notePlaceholder'))}" aria-label="${escapeHtml(t('entryNoteLabel'))}" hidden>
  `;

  populateStoreOptions(row.querySelector('.row-store'));

  row.querySelector('.row-add-store').addEventListener('click', async () => {
    const trimmed = await promptNewStore(selectedFolder);
    if (!trimmed) return;
    addStoreToFolder(selectedFolder, trimmed);
    refreshAllStoreSelects();
    row.querySelector('.row-store').value = trimmed;
    updateSaveAllButtonState();
  });

  row.querySelector('.row-store').addEventListener('change', async (e) => {
    if (e.target.value !== STORE_OPTION_SENTINEL) {
      updateSaveAllButtonState();
      return;
    }
    const trimmed = await promptNewStore(selectedFolder);
    if (!trimmed) {
      e.target.value = '';
      updateSaveAllButtonState();
      return;
    }
    addStoreToFolder(selectedFolder, trimmed);
    refreshAllStoreSelects();
    e.target.value = trimmed;
    updateSaveAllButtonState();
  });

  row.querySelector('.row-amount').addEventListener('input', updateSaveAllButtonState);

  // The note stays tucked away until asked for, so a plain expense is still one line.
  row.querySelector('.row-note-toggle').addEventListener('click', (e) => {
    e.currentTarget.hidden = true;
    const note = row.querySelector('.row-note');
    note.hidden = false;
    note.focus();
  });

  row.querySelector('.row-remove').addEventListener('click', () => {
    if (document.querySelectorAll('.add-row').length <= 1) return;
    row.remove();
    updateSaveAllButtonState();
  });

  return row;
}

function rowState(row) {
  const store = row.querySelector('.row-store').value;
  const amountRaw = row.querySelector('.row-amount').value;
  const empty = !store && !amountRaw;

  const amount = Number(amountRaw);
  const valid = !!store && store !== STORE_OPTION_SENTINEL && !!amountRaw && amount > 0;

  const note = row.querySelector('.row-note').value.trim();
  return { empty, valid, store, amount, note };
}

function updateSaveAllButtonState() {
  const rows = [...document.querySelectorAll('.add-row')];
  const states = rows.map(rowState);

  rows.forEach((row, i) => {
    row.classList.toggle('invalid', !states[i].empty && !states[i].valid);
  });

  const anyValid = states.some((s) => s.valid);
  const anyPartiallyInvalid = states.some((s) => !s.empty && !s.valid);
  document.getElementById('save-all-btn').disabled = !anyValid || anyPartiallyInvalid;
}

function setupAddForm() {
  const rowsContainer = document.getElementById('add-rows');
  rowsContainer.appendChild(createRow());
  updateSaveAllButtonState();
  updateDateFieldLabel();

  document.getElementById('add-row-btn').addEventListener('click', () => {
    rowsContainer.appendChild(createRow());
    updateSaveAllButtonState();
  });

  document.getElementById('save-all-btn').addEventListener('click', () => {
    const rows = [...document.querySelectorAll('.add-row')];
    const states = rows.map(rowState);
    if (states.some((s) => !s.empty && !s.valid) || !states.some((s) => s.valid)) return;
    notifyBudgetCrossing(selectedFolder, selectedDate, states.filter((s) => s.valid).reduce((sum, s) => sum + s.amount, 0));

    states.filter((s) => s.valid).forEach((s) => {
      addDoc(collection(db, 'users', currentUser.uid, 'entries'), {
        day: selectedDate.day, month: selectedDate.month, year: selectedDate.year,
        store: s.store, amount: s.amount, folder: selectedFolder,
        ...(s.note ? { note: s.note } : {}),
        createdAt: serverTimestamp(),
      }).catch((err) => console.error('[entries] add failed:', err));
    });

    rowsContainer.innerHTML = '';
    rowsContainer.appendChild(createRow());
    updateSaveAllButtonState();
    selectedDate = todayDate();
    updateDateFieldLabel();
  });
}

const TAB_TITLES = { reports: 'tabReports', settings: 'sidebarTitle' };

function expenseTabTitle() {
  if (activeTab === 'family') return 'familyShared';
  if (family?.isCombined()) return 'expensesTab';
  return family?.isActive() ? 'familyPersonal' : 'appTitle';
}

function updateTabTitle() {
  const title = document.getElementById('page-title');
  title.dataset.i18n = TAB_TITLES[activeTab] || expenseTabTitle();
  title.textContent = t(title.dataset.i18n);
}

function refreshFamilyViews() {
  const active = family?.isActive();
  const combined = family?.isCombined();
  document.getElementById('tab-family').hidden = !active || combined;
  document.body.classList.toggle('has-family-nav', Boolean(active && !combined));
  const label = document.getElementById('personal-tab-label');
  label.dataset.i18n = combined ? 'expensesTab' : active ? 'familyPersonal' : 'tabAdd';
  label.textContent = t(label.dataset.i18n);
  if (!active) {
    reportSource = 'personal';
    peerHistoryFolder = null;
  }
  updateReportSource();
  if ((!active || combined) && activeTab === 'family') switchTab('add');
  else updateTabTitle();
  if (!document.getElementById('add-screen').hidden) render();
  if (activeTab === 'reports') renderReports();
}

function switchTab(tabName) {
  activeTab = tabName;
  document.getElementById('manage-stores-screen').hidden = true;
  document.getElementById('add-screen').hidden = tabName !== 'add' && tabName !== 'family';
  for (const screen of Object.keys(TAB_TITLES)) document.getElementById(`${screen}-screen`).hidden = tabName !== screen;
  ['add', 'family', ...Object.keys(TAB_TITLES)].forEach((name) => {
    document.getElementById(`tab-${name}`).classList.toggle('selected', name === tabName);
  });
  updateTabTitle();
  if (tabName === 'add' || tabName === 'family') render();
}

function setupTabs() {
  document.getElementById('tab-home').addEventListener('click', showLanding);
  document.getElementById('tab-add').addEventListener('click', () => switchTab('add'));
  document.getElementById('tab-reports').addEventListener('click', () => switchTab('reports'));
  document.getElementById('tab-settings').addEventListener('click', () => switchTab('settings'));
  document.getElementById('tab-family').addEventListener('click', () => {
    if (family?.isActive() && !family.isCombined()) switchTab('family');
  });
}

// Puts a just-deleted expense back under its old id, with its original creation time.
function restoreEntry(entry, uid) {
  if (currentUser?.uid !== uid) return;
  const { id, ...data } = entry;
  // An expense deleted right after saving may not have its server timestamp yet
  if (!data.createdAt) data.createdAt = serverTimestamp();
  setDoc(doc(db, 'users', uid, 'entries', id), data).catch(showEntryError);
}

const pad2 = (n) => String(n).padStart(2, '0');

async function editEntry(entry, uid) {
  const result = await openDialog({
    title: t('editEntryTitle'),
    fields: [
      { name: 'store', label: t('periodColStore'), value: entry.store, suggestions: storesForFolder(entry.folder), maxlength: 40 },
      { name: 'amount', label: t('periodColAmount'), value: entry.amount.toFixed(2), inputmode: 'decimal', prefix: currencySymbol(personalCurrency(entry)) },
      { name: 'note', label: t('entryNoteLabel'), value: entry.note || '', placeholder: t('notePlaceholder'), maxlength: 200 },
    ],
    confirmLabel: t('dialogSave'),
    cancelLabel: t('dialogCancel'),
    validate: (values) => {
      if (!values.store.trim()) return t('editStoreEmptyError');
      if (!(parseAmount(values.amount) > 0)) return t('entryAmountInvalid');
      return '';
    },
  });
  if (!result || currentUser?.uid !== uid) return;
  const store = result.store.trim();
  await updateDoc(doc(db, 'users', uid, 'entries', entry.id), {
    store, amount: parseAmount(result.amount), note: result.note.trim(),
  });
  if (currentUser?.uid === uid) addEntryStore(entry.folder, store);
}

function addEntryStore(folder, store) {
  if (!allFolders().includes(folder) || storesForFolder(folder).includes(store)) return;
  addStoreToFolder(folder, store);
  refreshAllStoreSelects();
}

async function placeEntry(entry, uid, action) {
  const folders = allFolders().filter((folder) => folder !== entry.folder);
  if (!folders.length) return;
  const title = t(action === 'move' ? 'entryMoveFolder' : 'entryDuplicateFolder');
  const result = await openDialog({
    title,
    fields: [{ name: 'folder', label: t('entryFolderLabel'), type: 'select', value: folders[0],
      options: folders.map((folder) => ({ value: folder, label: folderLabel(folder) })) }],
    confirmLabel: t('dialogSave'),
    cancelLabel: t('dialogCancel'),
  });
  if (!result || currentUser?.uid !== uid || !allFolders().includes(result.folder)) return;
  const { folder } = result;
  const latest = entries.find((record) => record.id === entry.id);
  if (!latest || latest.folder === folder) return;
  const own = collection(db, 'users', uid, 'entries');
  if (action === 'duplicate') {
    const { store, amount, note, year, month, day } = latest;
    await addDoc(own, {
      store, amount, note: note || '', year, month, day: day || 1, folder,
      currency: personalCurrency(latest), createdAt: serverTimestamp(),
    });
  } else if (latest.source === 'bank') {
    const batch = writeBatch(db);
    const bankFolderRules = learnFolderRule(profileData.bankFolderRules || {}, latest.bankMerchantKey || latest.store, folder);
    batch.update(doc(own, latest.id), { folder });
    batch.update(doc(db, 'users', uid), { bankFolderRules });
    await batch.commit();
  } else {
    await updateDoc(doc(own, latest.id), { folder });
  }
  if (currentUser?.uid !== uid) return;
  addEntryStore(folder, latest.store);
  showToast(t(action === 'move' ? 'entryMoved' : 'entryDuplicated'), 'success');
}

async function removeEntry(entry, uid) {
  await deleteDoc(doc(db, 'users', uid, 'entries', entry.id));
  if (currentUser?.uid === uid) {
    showToast(t('entryDeleted'), 'info', { label: t('undo'), onClick: () => restoreEntry(entry, uid) });
  }
}

function showEntryError(error) {
  console.error('[entries] update failed:', error);
  showToast(t('entryActionFailed'), 'warn');
}

document.getElementById('entries-list').addEventListener('click', (event) => {
  const row = event.target.closest('.entry-row[data-id]');
  const uid = currentUser?.uid;
  const entry = row && entries.find((record) => record.id === row.dataset.id);
  if (!entry || !uid) return;
  const action = event.target.closest('[data-entry-action]')?.dataset.entryAction;
  if (action) {
    const menu = row.querySelector('.entry-menu');
    menu.open = false;
    menu.querySelector('summary').focus();
    const task = action === 'delete' ? removeEntry(entry, uid) : placeEntry(entry, uid, action);
    task.catch(showEntryError);
  } else if (event.target.closest('.edit-btn')) {
    editEntry(entry, uid).catch(showEntryError);
  }
});

document.addEventListener('click', (event) => {
  document.querySelectorAll('.entry-menu[open]').forEach((menu) => {
    if (!menu.contains(event.target)) menu.open = false;
  });
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const menu = document.querySelector('.entry-menu[open]');
  if (!menu) return;
  menu.open = false;
  menu.querySelector('summary').focus();
});

let openEntryMenu = null;

function positionEntryMenu() {
  if (!openEntryMenu?.open || !openEntryMenu.isConnected) return;
  const narrow = window.matchMedia('(width < 960px)').matches;
  const top = narrow ? document.getElementById('app-header').getBoundingClientRect().bottom : 0;
  const bottom = narrow ? document.querySelector('.tab-bar').getBoundingClientRect().top : window.innerHeight;
  const trigger = openEntryMenu.querySelector('summary').getBoundingClientRect();
  const options = openEntryMenu.querySelector('.entry-menu-options');
  const above = trigger.top - top - 4;
  const below = bottom - trigger.bottom - 4;
  const openAbove = below < options.scrollHeight + 2 && above > below;
  openEntryMenu.classList.toggle('opens-up', openAbove);
  options.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
}

document.getElementById('entries-list').addEventListener('toggle', (event) => {
  const menu = event.target;
  if (!menu.matches('.entry-menu')) return;
  if (menu.open) {
    openEntryMenu = menu;
    positionEntryMenu();
  } else if (openEntryMenu === menu) {
    openEntryMenu = null;
  }
}, true);
window.addEventListener('resize', positionEntryMenu);
window.addEventListener('scroll', positionEntryMenu, { passive: true });

function computeBreakdown(monthEntries) {
  const totals = new Map();
  monthEntries.forEach((e) => {
    totals.set(e.store, (totals.get(e.store) || 0) + e.amount);
  });
  return [...totals.entries()]
    .map(([store, amount]) => ({ store, amount }))
    .sort((a, b) => b.amount - a.amount);
}

function hasEntriesBefore(month, year) {
  return reportEntries().some((e) => e.year < year || (e.year === year && e.month < month));
}

let reportMode = 'month';
let reportCursor = getCurrentMonthYear();
let reportYearCursor = getCurrentMonthYear().year;

function isSharedReport() {
  return reportSource === 'shared' && family?.isActive();
}

function reportEntries() {
  return isSharedReport() ? family.sharedEntries() : entries;
}

function reportFolders(list) {
  return isSharedReport() ? [...new Set(list.map((entry) => entry.folder).filter(Boolean))] : allFolders();
}

function updateReportSource() {
  const group = document.getElementById('report-source');
  group.hidden = !family?.isActive();
  group.querySelectorAll('[data-source]').forEach((button) => {
    const selected = button.dataset.source === reportSource;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function reportCurrencyGroups(list) {
  if (!isSharedReport() || !list.length) return [[null, list]];
  const groups = new Map();
  for (const entry of list) {
    const code = personalCurrency(entry);
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push(entry);
  }
  return [...groups];
}

function computeFolderEntries(list, folder) {
  return list.filter((e) => e.folder === folder);
}

function computePeriodEntries(month, year) {
  return reportEntries().filter((e) => e.month === month && e.year === year);
}

function computeYearEntries(year) {
  return reportEntries().filter((e) => e.year === year);
}

function renderFolderBreakdownBlock(container, listForTotals, showBudgets = false, money = formatAmount) {
  const grandTotal = listForTotals.reduce((sum, e) => sum + e.amount, 0);
  const cards = document.createElement('div');
  cards.className = 'folder-cards';

  reportFolders(listForTotals).forEach((folder) => {
    const folderEntries = computeFolderEntries(listForTotals, folder);
    const folderTotal = folderEntries.reduce((sum, e) => sum + e.amount, 0);
    const share = grandTotal > 0 ? Math.round((folderTotal / grandTotal) * 100) : 0;
    const breakdown = computeBreakdown(folderEntries);

    // A table so the folder name and total repeat on every printed page the list continues onto.
    const card = document.createElement('div');
    card.className = 'folder-report-card';
    card.innerHTML = `
      <table class="folder-report-table">
        <thead>
          <tr>
            <th class="folder-report-name"><span class="share-swatch" style="background: ${folderColor(folder)}" aria-hidden="true"></span>${escapeHtml(folderLabel(folder))}</th>
            <th class="folder-report-total">${money(folderTotal)}</th>
          </tr>
        </thead>
        <tbody>
          <tr class="folder-share-row">
            <td colspan="2">
              <div class="folder-share">
                <div class="folder-share-bar"><span style="width: ${share}%"></span></div>
                <span>${share}%</span>
              </div>
            </td>
          </tr>
          ${showBudgets && folderBudget(folder) ? `<tr class="folder-budget-row"><td colspan="2">${budgetMeterHtml(folderTotal, folderBudget(folder))}</td></tr>` : ''}
          ${
            breakdown.length === 0
              ? `<tr class="report-line muted"><td colspan="2">${escapeHtml(t('reportNoData'))}</td></tr>`
              : breakdown.map((b) => `<tr class="report-line"><td>${escapeHtml(b.store)}</td><td>${money(b.amount)}</td></tr>`).join('')
          }
        </tbody>
      </table>
    `;
    cards.appendChild(card);
  });

  container.appendChild(cards);
}

function renderMonthOrYearReport() {
  const list = reportMode === 'month'
    ? computePeriodEntries(reportCursor.month, reportCursor.year)
    : computeYearEntries(reportYearCursor);

  document.getElementById('report-period-label').textContent = reportMode === 'month'
    ? `${MONTH_NAMES[profileData.language || 'en'][reportCursor.month - 1]} ${reportCursor.year}`
    : String(reportYearCursor);

  const { month: curMonth, year: curYear } = getCurrentMonthYear();
  if (reportMode === 'month') {
    document.getElementById('report-next').disabled = reportCursor.month === curMonth && reportCursor.year === curYear;
    document.getElementById('report-prev').disabled = !hasEntriesBefore(reportCursor.month, reportCursor.year);
  } else {
    document.getElementById('report-next').disabled = reportYearCursor >= curYear;
    document.getElementById('report-prev').disabled = !reportEntries().some((e) => e.year < reportYearCursor);
  }

  const prevMonth = addMonths(reportCursor.month, reportCursor.year, -1);
  const previousList = reportMode === 'month'
    ? computePeriodEntries(prevMonth.month, prevMonth.year)
    : computeYearEntries(reportYearCursor - 1);
  const period = reportMode === 'month' ? reportCursor : { year: reportYearCursor };

  const content = document.getElementById('report-content');
  content.replaceChildren();
  for (const [code, group] of reportCurrencyGroups(list)) {
    const total = group.reduce((sum, e) => sum + e.amount, 0);
    const previous = previousList.reduce((sum, e) => (code === null || personalCurrency(e) === code) ? sum + e.amount : sum, 0);
    const money = code ? (amount) => amountFormatter(code).format(amount) + ' ' + code : formatAmount;
    const section = document.createElement('section');
    section.className = 'report-currency-section';
    section.innerHTML = grandTotalHtml(total, deltaHtml(total, previous, reportMode, money), money)
      + shareChartHtml(group, money)
      + trendChartHtml(group, reportMode, period, money);
    renderFolderBreakdownBlock(section, group, reportMode === 'month' && !isSharedReport(), money);
    content.appendChild(section);
  }
}

function stepReportPeriod(delta) {
  if (reportMode === 'month') {
    let { month, year } = reportCursor;
    month += delta;
    if (month < 1) { month = 12; year -= 1; }
    if (month > 12) { month = 1; year += 1; }
    reportCursor = { month, year };
  } else if (reportMode === 'year') {
    reportYearCursor += delta;
  }
  renderReports();
}

function renderReports() {
  const nav = document.getElementById('report-nav');
  const pickers = document.getElementById('report-period-pickers');
  nav.hidden = reportMode === 'period';
  pickers.hidden = reportMode !== 'period';
  document.getElementById('report-filters').hidden = reportMode !== 'period';

  if (reportMode === 'period') {
    if (periodIsAllTime) setPeriodAllTime();
    renderPeriodReport();
  } else {
    renderMonthOrYearReport();
  }
}

function setupReports() {
  document.getElementById('report-prev').addEventListener('click', () => stepReportPeriod(-1));
  document.getElementById('report-next').addEventListener('click', () => stepReportPeriod(1));

  document.querySelectorAll('#report-mode-switch [data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      reportMode = btn.dataset.mode;
      document.querySelectorAll('#report-mode-switch [data-mode]').forEach((b) => b.classList.toggle('selected', b === btn));
      renderReports();
    });
  });

  document.getElementById('report-source').addEventListener('click', (event) => {
    const source = event.target.closest('[data-source]')?.dataset.source;
    if (!source || !family?.isActive()) return;
    reportSource = source;
    updateReportSource();
    renderReports();
  });

  document.getElementById('period-from-btn').addEventListener('click', () => openCalendar('period-from'));
  document.getElementById('period-to-btn').addEventListener('click', () => openCalendar('period-to'));

  document.getElementById('tab-reports').addEventListener('click', () => {
    reportCursor = getCurrentMonthYear();
    reportYearCursor = getCurrentMonthYear().year;
    renderReports();
  });
}

function defaultPeriodFrom() {
  const t = todayDate();
  const back = addMonths(t.month, t.year, -1);
  return { day: 1, month: back.month, year: back.year };
}

let periodFrom = defaultPeriodFrom();
let periodTo = todayDate();
let periodIsAllTime = false;

function updatePeriodFieldLabels() {
  document.getElementById('period-from-btn').textContent = formatFullDate(periodFrom.day, periodFrom.month, periodFrom.year);
  document.getElementById('period-to-btn').textContent = formatFullDate(periodTo.day, periodTo.month, periodTo.year);
}

function dateValue(d) {
  return d.year * 10000 + d.month * 100 + d.day;
}

function renderPeriodReport() {
  updatePeriodFieldLabels();

  if (dateValue(periodFrom) > dateValue(periodTo)) {
    periodTo = periodFrom;
    updatePeriodFieldLabels();
  }

  renderFilterFolderOptions();
  const matches = periodMatches().sort((a, b) => dateValue(b) - dateValue(a));
  const filtering = filtersActive();
  document.getElementById('filter-reset').hidden = !filtering;

  const content = document.getElementById('report-content');
  const total = matches.reduce((sum, e) => sum + e.amount, 0);
  const shared = isSharedReport();
  const totalHtml = grandTotalHtml(total, '', shared ? () => formatPersonalTotal(matches) : formatAmount);

  if (matches.length === 0) {
    content.innerHTML = `${totalHtml}<p class="report-empty">${escapeHtml(t(filtering ? 'reportNoMatches' : 'reportNoDataPeriod'))}</p>`;
    return;
  }

  const lang = profileData.language || 'en';
  const rows = matches.map((e) => `
    <tr>
      <td>${e.day} ${MONTH_NAMES[lang][e.month - 1]} ${e.year}</td>
      <td>${escapeHtml(folderLabel(e.folder))}</td>
      <td>${escapeHtml(e.store)}${e.note ? `<span class="period-note">${escapeHtml(e.note)}</span>` : ''}</td>
      ${shared ? `<td>${escapeHtml(e.author)}</td>` : ''}
      <td>${shared ? amountFormatter(personalCurrency(e)).format(e.amount) + ' ' + personalCurrency(e) : formatAmount(e.amount)}</td>
    </tr>
  `).join('');

  // A real <thead> is repeated by the browser on every printed page of a long table.
  content.innerHTML = `
    ${totalHtml}
    <p class="report-count">${escapeHtml(tf('reportFound', { count: matches.length }))}</p>
    ${reportCurrencyGroups(matches).map(([code, list]) =>
      shareChartHtml(list, code ? (amount) => amountFormatter(code).format(amount) + ' ' + code : formatAmount)).join('')}
    <table class="period-table">
      <thead>
        <tr>
          <th>${escapeHtml(t('periodColDate'))}</th><th>${escapeHtml(t('periodColFolder'))}</th><th>${escapeHtml(t('periodColStore'))}</th>
          ${shared ? `<th>${escapeHtml(t('reportColAuthor'))}</th>` : ''}<th>${escapeHtml(t('periodColAmount'))}</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function setupPrint() {
  document.getElementById('print-btn').addEventListener('click', () => window.print());
  setupExport();
}

// ---------- Search and filters (Period view)
const reportFilters = { query: '', folder: '', min: '', max: '' };

function filtersActive() {
  return Boolean(reportFilters.query.trim() || reportFilters.folder || reportFilters.min.trim() || reportFilters.max.trim());
}

function entryMatchesFilters(e) {
  const query = reportFilters.query.trim().toLocaleLowerCase();
  if (query && !`${e.store} ${e.note || ''}`.toLocaleLowerCase().includes(query)) return false;
  if (reportFilters.folder && e.folder !== reportFilters.folder) return false;
  const min = parseAmount(reportFilters.min);
  const max = parseAmount(reportFilters.max);
  if (reportFilters.min.trim() && Number.isFinite(min) && e.amount < min) return false;
  if (reportFilters.max.trim() && Number.isFinite(max) && e.amount > max) return false;
  return true;
}

function periodMatches() {
  const from = dateValue(periodFrom);
  const to = dateValue(periodTo);
  return reportEntries().filter((e) => { const v = dateValue(e); return v >= from && v <= to && entryMatchesFilters(e); });
}

function renderFilterFolderOptions() {
  const select = document.getElementById('filter-folder');
  const current = reportFilters.folder;
  const folders = reportFolders(reportEntries());
  select.innerHTML = [`<option value="">${escapeHtml(t('filterAllFolders'))}</option>`]
    .concat(folders.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(folderLabel(f))}</option>`))
    .join('');
  select.value = folders.includes(current) ? current : '';
  if (select.value !== current) reportFilters.folder = select.value;
}

// The whole history: from the earliest entry up to today.
function setPeriodAllTime() {
  periodIsAllTime = true;
  const earliest = reportEntries().reduce((min, e) => (min && dateValue(min) <= dateValue(e) ? min : e), null);
  periodFrom = earliest ? { day: earliest.day, month: earliest.month, year: earliest.year } : todayDate();
  periodTo = todayDate();
}

function setReportMode(mode) {
  reportMode = mode;
  document.querySelectorAll('#report-mode-switch [data-mode]').forEach((b) => b.classList.toggle('selected', b.dataset.mode === mode));
}

function setupFilters() {
  const bind = (id, key) => document.getElementById(id).addEventListener('input', (e) => {
    reportFilters[key] = e.target.value;
    renderReports();
  });
  bind('filter-query', 'query');
  bind('filter-min', 'min');
  bind('filter-max', 'max');
  document.getElementById('filter-folder').addEventListener('change', (e) => {
    reportFilters.folder = e.target.value;
    renderReports();
  });
  document.getElementById('filter-reset').addEventListener('click', () => {
    Object.assign(reportFilters, { query: '', folder: '', min: '', max: '' });
    ['filter-query', 'filter-min', 'filter-max'].forEach((id) => { document.getElementById(id).value = ''; });
    renderReports();
  });
  document.getElementById('period-all-btn').addEventListener('click', () => {
    setPeriodAllTime();
    renderReports();
  });
  // From the expense list: open the search over the whole history
  document.getElementById('list-search-btn').addEventListener('click', () => {
    reportSource = activeTab === 'family' || family?.isCombined() ? 'shared' : 'personal';
    updateReportSource();
    switchTab('reports');
    setReportMode('period');
    setPeriodAllTime();
    renderReports();
    document.getElementById('filter-query').focus();
  });
}

// ---------- Export: what the report shows right now, as Excel, CSV or PDF
const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
let xlsxLoading = null;

function reportEntriesForExport() {
  let list;
  if (reportMode === 'month') list = computePeriodEntries(reportCursor.month, reportCursor.year);
  else if (reportMode === 'year') list = computeYearEntries(reportYearCursor);
  else list = periodMatches();
  return [...list].sort((a, b) => dateValue(a) - dateValue(b) || a.store.localeCompare(b.store));
}

function exportFileStem() {
  const prefix = isSharedReport() ? 'trackfinance-shared' : 'trackfinance';
  if (reportMode === 'month') return `${prefix}-${ymKey(reportCursor.year, reportCursor.month)}`;
  if (reportMode === 'year') return `${prefix}-${reportYearCursor}`;
  const iso = (d) => `${d.year}-${pad2(d.month)}-${pad2(d.day)}`;
  return `${prefix}-${iso(periodFrom)}_${iso(periodTo)}`;
}

function exportHeaders(shared) {
  const headers = [t('periodColDate'), t('periodColFolder'), t('periodColStore'), t('periodColAmount'),
    t('exportColCurrency'), t('entryNoteLabel'), t('recurringBadge')];
  if (shared) headers.push(t('reportColAuthor'));
  return headers;
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(tf('exportDone', { name }));
}

// CSV the way the user's spreadsheet expects it: Ukrainian and Russian Excel read ";" with decimal commas.
function buildCsv(list) {
  const comma = profileData.language === 'en';
  const sep = comma ? ',' : ';';
  const cell = (v) => {
    const text = String(v ?? '');
    return text.includes(sep) || /["\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const csvText = (text) => /^[\s]*[=+@-]/.test(text || '') ? "'" + text : text;
  const amount = (n) => (comma ? n.toFixed(2) : n.toFixed(2).replace('.', ','));
  const currency = profileData.currency || DEFAULT_CURRENCY;
  const shared = isSharedReport();
  const lines = [exportHeaders(shared)].concat(list.map((e) => {
    const row = [`${e.year}-${pad2(e.month)}-${pad2(e.day)}`, csvText(folderLabel(e.folder)), csvText(e.store), amount(e.amount),
      shared ? personalCurrency(e) : currency, csvText(e.note || ''), e.recurringId ? t('exportYes') : ''];
    if (shared) row.push(csvText(e.author));
    return row;
  }));
  return `\ufeff${lines.map((row) => row.map(cell).join(sep)).join('\r\n')}\r\n`;
}

function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (!xlsxLoading) {
    xlsxLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = XLSX_URL;
      script.onload = () => resolve(window.XLSX);
      script.onerror = () => { xlsxLoading = null; reject(new Error('xlsx failed to load')); };
      document.head.appendChild(script);
    });
  }
  return xlsxLoading;
}

// Excel's day number for a calendar date, computed in UTC so the browser's time zone can't shift the day.
function excelDateSerial(e) {
  return (Date.UTC(e.year, e.month - 1, e.day) - Date.UTC(1899, 11, 30)) / 86400000;
}

// A real workbook: dates as dates, amounts as numbers, and a total row at the bottom.
async function exportXlsx(list) {
  const shared = isSharedReport();
  const stem = exportFileStem();
  const currency = profileData.currency || DEFAULT_CURRENCY;
  // "/" is Excel's date separator placeholder: Ukrainian and Russian Excel show it as "."
  const dateFormat = profileData.language === 'en' ? 'yyyy-mm-dd' : 'dd/mm/yyyy';
  const rows = [exportHeaders(shared)].concat(list.map((e) => {
    const row = [excelDateSerial(e), folderLabel(e.folder), e.store, e.amount,
      shared ? personalCurrency(e) : currency, e.note || '', e.recurringId ? t('exportYes') : ''];
    if (shared) row.push(e.author);
    return row;
  }));
  const totals = sumBy(list, shared ? personalCurrency : () => currency);
  rows.push([], ...[...totals].map(([code, total]) => ['', '', t('reportTotalLabel'), total, code]));
  const XLSX = await loadXlsx();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  for (let r = 1; r <= list.length; r += 1) {
    const dateCell = sheet[XLSX.utils.encode_cell({ r, c: 0 })];
    if (dateCell) dateCell.z = dateFormat;
    const amountCell = sheet[XLSX.utils.encode_cell({ r, c: 3 })];
    if (amountCell) amountCell.z = '#,##0.00';
  }
  for (let i = 0; i < totals.size; i++) {
    const cell = sheet[XLSX.utils.encode_cell({ r: list.length + 2 + i, c: 3 })];
    if (cell) cell.z = '#,##0.00';
  }
  sheet['!cols'] = [12, 22, 24, 12, 9, 32, 18, ...(shared ? [22] : [])].map((wch) => ({ wch }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, t('tabReports').slice(0, 31));
  const data = XLSX.write(book, { bookType: 'xlsx', type: 'array' });
  downloadBlob(new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${stem}.xlsx`);
}

async function runExport(kind) {
  if (kind === 'pdf') {
    showToast(t('exportPdfHint'));
    setTimeout(() => window.print(), 400);
    return;
  }
  const list = reportEntriesForExport();
  if (!list.length) {
    showToast(t('exportEmpty'), 'warn');
    return;
  }
  if (kind === 'csv') {
    downloadBlob(new Blob([buildCsv(list)], { type: 'text/csv;charset=utf-8' }), `${exportFileStem()}.csv`);
    return;
  }
  try {
    await exportXlsx(list);
  } catch (err) {
    console.error('[export] xlsx failed:', err);
    showToast(t('exportFailed'), 'over');
  }
}

function setupExport() {
  const btn = document.getElementById('export-btn');
  const menu = document.getElementById('export-menu');
  const setOpen = (open) => {
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('button').focus();
  };
  btn.addEventListener('click', () => setOpen(menu.hidden));
  menu.querySelectorAll('[data-export]').forEach((item) => {
    item.addEventListener('click', () => {
      setOpen(false);
      runExport(item.dataset.export);
    });
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !e.target.closest('.export-wrap')) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) { setOpen(false); btn.focus(); }
  });
}

function runSetup(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error(`[setup] ${name} failed, continuing with the rest of the app:`, err);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  runSetup('setupFamily', () => {
    family = setupFamily({
      t, tf, folderLabel,
      entries: () => entries,
      folders: allFolders,
      displayName: () => profileData.displayName ?? (currentUser ? automaticName(currentUser) : ''),
      currency: () => profileData.currency || DEFAULT_CURRENCY,
      navigate: switchTab,
      onChange: refreshFamilyViews,
      confirm: (title, message) => askConfirm({ title: t(title), message: t(message), confirmLabel: t(title) }),
      toast: showToast,
    });
  });
  runSetup('applyTranslations', applyTranslations);
  runSetup('applyTheme', applyTheme);
  runSetup('showLanding', showLanding);
  runSetup('setupAuth', setupAuth);
  runSetup('setupTabs', setupTabs);
  runSetup('setupCalendar', setupCalendar);
  runSetup('setupFolderTabs', setupFolderTabs);
  runSetup('setupManageStores', setupManageStores);
  runSetup('setupDialog', setupDialog);
  runSetup('setupSidebar', setupSidebar);
  runSetup('setupAccountPhoto', setupAccountPhoto);
  runSetup('setupOnboarding', setupOnboarding);
  runSetup('setupAddForm', setupAddForm);
  runSetup('setupSortToggle', setupSortToggle);
  runSetup('setupReports', setupReports);
  runSetup('setupPrint', setupPrint);
  runSetup('setupFilters', setupFilters);
  runSetup('renderInstallCard', renderInstallCard);
  runSetup('setupBanks', () => setupBanks({
    t,
    tf,
    showToast,
    askConfirm,
    locale: () => NUMBER_LOCALES[profileData.language] || 'en-US',
  }));
});
