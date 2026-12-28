import type { Collection, Db } from 'mongodb';
import type { Bill, Order } from './shared/logic.ts';
import { mergeBill, receiveOrder, SYNCED, type OrderBook, type Synced } from './shared/merge.ts';
import { Refused } from './auth.ts';

/** One menu item, order, bill and so on, of one shop. `rev` grows with every change in that shop. */
export interface RecordRow {
  _id: string;
  biz: string;
  store: Synced;
  id: string;
  rev: number;
  doc: any;
}
export interface Shop {
  _id: string;
  shop: string;
  seq: number;
  createdAt: Date;
}
export type Role = 'owner' | 'staff';
export interface Change {
  store: Synced;
  id: string;
  doc: any;
}

const PAGE = 500;
const OWNER_ONLY: Synced[] = ['settings', 'menu', 'expenses'];
/** Staff phones never receive kharcha. */
const HIDDEN_FROM_STAFF: Synced[] = ['expenses'];

function check(body: any): { since: number; changes: Change[] } {
  const { since, changes } = body ?? {};
  const okChange = (c: any) =>
    SYNCED.includes(c?.store) && typeof c.id === 'string' && c.id.length > 0 && c.id.length <= 120 &&
    (c.doc === null || (typeof c.doc === 'object' && c.doc.id === c.id && okDoc(c.store, c.doc)));
  if (!Number.isInteger(since) || since < 0 || !Array.isArray(changes) || changes.length > 200 || !changes.every(okChange))
    throw new Refused(400, 'Galat data aaya. App ko band karke dobara kholo.');
  return { since, changes };
}

function okDoc(store: Synced, doc: any): boolean {
  const okLog = () => Array.isArray(doc.log) && doc.log.every((e: any) => typeof e?.id === 'string' && Number.isFinite(e.at) && Number.isFinite(e.by));
  if (store === 'orders' || store === 'cleared') return okLog() && typeof doc.table === 'string' && typeof doc.closed === 'boolean';
  if (store === 'bills') return okLog() && Number.isInteger(doc.no) && Number.isFinite(doc.total);
  return true;
}

const queues = new Map<string, Promise<unknown>>();
/** Runs one shop's syncs one after another, so no phone can miss a change or overwrite one. Needs a single server instance. */
function inTurn<T>(biz: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(biz) ?? Promise.resolve()).catch(() => {}).then(work);
  queues.set(biz, next);
  const done = () => void (queues.get(biz) === next && queues.delete(biz));
  next.then(done, done);
  return next;
}

/** Records of one shop during one sync: read once, changed in memory, written together. */
class Batch implements OrderBook {
  rows: Collection<RecordRow>;
  biz: string;
  known = new Map<string, any>();
  changed = new Set<string>();
  constructor(rows: Collection<RecordRow>, biz: string) {
    this.rows = rows;
    this.biz = biz;
  }

  key = (store: Synced, id: string) => `${this.biz}:${store}:${id}`;

  async preload(changes: Change[]) {
    const keys = changes.map((c) => this.key(c.store, c.id));
    for (const k of keys) this.known.set(k, undefined);
    for (const r of await this.rows.find({ _id: { $in: keys } }).toArray()) this.known.set(r._id, r.doc);
    if (changes.some((c) => c.store === 'orders'))
      for (const r of await this.rows.find({ biz: this.biz, store: 'orders', 'doc.closed': false }).toArray()) this.known.set(r._id, r.doc);
    const nos = changes.filter((c) => c.store === 'bills' && c.doc).map((c) => c.doc.no as number);
    if (nos.length)
      for (const r of await this.rows.find({ biz: this.biz, store: 'bills', 'doc.no': { $in: nos } }).toArray()) this.usedNos.add(r.doc.no);
  }

  /** `undefined` when never seen, `null` when deleted. */
  async read(store: Synced, id: string): Promise<any> {
    const k = this.key(store, id);
    if (!this.known.has(k)) this.known.set(k, (await this.rows.findOne({ _id: k }))?.doc);
    return this.known.get(k);
  }
  write(store: Synced, id: string, doc: any) {
    const k = this.key(store, id);
    if (JSON.stringify(this.known.get(k)) === JSON.stringify(doc)) return;
    this.known.set(k, doc);
    this.changed.add(k);
  }

  get = async (id: string): Promise<Order | null> => (await this.read('orders', id)) ?? null;
  put = (order: Order) => this.write('orders', order.id, order);
  running = async (table: string, except: string): Promise<Order | null> => {
    const prefix = this.key('orders', '');
    for (const [k, doc] of this.known)
      if (k.startsWith(prefix) && doc && !doc.closed && doc.table === table && doc.id !== except && doc.lines.length) return doc;
    return null;
  };

  private lastNo?: number;
  private usedNos = new Set<number>();
  /** Two phones billing offline can pick the same number; the later one gets the next free number. */
  async freeNo(wanted: number): Promise<number> {
    if (!this.usedNos.has(wanted)) {
      this.usedNos.add(wanted);
      return wanted;
    }
    this.lastNo ??= (await this.rows.find({ biz: this.biz, store: 'bills' }).sort({ 'doc.no': -1 }).limit(1).next())?.doc.no ?? 0;
    const no = Math.max(this.lastNo!, ...this.usedNos) + 1;
    this.usedNos.add(no);
    return no;
  }
}

async function applyChange(batch: Batch, { store, id, doc }: Change, role: Role) {
  if (role === 'staff' && OWNER_ONLY.includes(store)) return;
  if (store === 'orders') {
    if (doc) await receiveOrder(batch, doc);
    return;
  }
  const known = await batch.read(store, id);
  if (store === 'bills') {
    if (!doc) return;
    if (!known) return batch.write(store, id, { ...doc, no: await batch.freeNo(doc.no) });
    if (role === 'owner') batch.write(store, id, mergeBill(known as Bill, doc));
    return;
  }
  // Ids are never reused, so a deleted record stays deleted.
  if (known === null) return;
  if (known && store === 'payments') return;
  batch.write(store, id, doc);
}

export function syncer(db: Db) {
  const rows = db.collection<RecordRow>('dhaba_records');
  const shops = db.collection<Shop>('dhaba_shops');

  return (biz: string, role: Role, body: unknown) => {
    const { since, changes } = check(body);
    return inTurn(biz, async () => {
      const batch = new Batch(rows, biz);
      if (changes.length) {
        await batch.preload(changes);
        for (const c of changes) await applyChange(batch, c, role);
      }
      if (batch.changed.size) {
        const shop = await shops.findOneAndUpdate({ _id: biz }, { $inc: { seq: batch.changed.size } }, { returnDocument: 'after' });
        let rev = shop!.seq - batch.changed.size;
        await rows.bulkWrite(
          [...batch.changed].map((_id) => {
            const [, store, ...id] = _id.split(':');
            return { updateOne: { filter: { _id }, update: { $set: { biz, store: store as Synced, id: id.join(':'), rev: ++rev, doc: batch.known.get(_id) ?? null } }, upsert: true } };
          }),
        );
      }

      const visible = role === 'staff' ? { store: { $nin: HIDDEN_FROM_STAFF } } : {};
      // A new phone has no use for finished orders or deleted records.
      const fresh = since === 0 ? { doc: { $ne: null }, 'doc.closed': { $ne: true } } : {};
      const orCleared = since === 0 ? { $or: [fresh, { store: 'cleared' as const, doc: { $ne: null } }] } : {};
      const page = await rows.find({ biz, rev: { $gt: since }, ...visible, ...orCleared }).sort({ rev: 1 }).limit(PAGE + 1).toArray();
      const more = page.length > PAGE;
      const sending = page.slice(0, PAGE);

      // Always answer with the final copy of what was sent, as it may differ from the phone's.
      const have = new Set(sending.map((r) => r._id));
      const records = sending.map(({ store, id, doc }) => ({ store, id, doc }));
      for (const c of changes)
        if (!have.has(batch.key(c.store, c.id)) && !(role === 'staff' && HIDDEN_FROM_STAFF.includes(c.store)))
          records.push({ store: c.store, id: c.id, doc: (await batch.read(c.store, c.id)) ?? null });

      const seq = (await shops.findOne({ _id: biz }))?.seq ?? 0;
      return { rev: more ? sending.at(-1)!.rev : seq, more, records };
    });
  };
}
