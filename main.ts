// Pemburu Lambat - deterministic pump.fun paper-trading bot.
// Protocol: agent-fun/replay/v2. JSON lines on stdin, one reply per batch.
// Pure function of the messages it receives: integer math only (BigInt),
// no clocks, no randomness, no file reads, no network, no environment reads.

const LAMPORTS_PER_SOL = 1000000000n;

// --- Tunable parameters (from the tested brief) ---
const TARGET_PER_COIN = 300000000n; // 0.3 SOL per coin, total buys sent
const ADD_AMOUNT = 100000000n; // 0.1 SOL per add
const MIN_BUY = 5000000n; // 0.005 SOL minimum order
const MIN_PIECE = 2000000n; // 0.002 SOL minimum split piece
const MIN_REAL_QUOTE = 10000000000n; // 10 SOL
const MAX_REAL_QUOTE = 30000000000n; // 30 SOL
const MAX_CREATOR_BUY = 2500000000n; // 2.5 SOL creator buys in creation slot
const MIN_TRADES = 5;
const MIN_BUYERS = 50;
const MIN_WINDOW_BUYERS = 5;
const MIN_AGE_SLOTS = 20;
const MAX_FIRST_AGE_SLOTS = 1500;
const ADD_GAP_SLOTS = 50;
const ADD_RISE_BPS = 250n; // 2.5% above last decision price
const MAX_ADDS = 2;
const STOP_LOSS_BPS = 1000n; // exit 10% below cost
const TRAIL_TRIGGER_BPS = 1000n; // trailing arms at +10% over cost
const TRAIL_DROP_BPS = 800n; // exit 8% below best value
const MAX_HOLD_SLOTS = 3000;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const SLIPPAGE_BPS = 10000;
const CURVE_FEE_BPS = 125n; // 1.25% curve fee, rounded up
const PACING_TARGET_FILLS = 300;
const PACING_WINDOW_SEC = 21600;
const PACING_BEHIND_BIG = 45; // fills behind target -> 3 pieces instead of 2

const DEFAULT_BASE_FEE = 5000n;
const DEFAULT_PRIORITY_FEE = 100000n;

// --- Small helpers for defensive field access ---
function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function pick(obj: Record<string, unknown> | undefined, keys: string[]): unknown {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function toBig(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return 0n;
    return BigInt(Math.trunc(v));
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (s === "") return 0n;
    try {
      return BigInt(s);
    } catch {
      const n = Number(s);
      if (!Number.isFinite(n)) return 0n;
      return BigInt(Math.trunc(n));
    }
  }
  return 0n;
}

function toNum(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  return 0;
}

function toStr(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  return "";
}

function normTs(ts: number): number {
  // Block timestamps are seconds; tolerate milliseconds.
  if (ts > 100000000000) return Math.floor(ts / 1000);
  return ts;
}

// --- State ---
interface RecentTrade {
  slot: number;
  isBuy: boolean;
  lamports: bigint;
  actor: string;
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  vq: bigint; // latest virtual quote reserve
  vt: bigint; // latest virtual token reserve
  rq: bigint; // latest real quote reserve
  rt: bigint; // latest real token reserve
  creatorBuysAtCreation: bigint;
  tradeCount: number;
  buyers: Set<string>;
  buyLamports: bigint;
  sellLamports: bigint;
  creatorSold: boolean;
  recent: RecentTrade[];
  buysSent: number;
  addsSent: number;
  buyLamportsSent: bigint;
  decQ: bigint;
  decT: bigint;
  decSlot: number;
  done: boolean;
  completed: boolean;
}

interface PosRec {
  mint: string;
  openedSlot: number;
  txFees: bigint;
  bestValue: bigint;
  creatorSoldAtOpen: boolean;
}

interface PendingOrder {
  mint: string;
  side: string;
  quote: bigint;
}

interface MarkRes {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

const coins = new Map<string, Coin>();
const coinOrder: string[] = [];
const posRecs = new Map<string, PosRec>();
const pending = new Map<string, PendingOrder>();
const selling = new Set<string>();

let txFee = DEFAULT_BASE_FEE + DEFAULT_PRIORITY_FEE;
let maxPositions = MAX_POSITIONS;
let maxOrders = MAX_ORDERS;
let filledCount = 0;
let firstTs = 0;
let latestTs = 0;
let orderCounter = 0;
let currentSlot = 0;

function nextClientId(): string {
  orderCounter += 1;
  return "o" + String(orderCounter);
}

function getCoin(mint: string): Coin | undefined {
  return coins.get(mint);
}

function ensureCoin(mint: string, createdSlot: number, creator: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator,
      createdSlot,
      vq: 0n,
      vt: 0n,
      rq: 0n,
      rt: 0n,
      creatorBuysAtCreation: 0n,
      tradeCount: 0,
      buyers: new Set<string>(),
      buyLamports: 0n,
      sellLamports: 0n,
      creatorSold: false,
      recent: [],
      buysSent: 0,
      addsSent: 0,
      buyLamportsSent: 0n,
      decQ: 0n,
      decT: 0n,
      decSlot: 0,
      done: false,
      completed: false,
    };
    coins.set(mint, c);
    coinOrder.push(mint);
  }
  return c;
}

// Net flow and distinct buyers in the last 50 slots.
function flow50(c: Coin, slot: number): { net: bigint; buyers: number } {
  const cutoff = slot - 50;
  let net = 0n;
  const buyers = new Set<string>();
  const kept: RecentTrade[] = [];
  for (const t of c.recent) {
    if (t.slot <= cutoff) continue;
    kept.push(t);
    if (t.isBuy) {
      net += t.lamports;
      if (t.actor !== "" && t.actor !== c.creator) buyers.add(t.actor);
    } else {
      net -= t.lamports;
    }
  }
  c.recent = kept;
  return { net, buyers: buyers.size };
}

function pacingPieces(): number {
  let elapsed = latestTs - firstTs;
  if (elapsed < 0) elapsed = 0;
  if (elapsed > PACING_WINDOW_SEC) elapsed = PACING_WINDOW_SEC;
  // behind = 300 * elapsed / 21600 - filled; compare in integers.
  const behindNum = PACING_TARGET_FILLS * elapsed - filledCount * PACING_WINDOW_SEC;
  if (behindNum <= 0) return 1;
  if (behindNum > PACING_BEHIND_BIG * PACING_WINDOW_SEC) return 3;
  return 2;
}

function splitBuy(amount: bigint): bigint[] {
  let pieces = pacingPieces();
  if (pieces > 6) pieces = 6;
  while (pieces > 1 && amount / BigInt(pieces) < MIN_PIECE) pieces -= 1;
  if (pieces <= 1) return [amount];
  const piece = amount / BigInt(pieces);
  const out: bigint[] = [];
  for (let i = 0; i < pieces - 1; i++) out.push(piece);
  out.push(amount - piece * BigInt(pieces - 1));
  return out;
}

function splitSell(tokens: bigint): bigint[] {
  let pieces = pacingPieces();
  if (pieces > 6) pieces = 6;
  if (pieces <= 1) return [tokens];
  const piece = tokens / BigInt(pieces);
  if (piece === 0n) return [tokens];
  const out: bigint[] = [];
  for (let i = 0; i < pieces - 1; i++) out.push(piece);
  out.push(tokens - piece * BigInt(pieces - 1));
  return out;
}

// Value of selling `tokens` against reserves (vq, vt), after the 1.25% curve
// fee rounded up. Integer math only.
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  const denom = vt + tokens;
  if (denom <= 0n || vq <= 0n || tokens <= 0n) return 0n;
  const gross = (tokens * vq) / denom;
  const fee = (gross * CURVE_FEE_BPS + 9999n) / 10000n;
  const net = gross - fee;
  return net > 0n ? net : 0n;
}

function freeCash(cash: bigint): bigint {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === "buy") free -= p.quote;
  }
  return free;
}

function hasPendingBuy(mint: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === "buy") return true;
  }
  return false;
}

function hasPendingSell(mint: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === "sell") return true;
  }
  return false;
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function sendBuy(
  orders: Order[],
  c: Coin,
  amount: bigint,
  reserves: MarkRes
): void {
  const pieces = splitBuy(amount);
  for (const piece of pieces) {
    if (piece <= 0n) continue;
    const id = nextClientId();
    orders.push({
      side: "buy",
      client_id: id,
      mint: c.mint,
      quote_lamports: piece.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    pending.set(id, { mint: c.mint, side: "buy", quote: piece });
  }
  c.buysSent += 1;
  c.buyLamportsSent += amount;
  c.decQ = reserves.vq;
  c.decT = reserves.vt;
  c.decSlot = currentSlot;
}


function handleHello(msg: Record<string, unknown>): void {
  const fees = isObj(msg.fees) ? msg.fees : isObj(msg.fee) ? msg.fee : undefined;
  const base = toBig(
    pick(fees, ["base_fee_lamports", "baseTxFeeLamports", "baseFeeLamports", "baseFee", "base"])
  );
  const prio = toBig(
    pick(fees, ["priority_fee_lamports", "priorityFeeLamports", "priorityFee", "priority"])
  );
  if (base > 0n || prio > 0n) {
    txFee = (base > 0n ? base : DEFAULT_BASE_FEE) + (prio > 0n ? prio : DEFAULT_PRIORITY_FEE);
  }
  const limits = isObj(msg.limits) ? msg.limits : isObj(msg.caps) ? msg.caps : undefined;
  const mp = toNum(pick(limits, ["max_open_positions", "maxOpenPositions", "maxPositions"]));
  if (mp > 0) maxPositions = mp;
  const mo = toNum(pick(limits, ["max_orders_per_batch", "maxOrdersPerReply", "maxOrders"]));
  if (mo > 0) maxOrders = mo;
}

function handleBatch(msg: Record<string, unknown>): Record<string, unknown> {
  // Echo the batch sequence verbatim (number or string) in the reply.
  const seqRaw = pick(msg, ["seq", "sequence", "batchSeq"]);
  const seq: unknown = seqRaw !== undefined ? seqRaw : 0;
  const slotRaw = pick(msg, ["slot"]);
  if (typeof slotRaw === "number") currentSlot = Math.trunc(slotRaw);
  const eventsRaw = msg.events;
  const events: unknown[] = Array.isArray(eventsRaw) ? eventsRaw : [];
  const marksRaw = msg.marks;
  const marksArr: unknown[] = Array.isArray(marksRaw) ? marksRaw : [];
  const fillsRaw = msg.fills;
  const fillsArr: unknown[] = Array.isArray(fillsRaw) ? fillsRaw : [];
  const account = isObj(msg.account) ? msg.account : {};
  const cash = toBig(pick(account, ["cash_lamports", "cashLamports", "cash", "balanceLamports", "lamports"]));
  const positionsRaw = account.positions;
  const positionsArr: unknown[] = Array.isArray(positionsRaw) ? positionsRaw : [];

  // Marks for this batch, by mint.
  const marks = new Map<string, MarkRes>();
  for (const mRaw of marksArr) {
    if (!isObj(mRaw)) continue;
    const mint = toStr(mRaw.mint);
    if (mint === "") continue;
    marks.set(mint, {
      vq: toBig(pick(mRaw, ["virtual_sol_reserves", "virtual_quote_reserves", "virtualQuoteReserve", "virtualQuote", "quoteReserve", "vq"])),
      vt: toBig(pick(mRaw, ["virtual_token_reserves", "virtualTokenReserve", "virtualToken", "tokenReserve", "vt"])),
      rq: toBig(pick(mRaw, ["real_sol_reserves", "real_quote_reserves", "realQuoteReserve", "realQuote", "rq"])),
      rt: toBig(pick(mRaw, ["real_token_reserves", "realTokenReserve", "realToken", "rt"])),
    });
  }

  const reservesFor = (mint: string): MarkRes => {
    const m = marks.get(mint);
    if (m && m.vq > 0n && m.vt > 0n) return m;
    const c = coins.get(mint);
    if (c) return { vq: c.vq, vt: c.vt, rq: c.rq, rt: c.rt };
    return { vq: 0n, vt: 0n, rq: 0n, rt: 0n };
  };

  // 1. Fold events into coin records; advance the block clock.
  for (const eRaw of events) {
    if (!isObj(eRaw)) continue;
    const kindRaw = toStr(pick(eRaw, ["type", "kind", "event"])).toLowerCase();
    const mint = toStr(eRaw.mint);
    if (mint === "") continue;
    const evSlot = toNum(eRaw.slot) || currentSlot;
    const ts = normTs(toNum(pick(eRaw, ["timestamp", "ts", "blockTime", "block_time", "time"])));
    if (ts > 0) {
      if (firstTs === 0) firstTs = ts;
      latestTs = ts;
    }
    if (kindRaw.includes("create")) {
      const c = ensureCoin(mint, evSlot, toStr(eRaw.creator));
      c.vq = toBig(pick(eRaw, ["virtual_sol_reserves", "virtual_quote_reserves", "virtualQuoteReserve", "virtualQuote", "quoteReserve", "vq"]));
      c.vt = toBig(pick(eRaw, ["virtual_token_reserves", "virtualTokenReserve", "virtualToken", "tokenReserve", "vt"]));
      c.rt = toBig(pick(eRaw, ["real_token_reserves", "realTokenReserve", "realToken", "rt"]));
    } else if (kindRaw.includes("trade")) {
      const creator = toStr(pick(eRaw, ["creator"]));
      const c = ensureCoin(mint, evSlot, creator);
      if (c.creator === "" && creator !== "") c.creator = creator;
      const quote = toBig(
        pick(eRaw, ["sol_amount", "quote_lamports", "quoteAmount", "solAmount", "lamports", "amount", "quote"])
      );
      const isBuy =
        pick(eRaw, ["is_buy", "isBuy", "buy"]) === true ||
        toStr(pick(eRaw, ["side"])).toLowerCase() === "buy" ||
        toStr(pick(eRaw, ["ix_name"])).toLowerCase() === "buy";
      const actor = toStr(pick(eRaw, ["user", "actor", "trader", "wallet", "buyer", "seller"]));
      c.tradeCount += 1;
      if (isBuy) {
        c.buyLamports += quote;
        if (actor !== "" && actor !== c.creator) c.buyers.add(actor);
        if (actor === c.creator && evSlot === c.createdSlot) {
          c.creatorBuysAtCreation += quote;
        }
      } else {
        c.sellLamports += quote;
        if (actor !== "" && actor === c.creator) c.creatorSold = true;
      }
      c.recent.push({ slot: evSlot, isBuy, lamports: quote, actor });
      const vqA = pick(eRaw, ["virtual_sol_reserves", "virtual_quote_reserves", "virtualQuoteAfter", "virtualQuoteReserveAfter"]);
      const vtA = pick(eRaw, ["virtual_token_reserves", "virtualTokenAfter", "virtualTokenReserveAfter"]);
      const rqA = pick(eRaw, ["real_sol_reserves", "real_quote_reserves", "realQuoteAfter", "realQuoteReserveAfter"]);
      const rtA = pick(eRaw, ["real_token_reserves", "realTokenAfter", "realTokenReserveAfter"]);
      if (vqA !== undefined) c.vq = toBig(vqA);
      if (vtA !== undefined) c.vt = toBig(vtA);
      if (rqA !== undefined) c.rq = toBig(rqA);
      if (rtA !== undefined) c.rt = toBig(rtA);
    } else if (kindRaw.includes("complete")) {
      const c = ensureCoin(mint, evSlot, "");
      c.completed = true;
      c.done = true;
    }
  }

  // Account positions, in account order.
  interface AcctPos {
    mint: string;
    tokens: bigint;
    cost: bigint;
  }
  const acctPositions: AcctPos[] = [];
  const acctMints = new Set<string>();
  for (const pRaw of positionsArr) {
    if (!isObj(pRaw)) continue;
    const mint = toStr(pRaw.mint);
    if (mint === "") continue;
    acctPositions.push({
      mint,
      tokens: toBig(pick(pRaw, ["token_amount", "tokens", "tokenAmount", "amount", "balance"])),
      cost: toBig(pick(pRaw, ["cost_lamports", "costLamports", "cost", "cost_basis"])),
    });
    acctMints.add(mint);
  }

  // 2. Reconcile fills.
  for (const fRaw of fillsArr) {
    if (!isObj(fRaw)) continue;
    const clientId = toStr(pick(fRaw, ["client_id", "clientId", "client_id", "id"]));
    const mint = toStr(fRaw.mint);
    const side = toStr(fRaw.side).toLowerCase();
    const status = toStr(fRaw.status).toLowerCase();
    if (clientId !== "") pending.delete(clientId);
    if (status === "filled") filledCount += 1;
    if (clientId.startsWith("_")) {
      if (mint !== "") {
        posRecs.delete(mint);
        selling.delete(mint);
      }
      continue;
    }
    if (mint === "") continue;
    const txf = toBig(pick(fRaw, ["tx_fee_lamports", "txFeeLamports", "txFee", "fee_lamports", "transactionFee", "fee"]));
    if (status !== "rejected") {
      const rec = posRecs.get(mint);
      if (rec) rec.txFees += txf;
    }
    if (status === "filled" && side === "buy" && !posRecs.has(mint)) {
      const fillSlot = toNum(pick(fRaw, ["execution_slot", "executionSlot", "execSlot", "decision_slot", "decisionSlot", "slot"]));
      const coin = coins.get(mint);
      posRecs.set(mint, {
        mint,
        openedSlot: fillSlot > 0 ? fillSlot : currentSlot,
        txFees: txf,
        bestValue: 0n,
        creatorSoldAtOpen: coin ? coin.creatorSold : false,
      });
    }
  }

  // 3. Cleanup: clear selling flags with no pending sell; drop position
  // records for mints no longer held, not selling, with no pending buy.
  for (const mint of Array.from(selling)) {
    if (!hasPendingSell(mint)) selling.delete(mint);
  }
  for (const mint of Array.from(posRecs.keys())) {
    if (!acctMints.has(mint) && !selling.has(mint) && !hasPendingBuy(mint)) {
      posRecs.delete(mint);
    }
  }

  const orders: Order[] = [];

  // 4a. Exits first, in account order.
  for (const ap of acctPositions) {
    if (orders.length >= maxOrders) break;
    if (selling.has(ap.mint)) continue;
    let rec = posRecs.get(ap.mint);
    if (!rec) {
      const coin = coins.get(ap.mint);
      rec = {
        mint: ap.mint,
        openedSlot: currentSlot,
        txFees: txFee,
        bestValue: 0n,
        creatorSoldAtOpen: coin ? coin.creatorSold : false,
      };
      posRecs.set(ap.mint, rec);
    }
    const res = reservesFor(ap.mint);
    if (res.vq <= 0n || res.vt <= 0n || ap.tokens <= 0n) continue;
    const value = sellValue(ap.tokens, res.vq, res.vt) - txFee;
    const cost = ap.cost + rec.txFees;
    if (value > rec.bestValue) rec.bestValue = value;
    let exit = false;
    if (cost > 0n) {
      // Stop-loss: value 10% below cost.
      if (value * 10000n < cost * (10000n - STOP_LOSS_BPS)) exit = true;
      // Trailing stop: best at least +10% over cost, value 8% below best.
      if (
        !exit &&
        rec.bestValue * 10000n >= cost * (10000n + TRAIL_TRIGGER_BPS) &&
        value * 10000n < rec.bestValue * (10000n - TRAIL_DROP_BPS)
      ) {
        exit = true;
      }
    }
    // Max hold 3000 slots.
    if (!exit && currentSlot - rec.openedSlot >= MAX_HOLD_SLOTS) exit = true;
    // Creator sold while holding (unless already sold before we opened).
    const coin = coins.get(ap.mint);
    if (!exit && coin && coin.creatorSold && !rec.creatorSoldAtOpen) exit = true;
    if (!exit) continue;
    const pieces = splitSell(ap.tokens);
    for (const piece of pieces) {
      if (piece <= 0n) continue;
      if (orders.length >= maxOrders) break;
      const id = nextClientId();
      orders.push({
        side: "sell",
        client_id: id,
        mint: ap.mint,
        token_amount: piece.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pending.set(id, { mint: ap.mint, side: "sell", quote: 0n });
    }
    selling.add(ap.mint);
    if (coin) coin.done = true;
  }

  // 4b. Entries and adds, in first-seen coin order.
  for (const mint of coinOrder) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    if (!c || c.done || c.completed) continue;
    const age = currentSlot - c.createdSlot;
    if (c.buysSent === 0 && age > MAX_FIRST_AGE_SLOTS) {
      c.done = true;
      continue;
    }
    if (age < MIN_AGE_SLOTS) continue;
    if (c.creatorSold) {
      if (c.buysSent === 0) c.done = true;
      continue;
    }
    const res = reservesFor(mint);
    const rq = res.rq > 0n ? res.rq : c.rq;
    const buyLimit = rq / 100n;
    if (c.buysSent === 0) {
      // First entry: all filters must pass.
      if (rq < MIN_REAL_QUOTE || rq > MAX_REAL_QUOTE) continue;
      if (c.creatorBuysAtCreation > MAX_CREATOR_BUY) continue;
      if (c.tradeCount < MIN_TRADES) continue;
      if (c.buyers.size < MIN_BUYERS) continue;
      const flow = flow50(c, currentSlot);
      if (flow.net < 0n) continue;
      if (flow.buyers < MIN_WINDOW_BUYERS) continue;
      let amount = TARGET_PER_COIN - c.buyLamportsSent;
      if (amount > buyLimit) amount = buyLimit;
      if (amount < MIN_BUY) continue;
      if (freeCash(cash) < amount + 6n * txFee) continue;
      // Committed positions: held mints plus pending-buy mints.
      const committed = new Set<string>(acctMints);
      for (const p of pending.values()) {
        if (p.side === "buy") committed.add(p.mint);
      }
      if (committed.size >= maxPositions) continue;
      sendBuy(orders, c, amount, res);
    } else {
      // Add: at most 2, only while held, no pending buy, 50+ slots since
      // the last decision, price up 2.5%+, flow non-negative.
      if (!acctMints.has(mint)) continue;
      if (c.addsSent >= MAX_ADDS) continue;
      if (selling.has(mint)) continue;
      if (hasPendingBuy(mint)) continue;
      if (currentSlot - c.decSlot < ADD_GAP_SLOTS) continue;
      if (c.decQ <= 0n || c.decT <= 0n || res.vq <= 0n || res.vt <= 0n) continue;
      if (res.vq * c.decT * 10000n < c.decQ * res.vt * (10000n + ADD_RISE_BPS)) continue;
      const flow = flow50(c, currentSlot);
      if (flow.net < 0n) continue;
      let amount = ADD_AMOUNT;
      if (amount > buyLimit) amount = buyLimit;
      if (amount < MIN_BUY) continue;
      if (freeCash(cash) < amount + 6n * txFee) continue;
      sendBuy(orders, c, amount, res);
      c.addsSent += 1;
    }
  }

  // 5. Exactly one reply per batch.
  return { type: "reply", seq, orders };
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let msg: unknown;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!isObj(msg)) return;
  const kind = toStr(pick(msg, ["type", "kind", "name"])).toLowerCase();
  if (kind === "hello") {
    handleHello(msg);
    return;
  }
  if (kind === "batch") {
    const reply = handleBatch(msg);
    process.stdout.write(JSON.stringify(reply) + "\n");
    return;
  }
  if (kind === "done") {
    process.exit(0);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim() !== "") handleLine(buffer);
  process.exit(0);
});
