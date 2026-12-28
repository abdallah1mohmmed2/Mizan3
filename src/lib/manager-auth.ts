import { readManagerCredential, saveManagerCredential, type ManagerCredential } from "@/lib/local-store";

const ITERATIONS = 310_000;
const encoder = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  if (!globalThis.crypto?.subtle) throw new Error("التشفير الآمن غير مدعوم في هذا المتصفح.");
  const passwordBytes = encoder.encode(password);
  const passwordBuffer = passwordBytes.buffer.slice(passwordBytes.byteOffset, passwordBytes.byteOffset + passwordBytes.byteLength) as ArrayBuffer;
  const saltBytes = new Uint8Array(salt);
  const saltBuffer = saltBytes.buffer.slice(saltBytes.byteOffset, saltBytes.byteOffset + saltBytes.byteLength) as ArrayBuffer;
  const key = await crypto.subtle.importKey("raw", passwordBuffer, "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: saltBuffer, iterations }, key, 256));
}

export async function managerPasswordConfigured(): Promise<boolean> {
  return (await readManagerCredential()) !== null;
}

export async function configureManagerPassword(password: string, confirmation: string): Promise<void> {
  if (password.length < 10) throw new Error("كلمة مرور المدير يجب ألا تقل عن 10 أحرف.");
  if (password !== confirmation) throw new Error("كلمتا المرور غير متطابقتين.");
  const existing = await readManagerCredential();
  if (existing) throw new Error("تم إعداد كلمة مرور المدير مسبقاً. لا يمكن استبدالها من شاشة الإعداد الأولي.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, ITERATIONS);
  const credential: ManagerCredential = {
    algorithm: "PBKDF2-SHA256", iterations: ITERATIONS,
    salt: toBase64(salt), hash: toBase64(hash), createdAt: new Date().toISOString(),
  };
  await saveManagerCredential(credential);
}

export async function verifyManagerPassword(password: string): Promise<boolean> {
  const credential = await readManagerCredential();
  if (!credential || credential.algorithm !== "PBKDF2-SHA256" ||
      !Number.isInteger(credential.iterations) || credential.iterations < 100_000) return false;
  const actual = await derive(password, fromBase64(credential.salt), credential.iterations);
  const expected = fromBase64(credential.hash);
  if (actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < actual.length; i++) mismatch |= actual[i] ^ expected[i];
  return mismatch === 0;
}


/** Legacy-compatible local PIN hash API retained for existing device credentials. */
export async function hashLocalPin(pin: string): Promise<string> {
  if (!/^\\d{4,12}$/.test(pin)) throw new Error("رمز المدير يجب أن يتكون من 4 إلى 12 رقماً.");
  if (!globalThis.crypto?.subtle) throw new Error("التشفير الآمن غير مدعوم في هذا الجهاز.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(`mizan-pin:${pin}`), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS }, key, 256);
  return `PBKDF2-SHA256$${ITERATIONS}$${toBase64(salt)}$${toBase64(new Uint8Array(bits))}`;
}

export async function verifyLocalPin(pin: string, stored: string): Promise<boolean> {
  if (!pin || !stored || !globalThis.crypto?.subtle) return false;
  try {
    if (stored.startsWith("PBKDF2-SHA256$")) {
      const parts = stored.split("$");
      if (parts.length !== 4 || Number(parts[1]) !== ITERATIONS) return false;
      const salt = fromBase64(parts[2]);
      const expected = fromBase64(parts[3]);
      const key = await crypto.subtle.importKey("raw", encoder.encode(`mizan-pin:${pin}`), "PBKDF2", false, ["deriveBits"]);
      const actual = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: Number(parts[1]) }, key, 256));
      return actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
    }
    if (stored.startsWith("PBKDF2-SHA256") && stored.length > 70) {
      const packed = stored.slice("PBKDF2-SHA256".length);
      const iterationsText = packed.slice(0, 6);
      const salt = fromBase64(packed.slice(6, 30));
      const expected = fromBase64(packed.slice(30));
      const iterations = Number(iterationsText);
      if (!Number.isInteger(iterations) || iterations < 100_000) return false;
      const key = await crypto.subtle.importKey("raw", encoder.encode(`mizan-pin:${pin}`), "PBKDF2", false, ["deriveBits"]);
      const actual = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
      return actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`mizan-pin:${pin}`)));
    return toBase64(digest) === stored;
  } catch {
    return false;
  }
}
