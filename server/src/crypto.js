// Bank access tokens are encrypted before they are stored, so a Firestore leak alone doesn't expose bank access.
// WebCrypto AES-256-GCM; stored as v1:<iv>:<tag>:<ciphertext> in base64.
const TAG_BYTES = 16;

export const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
export const fromBase64 = (b64) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));

const importKey = (keyB64, usage) => crypto.subtle.importKey('raw', fromBase64(keyB64), 'AES-GCM', false, [usage]);

export async function encryptToken(plain, keyB64) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, await importKey(keyB64, 'encrypt'), new TextEncoder().encode(plain),
  ));
  // WebCrypto appends the tag to the ciphertext; it is stored as its own part.
  const ct = sealed.slice(0, -TAG_BYTES);
  const tag = sealed.slice(-TAG_BYTES);
  return ['v1', toBase64(iv), toBase64(tag), toBase64(ct)].join(':');
}

export async function decryptToken(blob, keyB64) {
  const [version, iv, tag, ct] = blob.split(':');
  if (version !== 'v1') throw new Error(`unknown token format ${version}`);
  const sealed = new Uint8Array([...fromBase64(ct), ...fromBase64(tag)]);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, await importKey(keyB64, 'decrypt'), sealed);
  return new TextDecoder().decode(plain);
}
