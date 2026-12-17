/**
 * 零知識端對端加密保險庫模組 (Zero-Knowledge Client-Side Crypto Vault)
 * 使用 Web Crypto API: PBKDF2 (SHA-256, 100,000 iterations) + AES-256-GCM
 * 所有金鑰衍生與加解密均在本地瀏覽器完成，絕不透過網路傳輸密碼或明文資料。
 */

const PBKDF2_ITERATIONS = 100000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

function getSubtleCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('此環境不支援 Web Crypto API（需使用 HTTPS 或 localhost）');
  }
  return c;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesKey(passphrase, saltBytes) {
  const { subtle } = getSubtleCrypto();
  const encoder = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * 將任意 JSON 資料以主密碼加密為可攜式保險庫物件
 * @param {any} data
 * @param {string} passphrase
 * @returns {Promise<{v: number, alg: string, kdf: string, iter: number, salt: string, iv: string, ct: string}>}
 */
export async function encryptVaultData(data, passphrase) {
  if (!passphrase || passphrase.length < 4) {
    throw new Error('主密碼長度至少需 4 個字元');
  }
  const cryptoObj = getSubtleCrypto();
  const salt = cryptoObj.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = cryptoObj.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveAesKey(passphrase, salt);

  const plaintext = new TextEncoder().encode(JSON.stringify(data));
  const cipherBuffer = await cryptoObj.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext
  );

  return {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iter: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuffer)),
  };
}

/**
 * 以主密碼解密保險庫物件
 * @param {object} vaultObj
 * @param {string} passphrase
 * @returns {Promise<any>}
 */
export async function decryptVaultData(vaultObj, passphrase) {
  if (!vaultObj || vaultObj.v !== 1 || !vaultObj.salt || !vaultObj.iv || !vaultObj.ct) {
    throw new Error('無效的加密保險庫格式');
  }
  if (!passphrase) {
    throw new Error('請輸入主密碼');
  }
  const cryptoObj = getSubtleCrypto();
  const salt = base64ToBytes(vaultObj.salt);
  const iv = base64ToBytes(vaultObj.iv);
  const ct = base64ToBytes(vaultObj.ct);
  const key = await deriveAesKey(passphrase, salt);

  try {
    const plainBuffer = await cryptoObj.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ct
    );
    const jsonStr = new TextDecoder().decode(plainBuffer);
    return JSON.parse(jsonStr);
  } catch {
    throw new Error('密碼錯誤或資料已損毀，無法解密');
  }
}

/**
 * 將加密保險庫轉為單行同步字串（方便跨裝置複製貼上）
 */
export async function exportSyncToken(data, passphrase) {
  const vault = await encryptVaultData(data, passphrase);
  const json = JSON.stringify(vault);
  const bytes = new TextEncoder().encode(json);
  return 'TWDV1:' + bytesToBase64(bytes);
}

/**
 * 解析並解密跨裝置同步字串
 */
export async function importSyncToken(token, passphrase) {
  const trimmed = String(token || '').trim();
  if (!trimmed.startsWith('TWDV1:')) {
    throw new Error('同步碼格式不正確（需以 TWDV1: 開頭）');
  }
  const b64 = trimmed.slice(6);
  const jsonStr = new TextDecoder().decode(base64ToBytes(b64));
  const vaultObj = JSON.parse(jsonStr);
  return decryptVaultData(vaultObj, passphrase);
}
