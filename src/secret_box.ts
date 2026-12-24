/**
 * AES-GCM string encryption for secrets kept in Durable Object storage.
 * Ciphertext format: ``base64url(iv ‖ ct)`` with a random 12-byte IV per write.
 */
const IV_BYTES = 12;

/** Derive an AES-256 key from a Worker secret via HKDF-SHA256. */
export async function deriveAesKey(
  secret: string,
  salt: string,
  info: string,
): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const ikm = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode(salt),
      info: enc.encode(info),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptString(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  const combined = new Uint8Array(iv.byteLength + ct.byteLength);
  combined.set(iv, 0);
  combined.set(ct, iv.byteLength);
  return base64UrlEncode(combined);
}

/** Throws when the ciphertext is malformed or was written with another key. */
export async function decryptString(key: CryptoKey, ciphertext: string): Promise<string> {
  const combined = base64UrlDecode(ciphertext);
  if (combined.byteLength <= IV_BYTES) {
    throw new Error("ciphertext shorter than IV");
  }
  const iv = combined.slice(0, IV_BYTES);
  const ct = combined.slice(IV_BYTES);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ct,
  );
  return new TextDecoder().decode(plain);
}

/**
 * URL-safe base64 without padding.  Workers ship a global ``btoa`` that only
 * accepts binary strings, so we hand-roll the byte → string conversion to
 * avoid a needless dependency on a node compat shim.
 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
