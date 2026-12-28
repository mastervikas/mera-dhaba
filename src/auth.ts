import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

const derive = promisify(scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await derive(password, salt, 64)).toString('hex')}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await derive(password, salt, 64), Buffer.from(hash, 'hex'));
}

export const newToken = () => randomBytes(32).toString('hex');
export const newCode = () => String(randomInt(1e7, 1e8));
export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** Same rule as the salon app: Indian mobiles are kept as the bare 10 digits. */
export function normPhone(value: unknown): string {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

/** An error whose message is shown to the user. */
export class Refused extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Limits failed tries per address. Counters are in memory, so run one server instance. */
export function limitFailures(max: number, windowMs: number): RequestHandler {
  const hits = new Map<string, { count: number; reset: number }>();
  setInterval(() => {
    for (const [k, v] of hits) if (v.reset <= Date.now()) hits.delete(k);
  }, windowMs).unref();
  return (req: Request, res: Response, next: NextFunction) => {
    const keys = [`ip:${req.ip}`, req.body?.phone && `phone:${normPhone(req.body.phone)}`].filter(Boolean) as string[];
    const live = (k: string) => {
      const v = hits.get(k);
      return v && v.reset > Date.now() ? v : undefined;
    };
    if (keys.some((k) => (live(k)?.count ?? 0) >= max)) throw new Refused(429, 'Bahut baar galat hua. 15 minute baad dobara karo.');
    res.on('finish', () => {
      if (res.statusCode < 400) return;
      for (const k of keys) hits.set(k, { count: (live(k)?.count ?? 0) + 1, reset: live(k)?.reset ?? Date.now() + windowMs });
    });
    next();
  };
}
