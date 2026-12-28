import { isRunning, joinLogs, withLog, type Bill, type LogEntry, type Order } from './logic.ts';

/** Stores that are kept in step between phones. */
export const SYNCED = ['settings', 'menu', 'orders', 'cleared', 'bills', 'payments', 'expenses'] as const;
export type Synced = (typeof SYNCED)[number];

/** Combines two copies of the same order. Once closed it stays closed. */
export const mergeOrder = (a: Order, b: Order): Order => {
  const from = a.closed ? a : b;
  return withLog({ ...a, closed: a.closed || b.closed, into: from.into }, joinLogs(a.log, b.log));
};

/** Combines two copies of the same bill. The first one saved wins; a cancel is never lost. */
export const mergeBill = (first: Bill, later: Bill): Bill =>
  later.cancelled && !first.cancelled ? { ...first, cancelled: true, log: joinLogs(first.log, later.log) } : first;

export interface OrderBook {
  get(id: string): Promise<Order | null>;
  /** An open order with items on this table, other than `except`. */
  running(table: string, except: string): Promise<Order | null>;
  put(order: Order): void;
}

/**
 * Puts one phone's copy of an order into the shared book. No item may be lost:
 * - items added after another phone billed or moved the order go to where it moved, or stay on the table as a new order;
 * - two phones starting the same table while offline end up in one order.
 */
export async function receiveOrder(book: OrderBook, incoming: Order): Promise<void> {
  const known = await book.get(incoming.id);
  if (!known) {
    const other = isRunning(incoming) ? await book.running(incoming.table, incoming.id) : null;
    if (!other) return book.put(incoming);
    book.put({ ...incoming, closed: true, into: other.id });
    return book.put(withLog(other, joinLogs(other.log, incoming.log)));
  }
  book.put(mergeOrder(known, incoming));
  if (!known.closed && !incoming.closed) return;

  const [done, open] = known.closed ? [known, incoming] : [incoming, known];
  const had = new Set(done.log.map((e) => e.id));
  const late = open.log.filter((e) => !had.has(e.id) && e.item);
  if (late.length) await addLate(book, done, late);
}

async function addLate(book: OrderBook, done: Order, late: LogEntry[]): Promise<void> {
  let target: Order | null = done;
  while (target?.closed && target.into) target = await book.get(target.into);
  if (!target || target.closed) target = await book.running(done.table, done.id);
  if (target && !target.closed) return book.put(withLog(target, joinLogs(target.log, late)));
  let id = `${done.id}~`;
  while (await book.get(id)) id += '~';
  const rest = withLog({ ...done, id, closed: false, into: null, startedAt: late[0].at }, late);
  if (rest.lines.length) book.put(rest);
}
