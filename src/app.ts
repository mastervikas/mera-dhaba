import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Db } from 'mongodb';
import { checkPassword, hashPassword, limitFailures, newCode, newToken, normPhone, Refused, sha } from './auth.ts';
import { syncer, type RecordRow, type Role, type Shop } from './sync.ts';

interface Person {
  _id: string;
  biz: string;
  role: Role;
  name: string;
  /** Owners only. */
  phone?: string;
  password?: string;
  /** Staff only: hash of a one-time joining code. */
  code?: string;
  codeUntil?: Date;
}
interface Session {
  /** Hash of the token; the token itself is only on the phone. */
  _id: string;
  person: string;
  createdAt: Date;
}

const DAY = 24 * 3600 * 1000;
const text = (v: unknown, max = 60) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * Every collection starts with `dhaba_`: the database is shared with the salon app, whose data is never touched.
 * `origins` are the addresses the app is opened from, when that is not the address of this server.
 */
export async function createApp(db: Db, origins: string[] = []) {
  const shops = db.collection<Shop>('dhaba_shops');
  const people = db.collection<Person>('dhaba_people');
  const sessions = db.collection<Session>('dhaba_sessions');
  const rows = db.collection<RecordRow>('dhaba_records');
  await Promise.all([
    people.createIndex({ phone: 1 }, { unique: true, partialFilterExpression: { phone: { $exists: true } } }),
    people.createIndex({ code: 1 }, { unique: true, partialFilterExpression: { code: { $exists: true } } }),
    people.createIndex({ biz: 1 }),
    sessions.createIndex({ person: 1 }),
    rows.createIndex({ biz: 1, rev: 1 }),
    rows.createIndex({ biz: 1, store: 1, 'doc.no': 1 }),
  ]);
  const runSync = syncer(db);

  const app = express();
  app.disable('x-powered-by');
  // Render sits behind one proxy; this gives the real address for limiting.
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  app.use('/api', (req, res, next) => {
    const origin = req.get('Origin');
    res.vary('Origin');
    if (origin && origins.includes(origin))
      res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Max-Age': '86400' });
    if (req.method === 'OPTIONS') return void res.sendStatus(204);
    next();
  });
  app.use('/api', express.json({ limit: '5mb' }));

  const startSession = async (p: Person) => {
    const token = newToken();
    await sessions.insertOne({ _id: sha(token), person: p._id, createdAt: new Date() });
    return { token, name: p.name, role: p.role };
  };
  const signedIn = async (req: Request, res: Response, next: NextFunction) => {
    const token = req.get('Authorization')?.replace('Bearer ', '');
    const session = token && (await sessions.findOne({ _id: sha(token) }));
    const person = session && (await people.findOne({ _id: session.person }));
    if (!person) throw new Refused(401, 'Dobara login karo.');
    res.locals.me = person;
    res.locals.session = session._id;
    next();
  };
  const ownerOnly = (_req: Request, res: Response, next: NextFunction) => {
    if (res.locals.me.role !== 'owner') throw new Refused(403, 'Yeh sirf malik kar sakte hain.');
    next();
  };
  const guard = limitFailures(10, 15 * 60000);

  app.get('/api/health', (_req, res) => void res.json({ ok: true }));

  app.post('/api/register', guard, async (req, res) => {
    const [shop, name, phone] = [text(req.body?.shop), text(req.body?.name), normPhone(req.body?.phone)];
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!shop || !name) throw new Refused(400, 'Dhabe ka naam aur apna naam dono daalo.');
    if (!/^\d{10}$/.test(phone)) throw new Refused(400, 'Mobile number 10 ank ka daalo.');
    if (password.length < 6 || password.length > 200) throw new Refused(400, 'Password kam se kam 6 akshar ka rakho.');
    const person: Person = { _id: randomUUID(), biz: randomUUID(), role: 'owner', name, phone, password: await hashPassword(password) };
    try {
      await people.insertOne(person);
    } catch (e: any) {
      if (e.code === 11000) throw new Refused(409, 'Is number se account pehle se hai. Login karo.');
      throw e;
    }
    await shops.insertOne({ _id: person.biz, shop, seq: 0, createdAt: new Date() });
    res.json(await startSession(person));
  });

  app.post('/api/login', guard, async (req, res) => {
    const person = await people.findOne({ phone: normPhone(req.body?.phone) || '-' });
    const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
    if (!person?.password || !(await checkPassword(password, person.password))) throw new Refused(400, 'Number ya password galat hai.');
    res.json(await startSession(person));
  });

  app.post('/api/join', guard, async (req, res) => {
    const code = String(req.body?.code ?? '').replace(/\D/g, '');
    const person = await people.findOneAndUpdate(
      { code: sha(code), codeUntil: { $gt: new Date() } },
      { $unset: { code: '', codeUntil: '' } },
    );
    if (!person) throw new Refused(400, 'Code galat hai ya purana ho gaya. Malik se naya code lo.');
    res.json(await startSession(person));
  });

  app.use('/api', signedIn);

  app.post('/api/logout', async (_req, res) => {
    await sessions.deleteOne({ _id: res.locals.session });
    res.json({ ok: true });
  });

  app.post('/api/sync', async (req, res) => void res.json(await runSync(res.locals.me.biz, res.locals.me.role, req.body)));

  const invite = () => {
    const code = newCode();
    return { code, fields: { code: sha(code), codeUntil: new Date(Date.now() + DAY) } };
  };
  app.get('/api/staff', ownerOnly, async (_req, res) => {
    const list = await people.find({ biz: res.locals.me.biz, role: 'staff' }).sort({ name: 1 }).toArray();
    const active = new Set((await sessions.find({ person: { $in: list.map((p) => p._id) } }).toArray()).map((s) => s.person));
    res.json({ staff: list.map((p) => ({ id: p._id, name: p.name, joined: active.has(p._id) })) });
  });
  app.post('/api/staff', ownerOnly, async (req, res) => {
    const name = text(req.body?.name);
    if (!name) throw new Refused(400, 'Staff ka naam daalo.');
    const { code, fields } = invite();
    await people.insertOne({ _id: randomUUID(), biz: res.locals.me.biz, role: 'staff', name, ...fields });
    res.json({ code });
  });
  const mine = (req: Request, res: Response) => ({ _id: String(req.params.id), biz: res.locals.me.biz as string, role: 'staff' as const });
  app.post('/api/staff/:id/code', ownerOnly, async (req, res) => {
    const { code, fields } = invite();
    const found = await people.updateOne(mine(req, res), { $set: fields });
    if (!found.matchedCount) throw new Refused(404, 'Yeh staff nahi mila.');
    res.json({ code });
  });
  app.delete('/api/staff/:id', ownerOnly, async (req, res) => {
    const gone = await people.deleteOne(mine(req, res));
    if (gone.deletedCount) await sessions.deleteMany({ person: String(req.params.id) });
    res.json({ ok: true });
  });

  app.use('/api', () => {
    throw new Refused(404, 'Yeh nahi mila.');
  });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof Refused) return void res.status(err.status).json({ message: err.message });
    if (err.type === 'entity.parse.failed') return void res.status(400).json({ message: 'Galat data aaya.' });
    if (err.type === 'entity.too.large') return void res.status(413).json({ message: 'Data bahut bada hai.' });
    console.error(err);
    res.status(500).json({ message: 'Server me dikkat aayi. Thodi der me dobara karo.' });
  });
  return app;
}
