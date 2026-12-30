// Authenticator codes (RFC 6238).
import crypto from 'node:crypto';

export function readKey(text) {
  let [key, digits, period, hash] = [text.trim(), 6, 30, 'sha1'];
  if (/^otpauth:/i.test(key)) {
    const q = new URL(key).searchParams;
    [key, digits, period, hash] = [q.get('secret') ?? '', Number(q.get('digits') ?? 6), Number(q.get('period') ?? 30), (q.get('algorithm') ?? 'sha1').toLowerCase()];
  }
  const letters = key.replace(/[\s=-]/g, '').toUpperCase();
  if (!/^[A-Z2-7]{8,}$/.test(letters) || !['sha1', 'sha256', 'sha512'].includes(hash) || !(digits >= 6 && digits <= 8) || !(period > 0)) {
    throw new Error('That is not an authenticator setup key. It is the long code of letters and digits shown next to the QR code.');
  }
  let bits = '';
  for (const c of letters) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0');
  return { key: Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))), digits, period, hash };
}

export function code(text, now = Date.now()) {
  const { key, digits, period, hash } = readKey(text);
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / period)));
  const h = crypto.createHmac(hash, key).update(step).digest();
  const at = h[h.length - 1] & 15;
  return String((h.readUInt32BE(at) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}
