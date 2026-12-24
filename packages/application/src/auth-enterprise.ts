import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      out += base32Alphabet[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) out += base32Alphabet[(value << (5 - bits)) & 31]!;
  return out;
}

export function decodeBase32(encoded: string): Buffer {
  const clean = encoded.replace(/=+$/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = base32Alphabet.indexOf(clean[i]!);
    if (idx < 0) throw new Error('Invalid base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

export function computeTotpCode(secret: string, timeMs: number, stepSeconds = 30): string {
  const counter = BigInt(Math.floor(timeMs / 1000 / stepSeconds));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter, 0);
  const key = decodeBase32(secret);
  const hmac = createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(
  secret: string,
  code: string,
  timeMs: number,
  options: { stepSeconds?: number; window?: number; lastUsedStep?: number | null } = {},
): { valid: boolean; step?: number } {
  if (!/^\d{6}$/.test(code)) return { valid: false };
  const stepSeconds = options.stepSeconds ?? 30;
  const window = options.window ?? 1;
  const currentStep = Math.floor(timeMs / 1000 / stepSeconds);
  const codeBuf = Buffer.from(code, 'utf8');
  for (let delta = -window; delta <= window; delta += 1) {
    const candidateStep = currentStep + delta;
    if (candidateStep < 0) continue;
    if (options.lastUsedStep != null && candidateStep <= options.lastUsedStep) continue;
    const expected = computeTotpCode(secret, candidateStep * stepSeconds * 1000, stepSeconds);
    if (timingSafeEqual(codeBuf, Buffer.from(expected, 'utf8'))) {
      return { valid: true, step: candidateStep };
    }
  }
  return { valid: false };
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code.trim().toUpperCase(), 'utf8').digest('hex');
}

export function generateRecoveryCodes(count = 8): { plaintext: string[]; hashes: string[] } {
  const plaintext: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const raw = randomBytes(5).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
    plaintext.push(formatted);
    hashes.push(hashRecoveryCode(formatted));
  }
  return { plaintext, hashes };
}

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  const expected = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(challenge, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
