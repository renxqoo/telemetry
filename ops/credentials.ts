import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const seedSchema = z.strictObject({
  projectId: z.uuid(),
  browserKey: z.string().regex(/^pub_[0-9a-f]{32}$/),
  writeSecret: token,
  operatorSecret: token,
  adminSecret: token,
});
export function createSeed() {
  const secret = () => randomBytes(32).toString('base64url');
  return {
    projectId: randomUUID(),
    browserKey: 'pub_' + randomBytes(16).toString('hex'),
    writeSecret: secret(),
    operatorSecret: secret(),
    adminSecret: secret(),
  };
}
