export type Size = 'full' | 'half';
export type PayMode = 'cash' | 'upi' | 'udhaar';

export interface MenuItem {
  id: string;
  name: string;
  cat: string;
  price: number;
  /** Half plate price; null when the item has only one size. */
  half: number | null;
  off: boolean;
  /** Picture the owner chose; without it one is picked from the name. */
  icon?: string;
}

/** Built-in items first, then the owner's own in the order they were added ("n" and a time), on every phone. */
export function menuOrder(menu: MenuItem[]): MenuItem[] {
  const rank = (id: string) => (/^m\d+$/.test(id) ? 0 : id.startsWith('n') ? 2 : 1);
  return [...menu].sort((a, b) => rank(a.id) - rank(b.id) || (a.id < b.id ? -1 : 1));
}

export interface Line {
  itemId: string;
  name: string;
  size: Size | null;
  price: number;
  qty: number;
}

export type Item = Omit<Line, 'qty'>;

/** Who made a change: the phone it came from and the name of the person signed in there. */
export interface Actor {
  dev: string;
  who: string;
}

/**
 * One thing that happened to an order. Entries are only ever added, and the items of an order are
 * worked out from them, so two phones can change one order offline and both changes survive.
 * `base` holds items carried over from an older version of the app and is not shown.
 */
export interface LogEntry extends Actor {
  id: string;
  at: number;
  kind: 'change' | 'undo' | 'redo' | 'base' | 'note' | 'shift' | 'remove';
  text: string;
  by: number;
  item: Item | null;
  /** For a 'shift': label of the table the item went to or came from. */
  other?: string;
  /** For a 'remove': id of the entry that was added by mistake. */
  ref?: string;
}

/** One customer's order. `table` is `T<number>`, or `P<timestamp>` for a parcel. */
export interface Order {
  id: string;
  table: string;
  label: string;
  startedAt: number;
  log: LogEntry[];
  /** Worked out from `log`; change it only through `withLog`. */
  lines: Line[];
  /** Billed, removed or moved. */
  closed: boolean;
  /** The order this one was moved into, so late changes from another phone can follow it. */
  into: string | null;
}

export interface Totals {
  subtotal: number;
  discount: number;
  gst: number;
  total: number;
}

export interface Bill extends Totals {
  id: string;
  no: number;
  label: string;
  lines: Line[];
  gstPct: number;
  paid: Record<PayMode, number>;
  customer: string;
  at: number;
  cancelled: boolean;
  log: LogEntry[];
}

/** Money received against earlier udhaar. */
export interface Payment {
  id: string;
  customer: string;
  amount: number;
  mode: 'cash' | 'upi';
  at: number;
}

export interface Expense {
  id: string;
  note: string;
  amount: number;
  at: number;
}

export interface Settings {
  id: 'settings';
  shop: string;
  phone: string;
  tables: number;
  gstPct: number;
  /** Bills before this hour count in the previous day, for places open past midnight. */
  dayEndHour: number;
}

export interface Data {
  settings: Settings;
  menu: MenuItem[];
  orders: Order[];
  /** Orders removed without a bill. */
  cleared: Order[];
  bills: Bill[];
  payments: Payment[];
  expenses: Expense[];
}

const sum = <T>(list: T[], pick: (item: T) => number) => list.reduce((n, item) => n + pick(item), 0);

export const rupees = (n: number) => `${n < 0 ? '-' : ''}₹${Math.abs(n).toLocaleString('en-IN')}`;

/** Reads a typed amount as whole rupees; anything unusable becomes 0. */
export function toAmount(text: string): number {
  const n = Math.round(Number(text));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const lineKey = (l: Item) => `${l.itemId}|${l.size ?? ''}|${l.price}`;

const byTime = (a: LogEntry, b: LogEntry) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface ShownEntry extends LogEntry {
  /** Quantity of the item after this entry. */
  qty: number;
  /** Entries joined into this one that can still be removed as added by mistake. */
  canRemove: string[];
  /** Taken off later through the history. */
  removed: boolean;
}

function replay(log: LogEntry[]): { lines: Line[]; shown: Omit<ShownEntry, 'canRemove' | 'removed'>[] } {
  const lines = new Map<string, Line>();
  const shown: Omit<ShownEntry, 'canRemove' | 'removed'>[] = [];
  for (const e of log) {
    let qty = 0;
    if (e.item) {
      const key = lineKey(e.item);
      qty = Math.max(0, (lines.get(key)?.qty ?? 0) + e.by);
      if (qty) lines.set(key, { ...e.item, qty });
      else lines.delete(key);
    }
    if (e.kind !== 'base') shown.push({ ...e, qty });
  }
  return { lines: [...lines.values()], shown };
}

export function withLog(order: Order, log: LogEntry[]): Order {
  const sorted = [...log].sort(byTime);
  return { ...order, log: sorted, lines: replay(sorted).lines };
}

export function joinLogs(a: LogEntry[], b: LogEntry[]): LogEntry[] {
  const seen = new Set(a.map((e) => e.id));
  return [...a, ...b.filter((e) => !seen.has(e.id))];
}

/** Adds one entry. It is dated after everything already there, so a phone with a slow clock still comes last. */
export function addEntry(order: Order, entry: Omit<LogEntry, 'at'>, now: number): Order {
  const at = Math.max(now, (order.log.at(-1)?.at ?? 0) + 1);
  return withLog({ ...order, startedAt: order.startedAt || at }, [...order.log, { ...entry, at }]);
}

/** What this phone can undo and redo. Another phone's changes are left alone. */
export function undoSteps(log: LogEntry[], dev: string): { undo: LogEntry[]; redo: LogEntry[] } {
  let undo: LogEntry[] = [];
  let redo: LogEntry[] = [];
  for (const e of log) {
    if (e.kind === 'shift' && e.item) {
      // Undoing an older step of this item now would leave it on both tables, or on none.
      const key = lineKey(e.item);
      const others = (step: LogEntry) => !step.item || lineKey(step.item) !== key;
      undo = undo.filter(others);
      redo = redo.filter(others);
    }
    if (e.kind === 'remove') {
      undo = undo.filter((step) => step.id !== e.ref);
      redo = redo.filter((step) => step.id !== e.ref);
    }
    if (e.dev !== dev) continue;
    if (e.kind === 'change') {
      undo.push(e);
      redo = [];
    } else if (e.kind === 'undo') {
      const step = undo.pop();
      if (step) redo.push(step);
    } else if (e.kind === 'redo') {
      const step = redo.pop();
      if (step) undo.push(step);
    }
  }
  return { undo, redo };
}

/** Additions that still count: not undone, not removed already, and not from before the item was shifted to another table. */
function removable(log: LogEntry[]): Set<string> {
  const devs = new Set(log.map((e) => e.dev));
  return new Set([...devs].flatMap((dev) => undoSteps(log, dev).undo).filter((e) => e.by > 0 && e.item).map((e) => e.id));
}

/**
 * Takes entries that were added by mistake off the order. They stay in the history, with who removed them.
 * The new ids come from the old ones, so two phones removing the same entry take it off only once.
 */
export function removeEntries(order: Order, ids: string[], who: Actor, now: number): Order {
  const can = removable(order.log);
  for (const e of order.log.filter((x) => ids.includes(x.id) && can.has(x.id)))
    order = addEntry(order, { id: `rm-${e.id}`, kind: 'remove', text: e.text, by: -e.by, item: e.item, ref: e.id, ...who }, now);
  return order;
}

/** History for reading: quick repeated taps on one item are joined, so six taps read as one "+6". */
export function history(log: LogEntry[]): ShownEntry[] {
  const out: ShownEntry[] = [];
  const can = removable(log);
  const gone = new Set(log.map((e) => e.ref));
  for (const step of replay(log).shown) {
    const e: ShownEntry = { ...step, canRemove: can.has(step.id) ? [step.id] : [], removed: gone.has(step.id) };
    const last = out.at(-1);
    const same =
      last && e.kind !== 'note' && e.kind !== 'shift' && last.kind === e.kind && last.text === e.text && last.who === e.who && last.removed === e.removed &&
      last.by > 0 === e.by > 0 && e.at - last.at < 60000;
    if (same) out[out.length - 1] = { ...e, by: last.by + e.by, canRemove: [...last.canRemove, ...e.canRemove] };
    else out.push(e);
  }
  return out;
}

/** Takes some items off one order and puts them on another. Both histories say where they went. */
export function shiftLines(from: Order, to: Order, lines: Line[], who: Actor, newId: () => string, now: number): { from: Order; to: Order } {
  for (const { qty, ...item } of lines) {
    const step = (by: number, other: string) => ({ id: newId(), kind: 'shift' as const, text: lineName(item), by, item, other, ...who });
    from = addEntry(from, step(-qty, to.label), now);
    to = addEntry(to, step(qty, from.label), now);
  }
  return { from, to };
}

export const isRunning = (o: Order) => !o.closed && o.lines.length > 0;

/** Orders that ended without a bill: removed ones, and ones where every item was taken off. */
export function endedWithoutBill(data: Data, period: string): Order[] {
  const last = (o: Order) => o.log.at(-1)?.at ?? o.startedAt;
  return [...data.cleared, ...data.orders.filter((o) => !o.closed && !o.lines.length && o.log.length)]
    .filter((o) => dayKey(last(o), data.settings.dayEndHour).startsWith(period))
    .sort((a, b) => last(b) - last(a));
}

const KIND_TEXT: Record<string, string> = { undo: 'Undo: ', redo: 'Redo: ' };
export const signed = (n: number) => `${n > 0 ? '+' : '−'}${Math.abs(n)}`;
export const entryText = (e: Pick<LogEntry, 'kind' | 'text' | 'by'>) =>
  e.kind === 'note' ? e.text : `${KIND_TEXT[e.kind] ?? ''}${e.text} ${signed(e.by)}`;

/** Entries from version 2 had no id or item; they stay readable as plain notes. */
const upgradeLog = (log: any[] | undefined, prefix: string): LogEntry[] =>
  (log ?? []).map((e, i) =>
    e.id ? e : {
      id: `${prefix}-${i}`, at: e.at, kind: 'note', by: 0, item: null, dev: '', who: '',
      text: e.kind === 'note' ? e.text : `${entryText(e)}${e.qty ? `, kul ${e.qty}` : ', hat gaya'}`,
    });

function upgradeOrder(o: any): Order {
  if (o.table) return o;
  const id = `old-${o.id}-${o.startedAt}`;
  const log = upgradeLog(o.log, id);
  const at = log.at(-1)?.at ?? o.startedAt;
  const base = (o.lines as Line[]).map(({ qty, ...item }, i): LogEntry => ({
    id: `${id}-b${i}`, at, kind: 'base', text: lineName(item), by: qty, item, dev: '', who: '',
  }));
  const order = { id, table: o.orderId ?? o.id, label: o.label, startedAt: o.startedAt, log: [], lines: [], closed: !!o.orderId, into: null };
  return withLog(order, [...log, ...base]);
}

/** Brings data saved by an older version of the app to the current shape. */
export function upgrade(data: Data): Data {
  return {
    ...data,
    cleared: (data.cleared ?? []).map(upgradeOrder),
    orders: data.orders.map(upgradeOrder),
    bills: data.bills.map((b) => ({ ...b, log: upgradeLog(b.log, b.id) })),
  };
}

export function totals(lines: Line[], discount: number, gstPct: number): Totals {
  const subtotal = sum(lines, (l) => l.price * l.qty);
  const off = Math.min(Math.max(0, discount), subtotal);
  const gst = Math.round(((subtotal - off) * gstPct) / 100);
  return { subtotal, discount: off, gst, total: subtotal - off + gst };
}

/** Splits a bill total by mode. In udhaar, `paidNow` is the cash given today and the rest is owed. */
export function splitPayment(total: number, mode: PayMode, paidNow: number): Record<PayMode, number> {
  if (mode !== 'udhaar') return { cash: 0, upi: 0, udhaar: 0, [mode]: total };
  const cash = Math.min(Math.max(0, paidNow), total);
  return { cash, upi: 0, udhaar: total - cash };
}

export function dayKey(at: number, dayEndHour: number): string {
  const d = new Date(at);
  d.setHours(d.getHours() - dayEndHour);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Moves a `YYYY-MM-DD` day or a `YYYY-MM` month by whole steps. */
export function shiftPeriod(period: string, by: number): string {
  const [y, m, d] = period.split('-').map(Number);
  if (d === undefined) return dayKey(new Date(y, m - 1 + by, 1, 12).getTime(), 0).slice(0, 7);
  return dayKey(new Date(y, m - 1, d + by, 12).getTime(), 0);
}

export interface ReportBar {
  /** First day of the bar, or the hour or weekday (0 is Sunday) it stands for. */
  key: string;
  value: number;
  bills: number;
}

/** Sales over the last `days` days up to `today`, next to the same number of days before them. */
export function report(data: Data, days: number, today: string) {
  const { dayEndHour } = data.settings;
  const first = shiftPeriod(today, 1 - days);
  const before = shiftPeriod(first, -days);
  const inNow = (day: string) => day >= first && day <= today;
  const sold = data.bills.filter((b) => !b.cancelled).map((b) => ({ b, day: dayKey(b.at, dayEndHour) }));
  const now = sold.filter((x) => inNow(x.day));
  // Without records for all of the days before, a comparison would show growth that never happened.
  const old = sold.some((x) => x.day <= before) ? sold.filter((x) => x.day >= before && x.day < first) : [];
  const bills = now.map((x) => x.b);
  const sale = sum(bills, (b) => b.total);
  const spent = sum(data.expenses.filter((e) => inNow(dayKey(e.at, dayEndHour))), (e) => e.amount);

  const byDay = new Map<string, ReportBar>();
  for (let i = 0; i < days; i++) {
    const key = shiftPeriod(first, i);
    byDay.set(key, { key, value: 0, bills: 0 });
  }
  const hours = Array.from({ length: 24 }, (_, i): ReportBar => ({ key: String((i + dayEndHour) % 24), value: 0, bills: 0 }));
  const add = (bar: ReportBar, b: Bill) => {
    bar.value += b.total;
    bar.bills += 1;
  };
  for (const { b, day } of now) {
    add(byDay.get(day)!, b);
    add(hours[(new Date(b.at).getHours() - dayEndHour + 24) % 24], b);
  }
  const daily = [...byDay.values()];

  // Average per weekday, over the days that had a bill, so a closed day does not pull it down.
  const weekdays = [1, 2, 3, 4, 5, 6, 0].map((w): ReportBar => {
    const open = daily.filter((d) => d.bills && weekdayOf(d.key) === w);
    return { key: String(w), value: open.length ? Math.round(sum(open, (d) => d.value) / open.length) : 0, bills: sum(open, (d) => d.bills) };
  });

  const catOf = new Map(data.menu.map((m) => [m.id, m.cat]));
  const items = new Map<string, { name: string; qty: number; amount: number }>();
  const cats = new Map<string, number>();
  for (const l of bills.flatMap((b) => b.lines)) {
    const name = lineName(l);
    const row = items.get(name) ?? { name, qty: 0, amount: 0 };
    items.set(name, { name, qty: row.qty + l.qty, amount: row.amount + l.qty * l.price });
    const cat = catOf.get(l.itemId) ?? 'Aur';
    cats.set(cat, (cats.get(cat) ?? 0) + l.qty * l.price);
  }
  const removed = [
    ...data.cleared, ...data.orders.filter((o) => !o.closed && !o.lines.length && o.log.length),
  ].filter((o) => inNow(dayKey(o.log.at(-1)?.at ?? o.startedAt, dayEndHour)));

  return {
    sale, spent, count: bills.length,
    average: bills.length ? Math.round(sale / bills.length) : 0,
    oldSale: sum(old, (x) => x.b.total), oldCount: old.length,
    paid: { cash: sum(bills, (b) => b.paid.cash), upi: sum(bills, (b) => b.paid.upi), udhaar: sum(bills, (b) => b.paid.udhaar) },
    daily, hours, weekdays,
    items: [...items.values()],
    cats: [...cats].map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount),
    cancelled: data.bills.filter((b) => b.cancelled && inNow(dayKey(b.at, dayEndHour))).length,
    removed: removed.length,
  };
}

function weekdayOf(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
}

/** Joins daily bars into weeks, for periods too long to show day by day. */
export function weekly(daily: ReportBar[]): ReportBar[] {
  const weeks: ReportBar[] = [];
  daily.forEach((d, i) => {
    if (i % 7 === 0) weeks.push({ ...d });
    else {
      const week = weeks.at(-1)!;
      week.value += d.value;
      week.bills += d.bills;
    }
  });
  return weeks;
}

/** Hisab for a day (`YYYY-MM-DD`) or a month (`YYYY-MM`). */
export function summary(data: Data, period: string) {
  const inPeriod = (x: { at: number }) => dayKey(x.at, data.settings.dayEndHour).startsWith(period);
  const all = data.bills.filter(inPeriod).sort((a, b) => b.at - a.at);
  const bills = all.filter((b) => !b.cancelled);
  const payments = data.payments.filter(inPeriod);
  const expenses = data.expenses.filter(inPeriod).sort((a, b) => b.at - a.at);

  const items = new Map<string, { name: string; qty: number; amount: number }>();
  for (const l of bills.flatMap((b) => b.lines)) {
    const name = lineName(l);
    const row = items.get(name) ?? { name, qty: 0, amount: 0 };
    items.set(name, { name, qty: row.qty + l.qty, amount: row.amount + l.qty * l.price });
  }

  const sale = sum(bills, (b) => b.total);
  const cash = sum(bills, (b) => b.paid.cash);
  const spent = sum(expenses, (e) => e.amount);
  const oldCash = sum(payments.filter((p) => p.mode === 'cash'), (p) => p.amount);
  const oldUpi = sum(payments.filter((p) => p.mode === 'upi'), (p) => p.amount);
  return {
    all,
    count: bills.length,
    sale,
    cash,
    upi: sum(bills, (b) => b.paid.upi),
    udhaar: sum(bills, (b) => b.paid.udhaar),
    oldCash,
    oldUpi,
    expenses,
    spent,
    saving: sale - spent,
    cashInHand: cash + oldCash - spent,
    items: [...items.values()].sort((a, b) => b.qty - a.qty),
  };
}

export const customerKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

export interface KhataEntry {
  id: string;
  at: number;
  /** Positive when the customer took udhaar, negative when they paid. */
  amount: number;
  note: string;
  billId?: string;
}

export function khata(bills: Bill[], payments: Payment[]) {
  const people = new Map<string, { key: string; name: string; balance: number; entries: KhataEntry[] }>();
  const add = (name: string, entry: KhataEntry) => {
    const key = customerKey(name);
    const person = people.get(key) ?? { key, name: name.trim(), balance: 0, entries: [] };
    person.balance += entry.amount;
    person.entries.push(entry);
    people.set(key, person);
  };
  for (const b of bills)
    if (!b.cancelled && b.paid.udhaar > 0)
      add(b.customer, { id: b.id, at: b.at, amount: b.paid.udhaar, note: `Bill ${b.no}`, billId: b.id });
  for (const p of payments)
    add(p.customer, { id: p.id, at: p.at, amount: -p.amount, note: p.mode === 'upi' ? 'UPI se diya' : 'Cash diya' });
  for (const p of people.values()) p.entries.sort((a, b) => b.at - a.at);
  return [...people.values()].sort((a, b) => b.balance - a.balance);
}

export const lineName = (l: Pick<Line, 'name' | 'size'>) => (l.size === 'half' ? `${l.name} (Half)` : l.name);

const LISTS = ['menu', 'orders', 'bills', 'payments', 'expenses'] as const;

/** Reads a backup file, or throws a message that can be shown to the user. */
export function parseBackup(text: string): Data {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Yeh file padhi nahi ja saki. Sahi backup file chuno.');
  }
  const d = raw?.data;
  const okLists = LISTS.every((k) => Array.isArray(d?.[k]) && d[k].every((x: any) => typeof x?.id === 'string'));
  if (raw?.app !== 'table-manager' || d?.settings?.id !== 'settings' || !okLists)
    throw new Error('Yeh Mera Dhaba ka backup nahi hai.');
  return upgrade(d as Data);
}
