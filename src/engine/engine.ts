// The Advanced Civilization game engine: a GameAdapter for
// digital-boardgame-framework. The turn runs through PHASE_ORDER. Phases split
// into:
//   - AUTO phases (taxation, population expansion, census, ship construction,
//     conflict, trade-card acquisition, trade, calamity, AST adjustment) which
//     the engine resolves deterministically with no player action, and
//   - INTERACTIVE phases (movement, city construction, acquire advances) where
//     each player in census order acts (possibly several actions) then `pass`es.
//
// After every applied action the state is "normalized": auto phases are run and
// completed interactive phases advanced, until the acting player is a human-
// decision point or the game is over. This keeps currentActor() always pointing
// at a real decision.

import { Rng, appendGameLog, upgradeProseLog } from 'digital-boardgame-framework';
import type { GameAdapter, GameResult } from 'digital-boardgame-framework';
import { FULL_BOARD, startAreasFor } from './boards.js';
import {
  advanceById,
  areaById,
  calamityById,
  CALAMITY_DESC,
  civById,
  commodityById,
  astTrackFor,
  epochs,
  shipNeighbors,
  victoryScoring,
} from '../data/index.js';
import {
  actingPlayer,
  advancesFaceValue,
  astOrder,
  cardGroupsHeld,
  censusOrder,
  cityCount,
  citySiteIn,
  commoditySetValue,
  creditTowards,
  handValue,
  miningAvailable,
  inPlay,
  landNeighbors,
  navalDestinations,
  neighbors,
  outOfPlay,
  player,
  populationCount,
  shipReachable,
  civilWarSelectionOk,
} from './helpers.js';
import {
  PHASE_ORDER,
  type Action,
  type CalamityEvent,
  type VoyageStep,
  type CalamityStep,
  type CombatEvent,
  type CombatForce,
  type GameState,
  type PendingAllocation,
  type PendingCityChoice,
  type PendingCivilWar,
  type PendingPick,
  type TradeBundle,
  type PendingSecondary,
  type PendingSupport,
  type PendingUnitLoss,
  type Phase,
  type PlayerId,
  type PlayerState,
  type SecondaryLoss,
  type UnitSet,
} from './types.js';

const AUTO_PHASES: Set<Phase> = new Set([
  // 'taxation' is INTERACTIVE only for Coinage holders with cities (they pick
  // their rate 1-3); everyone else is auto-collected at rate 2 on phase entry.
  // 'populationExpansion' is INTERACTIVE only when stock can't cover all growth
  // (the player then places their limited tokens); otherwise auto on phase entry.
  'census',
  // 'shipConstruction' is INTERACTIVE (build/maintain ships), not auto.
  'conflict',
  'removeSurplus',
  'tradeAcquisition',
  // 'trade' is INTERACTIVE (negotiation), not auto.
  // 'calamity' resolves automatically on entry, then is INTERACTIVE only for
  // Monotheism holders choosing a conversion (§29 / §32.941).
  'astAdjustment',
]);

const clone = <T>(x: T): T => structuredClone(x);
const has = (p: { advances: string[] }, id: string) => p.advances.includes(id);

// ---- Structured log (framework log-format v2) -----------------------------
// The ONE choke point for every log append. Keeps the full prose (incl. the
// rulebook § citation) in `msg`, stamps turn/phase/side, and mirrors any §
// cited in the prose into payload.rule so analyzers never parse prose.
// Kind + payload registry: docs/log-events.md.

// Raised 500 → 2000 (report 283a6cda): with movement/placement/census/surplus
// now logged, a full game runs well past 500 entries and the reporter wants the
// whole record scrollable. ~150 B/entry keeps worst-case state growth ~300 KB.
const LOG_CAP = 2000;
const RULE_RE = /§(\d+(?:\.\d+)*)/;

function log(s: GameState, kind: string, side: PlayerId | null, msg: string, payload?: Record<string, unknown>): void {
  const rule = RULE_RE.exec(msg)?.[1];
  const p = rule ? { ...payload, rule } : payload;
  appendGameLog(s.log, { turn: s.turn, phase: s.phase, side, kind, msg, ...(p ? { payload: p } : {}) }, LOG_CAP);
}

/** Seq of the newest log entry (or -1) — capture before a sub-resolution, then
 *  use logMsgsSince to collect the prose of what it appended (robust to the cap
 *  trimming old entries, unlike array indexes). */
function lastLogSeq(s: GameState): number {
  return s.log.length ? s.log[s.log.length - 1]!.seq : -1;
}
function logMsgsSince(s: GameState, seq: number): string[] {
  return s.log.filter((e) => e.seq > seq).map((e) => e.msg ?? e.kind);
}

// ---- Trade helpers -------------------------------------------------------

const isCalamityCard = (card: string) => card.startsWith('calamity:');
const calamityIdOf = (card: string) => card.slice('calamity:'.length);
const bundleSize = (m: Record<string, number>) => Object.values(m).reduce((s, n) => s + n, 0);

/** A card is givable in trade iff it's a commodity or a *tradable* calamity. */
function isGivable(card: string): boolean {
  if (!isCalamityCard(card)) return true;
  return calamityById.get(calamityIdOf(card))?.tradable === true;
}

/** Is `sub` a sub-multiset of `set`? */
function isSubMultiset(sub: Record<string, number>, set: Record<string, number>): boolean {
  return Object.entries(sub).every(([k, n]) => n <= 0 || (set[k] ?? 0) >= n);
}

/** Validate one side's bundle against §28.3. `owner` must hold the actual cards;
 *  the bundle must have >=`minCards`, state its honest `count`, NAME at least two
 *  cards that really are in it (binding), and never give (or name) a
 *  non-tradable calamity. Anything said about the unnamed cards goes in the
 *  non-binding `claimed` — bluffs are legal there ("regardless of what was
 *  said"), but you can't claim more cards than you left unnamed. Returns an
 *  error string or null. */
function validateBundle(s: GameState, owner: PlayerId, b: { actual: Record<string, number>; declared: Record<string, number>; count?: number; claimed?: Record<string, number> }, minCards: number): string | null {
  const hand = player(s, owner).hand;
  if (bundleSize(b.actual) < minCards) return `bundle must have at least ${minCards} cards`;
  if (!isSubMultiset(b.actual, hand)) return `${owner} does not hold the offered cards`;
  for (const card of Object.keys(b.actual)) {
    if ((b.actual[card] ?? 0) > 0 && !isGivable(card)) return `${card} is a non-tradable calamity and may not be traded`;
  }
  // Named and claimed cards must be real tradable card ids (commodities or tradable calamities).
  const claimed = b.claimed ?? {};
  for (const card of [...Object.keys(b.declared), ...Object.keys(claimed)]) {
    if (!commodityById.get(card) && !isGivable(card)) return `cannot name ${card}`;
  }
  if (b.count !== bundleSize(b.actual)) return 'state the honest number of cards you are trading (§28.3)';
  if (bundleSize(b.declared) < 2) return 'name at least two of the cards you are trading (§28.3)';
  if (!isSubMultiset(b.declared, b.actual)) return 'the cards you name must really be in the trade (§28.3) — say anything else as a claim';
  if (bundleSize(claimed) > b.count - bundleSize(b.declared)) return 'you can only make claims about the cards you have not named';
  return null;
}

function removeCards(hand: Record<string, number>, cards: Record<string, number>): void {
  for (const [c, n] of Object.entries(cards)) {
    if (n <= 0) continue;
    hand[c] = (hand[c] ?? 0) - n;
    if (hand[c]! <= 0) delete hand[c];
  }
}
function addCards(hand: Record<string, number>, cards: Record<string, number>): void {
  for (const [c, n] of Object.entries(cards)) {
    if (n <= 0) continue;
    hand[c] = (hand[c] ?? 0) + n;
  }
}

/** Move a side's cards from giver to receiver and record calamity provenance
 *  (the giver may not later be named a secondary victim, §29.61). */
function transferCards(s: GameState, giver: PlayerId, receiver: PlayerId, cards: Record<string, number>): void {
  removeCards(player(s, giver).hand, cards);
  addCards(player(s, receiver).hand, cards);
  for (const [c, n] of Object.entries(cards)) {
    if (n > 0 && isCalamityCard(c)) s.calamityTradedFrom[calamityIdOf(c)] = giver;
  }
}

// ---- Auto-phase processors ----------------------------------------------

/** Collect one player's tax: each city costs `rate` tokens from stock → treasury
 *  (§19.1). If stock can't cover every city, the unpayable cities revolt (§19.31)
 *  — unless the player holds Democracy, whose cities never revolt (§19.34). */
function collectTax(s: GameState, id: PlayerId, rate: number): void {
  const p = player(s, id);
  const cities = cityCount(s, id);
  const r = Math.max(1, Math.min(3, Math.trunc(rate)));
  p.taxRate = r; // remembered as the default for next turn's prompt
  const cost = cities * r;
  if (p.stock >= cost || has(p, 'democracy')) {
    const collected = Math.min(p.stock, cost);
    p.stock -= collected; p.treasury += collected;
    if (collected > 0) log(s, 'tax.collect', id, `${id} collected ${collected} tax (rate ${r}) from ${cities} cities.`, { amount: collected, rate: r, cities });
    return;
  }
  // §19.31: pay for as many cities as stock allows; the remainder revolt — but
  // revolts are resolved only AFTER every player has paid, so record them now.
  const payable = Math.floor(p.stock / r);
  const collected = payable * r;
  p.stock -= collected; p.treasury += collected;
  const revolting = cities - payable;
  (s.pendingRevolts ??= {})[id] = revolting;
  log(s, 'tax.shortfall', id, `${id} could only pay tax for ${payable}/${cities} cities (rate ${r}) — ${revolting} will revolt (§19.31).`, { amount: collected, rate: r, cities, payable, revolting });
}

/** §19.31-.33: resolve all recorded tax revolts once every player has paid, in
 *  A.S.T. order. Each revolting city is taken over by the highest-reserve rival
 *  with a city to spare, else it collapses to tokens. */
/** §19.32: the rival with the most units in stock (token = 1, unplaced city = 5)
 *  who still has a city piece to install. */
function bestRevoltTaker(s: GameState, owner: PlayerId): PlayerId | null {
  const reserves = (x: PlayerId) => player(s, x).stock + 5 * player(s, x).citiesAvailable;
  return s.seating
    .filter((o) => o !== owner && isPlayer(s, o) && player(s, o).citiesAvailable > 0)
    .sort((x, y) => reserves(y) - reserves(x))[0] ?? null;
}

/** §19.3: resolve tax revolts in A.S.T. order. The beneficiary (most stock) CHOOSES
 *  which of the revolting player's cities to take over (§19.32), so each revolt
 *  pauses for that pick; cities no one can take are eliminated (§19.33). Returns
 *  true if it paused for a choice. */
function resolvePendingRevolts(s: GameState): boolean {
  const pending = s.pendingRevolts;
  if (!pending) return false;
  for (const id of astOrder(s)) {
    let n = pending[id] ?? 0;
    while (n > 0) {
      const taker = bestRevoltTaker(s, id);
      if (!taker) {
        // §19.33: no one can take the remaining revolting cities — they collapse.
        for (const aid of citiesOf(s, id).slice(0, n)) { delete s.areas[aid]!.city; player(s, id).citiesAvailable += 1; log(s, 'city.collapse', id, `The revolting city in ${areaName(aid)} collapses — no one could take it over (§19.33).`, { area: aid }); }
        n = 0; break;
      }
      // §19.32: the beneficiary picks which of the owner's cities to seize.
      const take = Math.min(n, player(s, taker).citiesAvailable);
      pending[id] = n; // remaining recorded; resume continues from here
      s.pendingPick = { chooser: taker, stage: 'taxRevolt', victim: id, count: take, candidates: citiesOf(s, id) };
      return true;
    }
    pending[id] = 0;
  }
  s.pendingRevolts = {};
  return false;
}


/** §19 taxation. Coinage holders WITH cities choose their rate (1-3) — they're
 *  left to act; everyone else is auto-taxed at rate 2 on phase entry. */
export function setupTaxation(s: GameState): void {
  s.pendingRevolts = {}; // revolts this phase accumulate here, resolved once all have paid
  for (const id of astOrder(s)) {
    const p = player(s, id);
    if (has(p, 'coinage') && cityCount(s, id) > 0) continue; // interactive — they pick the rate
    collectTax(s, id, 2);
    if (!s.actedThisPhase.includes(id)) s.actedThisPhase.push(id);
  }
}

/** Eligible growth per area for `id`: +1 where it has exactly 1 token, +2 where
 *  it has >=2 (§13). */
function growthCaps(s: GameState, id: PlayerId): Record<string, number> {
  const caps: Record<string, number> = {};
  for (const [aid, a] of Object.entries(s.areas)) {
    if (a.city) continue; // §20.1: tokens are never added to areas with cities
    const t = a.tokens[id] ?? 0;
    if (t > 0) caps[aid] = t >= 2 ? 2 : 1;
  }
  return caps;
}

/** §13 population growth. If a player has enough stock, all growth is applied
 *  automatically. If not, the growth is left for the player to *place* their
 *  limited stock where they choose (interactive), via `placeTokens`. */
function setupPopulationExpansion(s: GameState): void {
  s.expansion = { remaining: {}, caps: {}, placed: {} };
  for (const id of astOrder(s)) { // §20.3: population increases in A.S.T. order
    const p = player(s, id);
    const caps = growthCaps(s, id);
    const needed = Object.values(caps).reduce((a, b) => a + b, 0);
    if (p.stock >= needed) {
      for (const [aid, cap] of Object.entries(caps)) { s.areas[aid]!.tokens[id] = (s.areas[aid]!.tokens[id] ?? 0) + cap; p.stock -= cap; }
      if (needed > 0) log(s, 'tokens.grow', id, `${id}'s population grew by ${needed} token${needed === 1 ? '' : 's'} across ${Object.keys(caps).length} area${Object.keys(caps).length === 1 ? '' : 's'} (§13).`, { total: needed, areas: caps });
      if (!s.actedThisPhase.includes(id)) s.actedThisPhase.push(id);
    } else if (p.stock <= 0) {
      if (!s.actedThisPhase.includes(id)) s.actedThisPhase.push(id); // nothing to place
    } else {
      s.expansion.remaining[id] = p.stock;
      s.expansion.caps[id] = caps;
    }
  }
}

function applyPlaceTokens(s: GameState, actor: PlayerId, placements: Record<string, number>): void {
  const exp = s.expansion;
  const caps = exp?.caps[actor];
  let rem = exp?.remaining[actor] ?? 0;
  const p = player(s, actor);
  if (!caps) throw new Error('no growth to place');
  for (const [aid, n] of Object.entries(placements)) {
    if (n <= 0) continue;
    if ((caps[aid] ?? 0) < n) throw new Error(`exceeds growth capacity in ${aid}`);
    if (n > rem || n > p.stock) throw new Error('not enough stock to place');
    s.areas[aid]!.tokens[actor] = (s.areas[aid]!.tokens[actor] ?? 0) + n;
    p.stock -= n; caps[aid] = (caps[aid] ?? 0) - n; rem -= n;
    const mine = ((exp!.placed ??= {})[actor] ??= {});
    mine[aid] = (mine[aid] ?? 0) + n;
  }
  exp!.remaining[actor] = rem;
  const placed = Object.entries(placements).filter(([, n]) => n > 0);
  if (placed.length) {
    log(s, 'tokens.place', actor, `${actor} placed ${placed.reduce((t, [, n]) => t + n, 0)} token${placed.reduce((t, [, n]) => t + n, 0) === 1 ? '' : 's'}: ${placed.map(([aid, n]) => `${areaName(aid)} +${n}`).join(', ')} (§18).`, { placements: Object.fromEntries(placed) });
  }
  // The player stays on the clock after the last token so they can still reset;
  // 'pass' (Done placing) confirms the placement (report 271f360c).
}

/** Return every token this player placed this phase to stock and restore their
 *  growth capacity, so they can place again from scratch (report 271f360c). */
function applyResetPlacement(s: GameState, actor: PlayerId): void {
  const exp = s.expansion;
  const placed = exp?.placed?.[actor];
  const caps = exp?.caps[actor];
  if (!exp || !caps || !placed || !Object.values(placed).some((n) => n > 0)) throw new Error('no placed tokens to take back');
  const p = player(s, actor);
  let total = 0;
  for (const [aid, n] of Object.entries(placed)) {
    if (n <= 0) continue;
    setTokens(s, aid, actor, (s.areas[aid]?.tokens[actor] ?? 0) - n);
    p.stock += n; caps[aid] = (caps[aid] ?? 0) + n; total += n;
  }
  exp.remaining[actor] = (exp.remaining[actor] ?? 0) + total;
  exp.placed![actor] = {};
  log(s, 'tokens.reset', actor, `${actor} takes back the ${total} token${total === 1 ? '' : 's'} placed and starts the placement over.`, { total });
}

function runCensus(s: GameState): void {
  for (const id of s.seating) player(s, id).census = populationCount(s, id);
  s.censusOrder = s.activeOrder = censusOrder(s);
  s.actedThisPhase = [];
}

const hasMil = (s: GameState, id: PlayerId) => isPlayer(s, id) && has(player(s, id), 'military');

/** §32.831: Military holders move (and build ships) AFTER non-Military players;
 *  within each group the census order is preserved (Array#sort is stable). */
export function militaryLast(s: GameState, order: PlayerId[]): PlayerId[] {
  return [...order].sort((a, b) => (hasMil(s, a) ? 1 : 0) - (hasMil(s, b) ? 1 : 0));
}

/** §22.3 ship maintenance, run when the ship-construction phase begins: each ship
 *  in play costs one token (from treasury, else levied from the ship's area);
 *  unmaintained ships return to stock. Then players may build (interactive). */
/** §22.3: snapshot how many ships each player owes maintenance on this phase (ships
 *  in play at phase start; ships built this phase aren't maintained until next turn).
 *  The player may decline maintenance by scrapping (so payment is deferred to when
 *  they finish — see payShipMaintenance). */
function setupShipMaintenance(s: GameState): void {
  const owed: Record<PlayerId, number> = {};
  for (const id of s.seating) owed[id] = shipCount(s, id);
  s.shipMaintOwed = owed;
  s.shipsBuiltThisPhase = {};
  s.shipSteps = {};
}

/** §22.3: how many of `id`'s ships in `area` were already in play when this phase
 *  began and are still unpaid — only those may be scrapped (declined maintenance)
 *  or maintained by a levy from the area. */
function scrappableShips(s: GameState, id: PlayerId, area: string): number {
  const here = s.areas[area]?.ships?.[id] ?? 0;
  const built = s.shipsBuiltThisPhase?.[id]?.[area] ?? 0;
  const paid = (s.shipSteps?.[id] ?? []).filter((st) => st.kind === 'maintain' && st.area === area).length;
  return Math.max(0, Math.min(here - built - paid, s.shipMaintOwed?.[id] ?? 0));
}

/** §22.3: pay one token per owed ship (treasury, else a levy from a ship's area);
 *  scrap any ship the player can't afford to maintain. Called when the player
 *  finishes Ship Construction. */
function payShipMaintenance(s: GameState, id: PlayerId): void {
  const p = player(s, id);
  let owed = Math.min(s.shipMaintOwed?.[id] ?? 0, shipCount(s, id));
  while (owed > 0) {
    if (p.treasury > 0) { p.treasury -= 1; p.stock += 1; owed -= 1; continue; }
    // Levy a token from an area that holds a ship; if none, scrap an unmaintained ship.
    const levyArea = Object.entries(s.areas).find(([, a]) => (a.ships?.[id] ?? 0) > 0 && (a.tokens[id] ?? 0) > 0);
    if (levyArea) { const [aid, a] = levyArea; setTokens(s, aid, id, (a.tokens[id] ?? 0) - 1); p.stock += 1; owed -= 1; continue; }
    const shipArea = Object.entries(s.areas).find(([, a]) => (a.ships?.[id] ?? 0) > 0);
    if (!shipArea) break;
    const [aid, a] = shipArea;
    a.ships![id] = (a.ships![id] ?? 0) - 1; if (a.ships![id]! <= 0) delete a.ships![id];
    p.shipsAvailable += 1; owed -= 1;
    log(s, 'ship.scrap', id, `${id} could not maintain a ship in ${areaName(aid)}; it is scrapped (§22.3).`, { area: aid, count: 1, reason: 'maintenance' });
  }
  if (s.shipMaintOwed) s.shipMaintOwed[id] = 0;
}

function shipCount(s: GameState, id: PlayerId): number {
  let n = 0;
  for (const a of Object.values(s.areas)) n += a.ships?.[id] ?? 0;
  return n;
}

function applyBuildShips(s: GameState, actor: PlayerId, builds: { area: string; count: number; payFrom?: 'area' | 'treasury' | 'split' }[]): void {
  const p = player(s, actor);
  for (const b of builds) {
    const a = s.areas[b.area];
    const area = areaById.get(b.area);
    if (!a || !area) throw new Error('build ships: unknown area');
    if (!isCoastal(s, b.area)) throw new Error('ships must be built at a coastal area');
    if ((a.tokens[actor] ?? 0) <= 0 && a.city !== actor) throw new Error('must occupy the area to build a ship there');
    for (let i = 0; i < b.count; i++) {
      if (shipCount(s, actor) >= 4) throw new Error('max 4 ships in play (§22.4)');
      if (p.shipsAvailable <= 0) throw new Error('no ships left in stock');
      // §22.1/.2: 2 tokens, from the area and/or treasury (the player's choice of
      // which to draw first); spent tokens return to stock.
      let cost = 2, fromArea = 0, fromTreasury = 0;
      const takeArea = () => { const n = Math.min(cost, a.tokens[actor] ?? 0); setTokens(s, b.area, actor, (a.tokens[actor] ?? 0) - n); p.stock += n; cost -= n; fromArea += n; };
      const takeTreasury = () => { const n = Math.min(cost, p.treasury); p.treasury -= n; p.stock += n; cost -= n; fromTreasury += n; };
      if (b.payFrom === 'split') {
        if ((a.tokens[actor] ?? 0) < 1 || p.treasury < 1) throw new Error('a split payment needs a token in the area and one in treasury');
        cost = 1; takeArea(); cost = 1; takeTreasury();
      } else if (b.payFrom === 'treasury') { takeTreasury(); takeArea(); } else { takeArea(); takeTreasury(); }
      if (cost > 0) throw new Error('not enough tokens/treasury to build a ship');
      (a.ships ??= {})[actor] = (a.ships[actor] ?? 0) + 1;
      p.shipsAvailable -= 1;
      const built = ((s.shipsBuiltThisPhase ??= {})[actor] ??= {});
      built[b.area] = (built[b.area] ?? 0) + 1;
      ((s.shipSteps ??= {})[actor] ??= []).push({ kind: 'build', area: b.area, fromArea, fromTreasury });
    }
    log(s, 'ship.build', actor, `${actor} built ${b.count} ship(s) in ${areaName(b.area)}${b.payFrom === 'treasury' ? ' (paid from treasury)' : b.payFrom === 'split' ? ' (paid 1 from the area, 1 from treasury)' : ''}.`, { area: b.area, count: b.count, paidFrom: b.payFrom ?? 'area' });
  }
}

function runConflict(s: GameState): void {
  // Coming back from a pillage choice (§24.52): the fighting is already done, and
  // running it again would replace the combat report with the survivors
  // (report 734383c6).
  if (s.conflictResolved) {
    if (!s.pendingPillage?.length) delete s.conflictResolved;
    return;
  }
  // Conflict resolves combat only (§24). Population limits are NOT enforced here
  // — surplus population is removed later, after city construction (§26.1), so a
  // player may temporarily over-stack an area to gather the tokens a city needs.
  const rng = Rng.fromState(s.rngState);
  const combats: CombatEvent[] = [];
  const conflictAreas: string[] = [];
  for (const [aid, a] of Object.entries(s.areas)) {
    const owners = Object.keys(a.tokens).filter((o) => (a.tokens[o] ?? 0) > 0);
    const enemyAtCity = a.city != null && owners.some((o) => o !== a.city);
    if (owners.length >= 2 || enemyAtCity) conflictAreas.push(aid);
  }
  const before: Record<string, ReturnType<typeof forcesIn>> = {};
  const modifiers: Record<string, string[]> = {};
  const note: Record<string, string[]> = {};
  for (const aid of conflictAreas) { before[aid] = forcesIn(s, aid); modifiers[aid] = combatModifiers(s, aid); note[aid] = []; }
  // §24.41/§24.32: resolve ALL token-vs-token combat first. Eliminated tokens return
  // to stock (§24.12), which a defender may then draw on to replace an attacked city
  // with the maximum tokens — so city assaults are resolved only afterwards.
  for (const aid of conflictAreas) {
    const a = s.areas[aid]!;
    if (Object.keys(a.tokens).filter((o) => (a.tokens[o] ?? 0) > 0).length >= 2) {
      const limit = a.city ? 0 : (areaById.get(aid)?.sustains ?? 0);
      const l0 = lastLogSeq(s); resolveTokenCombat(s, aid, limit); note[aid]!.push(...logMsgsSince(s, l0));
    }
  }
  for (const aid of conflictAreas) {
    const a = s.areas[aid]!;
    if (a.city) {
      const attackers = Object.keys(a.tokens).filter((o) => o !== a.city && (a.tokens[o] ?? 0) > 0);
      if (attackers.length === 1) { const l0 = lastLogSeq(s); resolveCityAssault(s, aid, attackers[0]!, rng); note[aid]!.push(...logMsgsSince(s, l0)); }
    }
  }
  for (const aid of conflictAreas) combats.push({ area: aid, before: before[aid]!, after: forcesIn(s, aid), modifiers: modifiers[aid]!, note: note[aid]!.join(' ') });
  s.lastCombats = combats; // surfaced for the step-through combat modal
  if (s.pendingPillage?.length) s.conflictResolved = true;
  s.rngState = rng.serialize();
}

/** Forces present in an area (token owners + the city owner), for combat display. */
function forcesIn(s: GameState, aid: string): CombatForce[] {
  const a = s.areas[aid];
  if (!a) return [];
  const ids = new Set<string>();
  for (const [o, n] of Object.entries(a.tokens)) if (n > 0) ids.add(o);
  if (a.city) ids.add(a.city);
  return [...ids].map((id) => ({ id, tokens: a.tokens[id] ?? 0, city: a.city === id }));
}

const pname = (s: GameState, id: PlayerId) => id === BARBARIAN ? 'Barbarians' : id === PIRATE ? 'Pirates' : civById.get(id)?.name ?? id;

/** Rules that shape an area's combat (Metalworking removal order, Engineering
 *  city-assault thresholds), as human-readable strings. */
function combatModifiers(s: GameState, aid: string): string[] {
  const a = s.areas[aid]!;
  const out: string[] = [];
  const owners = Object.keys(a.tokens).filter((o) => (a.tokens[o] ?? 0) > 0);
  const metal = owners.filter((o) => hasMetal(s, o));
  if (metal.length && metal.length < owners.length) {
    out.push(`Metalworking — ${metal.map((o) => pname(s, o)).join(', ')} lose tokens last (§32.231)`);
  }
  if (a.city) {
    const attackers = owners.filter((o) => o !== a.city);
    if (attackers.length === 1) {
      const atk = attackers[0]!, def = a.city;
      const ae = hasEng(s, atk), de = hasEng(s, def);
      const thr = cityAssaultNeed(s, atk, def);
      out.push(`City assault — ${thr} tokens needed to take ${pname(s, def)}’s city${ae ? ', attacker has Engineering' : ''}${de ? ', defender has Engineering' : ''} (§24.35)`);
    } else if (a.pirateCity) {
      out.push('Pirate city — 7 tokens needed to storm it (§24.34)');
    }
  }
  return out;
}

const BARBARIAN = '__barbarian__';
const isPlayer = (s: GameState, id: PlayerId) => id in s.players;
const isNeutral = (id: PlayerId) => id === BARBARIAN || id === PIRATE;
const hasMetal = (s: GameState, id: PlayerId) => isPlayer(s, id) && has(player(s, id), 'metalworking');
const hasEng = (s: GameState, id: PlayerId) => isPlayer(s, id) && has(player(s, id), 'engineering');
/** Tokens needed to storm a city (§24.3, §24.35): 7, or 6 if only the attacker
 *  holds Engineering, or 8 if only the defender does. Pirate cities hold none. */
export function cityAssaultNeed(s: GameState, attacker: PlayerId, defender: PlayerId): number {
  const ae = hasEng(s, attacker), de = hasEng(s, defender);
  return ae && !de ? 6 : de && !ae ? 8 : 7;
}

/** Token-vs-token attrition (§24.2). Nations remove their own tokens one at a
 *  time in round-robin, in removal order — non-Metalworking before Metalworking
 *  (§24.24), and fewest tokens first (§24.21, generalized to ascending strength
 *  for 3+ nations, §24.23). Stops when one nation remains or the total no longer
 *  exceeds `limit` (coexistence, §24.21/§24.1 — `limit` is 0 when a city is
 *  present, since a city makes an area fully populated). */
function resolveTokenCombat(s: GameState, aid: string, limit: number): void {
  const a = s.areas[aid]!;
  const seatIdx = new Map(s.seating.map((p, i) => [p, i]));
  const live = () => Object.keys(a.tokens).filter((o) => (a.tokens[o] ?? 0) > 0);
  if (live().length < 2) return;
  // Fixed removal order (identities/Metalworking are stable; counts decide start).
  const order = live().sort((x, y) => {
    const mx = hasMetal(s, x) ? 1 : 0, my = hasMetal(s, y) ? 1 : 0;
    if (mx !== my) return mx - my;
    const cx = a.tokens[x] ?? 0, cy = a.tokens[y] ?? 0;
    if (cx !== cy) return cx - cy;
    return (seatIdx.get(x) ?? 0) - (seatIdx.get(y) ?? 0);
  });
  const before = Object.fromEntries(order.map((o) => [o, a.tokens[o] ?? 0]));
  const sum = (l: string[]) => l.reduce((t, o) => t + (a.tokens[o] ?? 0), 0);
  const removalOrder = (l: string[]) => l.slice().sort((x, y) => {
    const mx = hasMetal(s, x) ? 1 : 0, my = hasMetal(s, y) ? 1 : 0; // §24.24 Metalworking removes after
    if (mx !== my) return mx - my;
    const cx = a.tokens[x] ?? 0, cy = a.tokens[y] ?? 0; // §24.21 fewest removes first
    if (cx !== cy) return cx - cy;
    return (seatIdx.get(x) ?? 0) - (seatIdx.get(y) ?? 0);
  });
  let guard = 0;
  // §24.21-.24: combatants alternate removing one token at a time (fewest first,
  // Metalworking last). Combatants tied on (Metalworking status, token count) remove
  // SIMULTANEOUSLY (§24.22/.23) — we don't stop in the middle of a tied group — so a
  // symmetric fight in a one-token area ends DEPOPULATED instead of leaving an
  // arbitrary survivor; an asymmetric fight still eliminates the weaker side and the
  // stronger keeps the difference.
  while (guard++ < 5000) {
    const l = live();
    if (l.length < 2 || sum(l) <= limit) break;
    const ord = removalOrder(l);
    let i = 0, stop = false;
    while (i < ord.length && !stop) {
      const metal = hasMetal(s, ord[i]!), cnt = a.tokens[ord[i]!] ?? 0;
      let j = i; // the simultaneous group: consecutive combatants tied on (metal, count)
      while (j < ord.length && hasMetal(s, ord[j]!) === metal && (a.tokens[ord[j]!] ?? 0) === cnt) j++;
      for (let k = i; k < j; k++) { setTokens(s, aid, ord[k]!, (a.tokens[ord[k]!] ?? 0) - 1); returnLostToStock(s, ord[k]!, 1); }
      i = j;
      const lv = live();
      if (lv.length < 2 || sum(lv) <= limit) stop = true;
    }
    if (stop) break;
  }
  const losses = order.map((o) => `${isNeutral(o) ? pname(s, o) : o} -${before[o]! - (a.tokens[o] ?? 0)}`).filter((x) => !x.endsWith('-0'));
  if (losses.length) log(s, 'conflict.losses', null, `Conflict in ${areaName(aid)}: ${losses.join(', ')}.`, { area: aid, losses: Object.fromEntries(order.map((o) => [o, before[o]! - (a.tokens[o] ?? 0)]).filter(([, d]) => (d as number) > 0)) });
}

/** Token-vs-city assault (§24.3, §24.35, §24.5). The attacker needs 7 tokens to
 *  storm a city (6 with Engineering; 8 if the defender holds Engineering; both
 *  cancel → 7). With too few, the attacker's tokens are simply removed and the
 *  city stands (§24.31). With enough, the city is replaced by defending tokens
 *  (6, or 5/7 per Engineering) and a token fight follows; the attacker then
 *  pillages (≤3 stock→treasury, §24.52) and steals a random card from the
 *  victim's hand (§24.51). */
function resolveCityAssault(s: GameState, aid: string, attacker: PlayerId, rng: Rng): void {
  const a = s.areas[aid]!;
  const defender = a.city;
  if (!defender) return;
  const atk = a.tokens[attacker] ?? 0;
  // Pirate city (§24.34, §30.913): a neutral city with no owning player. It is
  // replaced by throwaway tokens and the resulting fight is resolved normally —
  // so the attacker's Engineering (§24.35: 6 to attack, 5 defenders) and
  // Metalworking both apply; pirates hold no advances. Surviving pirate tokens
  // vanish. It may be pillaged, but there is no card to steal (no victim hand).
  if (defender === PIRATE) {
    const req = cityAssaultNeed(s, attacker, PIRATE);
    if (atk < req) { setTokens(s, aid, attacker, 0); returnLostToStock(s, attacker, atk); log(s, 'city.storm.fail', attacker, `${attacker} failed to take the pirate city in ${areaName(aid)} (needed ${req}).`, { area: aid, pirate: true, required: req, lost: atk }); return; }
    delete a.city; delete a.pirateCity;
    a.tokens[PIRATE] = req - 1;
    resolveTokenCombat(s, aid, 0);
    delete a.tokens[PIRATE];
    log(s, 'city.storm', attacker, `${attacker} destroyed the pirate city in ${areaName(aid)}.`, { area: aid, pirate: true });
    offerPillage(s, attacker, aid);
    return;
  }
  // Neutral attackers are logged by name ("Barbarians"), not by their internal id.
  const who = isNeutral(attacker) ? pname(s, attacker) : attacker;
  const required = cityAssaultNeed(s, attacker, defender);
  const replacement = required - 1;
  if (atk < required) {
    setTokens(s, aid, attacker, 0);
    returnLostToStock(s, attacker, atk);
    log(s, 'city.storm.fail', attacker, `${who} could not storm ${defender}'s city in ${areaName(aid)} (needed ${required}); ${atk} tokens lost.`, { area: aid, defender, required, lost: atk });
    return;
  }
  // City eliminated and replaced by defending tokens from stock (§24.32).
  delete a.city;
  player(s, defender).citiesAvailable += 1;
  const place = Math.min(replacement, player(s, defender).stock);
  if (place > 0) { a.tokens[defender] = (a.tokens[defender] ?? 0) + place; player(s, defender).stock -= place; }
  log(s, 'city.storm', attacker, `${who} stormed ${defender}'s city in ${areaName(aid)} (defended by ${place}).`, { area: aid, defender, defendedBy: place });
  resolveTokenCombat(s, aid, 0); // resulting fight; a city area holds no tokens
  // Consequences (§24.5) apply only to a direct attack by a player — not when a
  // city is razed by Barbarians or other neutral forces (§24.53).
  if (isPlayer(s, attacker)) {
    stealCardFromVictim(s, attacker, defender, rng, aid);
    offerPillage(s, attacker, aid);
  }
}

/** §24.52: a player who storms a city "may transfer UP TO three tokens from his
 *  stock to his treasury ... may choose to transfer fewer than three if he
 *  wishes." The maximum is taken now (so nothing else in this conflict phase
 *  sees a different stock), and the attacker is then asked how many to keep —
 *  the rest goes straight back to stock. Neutral attackers (Barbarians) never
 *  pillage (§24.53). */
function offerPillage(s: GameState, attacker: PlayerId, aid: string): void {
  if (!isPlayer(s, attacker)) return;
  const p = player(s, attacker);
  const taken = Math.min(3, p.stock);
  if (taken <= 0) return;
  p.stock -= taken; p.treasury += taken;
  (s.pendingPillage ??= []).push({ attacker, area: aid, taken });
}

/** Settle one §24.52 pillage: keep `count` of the tokens already moved to the
 *  treasury and return the remainder to stock. */
function applyPillage(s: GameState, actor: PlayerId, count: number): void {
  const head = s.pendingPillage?.[0];
  if (!head) throw new Error('no pillage to settle');
  if (head.attacker !== actor) throw new Error(`the pillage in ${areaName(head.area)} is ${head.attacker}'s choice`);
  if (!Number.isInteger(count) || count < 0 || count > head.taken) throw new Error(`pillage must be 0-${head.taken} tokens (§24.52)`);
  const p = player(s, actor);
  const back = head.taken - count;
  p.treasury -= back; p.stock += back;
  log(s, 'combat.pillage.take', actor, `${actor} pillaged ${count} token${count === 1 ? '' : 's'} from the destroyed city in ${areaName(head.area)} (§24.52).`, { area: head.area, count, max: head.taken });
  s.pendingPillage = s.pendingPillage!.slice(1);
  if (!s.pendingPillage.length) s.pendingPillage = undefined;
}

/** Move one random trade card from the victim's hand to the attacker (§24.51).
 *  No-op if the victim has no cards. */
function stealCardFromVictim(s: GameState, attacker: PlayerId, victim: PlayerId, rng: Rng, area: string): void {
  const vhand = player(s, victim).hand;
  const flat: string[] = [];
  for (const [c, n] of Object.entries(vhand)) for (let i = 0; i < n; i++) flat.push(c);
  if (flat.length === 0) return;
  const card = rng.pick(flat);
  vhand[card] = (vhand[card] ?? 0) - 1;
  if (vhand[card]! <= 0) delete vhand[card];
  player(s, attacker).hand[card] = (player(s, attacker).hand[card] ?? 0) + 1;
  // Keep only this turn's takings: the list just tells the taker what they drew.
  const taker = player(s, attacker);
  taker.pillagedCards = [...(taker.pillagedCards ?? []).filter((t) => t.turn === s.turn), { from: victim, card, turn: s.turn, area }];
  if (isCalamityCard(card)) s.calamityTradedFrom[calamityIdOf(card)] = victim;
  log(s, 'combat.pillage', attacker, `${attacker} pillages a trade card from ${victim}.`, { victim });
}

/** Resolve all conflict in one area (§24.3): token attrition first, then a city
 *  assault if a single enemy nation's tokens survive beside the defender's city. */
function resolveAreaCombat(s: GameState, aid: string, rng: Rng, combats?: CombatEvent[]): void {
  const a = s.areas[aid]!;
  const area = areaById.get(aid);
  const limit = a.city ? 0 : (area?.sustains ?? 0);
  const before = forcesIn(s, aid);
  const modifiers = combatModifiers(s, aid);
  const logSeq = lastLogSeq(s);
  if (Object.keys(a.tokens).filter((o) => (a.tokens[o] ?? 0) > 0).length >= 2) {
    resolveTokenCombat(s, aid, limit);
  }
  if (a.city) {
    const attackers = Object.keys(a.tokens).filter((o) => o !== a.city && (a.tokens[o] ?? 0) > 0);
    if (attackers.length === 1) resolveCityAssault(s, aid, attackers[0]!, rng);
  }
  combats?.push({ area: aid, before, after: forcesIn(s, aid), modifiers, note: logMsgsSince(s, logSeq).join(' ') });
}

/** The population limit of an area for `owner` (§26.1, §26.11): the printed
 *  `sustains`, +1 if the owner holds Agriculture AND is the sole occupant. */
export function areaLimitFor(s: GameState, aid: string, owner: PlayerId): number {
  const area = areaById.get(aid);
  if (!area) return 0;
  const owners = Object.keys(s.areas[aid]!.tokens).filter((o) => (s.areas[aid]!.tokens[o] ?? 0) > 0);
  let limit = area.sustains;
  if (owners.length <= 1 && isPlayer(s, owner) && has(player(s, owner), 'agriculture')) limit += 1;
  return limit;
}

/** What a pending support choice (§26.32/§30.42) will cost: how many tokens
 *  short the holder is, what each city would leave behind when reduced (§26.41),
 *  and the fewest reductions that end the shortfall, best city first. Each
 *  reduction needs 2 fewer supporting tokens and frees the ones left behind, so
 *  the order matters: a poor first pick can cost an extra city (report bc69ebcd). */
export function supportOutlook(s: GameState, sup: PendingSupport): { short: number; leaves: Record<string, number>; plan: string[] } {
  const id = sup.holder;
  const all = Object.keys(s.areas).filter((aid) => s.areas[aid]!.city === id);
  const short = 2 * all.length + sup.lock - populationCount(s, id);
  let stock = player(s, id).stock;
  const leaves = Object.fromEntries(all.map((aid) => [aid, Math.min(areaLimitFor(s, aid, id), stock)]));
  // Newly built cities (the candidates) must all go before any older one.
  const rank = (aid: string) => (sup.candidates.includes(aid) ? 0 : 1);
  const site = (aid: string) => (areaById.get(aid)?.isCitySite ? 0 : 1); // a site is cheaper to rebuild
  const order = [...all].sort((x, y) => rank(x) - rank(y) || leaves[y]! - leaves[x]! || site(x) - site(y));
  const plan: string[] = [];
  let left = short;
  for (const aid of order) {
    if (left <= 0) break;
    const back = Math.min(leaves[aid]!, stock);
    stock -= back; left -= 2 + back;
    plan.push(aid);
  }
  return { short, leaves, plan };
}

/** §26 Removal of surplus population, then a city-support check.
 *  §26.1: an area containing a city may hold no tokens (the city stands alone,
 *  supported from elsewhere); other areas are capped at their population limit.
 *  Excess tokens return to stock. Then city support is checked (§26.31). */
function runRemoveSurplus(s: GameState): void {
  for (const [aid, a] of Object.entries(s.areas)) {
    for (const o of Object.keys(a.tokens)) {
      // Barbarians/pirates are neutral and not subject to surplus removal
      // (§30.5235 — they persist until eliminated by players).
      if (isNeutral(o)) continue;
      const t = a.tokens[o] ?? 0;
      if (t <= 0) continue;
      const limit = a.city ? 0 : areaLimitFor(s, aid, o);
      if (t > limit) {
        setTokens(s, aid, o, limit);
        returnLostToStock(s, o, t - limit);
        log(s, 'surplus.removed', o, `${o} lost ${t - limit} surplus token${t - limit === 1 ? '' : 's'} in ${areaName(aid)} — ${a.city ? 'the city stands alone' : `population limit ${limit}`} (§26.1).`, { area: aid, lost: t - limit, kept: limit });
      }
    }
  }
  checkCitySupport(s);
}

/** §26.32: record that `owner` built or acquired the city in `aid` this turn, so
 *  it is reduced before older cities when support is short. Cleared at rollover. */
function markCityAcquired(s: GameState, owner: PlayerId, aid: string): void {
  const p = player(s, owner);
  (p.citiesBuiltThisTurn ??= []);
  if (!p.citiesBuiltThisTurn.includes(aid)) p.citiesBuiltThisTurn.push(aid);
}

/** §26.32: the cities a player may reduce now — newly-built ones first (these
 *  must be reduced before older cities), otherwise any of their cities. */
function supportCandidates(s: GameState, id: PlayerId): string[] {
  const all = Object.keys(s.areas).filter((a) => s.areas[a]!.city === id);
  const newest = (player(s, id).citiesBuiltThisTurn ?? []).filter((a) => s.areas[a]?.city === id);
  return newest.length ? newest : all;
}

type SupportCtx = { mode: 'support' | 'slaverevolt'; before?: ReturnType<typeof snapAreas>; overviewBefore?: string };

/** §26.31/.32/.5: reduce `id`'s cities until support is met (on-board tokens minus
 *  any withheld `lock` ≥ two per city). When the player has a real choice of which
 *  city to reduce, PAUSE for their decision (§26.32); when forced (one candidate),
 *  reduce directly. A reduced city is replaced by the max tokens its area allows
 *  (§26.41), which can then support the rest. Returns true if it paused. */
function reduceForSupport(s: GameState, id: PlayerId, lock: number, ctx: SupportCtx): boolean {
  let guard = 0;
  while (guard++ < 100) {
    const cities = cityCount(s, id);
    if (cities === 0) return false;
    if (populationCount(s, id) - lock >= 2 * cities) return false;
    const cands = supportCandidates(s, id);
    if (cands.length === 0) return false;
    if (cands.length > 1) { s.pendingSupport = { holder: id, candidates: cands, lock, ...ctx }; return true; }
    reduceSpecificCity(s, id, cands[0]!);
    log(s, 'city.reduce', id, `${id} lacked city support — reduced the city in ${areaName(cands[0]!)} (§26.32).`, { area: cands[0]!, reason: 'support' });
  }
  return false;
}

/** §26.31 / §26.5: every player must have two on-board tokens per city. Pauses for
 *  the first player who must choose which city to reduce; resumes via chooseCities. */
function checkCitySupport(s: GameState): void {
  for (const id of s.seating) {
    if (reduceForSupport(s, id, 0, { mode: 'support' })) return;
  }
}

/** §26.32 default: reduce the cheapest city to rebuild (a city-site needs 6, not 12). */
function suggestSupportReduce(s: GameState, sup: PendingSupport): string {
  return [...sup.candidates].sort((x, y) => (areaById.get(x)?.isCitySite ? 0 : 1) - (areaById.get(y)?.isCitySite ? 0 : 1))[0]!;
}

/** §27.51: can `id` buy from the ninth stack right now (18 treasury a card)? */
function canBuyNinth(s: GameState, id: PlayerId): boolean {
  return player(s, id).treasury >= 18 && (s.trade.stacks[9]?.length ?? 0) > 0;
}

/** Trade-card collection (§27). Resumable: it pauses after a player draws if
 *  they may buy from the ninth stack (§27.51 — "immediately after the purchasing
 *  player collects his trade cards, before any other players collect theirs"),
 *  and picks up with the next drawer once they buy or skip. */
function runTradeAcquisition(s: GameState): void {
  if (!s.ninthStack) {
    s.pendingCalamities = [];
    // §27.1: the player with the FEWEST cities draws first (it matters once a
    // stack runs dry), ties by the turn's census order.
    s.ninthStack = { order: [...s.activeOrder].sort((a, b) => cityCount(s, a) - cityCount(s, b)), at: 0, awaiting: false };
  }
  const ns = s.ninthStack;
  while (ns.at < ns.order.length) {
    if (ns.awaiting) return; // paused for this player's ninth-stack choice
    const id = ns.order[ns.at]!;
    drawTradeCards(s, id);
    // §27.51 applies "regardless of the number of cities", so a city-less player
    // who drew nothing may still buy.
    if (canBuyNinth(s, id)) { ns.awaiting = true; return; }
    ns.at += 1;
  }
  s.ninthStack = undefined;
}

/** End the current player's ninth-stack window and move to the next drawer. */
function closeNinthWindow(s: GameState): void {
  if (!s.ninthStack) return;
  s.ninthStack.awaiting = false;
  s.ninthStack.at += 1;
}

/** Take the top card of a stack, keeping the public draw count. */
function takeFromStack(s: GameState, stack: number): string {
  const drawn = (s.trade.drawn ??= {});
  drawn[stack] = (drawn[stack] ?? 0) + 1;
  return s.trade.stacks[stack]!.pop()!;
}

/** Set a spent, surplus or resolved card aside until restacking (§29.7, §31.81). */
function setAsideForStack(s: GameState, stack: number, card: string): void {
  ((s.trade.returning ??= {})[stack] ??= []).push(card);
}

/** §31.81-.82: once every player has bought advances, each stack's returned cards
 *  and tradable calamities are shuffled together and go on the bottom, with its
 *  non-tradable calamity beneath them. */
function restackReturnedCards(s: GameState): void {
  if (!s.trade.returning) return;
  const rng = Rng.fromState(s.rngState);
  const returned = (s.trade.returned ??= {});
  for (const [n, cards] of Object.entries(s.trade.returning)) {
    const stack = Number(n);
    const nonTradable = cards.filter((c) => !isGivable(c));
    s.trade.stacks[stack] = [...nonTradable, ...rng.shuffle(cards.filter(isGivable)), ...s.trade.stacks[stack]!];
    returned[stack] = (returned[stack] ?? 0) + cards.length;
  }
  s.trade.returning = undefined;
  s.rngState = rng.serialize();
}

/** §27.1: a player draws one card from each of stacks 1..N, where N is the
 *  number of cities on the board. A city-less player draws nothing — building
 *  your first city is what starts the flow of trade cards. */
function drawTradeCards(s: GameState, id: PlayerId): void {
  const p = player(s, id);
  const cities = Math.min(9, cityCount(s, id));
  let drawn = 0;
  const empty: number[] = [];
  for (let stack = 1; stack <= cities; stack++) {
    const pile = s.trade.stacks[stack];
    // §27.21: an empty stack is simply skipped — no card from another stack.
    if (!pile || pile.length === 0) { empty.push(stack); continue; }
    const card = takeFromStack(s, stack);
    // Both commodity and calamity cards go into the hand; calamities as
    // `calamity:<id>` so tradable ones can be passed during the trade phase
    // and non-tradable ones are simply retained (§27.3).
    p.hand[card] = (p.hand[card] ?? 0) + 1;
    drawn += 1;
    if (card.startsWith('calamity:')) {
      const calId = card.slice('calamity:'.length);
      s.calamityTradedFrom[calId] = id; // drawer is the original holder
      // Do NOT log the specific calamity here: a drawn card is secret until
      // trading ends (§27.3/§27.4) — naming it publicly would leak which player
      // holds it. Its effect is logged at resolution instead.
    }
  }
  // Safe public summary: the count equals city count, which is already visible.
  // Say which stacks were empty: "3 cities, 2 cards" read as a lost card
  // (reports b6284341, a6f9ff13) when stack 1 had simply run out.
  const short = empty.length ? ` Stack${empty.length === 1 ? '' : 's'} ${empty.join(', ')} ${empty.length === 1 ? 'was' : 'were'} empty, so no card from ${empty.length === 1 ? 'it' : 'them'} (§27.21).` : '';
  if (drawn > 0 || empty.length) log(s, 'trade.cards.draw', id, `${id} collected ${drawn} trade card${drawn === 1 ? '' : 's'} (1 per city, from stacks 1–${cities}).${short}`, { count: drawn, cities, ...(empty.length ? { empty } : {}) });
}

/** Resolve all held calamities after trading (§29). Whoever holds a
 *  `calamity:<id>` card at the end of trading is its primary victim; resolution
 *  is in ascending severity (non-tradable before tradable of the same level,
 *  §29.6 — encoded in the severity ranks). */
/** Snapshot each area's city owner + token counts, for diffing calamity effects. */
function snapAreas(s: GameState): Record<string, { city?: PlayerId; tokens: Record<string, number> }> {
  const o: Record<string, { city?: PlayerId; tokens: Record<string, number> }> = {};
  for (const [aid, a] of Object.entries(s.areas)) o[aid] = { city: a.city, tokens: { ...a.tokens } };
  return o;
}
/** Human-readable, area-by-area account of what a calamity did to `holder`
 *  (cities lost/seized, tokens removed, defections, barbarians/pirates). */
/** Per-player board summary (cities / tokens), for the calamity start/end overview. */
function boardOverview(s: GameState): string {
  return s.seating.map((id) => `${pname(s, id)}: ${cityCount(s, id)} cit, ${populationCount(s, id)} tok`).join(' · ');
}

/** Diff the board before/after a calamity into attributed steps — primary victim
 *  first, then secondary victims (player !== holder), so the modal can show who
 *  is affected and why. */
function calamitySteps(s: GameState, before: ReturnType<typeof snapAreas>, holder: PlayerId): CalamityStep[] {
  const nm = (aid: string) => areaById.get(aid)?.name ?? aid;
  const steps: CalamityStep[] = [];
  for (const aid of new Set([...Object.keys(before), ...Object.keys(s.areas)])) {
    const b = before[aid] ?? { tokens: {} as Record<string, number> };
    const a = s.areas[aid] ?? { tokens: {} as Record<string, number> };
    if (b.city && isPlayer(s, b.city) && a.city !== b.city) {
      const owner = b.city;
      const text = a.city && a.city !== BARBARIAN && a.city !== PIRATE ? `City in ${nm(aid)} seized by ${pname(s, a.city)}`
        : a.city === PIRATE ? `City in ${nm(aid)} fell to pirates`
        : `${pname(s, owner)} loses the city in ${nm(aid)}`; // named, as token losses are (report c4291d3e)
      steps.push({ text, player: owner, secondary: owner !== holder });
    }
    for (const o of new Set([...Object.keys(b.tokens), ...Object.keys(a.tokens)])) {
      const d = (b.tokens[o] ?? 0) - (a.tokens[o] ?? 0);
      if (isPlayer(s, o)) {
        if (d > 0) steps.push({ text: `${pname(s, o)} loses ${d} token${d === 1 ? '' : 's'} in ${nm(aid)}`, player: o, secondary: o !== holder });
      } else if (o === BARBARIAN && -d > 0 && b.city !== holder) {
        steps.push({ text: `Barbarians (${-d}) appear in ${nm(aid)}` });
      }
    }
  }
  return steps.sort((x, y) => Number(x.secondary ?? false) - Number(y.secondary ?? false)).slice(0, 40);
}

/** The next held calamity to resolve, in ascending severity (§29.6). Resolved
 *  cards are removed from hands, so this naturally advances. */
function nextHeldCalamity(s: GameState): { calamityId: string; holder: PlayerId } | null {
  let best: { calamityId: string; holder: PlayerId; sev: number } | null = null;
  for (const id of s.seating) {
    for (const card of Object.keys(player(s, id).hand)) {
      if (!card.startsWith('calamity:') || (player(s, id).hand[card] ?? 0) <= 0) continue;
      const calamityId = card.slice('calamity:'.length);
      const sev = calamityById.get(calamityId)?.severity ?? 0;
      if (!best || sev < best.sev) best = { calamityId, holder: id, sev };
    }
  }
  return best ? { calamityId: best.calamityId, holder: best.holder } : null;
}

/** Every calamity card still held, in resolution order (§29.6) — the upcoming
 *  part of this calamity phase. */
function heldCalamities(s: GameState): { calamity: string; holder: PlayerId }[] {
  const out: { calamity: string; holder: PlayerId; sev: number; seat: number }[] = [];
  s.seating.forEach((id, seat) => {
    for (const [card, n] of Object.entries(player(s, id).hand)) {
      if (!card.startsWith('calamity:') || n <= 0) continue;
      const calamity = card.slice('calamity:'.length);
      for (let i = 0; i < n; i++) out.push({ calamity, holder: id, sev: calamityById.get(calamity)?.severity ?? 0, seat });
    }
  });
  return out.sort((a, b) => a.sev - b.sev || a.seat - b.seat).map(({ calamity, holder }) => ({ calamity, holder }));
}

/** Record one calamity's outcome (before→now diff) for the step-through modal. */
function pushCalamityEvent(s: GameState, calamityId: string, holder: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string, interactive = false): void {
  (s.lastCalamities ??= []).push({
    calamity: calamityById.get(calamityId)?.name ?? calamityId,
    calamityId,
    description: CALAMITY_DESC[calamityId] ?? '',
    holder,
    steps: calamitySteps(s, before, holder),
    overviewBefore,
    overviewAfter: boardOverview(s),
    interactive,
  });
}

/** Resolve held calamities in severity order (§29.6). Each one's primary effect
 *  applies immediately; if it then needs the primary victim to direct secondary
 *  losses (§29.64), resolution PAUSES with a pendingAllocation for an
 *  `allocateLoss` action and resumes afterwards. Re-entrant. */
/** Resolve a calamity's PRIMARY effect. Returns true if it paused for a player
 *  choice (city reduction §30.321 or unit loss/cede §29.63), false if it applied
 *  immediately (fully-auto calamities, or no effect). */
function startPrimary(s: GameState, calId: string, holder: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string, rng: Rng): boolean {
  // City-reduction calamities — the victim picks which cities (§30.321/.711/.811).
  const cityCut = primaryCityCount(s, calId, holder);
  if (cityCut !== null) {
    const n = Math.min(cityCut, cityCount(s, holder));
    if (n > 0) { s.pendingCityChoice = { calamityId: calId, holder, count: n, before, overviewBefore }; return true; }
    return false;
  }
  const p = player(s, holder);
  // Unit-loss calamities — the victim picks which units (§29.63).
  if (calId === 'famine' || calId === 'epidemic') {
    // §30.312: the Pottery holder MAY commit Grain to soften Famine — that's the
    // player's choice (each Grain −4, and it locks), so it's applied when they pick
    // their units (chooseUnits.grainCommit), not auto-deducted here.
    const points = calId === 'famine'
      ? 10
      : Math.max(0, 16 - (has(p, 'medicine') ? 8 : 0) + (has(p, 'roadbuilding') ? 5 : 0));
    if (points > 0 && boardUnitPoints(s, holder) > 0) {
      s.pendingUnitLoss = { calamityId: calId, holder, points: Math.min(points, boardUnitPoints(s, holder)), cityWorth: calId === 'epidemic' ? 4 : 5, mode: 'remove', before, overviewBefore };
      return true;
    }
    return false;
  }
  if (calId === 'flood') {
    const region = bestFloodRegion(s, holder);
    if (region) {
      const pts = Math.min(has(p, 'engineering') ? 7 : 17, floodLossPoints(s, holder, region));
      if (pts > 0) { s.pendingUnitLoss = { calamityId: 'flood', holder, points: pts, cityWorth: 5, mode: 'remove', areas: region, before, overviewBefore }; return true; }
      // Only cities on black sites here (§30.511): the primary loses nothing, but
      // the plain still floods, so the secondary loss stands (§30.512).
      log(s, 'calamity.flood', holder, `${holder}'s cities on this flood plain stand on safe black city sites and survive the Flood (§30.511).`, { calamity: 'flood', noEffect: true });
      const spec = floodAllocationSpec(s, holder, region);
      if (spec) { s.pendingAllocation = { ...spec, areas: region, before, overviewBefore }; return true; }
      return false;
    }
    return startFloodCity(s, holder, before, overviewBefore); // §30.514: the victim picks a coastal city
  }
  if (calId === 'civilwar') {
    return startCivilWar(s, holder, before, overviewBefore); // §30.41 multi-step split (pauses if a war occurs)
  }
  if (calId === 'treachery') return startTreachery(s, holder, before, overviewBefore); // §30.22: the trader picks the city
  if (calId === 'piracy') return startPiracy(s, holder, before, overviewBefore); // §30.91: trader/primary pick coastal cities
  if (calId === 'slaverevolt') return startSlaveRevolt(s, holder, before, overviewBefore); // §30.42: the victim picks which cities (§26.32)
  if (calId === 'volcano') return startVolcano(s, holder, before, overviewBefore); // §30.21: primary breaks an exact site tie
  if (calId === 'barbarianhordes') return startBarbarians(s, holder, before, overviewBefore, rng); // §30.52: chooser breaks march ties
  log(s, 'calamity.unmodeled', holder, `${holder} suffers ${calamityById.get(calId)?.name ?? calId} (effect not modeled).`, { calamity: calId });
  return false;
}

/** After a calamity's primary effect is settled, either pause for the secondary
 *  allocation (§29.64) or finalize the event and move on. Returns true if paused. */
function finishPrimary(s: GameState, calId: string, holder: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string, interactive: boolean): boolean {
  const alloc = secondaryAllocationFor(s, calId, holder);
  if (alloc) { s.pendingAllocation = { ...alloc, before, overviewBefore }; return true; }
  pushCalamityEvent(s, calId, holder, before, overviewBefore, interactive);
  return false;
}

/** After an interactive primary choice (city or unit), continue the calamity
 *  phase: pause for any secondary allocation, else resolve the rest. */
function resumeAfterChoice(s: GameState, calId: string, holder: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): void {
  if (finishPrimary(s, calId, holder, before, overviewBefore, true)) return; // paused for allocation
  runCalamity(s);
  if (!s.calamityActive) setupCalamityConversion(s);
}

/** §29.5: no player may be the primary victim of more than two calamities in a
 *  turn. A player holding more has them shuffled and two drawn at random; the rest
 *  are disregarded and go back to their stacks. (Secondary effects are unlimited.) */
function capCalamitiesPerPlayer(s: GameState, rng: Rng): void {
  for (const id of s.seating) {
    const hand = player(s, id).hand;
    const held: string[] = [];
    for (const [card, n] of Object.entries(hand)) if (card.startsWith('calamity:')) for (let i = 0; i < n; i++) held.push(card);
    if (held.length <= 2) continue;
    const dropped = rng.shuffle(held).slice(2);
    for (const card of dropped) {
      hand[card] = (hand[card] ?? 0) - 1;
      if (hand[card]! <= 0) delete hand[card];
      const lvl = calamityById.get(card.slice('calamity:'.length))?.level;
      if (lvl && s.trade.stacks[lvl]) setAsideForStack(s, lvl, card);
    }
    const names = dropped.map((c) => calamityById.get(c.slice('calamity:'.length))?.name ?? c);
    log(s, 'calamity.disregarded', id, `${id} holds ${held.length} calamities; only two may strike (§29.5) — ${names.join(' and ')} ${dropped.length === 1 ? 'is' : 'are'} drawn out at random and returned to the stack.`, { calamities: dropped.map((c) => c.slice('calamity:'.length)), held: held.length, rule: '29.5' });
  }
}

function runCalamity(s: GameState): void {
  const rng = Rng.fromState(s.rngState);
  if (!s.calamityActive) { s.calamityActive = true; s.lastCalamities = []; capCalamitiesPerPlayer(s, rng); }
  let next: ReturnType<typeof nextHeldCalamity>;
  while ((next = nextHeldCalamity(s))) {
    const { calamityId, holder } = next;
    const before = snapAreas(s);
    const overviewBefore = boardOverview(s);
    // §29.7: the card leaves the hand and is put to one side until restacking.
    delete player(s, holder).hand[`calamity:${calamityId}`];
    s.calamityQueue = heldCalamities(s); // what's still to come after this one (§29.3: all revealed)
    const lvl = calamityById.get(calamityId)?.level;
    if (lvl && s.trade.stacks[lvl]) setAsideForStack(s, lvl, `calamity:${calamityId}`);
    if (startPrimary(s, calamityId, holder, before, overviewBefore, rng)) { s.rngState = rng.serialize(); return; }
    if (finishPrimary(s, calamityId, holder, before, overviewBefore, false)) { s.rngState = rng.serialize(); return; }
  }
  // All calamities resolved.
  s.calamityActive = false;
  s.calamityQueue = undefined;
  s.pendingCalamities = [];
  s.calamityTradedFrom = {};
  s.rngState = rng.serialize();
  checkCitySupport(s); // §26.5
}

/** Commodity-card count in a hand (calamities don't count toward the limit). */
function commodityCardCount(hand: Record<string, number>): number {
  return Object.entries(hand).reduce((t, [c, n]) => t + (!isCalamityCard(c) && n > 0 ? n : 0), 0);
}

/** §31.71 default: the lowest-value `count` commodity cards (cheapest to lose). */
function suggestDiscard(s: GameState, holder: PlayerId, count: number): string[] {
  const hand = player(s, holder).hand;
  const cards = Object.entries(hand)
    .filter(([c, n]) => !isCalamityCard(c) && n > 0)
    .flatMap(([c, n]) => Array<string>(n).fill(c))
    .sort((a, b) => (commodityById.get(a)?.value ?? 0) - (commodityById.get(b)?.value ?? 0));
  return cards.slice(0, count);
}

/** Surrender the chosen commodity cards, to go to the bottom of their stacks (§31.81). */
function applyDiscard(s: GameState, holder: PlayerId, cards: string[]): void {
  const p = player(s, holder);
  for (const c of cards) {
    p.hand[c] = (p.hand[c] ?? 0) - 1;
    if ((p.hand[c] ?? 0) <= 0) delete p.hand[c];
    const stack = commodityById.get(c)?.stack;
    if (stack && s.trade.stacks[stack]) setAsideForStack(s, stack, c);
  }
  log(s, 'hand.discard', holder, `${holder} discards ${cards.length} surplus commodity card${cards.length === 1 ? '' : 's'}, keeping 8 (§31.71).`, { count: cards.length });
}

/** §31.71: after buying advances, each player may keep at most 8 commodity cards;
 *  the excess (the player's choice) is surrendered to the bottom of its stack.
 *  Pauses for the first over-limit player via `pendingDiscard`; returns true when
 *  it paused so the caller stops and waits for the choice. */
function enforceHandLimit(s: GameState): boolean {
  for (const id of s.seating) {
    const over = commodityCardCount(player(s, id).hand) - 8;
    if (over > 0) { s.pendingDiscard = { holder: id, count: over }; return true; }
  }
  return false;
}

function runAstAdjustment(s: GameState): void {
  if (enforceHandLimit(s)) return; // §31.71: pause for any over-limit discard choice first
  restackReturnedCards(s); // §31.81: every purchase and discard is in
  for (const id of s.seating) {
    const p = player(s, id);
    const cities = cityCount(s, id);
    if (cities === 0 && p.epoch !== 'stone') {
      // Slide back one space (§33.4).
      p.astSpace = Math.max(0, p.astSpace - 1);
      log(s, 'ast.slideback', id, `${id} has no cities — AST marker slides back to ${p.astSpace}.`, { space: p.astSpace });
      continue;
    }
    const nextSpace = p.astSpace + 1;
    const nextEpoch = epochAfterSpace(id, nextSpace);
    if (canEnterEpoch(s, id, nextEpoch, nextSpace)) {
      p.astSpace = nextSpace;
      p.epoch = nextEpoch.id;
      if (isFinishSpace(id, p.astSpace)) {
        s.finished = true;
        log(s, 'ast.finish', id, `${id} reached the finish square at AST space ${p.astSpace}!`, { space: p.astSpace });
      }
    } else {
      const missing = epochShortfall(s, id, nextEpoch, nextSpace);
      const into = nextEpoch.id === p.epoch ? `the next ${nextEpoch.name} space` : `the ${nextEpoch.name}`;
      log(s, 'ast.frozen', id, `${id} is frozen on the AST at space ${p.astSpace} — entering ${into} needs ${missing.join(', ')} (§33.2).`, { space: p.astSpace, missing });
    }
  }
}

// ---- Calamity effects ----------------------------------------------------

/** Order `pool` unit points of loss among the primary's rivals (§29.64), at most
 *  `perCap` from any one player, never the trader (§29.6). Targets the strongest
 *  rivals first. */
/** §29.64: build the secondary-victim allocation a primary victim must direct —
 *  Famine (20 unit pts, ≤8 each), Epidemic (25, ≤10), Iconoclasm (2 cities, ≤1 for
 *  Philosophy holders, Theology immune). Returns null if there's nothing to order. */
type AllocationSpec = Omit<PendingAllocation, 'before' | 'overviewBefore'>;
function secondaryAllocationFor(s: GameState, calId: string, holder: PlayerId): AllocationSpec | null {
  const trader = s.calamityTradedFrom[calId];
  const rivals = s.seating.filter((o) => o !== holder && o !== trader);
  if (calId === 'famine' || calId === 'epidemic') {
    const pool = calId === 'famine' ? 20 : 25;
    const per = calId === 'famine' ? 8 : 10;
    const cityWorth = calId === 'epidemic' ? 4 : 5;
    const caps: Record<PlayerId, number> = {};
    for (const v of rivals) { const c = Math.min(per, boardUnitPoints(s, v)); if (c > 0) caps[v] = c; }
    return Object.keys(caps).length ? { calamityId: calId, holder, kind: 'unitPoints', pool, caps, cityWorth } : null;
  }
  if (calId === 'iconoclasm') {
    const caps: Record<PlayerId, number> = {};
    for (const v of rivals) {
      if (has(player(s, v), 'theology')) continue; // §30.819 immune
      const c = Math.min(has(player(s, v), 'philosophy') ? 1 : 2, cityCount(s, v));
      if (c > 0) caps[v] = c;
    }
    return Object.keys(caps).length ? { calamityId: calId, holder, kind: 'cities', pool: 2, caps, cityWorth: 5 } : null;
  }
  return null;
}

/** The most a primary victim can actually distribute (pool, capped by total caps). */
function maxAllocatable(a: PendingAllocation): number {
  return Math.min(a.pool, Object.values(a.caps).reduce((t, c) => t + c, 0));
}

/** A sensible default allocation: hit the current leader(s) first, fill to the max. */
function suggestAllocation(s: GameState, a: PendingAllocation): Record<PlayerId, number> {
  const out: Record<PlayerId, number> = {};
  let left = maxAllocatable(a);
  const order = Object.keys(a.caps).sort((x, y) => victoryScore(s, y) - victoryScore(s, x));
  for (const v of order) { if (left <= 0) break; const take = Math.min(a.caps[v]!, left); if (take > 0) { out[v] = take; left -= take; } }
  return out;
}

/** §29.64: the allocation must distribute the full required amount (pool, capped
 *  by total caps), with each rival within its cap and eligible. */
function validateAllocation(a: PendingAllocation, allocation: Record<PlayerId, number>): void {
  let sum = 0;
  for (const [v, amt] of Object.entries(allocation)) {
    if (!Number.isInteger(amt) || amt < 0) throw new Error(`bad allocation amount for ${v}`);
    if (amt === 0) continue;
    if (!(v in a.caps)) throw new Error(`${v} is not an eligible secondary victim`);
    if (amt > a.caps[v]!) throw new Error(`${v} can lose at most ${a.caps[v]} (§30)`);
    sum += amt;
  }
  if (sum !== maxAllocatable(a)) throw new Error(`must direct ${maxAllocatable(a)} (got ${sum}) — §29.64`);
}

/** Turn a primary's directed allocation into a queue of per-victim losses. The
 *  Epidemic per-victim Medicine/Roadbuilding adjustment (§30.613-.614) is folded
 *  into each amount here. Each victim then chooses their OWN units (§30.311/.512/
 *  .611/.818) — they are not auto-removed. */
function secondaryLossesFromAllocation(s: GameState, a: PendingAllocation, allocation: Record<PlayerId, number>): SecondaryLoss[] {
  const out: SecondaryLoss[] = [];
  for (const [v, amt] of Object.entries(allocation)) {
    if (amt <= 0) continue;
    if (a.kind === 'cities') {
      out.push({ victim: v, kind: 'cities', amount: amt, cityWorth: a.cityWorth });
    } else {
      let actual = amt;
      if (a.calamityId === 'epidemic') { if (has(player(s, v), 'medicine')) actual -= 5; if (has(player(s, v), 'roadbuilding')) actual += 5; }
      out.push({ victim: v, kind: 'unitPoints', amount: Math.max(0, actual), cityWorth: a.cityWorth, areas: a.areas });
    }
  }
  return out;
}

/** Drive the secondary-victim queue: pause for the next victim's own which-units
 *  choice (§30.311/.512/.611/.818), skipping any with nothing to lose. When the
 *  queue is empty, finalize the calamity event and resume the calamity phase. */
function startNextSecondary(s: GameState): void {
  const ps = s.pendingSecondary!;
  while (ps.queue.length) {
    const head = ps.queue[0]!;
    if (head.kind === 'cities') {
      const n = Math.min(head.amount, cityCount(s, head.victim));
      if (n > 0) { s.pendingCityChoice = { calamityId: ps.calamityId, holder: head.victim, count: n, before: ps.before, overviewBefore: ps.overviewBefore }; return; }
    } else {
      const avail = head.areas ? floodLossPoints(s, head.victim, head.areas) : boardUnitPoints(s, head.victim);
      const points = Math.min(head.amount, avail);
      if (points > 0) { s.pendingUnitLoss = { calamityId: ps.calamityId, holder: head.victim, points, cityWorth: head.cityWorth, mode: 'remove', areas: head.areas, before: ps.before, overviewBefore: ps.overviewBefore }; return; }
    }
    ps.queue.shift(); // this victim has nothing to lose — skip
  }
  // All secondary victims resolved — finalize and resume.
  const { calamityId, primary, before, overviewBefore } = ps;
  s.pendingSecondary = undefined;
  pushCalamityEvent(s, calamityId, primary, before, overviewBefore, true);
  runCalamity(s);
  if (!s.calamityActive) setupCalamityConversion(s);
}

const grainCards = (p: { hand: Record<string, number> }) => p.hand['grain'] ?? 0;

/** Famine (§30.31): primary loses 10 unit points (Pottery −4 per Grain card held,
 *  §30.312), then orders 20 among rivals, ≤8 each (§30.311). */
/** A player's units available to give up, optionally confined to `areas`. */
function unitInventory(s: GameState, holder: PlayerId, areas?: string[]): { tokens: Record<string, number>; cities: string[] } {
  const ids = areas ?? Object.keys(s.areas);
  const tokens: Record<string, number> = {};
  const cities: string[] = [];
  for (const aid of ids) { const a = s.areas[aid]; if (!a) continue; if ((a.tokens[holder] ?? 0) > 0) tokens[aid] = a.tokens[holder]!; if (a.city === holder && !(areas && FLOOD_SAFE_SITES.has(aid))) cities.push(aid); }
  return { tokens, cities };
}

/** §30.612: Epidemic must leave at least one token in each area it removes from,
 *  so an area's removable tokens are one fewer than it holds. */
function removableTokens(n: number, epidemic: boolean): number {
  return epidemic ? Math.max(0, n - 1) : n;
}

/** Max unit points a player can shed (capped by what they have in scope). */
function maxUnitLoss(s: GameState, u: PendingUnitLoss): number {
  const inv = unitInventory(s, u.holder, u.areas);
  const epi = u.calamityId === 'epidemic';
  const tok = Object.values(inv.tokens).reduce((t, n) => t + removableTokens(n, epi), 0);
  return Math.min(u.points, tok + inv.cities.length * u.cityWorth);
}

/** Default unit sacrifice (AI & suggestion): give up the cheapest units first —
 *  tokens before cities — so cities are preserved. Epidemic leaves one token per
 *  area (§30.612). */
function suggestUnits(s: GameState, u: PendingUnitLoss): { tokens: Record<string, number>; cities: string[] } {
  const inv = unitInventory(s, u.holder, u.areas);
  const epi = u.calamityId === 'epidemic';
  let need = maxUnitLoss(s, u);
  const tokens: Record<string, number> = {};
  for (const [aid, n] of Object.entries(inv.tokens).sort((a, b) => a[1] - b[1])) { if (need <= 0) break; const take = Math.min(removableTokens(n, epi), need); if (take > 0) { tokens[aid] = take; need -= take; } }
  const cities: string[] = [];
  for (const aid of inv.cities) { if (need <= 0) break; cities.push(aid); need -= u.cityWorth; }
  return { tokens, cities };
}

/** §29.62: a city given up to a calamity is worth up to five unit points; if the
 *  owner leaves tokens in its place, those survivors don't count. So each city
 *  chosen in 'remove' mode may leave `cityKeep[aid]` tokens behind (default: none,
 *  or the one token Epidemic always leaves, §30.612), worth one point less each.
 *  Ceded cities (Civil War) change hands whole. */
function cityKeep(u: PendingUnitLoss, choice: { cityKeep?: Record<string, number> }, aid: string): number {
  if (u.mode !== 'remove') return 0;
  const min = u.calamityId === 'epidemic' ? 1 : 0;
  return choice.cityKeep?.[aid] ?? min;
}
function cityLossWorth(u: PendingUnitLoss, keep: number): number {
  if (u.mode !== 'remove') return u.cityWorth;
  return u.cityWorth - (keep - (u.calamityId === 'epidemic' ? 1 : 0));
}

/** §29.63: the chosen sacrifice must cover the required loss with no needless
 *  excess (overshoot smaller than a city's worth) and stay within what's owned. */
function validateUnits(s: GameState, u: PendingUnitLoss, choice: { tokens: Record<string, number>; cities: string[]; cityKeep?: Record<string, number> }): void {
  const inv = unitInventory(s, u.holder, u.areas);
  const epi = u.calamityId === 'epidemic';
  let sum = 0;
  for (const [aid, n] of Object.entries(choice.tokens)) {
    if (n <= 0) continue;
    if (!(aid in inv.tokens)) throw new Error(`no tokens of yours in ${areaName(aid)}`);
    if (n > inv.tokens[aid]!) throw new Error(`only ${inv.tokens[aid]} tokens in ${areaName(aid)}`);
    if (epi && n > inv.tokens[aid]! - 1) throw new Error(`Epidemic must leave at least one token in ${areaName(aid)} (§30.612)`);
    sum += n;
  }
  for (const aid of choice.cities) {
    if (!inv.cities.includes(aid)) throw new Error(`no city of yours in ${areaName(aid)}`);
    const keep = cityKeep(u, choice, aid);
    const lo = epi ? 1 : 0, hi = Math.max(lo, areaLimitFor(s, aid, u.holder));
    if (!Number.isInteger(keep) || keep < lo || keep > hi) throw new Error(`the city in ${areaName(aid)} can leave ${lo}–${hi} tokens behind`);
    sum += cityLossWorth(u, keep);
  }
  const need = maxUnitLoss(s, u);
  if (sum < need) throw new Error(`give up ${need} unit points (got ${sum}) — §29.63`);
  if (sum - need >= u.cityWorth) throw new Error(`giving up more than required — §29.63`);
}

/** §29.63: losses are met by the exact amount when possible. A city given up
 *  past what's owed (5 points against a loss of 4) leaves the overshoot standing
 *  as tokens in its place (§29.62) rather than losing the whole site. */
function exactCityKeep<C extends { tokens: Record<string, number>; cities: string[]; cityKeep?: Record<string, number> }>(s: GameState, u: PendingUnitLoss, choice: C): C {
  if (u.mode !== 'remove' || choice.cities.length === 0) return choice;
  let over = -maxUnitLoss(s, u);
  for (const n of Object.values(choice.tokens)) if (n > 0) over += n;
  for (const aid of choice.cities) over += cityLossWorth(u, cityKeep(u, choice, aid));
  if (over <= 0) return choice;
  const keep: Record<string, number> = Object.fromEntries(choice.cities.map((aid) => [aid, cityKeep(u, choice, aid)]));
  for (const aid of choice.cities) {
    const add = Math.min(over, Math.max(0, areaLimitFor(s, aid, u.holder) - keep[aid]!));
    keep[aid]! += add; over -= add;
  }
  return { ...choice, cityKeep: keep };
}

/** Apply the chosen sacrifice: remove (→ stock, cities reduced/substituted) or
 *  cede (→ beneficiary), then the per-calamity follow-up (Flood secondary,
 *  Military Civil-War bloodshed). */
function applyChosenUnits(s: GameState, u: PendingUnitLoss, choice: { tokens: Record<string, number>; cities: string[]; cityKeep?: Record<string, number> }): void {
  if (u.mode === 'remove') {
    for (const [aid, n] of Object.entries(choice.tokens)) { if (n > 0) { setTokens(s, aid, u.holder, (s.areas[aid]!.tokens[u.holder] ?? 0) - n); player(s, u.holder).stock += n; } }
    // §29.62: a city given up is removed and replaced by the tokens its owner
    // chose to leave (none by default; Epidemic always leaves at least one,
    // §30.612) — each survivor made the city count one point less.
    for (const aid of choice.cities) {
      delete s.areas[aid]!.city; player(s, u.holder).citiesAvailable += 1;
      const place = Math.min(cityKeep(u, choice, aid), player(s, u.holder).stock);
      if (place > 0) { s.areas[aid]!.tokens[u.holder] = (s.areas[aid]!.tokens[u.holder] ?? 0) + place; player(s, u.holder).stock -= place; }
    }
    log(s, 'calamity.units', u.holder, `${u.holder} suffers ${calamityById.get(u.calamityId)?.name ?? u.calamityId} (-${u.points} unit point${u.points === 1 ? '' : 's'}).`, { calamity: u.calamityId, points: u.points });
    // Flood's secondary loss (§30.512) is directed by the primary — set up as an
    // interactive allocation in the chooseUnits handler, not applied here.
  } else {
    const ben = u.beneficiary!;
    for (const [aid, n] of Object.entries(choice.tokens)) {
      for (let i = 0; i < n; i++) {
        setTokens(s, aid, u.holder, (s.areas[aid]!.tokens[u.holder] ?? 0) - 1); player(s, u.holder).stock += 1;
        if (player(s, ben).stock > 0) { s.areas[aid]!.tokens[ben] = (s.areas[aid]!.tokens[ben] ?? 0) + 1; player(s, ben).stock -= 1; }
      }
    }
    for (const aid of choice.cities) {
      delete s.areas[aid]!.city; player(s, u.holder).citiesAvailable += 1;
      if (player(s, ben).citiesAvailable > 0) { s.areas[aid]!.city = ben; player(s, ben).citiesAvailable -= 1; }
    }
    log(s, 'calamity.civilwar.defect', u.holder, `${u.holder} suffers Civil War: a faction worth ${u.points} defects to ${ben}.`, { calamity: 'civilwar', points: u.points, beneficiary: ben });
    if (has(player(s, u.holder), 'military')) {
      removeTokensFromBoard(s, u.holder, 5); removeTokensFromBoard(s, ben, 5);
      log(s, 'calamity.civilwar.military', u.holder, `Military makes the Civil War bloodier — both factions lose 5 (§30.414).`, { calamity: 'civilwar', points: 5 });
    }
  }
}

/** Superstition (§30.32): 3 cities reduced — but the highest Religion card held
 *  governs: Mysticism → 2, Deism → 1, Enlightenment → 0 (not cumulative). */
/** Cities the primary victim must reduce, where the rules let them CHOOSE which:
 *  Superstition (§30.321), Civil Disorder (§30.711), Iconoclasm (§30.811). Returns
 *  null for calamities that aren't a free-choice city reduction. */
function primaryCityCount(s: GameState, calId: string, holder: PlayerId): number | null {
  const p = player(s, holder);
  if (calId === 'superstition') {
    if (has(p, 'enlightenment')) return 0;
    if (has(p, 'deism')) return 1;
    if (has(p, 'mysticism')) return 2;
    return 3;
  }
  if (calId === 'civildisorder') {
    const cities = cityCount(s, holder);
    let r = Math.max(0, cities - 3);
    r -= (has(p, 'music') ? 1 : 0) + (has(p, 'drama') ? 1 : 0) + (has(p, 'law') ? 1 : 0) + (has(p, 'democracy') ? 1 : 0);
    r += (has(p, 'military') ? 1 : 0) + (has(p, 'roadbuilding') ? 1 : 0);
    return Math.max(0, Math.min(r, cities));
  }
  if (calId === 'iconoclasm') {
    let n = 4;
    if (has(p, 'law')) n -= 1;
    if (has(p, 'philosophy')) n -= 1;
    if (has(p, 'theology')) n -= 3;
    if (has(p, 'monotheism')) n += 1;
    if (has(p, 'roadbuilding')) n += 1;
    return Math.max(0, n);
  }
  return null;
}

/** A sensible default city sacrifice: give up city-site cities first (cheapest to
 *  rebuild, 6 vs 12 tokens), then by area. */
function suggestCities(s: GameState, holder: PlayerId, count: number): string[] {
  return Object.keys(s.areas)
    .filter((aid) => s.areas[aid]!.city === holder)
    .sort((x, y) => (areaById.get(x)?.isCitySite ? 0 : 1) - (areaById.get(y)?.isCitySite ? 0 : 1))
    .slice(0, count);
}

/** Reduce the specific cities the primary victim chose (§26.41 substitution). */
function reduceChosenCities(s: GameState, holder: PlayerId, areas: string[]): void {
  for (const aid of areas) reduceSpecificCity(s, holder, aid);
}

/** Volcano / Earthquake (§30.21): destroys the largest area; but a holder of
 *  Engineering suffers an earthquake that merely reduces one city (§30.213). */
/** §4.41: the three volcanoes — Vesuvius and Etna each touch two areas, the
 *  Aegean volcano (Thera) one. (Adjacency can't distinguish the two Sicilian/
 *  mainland pairs, so the grouping is fixed here.) */
export const VOLCANO_GROUPS: readonly (readonly string[])[] = [
  ['campania', 'neapolis'], // Vesuvius
  ['milazzo', 'syracus'],   // Etna
  ['thera'],                // Aegean (§4.41)
];

/** The board's flood plains (§4.42: "dark green coloring"), one entry per
 *  separate patch of dark green on the art. Fixed here because land adjacency
 *  can't tell them apart: Etruria borders Gaul, and Herat borders Seistan
 *  Superior, but no dark green crosses either border, so a flood in one never
 *  reaches the other (report 132ad04e). */
const FLOOD_PLAINS: readonly (readonly string[])[] = [
  ['alexandria', 'tanis', 'memphis', 'fayum', 'upper-egypt'],                    // Nile
  ['mesopotamia', 'babylon', 'babylonia', 'sumeria', 'ur', 'charax', 'susa'],    // Tigris-Euphrates
  ['karachi', 'pala', 'port-dialx', 'mochendo-daro', 'shahi-tumo', 'chanhu-daro'], // Indus
  ['danube', 'moesia', 'thyras'],
  ['etruria-2', 'rubicon'],
  ['gaul', 'narbo'],
  ['herat', 'pura', 'artacona'],
  ['seistan-superior'],
];
/** §30.511: "Cities on black city sites are safe" from Flood; only white sites
 *  and cities built off-site are vulnerable. Almost every flood-plain site on the
 *  art is white; these four are the black ones (read from the board SVGs). */
export const FLOOD_SAFE_SITES: ReadonlySet<string> = new Set(['moesia', 'pura', 'shahi-tumo', 'susa']);
export const floodPlainOf: ReadonlyMap<string, number> = new Map(FLOOD_PLAINS.flatMap((plain, i) => plain.map((a) => [a, i] as const)));

/** Flood-plain regions in play: each plain of FLOOD_PLAINS, split further
 *  where the board crop cuts it. Cached per state. */
const _floodRegions = new WeakMap<GameState, string[][]>();
function floodRegions(s: GameState): string[][] {
  const cached = _floodRegions.get(s);
  if (cached) return cached;
  // §16: only in-play flood plains flood, and adjacency is play-area-gated (a
  // crop can split a plain into separate regions).
  const fp = [...areaById.values()].filter((a) => a.isFloodplain && inPlay(s, a.id)).map((a) => a.id);
  const set = new Set(fp), seen = new Set<string>(), out: string[][] = [];
  for (const id of fp) {
    if (seen.has(id)) continue;
    const stack = [id], comp: string[] = []; seen.add(id);
    while (stack.length) { const x = stack.pop()!; comp.push(x); for (const n of neighbors(s, x)) if (set.has(n) && !seen.has(n) && floodPlainOf.get(n) === floodPlainOf.get(x)) { seen.add(n); stack.push(n); } }
    out.push(comp);
  }
  _floodRegions.set(s, out);
  return out;
}

/** Unit points a player has across the given areas (token = 1, city = 5). */
function unitPointsInAreas(s: GameState, owner: PlayerId, areaIds: readonly string[]): number {
  let pts = 0;
  for (const aid of areaIds) { const a = s.areas[aid]; if (!a) continue; pts += a.tokens[owner] ?? 0; if (a.city === owner) pts += 5; }
  return pts;
}

/** What Flood can actually take from a player on a plain: its tokens and any
 *  cities not on a safe black site (§30.511). */
function floodLossPoints(s: GameState, owner: PlayerId, areaIds: readonly string[]): number {
  let pts = 0;
  for (const aid of areaIds) { const a = s.areas[aid]; if (!a) continue; pts += a.tokens[owner] ?? 0; if (a.city === owner && !FLOOD_SAFE_SITES.has(aid)) pts += 5; }
  return pts;
}

/** Remove up to `points` of a player's unit points confined to `areaIds` (tokens
 *  first, then cities eliminated — no token substitution). Returns points removed. */
function removeUnitPointsInAreas(s: GameState, owner: PlayerId, areaIds: readonly string[], points: number, cityWorth = 5): number {
  const before = unitPointsInAreas(s, owner, areaIds);
  let remaining = points;
  for (const aid of areaIds) {
    if (remaining <= 0) break;
    const t = s.areas[aid]?.tokens[owner] ?? 0;
    const take = Math.min(t, remaining);
    if (take > 0) { setTokens(s, aid, owner, t - take); player(s, owner).stock += take; remaining -= take; }
  }
  for (const aid of areaIds) {
    if (remaining <= 0) break;
    if (s.areas[aid]?.city === owner) { delete s.areas[aid]!.city; player(s, owner).citiesAvailable += 1; remaining -= cityWorth; }
  }
  return before - unitPointsInAreas(s, owner, areaIds);
}

/** Eliminate one of a player's coastal cities (no token substitution). */
function eliminateOneCoastalCity(s: GameState, owner: PlayerId): boolean {
  for (const [aid, a] of Object.entries(s.areas)) {
    if (a.city === owner && isCoastal(s, aid)) { delete a.city; player(s, owner).citiesAvailable += 1; return true; }
  }
  return false;
}

/** Reduce one specific city to tokens (§26.41 substitution, Agriculture +1). */
function reduceSpecificCity(s: GameState, owner: PlayerId, aid: string): void {
  const a = s.areas[aid];
  if (!a || a.city !== owner) return;
  delete a.city; player(s, owner).citiesAvailable += 1;
  const place = Math.min(areaLimitFor(s, aid, owner), player(s, owner).stock);
  if (place > 0) { a.tokens[owner] = (a.tokens[owner] ?? 0) + place; player(s, owner).stock -= place; }
}

/** Destroy every unit (any owner) in the given areas — players' pieces return to
 *  stock; neutral (Barbarian/Pirate) pieces vanish (§30.211). */
function destroyAllInAreas(s: GameState, areaIds: readonly string[]): void {
  for (const aid of areaIds) {
    const a = s.areas[aid];
    if (!a) continue;
    for (const [o, n] of Object.entries(a.tokens)) { if (n > 0 && isPlayer(s, o)) player(s, o).stock += n; delete a.tokens[o]; }
    if (a.city) { if (isPlayer(s, a.city)) player(s, a.city).citiesAvailable += 1; delete a.city; delete a.pirateCity; }
  }
}

/** §30.211 damage of a volcano group: only players' pieces count (neutral
 *  Barbarian/Pirate pieces are not "damage"). */
function volcanoDamage(s: GameState, g: readonly string[]): number {
  return g.reduce((m, aid) => {
    const a = s.areas[aid]; if (!a) return m;
    let pts = 0;
    for (const [o, n] of Object.entries(a.tokens)) if (isPlayer(s, o)) pts += n;
    if (a.city && isPlayer(s, a.city)) pts += 5;
    return m + pts;
  }, 0);
}

/** An adjacent reducible enemy city of `holder`'s city in `aid` (§30.212 — an
 *  Engineering holder can't be the secondary victim, §30.213). */
function enemyCityNear(s: GameState, holder: PlayerId, aid: string): string | undefined {
  return neighbors(s, aid).find((n) => { const c = s.areas[n]?.city; return !!c && c !== holder && isPlayer(s, c) && !has(player(s, c), 'engineering'); });
}

function resolveEruption(s: GameState, holder: PlayerId, group: readonly string[]): void {
  destroyAllInAreas(s, group);
  log(s, 'calamity.volcano', holder, `${holder} suffers a Volcanic Eruption — all units in ${group.map(areaName).join(' & ')} are destroyed (§30.211).`, { calamity: 'volcano', areas: [...group] });
}

function resolveEarthquake(s: GameState, holder: PlayerId, target: string): void {
  const eng = has(player(s, holder), 'engineering');
  if (eng) { reduceSpecificCity(s, holder, target); log(s, 'calamity.earthquake', holder, `${holder} suffers an Earthquake — Engineering reduces the city in ${areaName(target)} (§30.213).`, { calamity: 'earthquake', area: target, reduced: true }); }
  else { delete s.areas[target]!.city; player(s, holder).citiesAvailable += 1; log(s, 'calamity.earthquake', holder, `${holder} suffers an Earthquake — the city in ${areaName(target)} is destroyed (§30.212).`, { calamity: 'earthquake', area: target, destroyed: true }); }
  const victimArea = enemyCityNear(s, holder, target);
  if (victimArea) { const o = s.areas[victimArea]!.city!; reduceSpecificCity(s, o, victimArea); log(s, 'calamity.earthquake.secondary', o, `${o}'s city in ${areaName(victimArea)} is reduced by the Earthquake (§30.212).`, { calamity: 'earthquake', area: victimArea }); }
}

/** Volcanic Eruption / Earthquake (§30.21). Resolves the highest-damage site; on
 *  an exact tie the primary victim chooses (§30.211/.212). Returns true if it
 *  paused for that choice. */
function startVolcano(s: GameState, holder: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  const erupting = VOLCANO_GROUPS.filter((g) => g.some((aid) => s.areas[aid]?.city === holder));
  if (erupting.length) {
    const best = Math.max(...erupting.map((g) => volcanoDamage(s, g)));
    const tied = erupting.filter((g) => volcanoDamage(s, g) === best);
    if (tied.length > 1) { s.pendingPick = { chooser: holder, stage: 'volcanoSite', victim: holder, count: 1, candidates: tied.map((g) => g.find((aid) => s.areas[aid]?.city === holder) ?? g[0]!), before, overviewBefore }; return true; } // offer the area holding the victim's city, not an empty neighbour (report aeed468d)
    resolveEruption(s, holder, tied[0]!);
    return false;
  }
  // Earthquake: the destroyed city's damage is the §30.212 secondary (5 if it has
  // an adjacent reducible enemy city, else 0). Greatest damage wins; tie → primary.
  const myCities = Object.keys(s.areas).filter((aid) => s.areas[aid]!.city === holder);
  if (myCities.length === 0) { log(s, 'calamity.earthquake', holder, `${holder} suffers an Earthquake but holds no city to damage.`, { calamity: 'earthquake', noEffect: true }); return false; }
  const dmg = (aid: string) => (enemyCityNear(s, holder, aid) ? 5 : 0);
  const best = Math.max(...myCities.map(dmg));
  const tied = myCities.filter((aid) => dmg(aid) === best);
  if (tied.length > 1) { s.pendingPick = { chooser: holder, stage: 'earthquakeSite', victim: holder, count: 1, candidates: tied, before, overviewBefore }; return true; }
  resolveEarthquake(s, holder, tied[0]!);
  return false;
}

/** The flood plain (§30.51) where the victim has the most unit points, or null. */
function bestFloodRegion(s: GameState, holder: PlayerId): string[] | null {
  let best: string[] | null = null, bestPts = 0;
  for (const region of floodRegions(s)) { const pts = unitPointsInAreas(s, holder, region); if (pts > bestPts) { bestPts = pts; best = region; } }
  return best;
}

/** §30.512: the primary victim divides 10 unit points of secondary loss among
 *  rivals on the SAME flood plain (each rival capped at its points there, or 7
 *  with Engineering §30.515; the trader is exempt §29.61). Returns the directable
 *  allocation, or null if no rival has units on the flood plain. */
function floodAllocationSpec(s: GameState, holder: PlayerId, region: string[]): AllocationSpec | null {
  const trader = s.calamityTradedFrom['flood'];
  const caps: Record<PlayerId, number> = {};
  for (const v of s.seating) {
    if (v === holder || v === trader) continue;
    const onPlain = floodLossPoints(s, v, region);
    if (onPlain <= 0) continue;
    caps[v] = Math.min(onPlain, has(player(s, v), 'engineering') ? 7 : 10);
  }
  return Object.keys(caps).length ? { calamityId: 'flood', holder, kind: 'unitPoints', pool: 10, caps, cityWorth: 5 } : null;
}

/** Slave Revolt (§30.42): withhold 15 tokens (Mining +5, Enlightenment −5,
 *  cancelling §30.423) from city support, then reduce cities one at a time — the
 *  victim chooses which (newly-built first, §26.32). Only tokens already on the
 *  board are withheld: with fewer than 15 there, just those are, and the tokens a
 *  reduced city leaves behind always count for support (§30.422). Returns true if
 *  it paused for that choice; false if it resolved immediately (the event is then
 *  finalized by the caller). */
function startSlaveRevolt(s: GameState, holder: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  const p = player(s, holder);
  const nominal = Math.max(0, 15 + (has(p, 'mining') ? 5 : 0) - (has(p, 'enlightenment') ? 5 : 0));
  const lock = Math.min(nominal, populationCount(s, holder));
  log(s, 'calamity.slaverevolt', holder, `${holder} suffers Slave Revolt: ${lock} tokens withheld from city support (§30.42).`, { calamity: 'slaverevolt', withheld: lock });
  return reduceForSupport(s, holder, lock, { mode: 'slaverevolt', before, overviewBefore });
}

// ---- Calamity special cases ----------------------------------------------

/** Unit points a player has on the board (token = 1, city = 5). */
function boardUnitPoints(s: GameState, id: PlayerId): number {
  let pts = 0;
  for (const a of Object.values(s.areas)) { pts += a.tokens[id] ?? 0; if (a.city === id) pts += 5; }
  return pts;
}


// ---- Civil War (§30.41) --------------------------------------------------
// The victim's nation splits into two factions. The FIRST faction is selected
// jointly: the victim picks 15 (+Music/Drama/Democracy) unit points (§30.4121-2),
// then the beneficiary adds 20 of the victim's units (§30.4123) — or, under
// Philosophy, the beneficiary alone picks the whole 15-point first faction
// (§30.4124). The rest is the second faction (§30.413). Military removes 5 from
// each (§30.414). Finally the victim chooses which faction to keep; the
// beneficiary annexes the other, overflowing to the next player with the most
// stock if it runs out of pieces (§30.415).

const cwReserves = (s: GameState, id: PlayerId) => player(s, id).stock + 5 * player(s, id).citiesAvailable;

/** §30.411: the beneficiary is the rival with the most unit points in stock
 *  (token = 1, unplaced city = 5). Returns null if the victim holds the most
 *  (no Civil War). */
function civilWarBeneficiary(s: GameState, victim: PlayerId): PlayerId | null {
  let beneficiary: PlayerId | null = null, best = -1;
  for (const o of s.seating) { if (o === victim) continue; const v = cwReserves(s, o); if (v > best) { best = v; beneficiary = o; } }
  if (beneficiary == null || cwReserves(s, victim) >= best) return null;
  return beneficiary;
}

const unitSetPoints = (set: UnitSet) => Object.values(set.tokens).reduce((t, n) => t + n, 0) + set.cities.length * 5;

/** Pick `points` unit points from `inv` — exactly, whenever the pieces allow
 *  (§30.412). `valuable` takes as many cities as fit (the beneficiary wants the
 *  victim's best); otherwise as few as possible (cheapest). */
function pickUnits(inv: UnitSet, points: number, valuable: boolean): UnitSet {
  const T = Object.values(inv.tokens).reduce((t, n) => t + n, 0), C = inv.cities.length;
  const ks = Array.from({ length: C + 1 }, (_, k) => k);
  if (valuable) ks.reverse();
  // Exact city count if one exists; else the fewest cities that reach the total.
  const k = ks.find((k) => points - 5 * k >= 0 && points - 5 * k <= T)
    ?? Array.from({ length: C + 1 }, (_, k) => k).find((k) => 5 * k + T >= points) ?? C;
  const cities = inv.cities.slice(0, k);
  const tokens: Record<string, number> = {};
  let need = Math.max(0, Math.min(T, points - 5 * k));
  for (const aid of Object.keys(inv.tokens)) { const n = Math.min(need, inv.tokens[aid]!); if (n > 0) { tokens[aid] = n; need -= n; } }
  return { tokens, cities };
}

/** The victim's board units NOT already in `set`. */
function subtractSet(inv: UnitSet, set: UnitSet): UnitSet {
  const tokens: Record<string, number> = {};
  for (const [aid, n] of Object.entries(inv.tokens)) { const rem = n - (set.tokens[aid] ?? 0); if (rem > 0) tokens[aid] = rem; }
  const taken = new Set(set.cities);
  return { tokens, cities: inv.cities.filter((aid) => !taken.has(aid)) };
}

/** §30.414: Military removes `points` unit points from a faction (cheapest-first:
 *  tokens before cities), returning the victim's pieces to stock and shrinking
 *  the faction set accordingly. */
function militaryReduceFaction(s: GameState, victim: PlayerId, set: UnitSet, points: number): void {
  let need = points;
  for (const aid of Object.keys(set.tokens)) {
    while (need > 0 && (set.tokens[aid] ?? 0) > 0) {
      setTokens(s, aid, victim, (s.areas[aid]!.tokens[victim] ?? 0) - 1);
      player(s, victim).stock += 1; set.tokens[aid]! -= 1; need -= 1;
      if (set.tokens[aid] === 0) delete set.tokens[aid];
    }
  }
  while (need > 0 && set.cities.length) {
    const aid = set.cities.shift()!;
    if (s.areas[aid]?.city === victim) { delete s.areas[aid]!.city; player(s, victim).citiesAvailable += 1; }
    need -= 5;
  }
}

/** §30.415: the beneficiary replaces the victim's units in `set` with its own,
 *  overflowing to the next player with the most stock if it runs out. */
function annexFaction(s: GameState, victim: PlayerId, beneficiary: PlayerId, set: UnitSet): void {
  const takerForToken = () => [beneficiary, ...s.seating.filter((o) => o !== victim && o !== beneficiary).sort((a, b) => player(s, b).stock - player(s, a).stock)].find((o) => player(s, o).stock > 0) ?? null;
  const takerForCity = () => [beneficiary, ...s.seating.filter((o) => o !== victim && o !== beneficiary).sort((a, b) => player(s, b).citiesAvailable - player(s, a).citiesAvailable)].find((o) => player(s, o).citiesAvailable > 0) ?? null;
  for (const [aid, n] of Object.entries(set.tokens)) {
    for (let i = 0; i < n; i++) {
      setTokens(s, aid, victim, (s.areas[aid]!.tokens[victim] ?? 0) - 1); player(s, victim).stock += 1;
      const taker = takerForToken();
      if (taker) { s.areas[aid]!.tokens[taker] = (s.areas[aid]!.tokens[taker] ?? 0) + 1; player(s, taker).stock -= 1; }
    }
  }
  for (const aid of set.cities) {
    if (s.areas[aid]?.city !== victim) continue;
    delete s.areas[aid]!.city; player(s, victim).citiesAvailable += 1;
    const taker = takerForCity();
    if (taker) { s.areas[aid]!.city = taker; player(s, taker).citiesAvailable -= 1; markCityAcquired(s, taker, aid); }
  }
}

/** Begin a Civil War (§30.41): determine the beneficiary and faction sizes, then
 *  pause for the first selection step. Returns true if it paused, false if it
 *  fizzles (victim richest in stock §30.411, or no second faction §30.413). */
function startCivilWar(s: GameState, victim: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  const beneficiary = civilWarBeneficiary(s, victim);
  if (beneficiary == null) { log(s, 'calamity.civilwar.fizzle', victim, `${victim}'s Civil War fizzles — it holds the most reserves (§30.411).`, { calamity: 'civilwar' }); return false; }
  const pp = player(s, victim);
  const philosophy = has(pp, 'philosophy');
  const victimPoints = philosophy ? 0 : 15 + (has(pp, 'music') ? 5 : 0) + (has(pp, 'drama') ? 5 : 0) + (has(pp, 'democracy') ? 10 : 0);
  const beneficiaryPoints = philosophy ? 15 : 20;
  const board = boardUnitPoints(s, victim);
  // §30.413: the first faction can't be the whole nation — there must be a second.
  if (board <= victimPoints + beneficiaryPoints) { log(s, 'calamity.civilwar.fizzle', victim, `${victim}'s Civil War: nation too small to leave a second faction — no effect (§30.413).`, { calamity: 'civilwar' }); return false; }
  s.pendingCivilWar = {
    victim, beneficiary, stage: philosophy ? 'beneficiarySelect' : 'victimSelect',
    victimPoints, beneficiaryPoints, philosophy, military: has(pp, 'military'),
    faction1: { tokens: {}, cities: [] }, before, overviewBefore,
  };
  return true;
}

/** The default/suggested selection for the current Civil War step. */
function suggestCivilWarSelect(s: GameState): UnitSet {
  const cw = s.pendingCivilWar!;
  if (cw.stage === 'victimSelect') return pickUnits(unitInventory(s, cw.victim), cw.victimPoints, false); // victim offers cheapest
  // beneficiarySelect: grab the victim's best from what the victim hasn't already put up.
  const remaining = subtractSet(unitInventory(s, cw.victim), cw.faction1);
  return pickUnits(remaining, cw.beneficiaryPoints, true);
}

/** The actor whose decision the Civil War is waiting on. */
function civilWarActor(cw: PendingCivilWar): PlayerId {
  return cw.stage === 'beneficiarySelect' ? cw.beneficiary : cw.victim;
}

/** Validate a Civil War faction selection: only the victim's available units, and
 *  totalling exactly the step's target (a sub-city overshoot is allowed only
 *  when the available pieces can't land exactly). */
function validateCivilWarSelect(s: GameState, cw: PendingCivilWar, sel: UnitSet, target: number): void {
  const avail = cw.stage === 'victimSelect' ? unitInventory(s, cw.victim) : subtractSet(unitInventory(s, cw.victim), cw.faction1);
  for (const [aid, n] of Object.entries(sel.tokens)) {
    if (n < 0) throw new Error('negative token count');
    if (n > (avail.tokens[aid] ?? 0)) throw new Error(`${cw.victim} has no such units to select in ${areaName(aid)}`);
  }
  for (const aid of sel.cities) if (!avail.cities.includes(aid)) throw new Error(`${areaName(aid)} is not an available city to select`);
  const pts = unitSetPoints(sel);
  const availTokens = Object.values(avail.tokens).reduce((t, n) => t + n, 0);
  if (!civilWarSelectionOk(pts, target, availTokens, avail.cities.length)) throw new Error(`select exactly ${target} unit points for this faction (§30.412) — ${pts} chosen`);
}

// ---- Player-directed city picks (Treachery §30.22 / Flood §30.514 / Piracy §30.91)
// The rules name a specific chooser for these city selections; we pause for that
// player (human-prompted, else AI heuristic) rather than auto-picking.

const citiesOf = (s: GameState, owner: PlayerId) => Object.keys(s.areas).filter((a) => s.areas[a]!.city === owner);
const coastalCitiesOf = (s: GameState, owner: PlayerId) => citiesOf(s, owner).filter((a) => isCoastal2(s, a));

/** Turn one specific city into a neutral pirate city (§30.91). */
function razeCityToPirate(s: GameState, aid: string): void {
  const a = s.areas[aid]; if (!a || !a.city || !isPlayer(s, a.city)) return;
  player(s, a.city).citiesAvailable += 1;
  delete a.city; a.city = PIRATE; a.pirateCity = true;
  log(s, 'calamity.piracy.raze', null, `The city in ${areaName(aid)} is taken by pirates (§30.91).`, { calamity: 'piracy', area: aid });
}

/** §30.22 Treachery: the trader (or the victim, if drawn) picks one of the
 *  victim's cities. */
function startTreachery(s: GameState, victim: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  const cities = citiesOf(s, victim);
  if (!cities.length) { log(s, 'calamity.treachery', victim, `${victim} suffers Treachery but holds no city.`, { calamity: 'treachery', noEffect: true }); return false; }
  const t = s.calamityTradedFrom['treachery'];
  const trader = t && t !== victim && isPlayer(s, t) ? t : undefined;
  s.pendingPick = { chooser: trader ?? victim, stage: 'treachery', victim, trader, count: 1, candidates: cities, before, overviewBefore };
  return true;
}

/** §30.514 Flood with no flood-plain units: the primary picks a coastal city. */
function startFloodCity(s: GameState, victim: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  const cities = coastalCitiesOf(s, victim);
  if (!cities.length) { log(s, 'calamity.flood', victim, `${victim} is unaffected by Flood (no units on a flood plain).`, { calamity: 'flood', noEffect: true }); return false; }
  s.pendingPick = { chooser: victim, stage: 'floodCity', victim, count: 1, candidates: cities, before, overviewBefore };
  return true;
}

/** §30.911 Piracy: the trader (or victim, if drawn) picks the victim's coastal
 *  cities; then the secondary step (§30.912). */
function startPiracy(s: GameState, victim: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  const t = s.calamityTradedFrom['piracy'];
  const trader = t && t !== victim && isPlayer(s, t) ? t : undefined;
  const cities = coastalCitiesOf(s, victim);
  if (cities.length) {
    s.pendingPick = { chooser: trader ?? victim, stage: 'piracyPrimary', victim, trader, count: Math.min(2, cities.length), candidates: cities, before, overviewBefore };
    return true;
  }
  return setupPiracySecondary(s, victim, trader, before, overviewBefore);
}

/** §30.912 Piracy: the primary victim picks up to two OTHER players' coastal
 *  cities (≤1 each). Returns false (no pick) if none are available. */
function setupPiracySecondary(s: GameState, victim: PlayerId, trader: PlayerId | undefined, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  const candidates: string[] = [];
  for (const o of s.seating) { if (o === victim || o === trader) continue; candidates.push(...coastalCitiesOf(s, o)); }
  if (!candidates.length) return false;
  const owners = new Set(candidates.map((a) => s.areas[a]!.city));
  s.pendingPick = { chooser: victim, stage: 'piracySecondary', victim, trader, count: Math.min(2, owners.size), candidates, before, overviewBefore };
  return true;
}

/** How many cities the chooser must select for the current pick. */
function requiredPickCount(s: GameState, pk: PendingPick): number {
  if (pk.stage === 'piracySecondary') return Math.min(pk.count, new Set(pk.candidates.map((a) => s.areas[a]!.city)).size);
  return Math.min(pk.count, pk.candidates.length);
}

/** Sensible default selection (AI & UI suggestion): a self-loss picks the cheapest
 *  city (a city-site rebuilds for 6, not 12); an adversarial pick takes the most
 *  damaging — non-site cities, and for the Piracy secondary the leaders' cities. */
function suggestPick(s: GameState, pk: PendingPick): string[] {
  const need = requiredPickCount(s, pk);
  const selfLoss = pk.chooser === pk.victim && pk.stage !== 'piracySecondary';
  if (pk.stage === 'piracySecondary') {
    const byOwner = new Map<PlayerId, string[]>();
    for (const a of pk.candidates) { const o = s.areas[a]!.city as PlayerId; (byOwner.get(o) ?? byOwner.set(o, []).get(o)!).push(a); }
    const owners = [...byOwner.keys()].sort((x, y) => victoryScore(s, y) - victoryScore(s, x));
    return owners.slice(0, need).map((o) => byOwner.get(o)![0]!);
  }
  const ranked = [...pk.candidates].sort((x, y) => {
    const sx = areaById.get(x)?.isCitySite ? 0 : 1, sy = areaById.get(y)?.isCitySite ? 0 : 1;
    return selfLoss ? sx - sy : sy - sx; // self: city-sites first (cheapest); adversarial: non-sites first
  });
  return ranked.slice(0, need);
}

function validatePick(s: GameState, pk: PendingPick, areas: string[]): void {
  const need = requiredPickCount(s, pk);
  if (areas.length !== need) throw new Error(`pick exactly ${need} cit${need === 1 ? 'y' : 'ies'} (§30)`);
  for (const aid of areas) if (!pk.candidates.includes(aid)) throw new Error(`${areaName(aid)} is not a valid choice here`);
  if (pk.stage === 'piracySecondary') {
    const owners = areas.map((a) => s.areas[a]!.city);
    if (new Set(owners).size !== owners.length) throw new Error('each secondary victim may lose only one city (§30.912)');
  }
}

/** Finalize a calamity resolved via a pick: record the event and resume. */
function finalizePick(s: GameState, calamityId: string, victim: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string): void {
  s.pendingPick = undefined;
  pushCalamityEvent(s, calamityId, victim, before, overviewBefore, true);
  runCalamity(s);
  if (!s.calamityActive) setupCalamityConversion(s);
}

/** Apply a validated city pick and chain/finalize the calamity. */
function applyPick(s: GameState, pk: PendingPick, areas: string[]): void {
  const { victim, trader } = pk;
  if (pk.stage === 'taxRevolt') {
    // §19.32: the beneficiary (pk.chooser) seizes the chosen revolting cities; the
    // rest of `victim`'s revolt (if the taker ran short) flows to the next taker.
    for (const aid of areas) {
      if (s.areas[aid]?.city !== victim) continue;
      delete s.areas[aid]!.city; player(s, victim).citiesAvailable += 1;
      s.areas[aid]!.city = pk.chooser; player(s, pk.chooser).citiesAvailable -= 1; markCityAcquired(s, pk.chooser, aid);
      log(s, 'city.takeover', pk.chooser, `The revolting city in ${areaName(aid)} is taken over by ${pk.chooser} (§19.32).`, { area: aid, from: victim });
    }
    if (s.pendingRevolts) s.pendingRevolts[victim] = Math.max(0, (s.pendingRevolts[victim] ?? 0) - areas.length);
    s.pendingPick = undefined;
    if (resolvePendingRevolts(s)) return; // another revolt choice pending
    setupPopulationExpansion(s); // §19.31 done — now apply population growth
    return;
  }
  const before = pk.before!, overviewBefore = pk.overviewBefore!; // calamity picks always carry these
  if (pk.stage === 'treachery') {
    const aid = areas[0]!; const a = s.areas[aid]!;
    delete a.city; player(s, victim).citiesAvailable += 1;
    if (trader && player(s, trader).citiesAvailable > 0) {
      a.city = trader; player(s, trader).citiesAvailable -= 1; markCityAcquired(s, trader, aid);
      log(s, 'calamity.treachery', victim, `${victim} suffers Treachery: the city in ${areaName(aid)} defects to ${trader} (§30.221).`, { calamity: 'treachery', area: aid, defectsTo: trader });
    } else if (trader) {
      log(s, 'calamity.treachery', victim, `${victim} suffers Treachery: the city in ${areaName(aid)} is destroyed — ${trader} had no city to install (§30.221).`, { calamity: 'treachery', area: aid, destroyed: true });
    } else {
      const place = Math.min(areaLimitFor(s, aid, victim), player(s, victim).stock);
      if (place > 0) { a.tokens[victim] = (a.tokens[victim] ?? 0) + place; player(s, victim).stock -= place; }
      log(s, 'calamity.treachery', victim, `${victim} suffers Treachery: the city in ${areaName(aid)} is reduced (§30.222).`, { calamity: 'treachery', area: aid, reduced: true });
    }
    finalizePick(s, 'treachery', victim, before, overviewBefore);
    return;
  }
  if (pk.stage === 'floodCity') {
    const aid = areas[0]!;
    if (has(player(s, victim), 'engineering')) { reduceSpecificCity(s, victim, aid); log(s, 'calamity.flood', victim, `${victim}'s Flood reduces the coastal city in ${areaName(aid)} (Engineering, §30.515).`, { calamity: 'flood', area: aid, reduced: true }); }
    else { delete s.areas[aid]!.city; player(s, victim).citiesAvailable += 1; log(s, 'calamity.flood', victim, `${victim} loses the coastal city in ${areaName(aid)} to Flood (§30.514).`, { calamity: 'flood', area: aid, destroyed: true }); }
    finalizePick(s, 'flood', victim, before, overviewBefore);
    return;
  }
  if (pk.stage === 'barbarian') {
    const rng = Rng.fromState(s.rngState);
    const chosen = areas[0]!;
    const m = pk.march!;
    const vis = new Set(m.visited);
    s.pendingPick = undefined;
    if (m.here === null) {
      (s.areas[chosen] ??= { tokens: {} }).tokens[BARBARIAN] = (s.areas[chosen]!.tokens[BARBARIAN] ?? 0) + 15;
      log(s, 'calamity.barbarians.land', null, `Barbarian Hordes (15) descend on ${areaName(chosen)}.`, { calamity: 'barbarianhordes', area: chosen, count: 15 });
      resolveAreaCombat(s, chosen, rng);
    } else {
      const barbs = s.areas[m.here]!.tokens[BARBARIAN] ?? 0;
      const limit = areaById.get(m.here)?.sustains ?? 0;
      marchBarbarianStep(s, m.here, chosen, barbs - limit, limit, rng);
    }
    vis.add(chosen);
    const paused = marchBarbarians(s, victim, chosen, vis, rng, before, overviewBefore);
    s.rngState = rng.serialize();
    if (paused) return; // another tie — pendingPick already set
    log(s, 'calamity.barbarians', victim, `${victim} is ravaged by Barbarian Hordes.`, { calamity: 'barbarianhordes' });
    finalizePick(s, 'barbarianhordes', victim, before, overviewBefore);
    return;
  }
  if (pk.stage === 'volcanoSite') {
    const group = VOLCANO_GROUPS.find((g) => g.includes(areas[0]!)) ?? [areas[0]!];
    resolveEruption(s, victim, group);
    finalizePick(s, 'volcano', victim, before, overviewBefore);
    return;
  }
  if (pk.stage === 'earthquakeSite') {
    resolveEarthquake(s, victim, areas[0]!);
    finalizePick(s, 'volcano', victim, before, overviewBefore);
    return;
  }
  if (pk.stage === 'piracyPrimary') {
    for (const aid of areas) razeCityToPirate(s, aid);
    s.pendingPick = undefined;
    if (!setupPiracySecondary(s, victim, trader, before, overviewBefore)) finalizePick(s, 'piracy', victim, before, overviewBefore);
    return;
  }
  // piracySecondary
  for (const aid of areas) razeCityToPirate(s, aid);
  finalizePick(s, 'piracy', victim, before, overviewBefore);
}

/** Damage a horde could inflict on `primary` by entering `aid` (§30.5231 — tokens
 *  worth 1, a city worth 5). */
function damageTo(s: GameState, aid: string, primary: PlayerId): number {
  const a = s.areas[aid];
  if (!a) return 0;
  return (a.tokens[primary] ?? 0) + (a.city === primary ? 5 : 0);
}

/** Barbarian Hordes (§30.52): 15 neutral tokens land in the primary victim's
 *  most damaging start area (Crete is immune, §30.527), fight, then the surplus
 *  over the area limit marches to the adjacent area that hurts the victim most,
 *  fighting each step, until no surplus remains. Survivors persist on the board
 *  (§30.5235). Razing a city by Barbarians yields no pillage/card (§24.53). */
/** §30.5251: who breaks a Barbarian movement tie — the player who traded the card,
 *  else the player with the most units in stock. */
function barbarianChooser(s: GameState, primary: PlayerId): PlayerId {
  // A drawn card records its drawer here too, so a holder who KEPT it looks like
  // its own trader — that is "not traded", not "the victim chooses".
  const t = s.calamityTradedFrom['barbarianhordes'];
  if (t && t !== primary && isPlayer(s, t)) return t;
  return [...s.seating].sort((a, b) => player(s, b).stock - player(s, a).stock)[0]!;
}

/** §30.5233: where Barbarians can go from `aid`. They move like land units, but may
 *  also "move across water boundaries, but not across open sea areas" — so they
 *  hop straight into a land area across a border drawn through water (a strait or
 *  island crossing: the land-to-land hops of the ship graph). They never step into
 *  a water area, so they never cross an open sea. */
function barbarianNeighbors(s: GameState, aid: string): string[] {
  const out = new Set(landNeighbors(s, aid));
  for (const hop of shipNeighbors.get(aid) ?? []) {
    if (!areaById.get(hop.to)?.isWater && inPlay(s, hop.to)) out.add(hop.to);
  }
  return [...out];
}

/** Move the surplus Barbarians from `here` to `next` (the rest settle), then
 *  resolve the resulting combat. */
function marchBarbarianStep(s: GameState, here: string, next: string, surplus: number, limit: number, rng: Rng): void {
  s.areas[here]!.tokens[BARBARIAN] = limit;
  (s.areas[next] ??= { tokens: {} }).tokens[BARBARIAN] = (s.areas[next]!.tokens[BARBARIAN] ?? 0) + surplus;
  // Say how many stay behind: only the surplus over the population limit marches
  // on (§30.5231), which is easy to miss when tallying the horde (report 67df8245).
  log(s, 'calamity.barbarians.march', null, `Barbarians march from ${areaName(here)} to ${areaName(next)} (${surplus})${limit > 0 ? `; ${limit} stay in ${areaName(here)}, its population limit (§30.5231)` : ''}.`, { calamity: 'barbarianhordes', from: here, to: next, count: surplus, stay: limit });
  resolveAreaCombat(s, next, rng);
}

/** March surplus Barbarians toward the greatest damage to `primary` (§30.5231-.5241),
 *  pausing for the §30.5251 chooser on an exact damage tie. Returns true if paused
 *  (pendingPick set + RNG serialized); false when the horde has settled. */
function marchBarbarians(s: GameState, primary: PlayerId, start: string, visited: Set<string>, rng: Rng, before: ReturnType<typeof snapAreas>, overviewBefore: string): boolean {
  let here = start, guard = 0;
  while (guard++ < 200) {
    const barbs = s.areas[here]!.tokens[BARBARIAN] ?? 0;
    const limit = areaById.get(here)?.sustains ?? 0;
    const surplus = barbs - limit;
    if (surplus <= 0 || barbs <= 0) break;
    const dests = barbarianNeighbors(s, here).filter((n) => !visited.has(n));
    const best = dests.length ? Math.max(...dests.map((d) => damageTo(s, d, primary))) : 0;
    // §30.5241: no neighbour to hurt the victim in → head for the NEAREST area
    // where they can (through empty or other nations' areas, or their own).
    const tied = best > 0 ? dests.filter((d) => damageTo(s, d, primary) === best) : stepsTowardVictim(s, here, primary);
    if (tied.length === 0) {
      // Nowhere left to reach: the horde settles, and surplus beyond the area's
      // population limit is removed (§30.5232).
      s.areas[here]!.tokens[BARBARIAN] = limit;
      if (limit <= 0) delete s.areas[here]!.tokens[BARBARIAN];
      break;
    }
    if (tied.length > 1) {
      s.rngState = rng.serialize();
      s.pendingPick = { chooser: barbarianChooser(s, primary), stage: 'barbarian', victim: primary, count: 1, candidates: tied, march: { here, visited: [...visited] }, before, overviewBefore };
      return true;
    }
    marchBarbarianStep(s, here, tied[0]!, surplus, limit, rng);
    here = tied[0]!;
    visited.add(here);
  }
  return false;
}

/** §30.5241: first steps on a shortest route (overland, or across a water boundary
 *  but never through open sea, §30.5233) from `here` to the nearest area where
 *  they would damage `primary`. Empty if no such area is reachable. */
function stepsTowardVictim(s: GameState, here: string, primary: PlayerId): string[] {
  const dist = new Map<string, number>();
  const queue: string[] = [];
  for (const aid of Object.keys(s.areas)) if (aid !== here && inPlay(s, aid) && !areaById.get(aid)?.isWater && damageTo(s, aid, primary) > 0) { dist.set(aid, 0); queue.push(aid); }
  for (let i = 0; i < queue.length; i++) {
    const x = queue[i]!;
    for (const n of barbarianNeighbors(s, x)) if (!dist.has(n)) { dist.set(n, dist.get(x)! + 1); queue.push(n); }
  }
  const d = dist.get(here);
  if (d === undefined) return [];
  return barbarianNeighbors(s, here).filter((n) => dist.get(n) === d - 1);
}

/** Barbarian Hordes (§30.52): place 15 tokens in the start area causing the most
 *  damage (§30.5211) and march them (§30.523), pausing for the §30.5251 chooser on
 *  any exact tie. Returns true if it paused. */
function startBarbarians(s: GameState, primary: PlayerId, before: ReturnType<typeof snapAreas>, overviewBefore: string, rng: Rng): boolean {
  if (primary === 'crete') { log(s, 'calamity.barbarians', primary, `Crete is immune to Barbarian Hordes (§30.527).`, { calamity: 'barbarianhordes', immune: true }); return false; }
  const startAreas = (civById.get(primary)?.startAreas ?? []).filter((aid) => areaById.has(aid) && inPlay(s, aid));
  if (startAreas.length === 0) { log(s, 'calamity.barbarians', primary, `${primary} has no start area for Barbarians to land.`, { calamity: 'barbarianhordes', noEffect: true }); return false; }
  const occupied = startAreas.filter((aid) => damageTo(s, aid, primary) > 0);
  const pool = occupied.length ? occupied : startAreas;
  const best = Math.max(...pool.map((aid) => damageTo(s, aid, primary)));
  const tied = pool.filter((aid) => damageTo(s, aid, primary) === best);
  if (tied.length > 1) {
    s.pendingPick = { chooser: barbarianChooser(s, primary), stage: 'barbarian', victim: primary, count: 1, candidates: tied, march: { here: null, visited: [] }, before, overviewBefore };
    return true;
  }
  const landing = tied[0]!;
  (s.areas[landing] ??= { tokens: {} }).tokens[BARBARIAN] = (s.areas[landing]!.tokens[BARBARIAN] ?? 0) + 15;
  log(s, 'calamity.barbarians.land', null, `Barbarian Hordes (15) descend on ${areaName(landing)}.`, { calamity: 'barbarianhordes', area: landing, count: 15 });
  resolveAreaCombat(s, landing, rng);
  if (marchBarbarians(s, primary, landing, new Set([landing]), rng, before, overviewBefore)) return true;
  log(s, 'calamity.barbarians', primary, `${primary} is ravaged by Barbarian Hordes.`, { calamity: 'barbarianhordes' });
  return false;
}

/** Epidemic (§30.61): primary loses 16 (Medicine -8, Roadbuilding +5) and orders
 *  25 unit points of loss among the other players (Medicine -5, Roadbuilding +5;
 *  the trader is exempt). The primary concentrates the order on its strongest
 *  rivals. */

/** Iconoclasm & Heresy (§30.81): primary reduces 4 cities (Law/Philosophy -1,
 *  Theology -3, Monotheism/Roadbuilding +1, cumulative), then orders 2 cities
 *  reduced among rivals — not the trader, never a Theology-holder, and at most 1
 *  from a Philosophy-holder (§30.818-819). */

const isCoastal2 = (s: GameState, aid: string) => neighbors(s, aid).some((n) => areaById.get(n)?.isWater);

const PIRATE = '__pirate__';

// ---- Mutation primitives -------------------------------------------------

function setTokens(s: GameState, aid: string, owner: PlayerId, n: number): void {
  const a = s.areas[aid]!;
  if (n <= 0) delete a.tokens[owner];
  else a.tokens[owner] = n;
}

// ---- Monotheism conversion (§32.94) --------------------------------------

/** §32.952: a player holding Monotheism or Theology is immune to conversion. */
function conversionImmune(s: GameState, id: PlayerId): boolean {
  return isPlayer(s, id) && (has(player(s, id), 'monotheism') || has(player(s, id), 'theology'));
}

/** The single real-player occupant of an area (city owner or the token owner),
 *  or null if empty / neutral (barbarians, pirates) / mixed. */
function soleOccupant(s: GameState, aid: string): PlayerId | null {
  const a = s.areas[aid];
  if (!a) return null;
  if (a.pirateCity) return null;
  const tokenOwners = Object.entries(a.tokens).filter(([, n]) => n > 0).map(([o]) => o);
  if (a.city && isPlayer(s, a.city)) {
    if (tokenOwners.length === 0 || (tokenOwners.length === 1 && tokenOwners[0] === a.city)) return a.city;
    return null;
  }
  if (tokenOwners.length === 1 && isPlayer(s, tokenOwners[0]!) && tokenOwners[0] !== BARBARIAN) return tokenOwners[0]!;
  return null;
}

/** Areas a Monotheism holder may convert this turn (§32.941/.942): land-adjacent
 *  to one of his own occupied areas, held by a single convertible enemy, and
 *  affordable from his stock/cities. */
export function monotheismTargets(s: GameState, holder: PlayerId): string[] {
  if (!isPlayer(s, holder) || !has(player(s, holder), 'monotheism')) return [];
  const mine = player(s, holder);
  const ownsTokens = (aid: string) => (s.areas[aid]?.tokens[holder] ?? 0) > 0 || s.areas[aid]?.city === holder;
  const out: string[] = [];
  for (const [aid, a] of Object.entries(s.areas)) {
    const victim = soleOccupant(s, aid);
    if (!victim || victim === holder) continue;
    if (conversionImmune(s, victim)) continue; // §32.942
    if (!landNeighbors(s, aid).some(ownsTokens)) continue; // adjacent by land to my units
    const tokens = a.tokens[victim] ?? 0;
    const needsCity = a.city === victim;
    if (tokens > mine.stock) continue; // §32.942: must be able to replace the tokens
    if (needsCity && mine.citiesAvailable < 1) continue; // must have a city to place
    out.push(aid);
  }
  return out;
}

/** Execute a Monotheism conversion: the victim's pieces in `aid` return to them,
 *  replaced one-for-one by the holder's own units (§32.941). */
function applyConvert(s: GameState, holder: PlayerId, aid: string): void {
  if (player(s, holder).convertedThisTurn) throw new Error('Monotheism may convert only one area per turn (§32.941)');
  if (!monotheismTargets(s, holder).includes(aid)) throw new Error(`cannot convert ${areaName(aid)} (§32.94)`);
  const a = s.areas[aid]!;
  const victim = soleOccupant(s, aid)!;
  const tokens = a.tokens[victim] ?? 0;
  const hadCity = a.city === victim;
  // Return the victim's pieces.
  if (tokens > 0) { setTokens(s, aid, victim, 0); player(s, victim).stock += tokens; }
  if (hadCity) { delete a.city; player(s, victim).citiesAvailable += 1; }
  // Replace with the holder's own units.
  if (tokens > 0) { setTokens(s, aid, holder, tokens); player(s, holder).stock -= tokens; }
  if (hadCity) { a.city = holder; player(s, holder).citiesAvailable -= 1; markCityAcquired(s, holder, aid); }
  player(s, holder).convertedThisTurn = true;
  log(s, 'monotheism.convert', holder, `${holder} converts ${areaName(aid)} from ${victim} by Monotheism (§32.94)${hadCity ? ' (city)' : ''}${tokens > 0 ? ` (${tokens} tokens)` : ''}.`, { area: aid, victim, city: hadCity, tokens });
}

/** §29/§32.941: after calamities resolve, only Monotheism holders who can still
 *  convert an area get to act this (calamity) phase; everyone else is marked done. */
function setupCalamityConversion(s: GameState): void {
  for (const id of s.seating) {
    const eligible = has(player(s, id), 'monotheism') && !player(s, id).convertedThisTurn && monotheismTargets(s, id).length > 0;
    if (!eligible && !s.actedThisPhase.includes(id)) s.actedThisPhase.push(id);
  }
}

function returnLostToStock(s: GameState, owner: PlayerId, n: number): void {
  // Neutral forces (Barbarians, pirates) have no stock — their pieces just vanish.
  if (isPlayer(s, owner)) player(s, owner).stock += n;
}

/** Remove up to `unitPoints` of a player's tokens from the board (smallest
 *  areas first), returning them to stock. Cities are not removed here. */
function removeTokensFromBoard(s: GameState, owner: PlayerId, unitPoints: number): void {
  let remaining = unitPoints;
  const areas = Object.entries(s.areas)
    .filter(([, a]) => (a.tokens[owner] ?? 0) > 0)
    .sort(([, a], [, b]) => (a.tokens[owner] ?? 0) - (b.tokens[owner] ?? 0));
  for (const [aid, a] of areas) {
    if (remaining <= 0) break;
    const t = a.tokens[owner] ?? 0;
    const take = Math.min(t, remaining);
    setTokens(s, aid, owner, t - take);
    returnLostToStock(s, owner, take);
    remaining -= take;
  }
}

function isCoastal(s: GameState, aid: string): boolean {
  return neighbors(s, aid).some((n) => areaById.get(n)?.isWater);
}
function areaName(aid: string): string {
  return areaById.get(aid)?.name ?? aid;
}

// ---- AST helpers ---------------------------------------------------------

/** Epoch a given (1-based) AST space belongs to, per the nation's track. */
function epochAfterSpace(civId: PlayerId, space: number): typeof epochs[number] {
  const track = astTrackFor(civId);
  let chosen = epochs[0]!;
  for (const e of epochs) {
    const start = track.epochStart[e.id];
    if (start != null && space >= start) chosen = e;
  }
  return chosen;
}

function isFinishSpace(civId: PlayerId, space: number): boolean {
  return space >= astTrackFor(civId).finishSpace;
}

function canEnterEpoch(s: GameState, id: PlayerId, epoch: typeof epochs[number], nextSpace: number): boolean {
  return epochShortfall(s, id, epoch, nextSpace).length === 0;
}

/** What the nation still lacks to step onto `nextSpace` (§33.2); empty when it may. */
function epochShortfall(s: GameState, id: PlayerId, epoch: typeof epochs[number], nextSpace: number): string[] {
  const p = player(s, id);
  const req = epoch.requirements;
  const cities = cityCount(s, id);
  const missing: string[] = [];
  if (req.cities && cities < req.cities) missing.push(`${req.cities} cities (has ${cities})`);
  if (req.cards && p.advances.length < req.cards) missing.push(`${req.cards} advances (has ${p.advances.length})`);
  if (req.cardGroups) {
    const groups = cardGroupsHeld(p.advances).size;
    if (groups < req.cardGroups) missing.push(req.cardGroups >= 5 ? `an advance in all 5 colour groups (has ${groups})` : `advances in ${req.cardGroups} colour groups (has ${groups})`);
  }
  if (req.perSpaceCardValue) {
    // §33.25: card face value must at least equal the space's printed point value.
    // Use this nation's per-space Late Iron Age thresholds when known, else the
    // generic space*100.
    const track = astTrackFor(id);
    const thr = track.lateIronThresholds;
    // §33.25: printed point values fill the LAST spaces of the Late Iron Age.
    // Any leading Late Iron space (the 5 extended nations have one) needs only the
    // age entry of 5 cities — i.e. no extra card value. With no per-civ data, fall
    // back to the generic space*100.
    const idx = thr ? nextSpace - (track.finishSpace - thr.length) : 0;
    const need = thr ? (idx >= 0 && idx < thr.length ? thr[idx]! : 0) : nextSpace * track.pointsPerSpace;
    const have = advancesFaceValue(p.advances);
    if (have < need) missing.push(`${need} points of advances (has ${have})`);
  }
  return missing;
}

// ---- Normalization: run auto phases until an interactive decision ---------

function nextPhase(phase: Phase): Phase {
  const i = PHASE_ORDER.indexOf(phase);
  return PHASE_ORDER[(i + 1) % PHASE_ORDER.length]!;
}

function runAutoPhase(s: GameState): void {
  switch (s.phase) {
    case 'census': return runCensus(s);
    case 'conflict': return runConflict(s);
    case 'removeSurplus': return runRemoveSurplus(s);
    case 'tradeAcquisition': return runTradeAcquisition(s);
    case 'astAdjustment': return runAstAdjustment(s);
  }
}

function enterPhase(s: GameState, phase: Phase): void {
  s.phase = phase;
  if (phase === 'astAdjustment') return; // order handled per-phase
  if (!AUTO_PHASES.has(phase)) {
    // Interactive phase actor order (§18 / §17.4):
    //  - movement & ship construction: census order, Military holders last (§32.831);
    //  - taxation, population expansion, calamity (Monotheism), advances: A.S.T. order;
    //  - everything else: the turn's census order.
    const census = s.censusOrder?.length ? s.censusOrder : (s.activeOrder.length ? s.activeOrder : censusOrder(s));
    const astPhases = phase === 'taxation' || phase === 'populationExpansion' || phase === 'calamity' || phase === 'acquireAdvances';
    s.activeOrder = (phase === 'movement' || phase === 'shipConstruction') ? militaryLast(s, census)
      : astPhases ? astOrder(s)
      : [...census];
    s.actedThisPhase = [];
    if (phase === 'trade') {
      // Trading has no turn order in the rules (§28); the digital round-robin
      // opens with a different nation each turn, so the census leader isn't
      // always the one proposing before seeing anyone else's offer (report 102e774c).
      const opener = Math.max(0, s.turn - 1) % Math.max(1, s.activeOrder.length);
      s.negotiation = { turnPointer: opener, passStreak: 0, actions: 0, nextOfferId: 0, done: [], offers: [], completed: [], waitStreak: 0 };
    }
    if (phase === 'shipConstruction') setupShipMaintenance(s); // §22.3: snapshot owed maintenance (paid when each player finishes)
    if (phase === 'taxation') setupTaxation(s); // §19: auto-tax non-Coinage; Coinage holders pick
    if (phase === 'calamity') { runCalamity(s); if (!s.calamityActive) setupCalamityConversion(s); } // §29: resolve (may pause for allocation), then Monotheism converts
    if (phase === 'acquireAdvances') checkCitySupport(s); // §29.8: support rechecked after any conversion
    // §19.31 revolts settle after all paid; the beneficiary may need to choose which
    // cities to take (pause). Population growth (§20) applies once revolts are done.
    if (phase === 'populationExpansion') { if (resolvePendingRevolts(s)) return; setupPopulationExpansion(s); }
  }
}

/** Advance through auto phases and turn rollovers until the game is over or an
 *  interactive phase has a waiting actor. Mutates `s` in place. */
export function normalize(s: GameState): void {
  let guard = 0;
  while (guard++ < 1000) {
    if (s.pendingStart) return; // §16.3: start areas are chosen before turn 1 runs
    if (s.finished && s.phase === 'taxation') return; // game over at turn boundary
    if (AUTO_PHASES.has(s.phase)) {
      runAutoPhase(s);
      if (s.pendingDiscard) return; // §31.71: paused for a hand-limit discard choice
      if (s.pendingSupport) return; // §26.32: paused for a city-support reduction choice
      if (s.pendingPillage?.length) return; // §24.52: paused for the attacker's pillage choice
      if (s.ninthStack?.awaiting) return; // §27.51: paused for a ninth-stack buy-or-skip choice
      const np = nextPhase(s.phase);
      if (np === 'taxation') {
        // Turn rollover.
        if (s.finished || (s.maxTurns && s.turn >= s.maxTurns)) { s.phase = 'taxation'; return; }
        s.turn += 1;
        s.censusOrder = s.activeOrder = censusOrder(s);
        s.actedThisPhase = [];
        log(s, 'census.order', null, `Turn ${s.turn} census: ${s.censusOrder.map((id) => `${id} ${populationCount(s, id)}`).join(', ')} (§21).`, { order: [...s.censusOrder], populations: Object.fromEntries(s.censusOrder.map((id) => [id, populationCount(s, id)])) });
        for (const id of s.seating) { const q = player(s, id); q.convertedThisTurn = false; q.builtWithTreasuryThisTurn = false; q.grainLockedThisTurn = 0; q.miningUsedThisTurn = false; q.citiesBuiltThisTurn = []; q.advancesThisTurn = []; } // §32.941/.631/.312/.261/26.32/31.53 once-per-turn
      }
      enterPhase(s, np);
      continue;
    }
    // Interactive trade phase: ends when every player has passed in a row with
    // no offer outstanding (§28), or the per-phase proposal cap is reached.
    if (s.phase === 'trade') {
      if (tradePhaseEnded(s)) { enterPhase(s, nextPhase(s.phase)); continue; }
      const skip = forcedSkip(s);
      if (skip) { applyPass(s, skip.actor, skip.reason); continue; }
      return; // waiting on a proposer or a responder
    }
    // Other interactive phases.
    if (actingPlayer(s) == null) {
      // Everyone acted; move on.
      enterPhase(s, nextPhase(s.phase));
      continue;
    }
    const skip = forcedSkip(s);
    if (skip) { applyPass(s, skip.actor, skip.reason); continue; }
    return; // waiting on a real player decision
  }
  throw new Error('normalize: phase loop did not converge');
}

// ---- Passing, and skipping phases with nothing to do ----------------------

/** Pass (finish this phase). With `skipped`, it was the engine skipping a phase
 *  where passing was the player's only option (report dcd9894a) — logged as a
 *  skip with the reason instead of a deliberate pass. */
function applyPass(s: GameState, actor: PlayerId, skipped?: string): void {
  if (s.ninthStack?.awaiting) { // §27.51: skip buying from the ninth stack
    log(s, 'trade.buyNinth.skip', actor, `${actor} buys nothing from the ninth stack.`, {});
    closeNinthWindow(s);
    return;
  }
  // §20.2: growth may not be voluntarily curtailed — a player with stock
  // left and areas that can still take it must place the rest.
  if (s.phase === 'populationExpansion' && (s.expansion?.remaining[actor] ?? 0) > 0
    && Object.values(s.expansion?.caps[actor] ?? {}).some((c) => c > 0) && player(s, actor).stock > 0) {
    throw new Error('population expansion is automatic and may not be voluntarily curtailed (§20.2)');
  }
  if (skipped) log(s, 'phase.skip', actor, `${actor} skips ${PHASE_NAME[s.phase] ?? s.phase} — ${skipped}.`, { phase: s.phase, reason: skipped });
  if (s.phase === 'trade') {
    // "Done trading": don't prompt this player again; phase ends when all
    // are done. (Other players' offers no longer force you back in.)
    s.negotiation.done = [...(s.negotiation.done ?? []), actor].filter((p, i, a) => a.indexOf(p) === i);
    s.negotiation.passStreak += 1;
    advanceTradeTurn(s, actor);
  } else if (!s.actedThisPhase.includes(actor)) {
    // Passing taxation = accept the default rate 2 (still collect the tax).
    if (s.phase === 'taxation') collectTax(s, actor, 2);
    // §22.3: finishing Ship Construction pays maintenance on the ships kept.
    if (s.phase === 'shipConstruction') payShipMaintenance(s, actor);
    // Record deliberate "did nothing" decisions in the phases where that
    // is a real choice (report 283a6cda: every decision on the record).
    if (!skipped && (s.phase === 'movement' || s.phase === 'cityConstruction' || s.phase === 'acquireAdvances')) {
      const bought = (player(s, actor).advancesThisTurn ?? []).length;
      const what = s.phase === 'movement' ? 'no moves made this phase' : s.phase === 'cityConstruction' ? 'no city built this phase'
        : bought > 0 ? `done buying advances (${bought} bought this turn)` : 'no advances bought this phase';
      log(s, 'phase.pass', actor, `${actor} passed — ${what}.`, {});
    }
    s.actedThisPhase.push(actor);
  }
}

const PHASE_NAME: Partial<Record<Phase, string>> = {
  cityConstruction: 'city building', acquireAdvances: 'buying advances', shipConstruction: 'ship building', trade: 'trading',
};

/** Hand the trade turn to whoever sits after `actor`. Stepping the raw pointer
 *  instead let it land on a done player and wrap straight back to the same
 *  nation, so one player's repeated waits ended the phase before the others
 *  still trading ever got a turn (reports b94f25b3, 2fd6f16f). */
function advanceTradeTurn(s: GameState, actor: PlayerId): void {
  const i = s.activeOrder.indexOf(actor);
  s.negotiation.turnPointer = i >= 0 ? i + 1 : s.negotiation.turnPointer + 1;
}

/** Whose turn it is in the trade phase: round-robin from the pointer, skipping
 *  players who are done trading. */
function tradeActor(s: GameState): PlayerId | null {
  if (tradePhaseEnded(s)) return null;
  const n = s.negotiation;
  const done = n.done ?? [];
  const order = s.activeOrder;
  for (let i = 0; i < order.length; i++) {
    const cand = order[(n.turnPointer + i) % order.length];
    if (cand && !done.includes(cand)) return cand;
  }
  return null;
}

/** Commodities plus tradable calamities: the cards that count towards §28.3's
 *  three-card minimum. */
function tradableCards(s: GameState, id: PlayerId): number {
  return Object.entries(player(s, id).hand).reduce((t, [c, n]) => t + (n > 0 && isGivable(c) ? n : 0), 0);
}

/** Commodity cards a player may spend on advances: not calamity cards, and not
 *  Grain locked against Famine this turn (§30.312). */
function spendableHand(p: PlayerState): Record<string, number> {
  const commHand: Record<string, number> = {};
  for (const [c, n] of Object.entries(p.hand)) if (!isCalamityCard(c) && n > 0) commHand[c] = n;
  if (commHand['grain']) { commHand['grain'] -= (p.grainLockedThisTurn ?? 0); if (commHand['grain'] <= 0) delete commHand['grain']; }
  return commHand;
}

/** For an auto-skipped advance purchase: how close the player came, so a
 *  "no advance is affordable" skip isn't a mystery to a player holding a big
 *  hand (reports 39b39ef9, a11b0bfb). Empty when nothing is left to buy. */
function closestAdvanceNote(p: PlayerState): string {
  const creditEligible = p.advances.filter((a) => !(p.advancesThisTurn ?? []).includes(a));
  const have = handValue(spendableHand(p), { mining: miningAvailable(p) }) + p.treasury;
  let best: { name: string; need: number } | null = null;
  for (const adv of advanceById.values()) {
    if (has(p, adv.id)) continue;
    if ((adv.prerequisites ?? []).some((pre) => !has(p, pre) || (p.advancesThisTurn ?? []).includes(pre))) continue;
    const need = adv.cost - creditTowards(creditEligible, adv.id);
    if (!best || need < best.need) best = { name: adv.name, need };
  }
  return best ? ` (cheapest: ${best.name} at ${best.need} after credits; cards and treasury total ${have})` : '';
}

let _probe: CivAdapter | undefined;

/** If the player on the clock has nothing to do but pass, the reason why — the
 *  engine then skips them (report dcd9894a). Only where "nothing to do" is
 *  certain: city building, buying advances and ship building when pass is the
 *  only legal action, and trading when §28.3 rules it out. (Not movement:
 *  ship voyages aren't enumerated, so an empty-looking turn may not be.) */
function forcedSkip(s: GameState): { actor: PlayerId; reason: string } | null {
  if (!s.autoSkip) return null;
  if (s.pendingStart || s.ninthStack?.awaiting || s.pendingDiscard || s.pendingPillage?.length || s.pendingSupport
    || s.pendingCityChoice || s.pendingUnitLoss || s.pendingAllocation || s.pendingCivilWar || s.pendingPick || s.pendingSecondary) return null;
  if (s.phase === 'trade') {
    const actor = tradeActor(s);
    if (!actor) return null;
    if (tradableCards(s, actor) < 3) return { actor, reason: 'fewer than three tradable cards (§28.3)' };
    const done = s.negotiation.done ?? [];
    const partners = s.activeOrder.filter((id) => id !== actor && !done.includes(id) && tradableCards(s, id) >= 3);
    // A response waiting on your own offer is still yours to accept or decline,
    // even when its sender has since finished trading (report 2a7bebba).
    const answered = s.negotiation.offers.some((o) => o.from === actor && o.responses.length > 0);
    if (partners.length === 0 && !answered) return { actor, reason: 'no one else still trading has three cards' };
    return null;
  }
  if (s.phase !== 'cityConstruction' && s.phase !== 'acquireAdvances' && s.phase !== 'shipConstruction') return null;
  const actor = actingPlayer(s);
  if (!actor) return null;
  const legal = (_probe ??= new CivAdapter()).legalActions(s, actor);
  if (!legal.length || legal.some((a) => a.type !== 'pass')) return null;
  const reason = s.phase === 'cityConstruction' ? 'no city can be built'
    : s.phase === 'acquireAdvances' ? ((player(s, actor).advancesThisTurn ?? []).length ? 'nothing more is affordable' : 'no advance is affordable') + closestAdvanceNote(player(s, actor))
    : 'no ship can be built';
  return { actor, reason };
}

// ---- Action application for interactive phases ----------------------------

/** Validate and execute one ship voyage (§23.5). `steps[0]` is the ship's
 *  start; each later step crosses one ship edge (a border that includes water,
 *  §23.52) and costs one movement point. Loads/unloads may happen at any land
 *  stop (§23.56). Shared phase trackers enforce the one-move-per-token rules:
 *  `arrivedOverland` (§23.51 — an overland mover may not then embark) and
 *  `debarked` (§23.56 — a token rides at most one ship, and a debarked token
 *  has moved, so it may not board again). */
function applyVoyage(s: GameState, actor: PlayerId, steps: VoyageStep[],
  arrivedOverland: Record<string, number>, debarked: Record<string, number>): void {
  const p = player(s, actor);
  if (steps.length < 2) throw new Error('a voyage must enter at least one area (§23.52)');
  const range = 4 + (has(p, 'clothmaking') ? 1 : 0);
  if (steps.length - 1 > range) throw new Error(`a ship may enter at most ${range} areas per phase (§23.52${range === 5 ? '/§23.53' : ''})`);
  const astro = has(p, 'astronomy');
  const outSet = outOfPlay(s);
  const start = steps[0]!.area;
  const startArea = s.areas[start];
  if ((startArea?.ships?.[actor] ?? 0) <= 0) throw new Error(`no ship in ${start} to sail`);
  // Walk the route first (pure validation of the path), then apply cargo moves.
  // Coastlines the ship may currently be on (§23.57); null = unrestricted. A
  // border can be crossed on more than one coastline, so keep every possibility
  // rather than committing to the first matching crossing.
  let sides: (string | null)[] = [null];
  for (let i = 1; i < steps.length; i++) {
    const from = steps[i - 1]!.area, to = steps[i]!.area;
    const hops = (shipNeighbors.get(from) ?? []).filter((h) => h.to === to
      && (i === 1 || sides.some((side) => side == null || h.side == null || h.side === side)));
    const hop = hops[0];
    if (!hop) {
      const anyEdge = (shipNeighbors.get(from) ?? []).some((h) => h.to === to);
      throw new Error(anyEdge
        ? `illegal sea move ${from}->${to}: a ship must leave by the coastline it entered (§23.57)`
        : `illegal sea move ${from}->${to}: no water boundary to cross (§23.52)`);
    }
    const a = areaById.get(to);
    if (!a || outSet.has(to)) throw new Error(`illegal sea move ${from}->${to}: out of play`);
    if (a.isOpenSea && !astro) throw new Error(`ships may not enter open sea without Astronomy (§23.52/§23.54): ${to}`);
    sides = [...new Set(hops.map((h) => h.toSide))];
  }
  const last = steps[steps.length - 1]!.area;
  if (areaById.get(last)?.isOpenSea) throw new Error(`a ship may not end its movement on open sea (§23.55): ${last}`);
  // Cargo: replay the stops, moving tokens on and off.
  let aboard = 0;
  for (const [i, st] of steps.entries()) {
    const meta = areaById.get(st.area);
    if ((st.load ?? 0) < 0 || (st.unload ?? 0) < 0) throw new Error('voyage load/unload must be non-negative');
    if (st.unload) {
      if (!meta || meta.isWater) throw new Error(`cannot debark tokens at sea (${st.area})`);
      if (st.unload > aboard) throw new Error(`debarking ${st.unload} at ${st.area} but only ${aboard} aboard`);
      aboard -= st.unload;
      const at = (s.areas[st.area] ??= { tokens: {} });
      at.tokens[actor] = (at.tokens[actor] ?? 0) + st.unload;
      debarked[st.area] = (debarked[st.area] ?? 0) + st.unload; // §23.56: these have moved
    }
    if (st.load) {
      if (!meta || meta.isWater) throw new Error(`cannot embark tokens at sea (${st.area})`);
      const at = s.areas[st.area];
      const avail = (at?.tokens[actor] ?? 0) - (arrivedOverland[st.area] ?? 0) - (debarked[st.area] ?? 0);
      if (st.load > avail) throw new Error(`tokens that already moved this phase may not board a ship at ${st.area} (§23.51/§23.56)`);
      aboard += st.load;
      if (aboard > 5) throw new Error('a ship carries at most 5 tokens (§23.51)');
      setTokens(s, st.area, actor, (at!.tokens[actor] ?? 0) - st.load);
    }
    if (i === steps.length - 1 && aboard > 0) throw new Error('no token may remain aboard a ship at the end of the movement phase (§23.56)');
  }
  // Relocate the ship from start to the voyage's end (§23.55: may be a
  // non-open water area).
  const fromShips = s.areas[start]!;
  fromShips.ships![actor] = (fromShips.ships![actor] ?? 0) - 1; if (fromShips.ships![actor]! <= 0) delete fromShips.ships![actor];
  const destA = (s.areas[last] ??= { tokens: {} });
  (destA.ships ??= {})[actor] = (destA.ships[actor] ?? 0) + 1;
  const legs = steps.map((st) => `${areaName(st.area)}${st.load ? ` +${st.load}` : ''}${st.unload ? ` −${st.unload}` : ''}`).join(' → ');
  log(s, 'move.voyage', actor, `${actor}'s ship sailed ${legs} (§23.5).`, {
    steps: steps.map((st) => ({ area: st.area, ...(st.load ? { load: st.load } : {}), ...(st.unload ? { unload: st.unload } : {}) })),
  });
}

function applyMovement(s: GameState, actor: PlayerId, moves: { from: string; to: string; count: number; via?: string; byShip?: boolean }[],
  voyages?: VoyageStep[][]): void {
  const p = player(s, actor);
  const road = has(p, 'roadbuilding');
  // §23.3/§23.51: a token may not move overland and then board a ship in the same
  // phase. Track how many of an area's tokens arrived there overland this phase, so
  // only the tokens that were already present (or arrived by ship) may embark.
  const arrivedOverland: Record<string, number> = {};
  const debarked: Record<string, number> = {}; // §23.56: one ship per token per phase
  for (const m of moves) {
    const from = s.areas[m.from];
    if (!from || (from.tokens[actor] ?? 0) < m.count) throw new Error(`illegal move: not enough tokens in ${m.from}`);
    if (m.byShip) {
      // One-destination sugar (§23.5): sail the shortest legal voyage from->to
      // carrying `count` tokens; full validation happens in applyVoyage.
      const embarkable = (from.tokens[actor] ?? 0) - (arrivedOverland[m.from] ?? 0) - (debarked[m.from] ?? 0);
      if (m.count > embarkable) throw new Error(`tokens that moved overland into ${m.from} this phase may not then board a ship (§23.51)`);
      if (m.count > 5) throw new Error('a ship carries at most 5 tokens (§23.51)');
      const range = 4 + (has(p, 'clothmaking') ? 1 : 0);
      const path = shipReachable(s, m.from, range, has(p, 'astronomy')).get(m.to);
      if (!path) throw new Error(`illegal sea move ${m.from}->${m.to}: out of range`);
      const steps: VoyageStep[] = [
        { area: m.from, ...(m.count > 0 ? { load: m.count } : {}) },
        ...path.slice(0, -1).map((area) => ({ area })),
        { area: m.to, ...(m.count > 0 ? { unload: m.count } : {}) },
      ];
      applyVoyage(s, actor, steps, arrivedOverland, debarked);
      continue;
    }
    const adjacent = neighbors(s, m.from).includes(m.to);
    const via = m.via;
    const viaArea = via ? s.areas[via] : undefined;
    // §32.251: the pass-through area must be land and may not contain another
    // player's units (tokens OR a city) or a Pirate city.
    const roadReachable = !!(road && via && neighbors(s, m.from).includes(via) && neighbors(s, via).includes(m.to)
      && !areaById.get(via)?.isWater
      && (!viaArea || (Object.keys(viaArea.tokens).every((o) => o === actor || (viaArea.tokens[o] ?? 0) === 0)
        && (!viaArea.city || viaArea.city === actor))));
    if (!adjacent && !roadReachable) throw new Error(`illegal move ${m.from}->${m.to}: not reachable`);
    setTokens(s, m.from, actor, (from.tokens[actor] ?? 0) - m.count);
    const to = (s.areas[m.to] ??= { tokens: {} });
    to.tokens[actor] = (to.tokens[actor] ?? 0) + m.count;
    arrivedOverland[m.to] = (arrivedOverland[m.to] ?? 0) + m.count; // §23.51: these can't then embark
    log(s, 'move.land', actor, `${actor} moved ${m.count} token${m.count === 1 ? '' : 's'} ${areaName(m.from)} → ${areaName(m.to)}${m.via ? ` via ${areaName(m.via)} (§32.251)` : ' (§23.3)'}.`, { from: m.from, to: m.to, count: m.count, ...(m.via ? { via: m.via } : {}) });
  }
  // Explicit multi-stop voyages (§23.56 ferrying) — after land moves so the
  // §23.51 overland-then-embark tracking covers the whole order set.
  for (const v of voyages ?? []) applyVoyage(s, actor, v, arrivedOverland, debarked);
}

function applyBuildCity(s: GameState, actor: PlayerId, area: string, useTreasury = 0): void {
  const p = player(s, actor);
  const a = s.areas[area];
  if (!a) throw new Error('build city: empty area');
  if (a.city) throw new Error('build city: area already has a city');
  if (p.citiesAvailable <= 0) throw new Error('no cities available');
  if (areaById.get(area)?.isWater) throw new Error('cannot build a city at sea');
  const onBoard = a.tokens[actor] ?? 0;
  // 6 tokens build a city on a printed city site; 12 elsewhere (§25.2). §16.11/
  // §16.8: a site voided by the board configuration counts as no site.
  const required = citySiteIn(s, area) ? 6 : 12;
  // §32.631: Architecture may assist the building of only ONE city per turn, and
  // at least half the tokens must be on-board (so treasury covers at most half).
  const architecture = has(p, 'architecture') && !p.builtWithTreasuryThisTurn;
  const treasuryUsed = architecture ? Math.min(useTreasury, Math.floor(required / 2), p.treasury) : 0;
  // §32.631/§25.3: Architecture (treasury assist) may not build in an area holding
  // another player's tokens or Barbarians.
  if (treasuryUsed > 0 && Object.entries(a.tokens).some(([o, n]) => o !== actor && (n ?? 0) > 0)) {
    throw new Error('Architecture cannot build a city where another player or Barbarians have tokens (§25.3)');
  }
  if (onBoard + treasuryUsed < required) throw new Error(`build city: need ${required} tokens in ${area}`);
  // Consume tokens: prefer on-board, then treasury (architecture). All 6 tokens
  // that form the city return to stock — no piece is ever removed (§11.1); only
  // a city piece is added to the board.
  const fromBoard = Math.min(onBoard, required - treasuryUsed);
  setTokens(s, area, actor, onBoard - fromBoard);
  p.stock += fromBoard;
  p.treasury -= treasuryUsed;
  p.stock += treasuryUsed;
  if (treasuryUsed > 0) p.builtWithTreasuryThisTurn = true; // §32.631 one per turn
  a.city = actor;
  p.citiesAvailable -= 1;
  markCityAcquired(s, actor, area); // §26.32: newly built — reduced first if unsupported
  log(s, 'city.build', actor, `${actor} built a city in ${areaName(area)}${treasuryUsed > 0 ? ` (Architecture: ${treasuryUsed} from treasury)` : ''}.`, { area, treasuryUsed });
}

/** §31: acquire one or more civilization cards. A batch is ONE transaction —
 *  the summed cost is met by a single pooled payment of commodity-card sets,
 *  treasury and credits, and any excess value is lost (§31.58). Credits come
 *  only from cards owned BEFORE this turn (§31.53), so nothing bought in this
 *  batch (or earlier this turn) discounts anything else in it. */
function applyBuyAdvance(s: GameState, actor: PlayerId, advanceIds: string[], spendCommodities: Record<string, number> = {}, spendTreasury = 0): void {
  const p = player(s, actor);
  const ids = [...new Set(advanceIds.filter(Boolean))];
  if (ids.length === 0) throw new Error('pick at least one civilization advance to buy');
  const advs = ids.map((id) => {
    const adv = advanceById.get(id);
    if (!adv) throw new Error(`unknown advance ${id}`);
    if (has(p, id)) throw new Error('already owned'); // §31.61
    return adv;
  });
  // §31.62: a prerequisite must have been acquired in a PREVIOUS turn — it can
  // neither be bought earlier this turn nor sit alongside in the same batch.
  const boughtThisTurn = new Set([...(p.advancesThisTurn ?? []), ...ids]);
  for (const adv of advs) {
    for (const pre of adv.prerequisites ?? []) {
      if (boughtThisTurn.has(pre)) throw new Error(`${advanceById.get(pre)?.name ?? pre} must have been acquired in an earlier turn (§31.62)`);
      if (!has(p, pre)) throw new Error(`missing prerequisite ${pre}`);
    }
  }
  // Validate the player owns the commodity cards being spent (calamity cards
  // are never spendable currency).
  for (const [cid, n] of Object.entries(spendCommodities)) {
    if (n <= 0) continue;
    if (isCalamityCard(cid)) throw new Error('calamity cards cannot be spent on advances');
    if ((p.hand[cid] ?? 0) < n) throw new Error(`not enough ${cid} cards`);
    // §30.312: Grain locked against Famine this turn can't be spent until next turn.
    if (cid === 'grain' && (p.hand['grain'] ?? 0) - (p.grainLockedThisTurn ?? 0) < n) throw new Error(`${p.grainLockedThisTurn} Grain card(s) are locked against Famine until next turn (§30.312)`);
  }
  if (spendTreasury > p.treasury) throw new Error('not enough treasury');
  // Compute payment value: commodity set values of spent cards + treasury + credits.
  const spentHand: Record<string, number> = {};
  for (const [cid, n] of Object.entries(spendCommodities)) if (n > 0) spentHand[cid] = n;
  // §31.53: credits from advances acquired THIS turn (including the rest of this
  // batch) may not be used until next turn. §31.54: an older card's credit counts
  // once towards each new card.
  const creditEligible = p.advances.filter((a) => !(p.advancesThisTurn ?? []).includes(a));
  const credit = advs.reduce((t, adv) => t + creditTowards(creditEligible, adv.id), 0);
  const cost = advs.reduce((t, adv) => t + adv.cost, 0);
  // §32.261: Mining works once per turn, so spend it only when it matters — when
  // the cards and credits alone don't already cover the cost.
  const plainValue = handValue(spentHand);
  const minedValue = miningAvailable(p) ? handValue(spentHand, { mining: true }) : plainValue;
  const useMining = minedValue > plainValue && plainValue + credit < cost;
  const cardValue = useMining ? minedValue : plainValue;
  // Treasury is paid in single tokens, so you pay EXACTLY the remaining cost from
  // it — never overpay (§31.41). (Commodity sets are indivisible, so card value
  // may exceed the cost; §31.58 says that excess is simply lost.)
  spendTreasury = Math.min(spendTreasury, Math.max(0, cost - cardValue - credit));
  const paid = cardValue + spendTreasury + credit;
  if (paid < cost) throw new Error(`insufficient payment: ${paid} < ${cost}`);
  // Deduct, returning spent commodity cards to the bottom of their stack (§31 —
  // they are placed face down at the bottom, not removed from the game).
  for (const [cid, n] of Object.entries(spendCommodities)) {
    if (n <= 0) continue;
    p.hand[cid] = (p.hand[cid] ?? 0) - n;
    if (p.hand[cid]! <= 0) delete p.hand[cid];
    const stack = commodityById.get(cid)?.stack;
    if (stack) for (let i = 0; i < n; i++) setAsideForStack(s, stack, cid);
  }
  // Treasury tokens spent on advances return to stock (§11.1: no piece is ever
  // permanently removed from the game).
  p.treasury -= spendTreasury;
  p.stock += spendTreasury;
  if (useMining) p.miningUsedThisTurn = true; // §32.261: once per turn
  for (const adv of advs) {
    p.advances.push(adv.id);
    (p.advancesThisTurn ??= []).push(adv.id); // §31.53: no credit from it until next turn
  }
  const names = advs.map((a) => a.name).join(', ');
  log(s, 'advance.buy', actor, `${actor} acquired ${names} (paid ${paid} for ${cost}).`, { advance: advs[0]!.id, advances: ids, cost, paid });
}

// ---- Trade action handlers ----------------------------------------------

/** The trade phase is over (no pending offer) once everyone has passed in a row,
 *  or the generous per-phase proposal cap is hit (only a safety net: computer
 *  players ration their offers, and at 12 per player the cap cut every phase
 *  short mid-round while a human was still trading, report 34c4f05f). */
function tradePhaseEnded(s: GameState): boolean {
  const n = s.negotiation;
  const cap = 40 * Math.max(1, s.activeOrder.length);
  // Phase ends once every player has passed ("Done trading"), or the cap is hit,
  const done = n.done ?? [];
  const trading = s.activeOrder.filter((p) => !done.includes(p));
  // …or everyone still in has let a whole round go by with nothing new.
  return trading.length === 0 || (n.actions ?? 0) >= cap || (n.waitStreak ?? 0) >= trading.length;
}

const commodityName = (c: string) => (isCalamityCard(c) ? calamityById.get(calamityIdOf(c))?.name ?? c : commodityById.get(c)?.name ?? c);

/** Post or replace the actor's standing open offer (§28). Bluffs allowed; the
 *  announced count and ≥2 announced cards must be truthful. */
function applyPostOffer(s: GameState, actor: PlayerId, a: { give: TradeBundle; wants: string[] }): void {
  const err = validateBundle(s, actor, a.give, 3);
  if (err) throw new Error(`postOffer: ${err}`);
  const wants = [...new Set((a.wants ?? []).filter((w) => commodityById.get(w)))];
  if (wants.length < 1 || wants.length > 5) throw new Error('name 1–5 commodities you want in return (§28)');
  const n = s.negotiation;
  n.offers = n.offers.filter((o) => o.from !== actor); // one standing offer per player
  n.nextOfferId = (n.nextOfferId ?? 0) + 1;
  n.offers.push({ id: n.nextOfferId, from: actor, give: a.give, wants, responses: [] });
  n.posted = { ...n.posted, [actor]: (n.posted?.[actor] ?? 0) + 1 };
  n.actions = (n.actions ?? 0) + 1;
  n.passStreak = 0;
  log(s, 'trade.offer', actor, `${actor} posts a trade offer (gives ${bundleSize(a.give.actual)}, wants ${wants.map(commodityName).join(' and/or ')}).`, { gives: bundleSize(a.give.actual), wants });
}

/** Attach or replace the actor's counter-give to another player's open offer. */
function applyRespondOffer(s: GameState, actor: PlayerId, a: { offerId: number; give: TradeBundle }): void {
  const o = s.negotiation.offers.find((x) => x.id === a.offerId);
  if (!o) throw new Error('that offer is no longer on the board');
  if (o.from === actor) throw new Error('cannot respond to your own offer');
  const err = validateBundle(s, actor, a.give, 3);
  if (err) throw new Error(`respondOffer: ${err}`);
  o.responses = o.responses.filter((r) => r.from !== actor);
  o.responses.push({ from: actor, give: a.give });
  // The offer's owner may already be done trading; bring them back to accept
  // or decline, or the responder is left hanging (report 102e774c).
  const n = s.negotiation;
  if ((n.done ?? []).includes(o.from)) {
    n.done = n.done!.filter((p) => p !== o.from);
    log(s, 'trade.wake', o.from, `${o.from} rejoins trading to answer ${actor}'s response.`, { by: actor, offerId: o.id });
  }
  s.negotiation.actions = (s.negotiation.actions ?? 0) + 1;
  s.negotiation.passStreak = 0;
  log(s, 'trade.respond', actor, `${actor} responds to ${o.from}'s offer.`, { to: o.from, offerId: o.id });
}

/** The offer's owner accepts one responder's counter — executes the §28.2 deal. */
function applyAcceptResponse(s: GameState, actor: PlayerId, a: { offerId: number; responder: PlayerId }): void {
  const o = s.negotiation.offers.find((x) => x.id === a.offerId);
  if (!o) throw new Error('that offer is no longer on the board');
  if (o.from !== actor) throw new Error('only the offer owner may accept a response');
  const r = o.responses.find((x) => x.from === a.responder);
  if (!r) throw new Error('no such response');
  // A side may have traded away its pledged cards since. Don't crash the deal —
  // void the stale offer/response gracefully so negotiation can continue.
  if (!isSubMultiset(o.give.actual, player(s, actor).hand)) {
    s.negotiation.offers = s.negotiation.offers.filter((x) => x.id !== o.id);
    s.negotiation.actions = (s.negotiation.actions ?? 0) + 1;
    log(s, 'trade.offer.expire', actor, `${actor}'s trade offer expired (cards no longer held).`);
    return;
  }
  if (!isSubMultiset(r.give.actual, player(s, r.from).hand)) {
    o.responses = o.responses.filter((x) => x.from !== r.from);
    s.negotiation.actions = (s.negotiation.actions ?? 0) + 1;
    log(s, 'trade.response.expire', r.from, `${r.from}'s trade response expired (cards no longer held).`);
    return;
  }
  transferCards(s, actor, r.from, o.give.actual);
  transferCards(s, r.from, actor, r.give.actual);
  (s.negotiation.completed ??= []).push({ a: actor, b: r.from, aGave: o.give, bGave: r.give });
  // Both players' standing offers are consumed by the deal.
  s.negotiation.offers = s.negotiation.offers.filter((x) => x.from !== actor && x.from !== r.from);
  s.negotiation.actions = (s.negotiation.actions ?? 0) + 1;
  s.negotiation.passStreak = 0;
  // §28 keeps the actual cards/bluffs private to the two traders — log only the counts.
  log(s, 'trade.complete', actor, `${actor} and ${r.from} completed a trade (${bundleSize(o.give.actual)}↔${bundleSize(r.give.actual)} cards).`, { with: r.from, gave: bundleSize(o.give.actual), got: bundleSize(r.give.actual) });
}

function applyWithdrawOffer(s: GameState, actor: PlayerId): void {
  s.negotiation.offers = s.negotiation.offers.filter((o) => o.from !== actor);
}

function applyBuyTradeCard(s: GameState, actor: PlayerId, count: number): void {
  // §27.5: buy Gold/Ivory from the ninth stack at 18 treasury tokens each
  // (tokens returned to stock). Draws from the top of stack 9.
  if (count <= 0) throw new Error('count must be positive');
  const p = player(s, actor);
  const cost = 18 * count;
  if (p.treasury < cost) throw new Error(`need ${cost} treasury to buy ${count} card(s)`);
  const pile = s.trade.stacks[9] ?? [];
  if (pile.length < count) throw new Error('not enough cards in the ninth stack');
  for (let i = 0; i < count; i++) {
    const card = takeFromStack(s, 9);
    p.hand[card] = (p.hand[card] ?? 0) + 1;
    if (isCalamityCard(card)) s.calamityTradedFrom[calamityIdOf(card)] = actor;
  }
  p.treasury -= cost;
  p.stock += cost; // spent tokens return to stock (§27.51)
  log(s, 'trade.buyNinth', actor, `${actor} bought ${count} card(s) from the ninth stack for ${cost} treasury.`, { count, cost });
}

// ---- The adapter ---------------------------------------------------------

export class CivAdapter implements GameAdapter<GameState, Action, PlayerId> {
  // v2: log migrated from prose string[] to structured GameLogEntry[] (log-format v2).
  schemaVersion = 2;

  /** Upgrade snapshots saved by earlier schema versions. v1 → v2: wrap the old
   *  prose log lines as `kind: 'legacy'` entries so live 100+-turn games keep
   *  their history rendering. */
  migrate(rawState: unknown, fromVersion: number): GameState {
    const s = rawState as GameState;
    const raw = s.log as unknown[];
    if (fromVersion < 2 && Array.isArray(raw) && raw.some((l) => typeof l === 'string')) {
      const lines = raw.filter((l): l is string => typeof l === 'string');
      s.log = upgradeProseLog<PlayerId>(lines, s.turn).slice(-LOG_CAP);
    }
    s.schemaVersion = 2;
    return s as GameState;
  }

  currentActor(state: GameState): PlayerId | null {
    // §16.3: before turn 1, nations place their first token in selection order.
    if (state.pendingStart) return state.pendingStart.order[0] ?? null;
    // §27.51: a ninth-stack purchase window (inside the auto trade-card phase).
    if (state.ninthStack?.awaiting) return state.ninthStack.order[state.ninthStack.at] ?? null;
    if (state.finished && state.phase === 'taxation') return null;
    // A pending hand-limit discard can arise during the auto astAdjustment phase,
    // so it must be checked before the auto-phase short-circuit.
    if (state.pendingDiscard) return state.pendingDiscard.holder;
    // A city-support reduction (§26.32) can arise during the auto removeSurplus
    // phase, so it must be checked before the auto-phase short-circuit too.
    if (state.pendingPillage?.length) return state.pendingPillage[0]!.attacker;
    if (state.pendingSupport) return state.pendingSupport.holder;
    if (AUTO_PHASES.has(state.phase)) return null;
    // A pending city-choice / unit-loss / secondary allocation is the victim's.
    if (state.pendingCityChoice) return state.pendingCityChoice.holder;
    if (state.pendingUnitLoss) return state.pendingUnitLoss.holder;
    if (state.pendingAllocation) return state.pendingAllocation.holder;
    // A Civil War step is the victim's, except the beneficiary's selection (§30.4123).
    if (state.pendingCivilWar) return civilWarActor(state.pendingCivilWar);
    // A Treachery/Flood/Piracy city pick is its named chooser's (§30.221/.514/.91).
    if (state.pendingPick) return state.pendingPick.chooser;
    if (state.phase === 'trade') return tradeActor(state);
    return actingPlayer(state);
  }

  /** Engine-decided legality (the GameServer prefers this over exact-matching
   *  legalActions). Essential for parameterized actions — movement orders with a
   *  chosen subset count, trade proposals — that legalActions() can't enumerate. */
  tryApplyAction(state: GameState, action: Action, actor: PlayerId): { state: GameState; ok: boolean; reason?: string } {
    try {
      return { state: this.applyAction(state, action, actor), ok: true };
    } catch (e) {
      return { state, ok: false, reason: (e as Error).message };
    }
  }

  applyAction(state: GameState, action: Action, actor: PlayerId): GameState {
    const s = clone(state);
    const expected = this.currentActor(s);
    if (expected !== actor) throw new Error(`not ${actor}'s turn (expected ${expected})`);

    if (s.pendingStart && action.type !== 'placeStart') throw new Error('choose a start area first (§16.3)');
    switch (action.type) {
      case 'placeStart': {
        if (!s.pendingStart) throw new Error('start areas have already been chosen');
        if (!startAreasFor(s.board ?? FULL_BOARD, actor).includes(action.area)) throw new Error(`${areaName(action.area)} is not one of ${actor}'s start areas (§16.3)`);
        (s.areas[action.area] ??= { tokens: {} }).tokens[actor] = (s.areas[action.area]!.tokens[actor] ?? 0) + 1;
        player(s, actor).stock -= 1;
        log(s, 'setup.start', actor, `${actor} starts in ${areaName(action.area)} (§16.3).`, { area: action.area });
        s.pendingStart.order = s.pendingStart.order.slice(1);
        if (s.pendingStart.order.length === 0) s.pendingStart = undefined;
        break;
      }
      case 'pass':
        applyPass(s, actor);
        break;
      // Trade actions are round-robin: each advances the turn to the next player
      // who isn't done. Players accumulate offers/responses across rounds and
      // get later turns to accept; only `pass` marks you done.
      case 'postOffer':
        if (s.phase !== 'trade') throw new Error('postOffer only in trade phase');
        applyPostOffer(s, actor, action);
        advanceTradeTurn(s, actor);
        s.negotiation.waitStreak = 0;
        break;
      case 'respondOffer':
        if (s.phase !== 'trade') throw new Error('respondOffer only in trade phase');
        applyRespondOffer(s, actor, action);
        advanceTradeTurn(s, actor);
        s.negotiation.waitStreak = 0;
        break;
      case 'acceptResponse':
        if (s.phase !== 'trade') throw new Error('acceptResponse only in trade phase');
        applyAcceptResponse(s, actor, action);
        advanceTradeTurn(s, actor);
        s.negotiation.waitStreak = 0;
        break;
      case 'withdrawOffer':
        if (s.phase !== 'trade') throw new Error('withdrawOffer only in trade phase');
        applyWithdrawOffer(s, actor);
        advanceTradeTurn(s, actor);
        s.negotiation.waitStreak = 0;
        break;
      case 'tradeWait':
        if (s.phase !== 'trade') throw new Error('tradeWait only in trade phase');
        s.negotiation.waitStreak = (s.negotiation.waitStreak ?? 0) + 1;
        advanceTradeTurn(s, actor);
        log(s, 'trade.wait', actor, `${actor} waits to see the others' offers.`, {});
        break;
      case 'buyTradeCard':
        // §27.51: only right after you collect your own trade cards.
        if (!s.ninthStack?.awaiting) throw new Error('Gold/Ivory can only be bought right after you collect your trade cards (§27.51)');
        applyBuyTradeCard(s, actor, action.count);
        closeNinthWindow(s);
        break;
      case 'setTaxRate': {
        if (s.phase !== 'taxation') throw new Error('the tax rate is chosen during taxation');
        if (!has(player(s, actor), 'coinage')) throw new Error('only a player with Coinage may set the tax rate (§32.421)');
        collectTax(s, actor, action.rate); // collect immediately at the chosen rate
        if (!s.actedThisPhase.includes(actor)) s.actedThisPhase.push(actor);
        break;
      }
      case 'pillage':
        applyPillage(s, actor, action.count);
        break;
      case 'placeTokens':
        if (s.phase !== 'populationExpansion') throw new Error('placeTokens only in population expansion');
        applyPlaceTokens(s, actor, action.placements);
        break;
      case 'resetPlacement':
        if (s.phase !== 'populationExpansion') throw new Error('resetPlacement only in population expansion');
        applyResetPlacement(s, actor);
        break;
      case 'move':
        if (s.phase !== 'movement') throw new Error('move only in movement phase');
        applyMovement(s, actor, action.moves, action.voyages);
        // A player may move once, then is done for the phase.
        if (!s.actedThisPhase.includes(actor)) s.actedThisPhase.push(actor);
        break;
      case 'buildShips':
        if (s.phase !== 'shipConstruction') throw new Error('buildShips only in shipConstruction phase');
        applyBuildShips(s, actor, action.builds);
        break; // stays acting; may build more or pass
      case 'scrapShip': {
        if (s.phase !== 'shipConstruction') throw new Error('scrapShip only in shipConstruction phase');
        const a = s.areas[action.area];
        if (!a || (a.ships?.[actor] ?? 0) <= 0) throw new Error('no ship of yours to scrap there');
        // §22.3 lets a player decline maintenance on ships ALREADY in play; a ship
        // built this phase isn't one of those, so it can't be scrapped.
        if (scrappableShips(s, actor, action.area) <= 0) throw new Error('a ship built this phase cannot be scrapped — only ships already in play may go unmaintained (§22.3)');
        a.ships![actor] = (a.ships![actor] ?? 0) - 1; if (a.ships![actor]! <= 0) delete a.ships![actor];
        player(s, actor).shipsAvailable += 1;
        // §22.3: a scrapped ship owes no maintenance.
        if (s.shipMaintOwed) s.shipMaintOwed[actor] = Math.max(0, (s.shipMaintOwed[actor] ?? 0) - 1);
        ((s.shipSteps ??= {})[actor] ??= []).push({ kind: 'scrap', area: action.area });
        log(s, 'ship.scrap', actor, `${actor} scraps a ship in ${areaName(action.area)} (§22.3).`, { area: action.area, count: 1, reason: 'voluntary' });
        break; // stays acting; may build/scrap more or pass
      }
      case 'maintainShip': {
        if (s.phase !== 'shipConstruction') throw new Error('maintainShip only in shipConstruction phase');
        const a = s.areas[action.area];
        if (!a || scrappableShips(s, actor, action.area) <= 0) throw new Error('no unmaintained ship of yours there (§22.3)');
        if ((a.tokens[actor] ?? 0) <= 0) throw new Error('no token of yours in that area to levy (§22.3)');
        // §22.3: maintenance may be a levy of one token from the ship's area.
        setTokens(s, action.area, actor, (a.tokens[actor] ?? 0) - 1);
        player(s, actor).stock += 1;
        if (s.shipMaintOwed) s.shipMaintOwed[actor] = Math.max(0, (s.shipMaintOwed[actor] ?? 0) - 1);
        ((s.shipSteps ??= {})[actor] ??= []).push({ kind: 'maintain', area: action.area });
        log(s, 'ship.maintain', actor, `${actor} maintains the ship in ${areaName(action.area)} with a token from the area (§22.3).`, { area: action.area });
        break; // stays acting
      }
      case 'undoShip': {
        if (s.phase !== 'shipConstruction') throw new Error('undoShip only in shipConstruction phase');
        const step = s.shipSteps?.[actor]?.pop();
        if (!step) throw new Error('no ship build or scrap to undo this phase');
        const p = player(s, actor);
        const a = (s.areas[step.area] ??= { tokens: {} });
        if (step.kind === 'build') {
          // Remove the ship and refund its 2 tokens to where they came from.
          a.ships![actor] = (a.ships![actor] ?? 0) - 1; if (a.ships![actor]! <= 0) delete a.ships![actor];
          p.shipsAvailable += 1;
          const built = s.shipsBuiltThisPhase?.[actor];
          if (built) { built[step.area] = (built[step.area] ?? 0) - 1; if (built[step.area]! <= 0) delete built[step.area]; }
          setTokens(s, step.area, actor, (a.tokens[actor] ?? 0) + step.fromArea);
          p.stock -= step.fromArea + step.fromTreasury;
          p.treasury += step.fromTreasury;
          log(s, 'ship.undo', actor, `${actor} takes back the ship built in ${areaName(step.area)}.`, { area: step.area, undid: 'build', fromArea: step.fromArea, fromTreasury: step.fromTreasury });
        } else if (step.kind === 'maintain') {
          // Return the levied token; the ship owes maintenance again.
          setTokens(s, step.area, actor, (a.tokens[actor] ?? 0) + 1);
          p.stock -= 1;
          if (s.shipMaintOwed) s.shipMaintOwed[actor] = (s.shipMaintOwed[actor] ?? 0) + 1;
          log(s, 'ship.undo', actor, `${actor} takes back the token paid to maintain the ship in ${areaName(step.area)}.`, { area: step.area, undid: 'maintain' });
        } else {
          // Put the scrapped ship back; it owes maintenance again.
          (a.ships ??= {})[actor] = (a.ships[actor] ?? 0) + 1;
          p.shipsAvailable -= 1;
          if (s.shipMaintOwed) s.shipMaintOwed[actor] = (s.shipMaintOwed[actor] ?? 0) + 1;
          log(s, 'ship.undo', actor, `${actor} keeps the ship in ${areaName(step.area)} after all.`, { area: step.area, undid: 'scrap' });
        }
        break; // stays acting
      }
      case 'buildCity':
        if (s.phase !== 'cityConstruction') throw new Error('buildCity only in cityConstruction phase');
        applyBuildCity(s, actor, action.area, action.useTreasury);
        break; // stays acting; may build again or pass
      case 'buyAdvance':
        if (s.phase !== 'acquireAdvances') throw new Error('buyAdvance only in acquireAdvances phase');
        applyBuyAdvance(s, actor, action.advances ?? (action.advance ? [action.advance] : []), action.spendCommodities, action.spendTreasury);
        break; // stays acting; may buy again or pass
      case 'convertArea':
        if (s.phase !== 'calamity') throw new Error('Monotheism conversion happens at the end of the calamity phase (§29/§32.941)');
        applyConvert(s, actor, action.area);
        if (!s.actedThisPhase.includes(actor)) s.actedThisPhase.push(actor); // one conversion per turn
        break;
      case 'allocateLoss': {
        const a = s.pendingAllocation;
        if (!a) throw new Error('no secondary-victim allocation is pending');
        if (actor !== a.holder) throw new Error('only the primary victim directs these losses (§29.64)');
        validateAllocation(a, action.allocation);
        // §30.311/.512/.611/.818: the primary directed the amounts; each secondary
        // victim now chooses which of their own units/cities to surrender.
        s.pendingSecondary = { calamityId: a.calamityId, primary: a.holder, queue: secondaryLossesFromAllocation(s, a, action.allocation), before: a.before, overviewBefore: a.overviewBefore };
        s.pendingAllocation = undefined;
        startNextSecondary(s); // pause for the first secondary victim's choice (or finalize)
        break;
      }
      case 'chooseCities': {
        // §26.32: a city-support reduction (normal support or Slave Revolt) — the
        // player picks one city to reduce, newly-built ones first.
        if (s.pendingSupport && s.pendingSupport.holder === actor) {
          const sup = s.pendingSupport;
          const areas = [...new Set(action.areas)];
          if (areas.length !== 1) throw new Error('reduce exactly one city for support (§26.32)');
          if (!sup.candidates.includes(areas[0]!)) throw new Error('newly-built cities must be reduced first (§26.32)');
          reduceSpecificCity(s, actor, areas[0]!);
          log(s, 'city.reduce', actor, `${actor} reduces the city in ${areaName(areas[0]!)} for support (§26.32).`, { area: areas[0]!, reason: 'support' });
          const { holder, lock, mode, before, overviewBefore } = sup;
          s.pendingSupport = undefined;
          if (mode === 'slaverevolt') {
            if (reduceForSupport(s, holder, lock, { mode, before, overviewBefore })) break; // another choice
            pushCalamityEvent(s, 'slaverevolt', holder, before!, overviewBefore!, true); // §30.42 done
            runCalamity(s);
            if (!s.calamityActive) setupCalamityConversion(s);
          } else {
            checkCitySupport(s); // continue the support sweep for the remaining players
          }
          break;
        }
        const c = s.pendingCityChoice;
        if (!c) throw new Error('no city reduction is pending');
        if (actor !== c.holder) throw new Error('only the primary victim chooses which cities to reduce (§30)');
        const areas = [...new Set(action.areas)];
        if (areas.length !== c.count) throw new Error(`choose exactly ${c.count} cit${c.count === 1 ? 'y' : 'ies'} (§30.321)`);
        if (areas.some((aid) => s.areas[aid]?.city !== actor)) throw new Error('you may only reduce your own cities');
        reduceChosenCities(s, actor, areas);
        log(s, 'city.reduce', actor, `${actor} reduces ${areas.map(areaName).join(', ')} (${calamityById.get(c.calamityId)?.name ?? c.calamityId}).`, { areas, calamity: c.calamityId });
        s.pendingCityChoice = undefined;
        // A secondary victim (Iconoclasm §30.818) just chose — advance the queue.
        if (s.pendingSecondary && s.pendingSecondary.queue[0]?.victim === actor) {
          s.pendingSecondary.queue.shift();
          startNextSecondary(s);
        } else {
          resumeAfterChoice(s, c.calamityId, c.holder, c.before, c.overviewBefore);
        }
        break;
      }
      case 'chooseUnits': {
        const u = s.pendingUnitLoss;
        if (!u) throw new Error('no unit loss is pending');
        if (actor !== u.holder) throw new Error('only the affected player chooses which units to give up (§29.63)');
        // §30.312: the player may commit Grain (Pottery) to soften a Famine loss —
        // each cuts 4 points and locks until next turn. Their choice, applied here.
        let eff = u;
        if (u.calamityId === 'famine' && (action.grainCommit ?? 0) > 0) {
          const pp = player(s, actor);
          if (!has(pp, 'pottery')) throw new Error('only a Pottery holder may commit Grain against Famine (§30.312)');
          const commit = Math.min(action.grainCommit!, Math.max(0, grainCards(pp) - (pp.grainLockedThisTurn ?? 0)), Math.ceil(u.points / 4));
          if (commit > 0) {
            pp.grainLockedThisTurn = (pp.grainLockedThisTurn ?? 0) + commit;
            log(s, 'calamity.famine.grain', actor, `${actor} commits ${commit} Grain card${commit === 1 ? '' : 's'} against Famine (−${4 * commit}, locked until next turn §30.312).`, { calamity: 'famine', grain: commit, reduction: 4 * commit });
            eff = { ...u, points: Math.max(0, u.points - 4 * commit) };
          }
        }
        validateUnits(s, eff, action);
        applyChosenUnits(s, eff, exactCityKeep(s, eff, action));
        const { calamityId, holder, before, overviewBefore, areas } = u;
        s.pendingUnitLoss = undefined;
        // A secondary victim (Famine/Epidemic/Flood §30.311/.611/.512) just chose
        // which of their own units to lose — advance the queue.
        if (s.pendingSecondary && s.pendingSecondary.queue[0]?.victim === holder) {
          s.pendingSecondary.queue.shift();
          startNextSecondary(s);
          break;
        }
        // §30.512: after the primary's Flood loss, the primary directs 10 points of
        // secondary loss on the same flood plain — pause for that allocation.
        if (calamityId === 'flood' && areas) {
          const spec = floodAllocationSpec(s, holder, areas);
          if (spec) { s.pendingAllocation = { ...spec, areas, before, overviewBefore }; break; }
        }
        resumeAfterChoice(s, calamityId, holder, before, overviewBefore);
        break;
      }
      case 'civilWarSelect': {
        const cw = s.pendingCivilWar;
        if (!cw) throw new Error('no Civil War is pending');
        if (cw.stage === 'victimKeep') throw new Error('the Civil War factions are already selected');
        if (actor !== civilWarActor(cw)) throw new Error(`it is not ${actor}'s Civil War selection`);
        const target = cw.stage === 'victimSelect' ? cw.victimPoints : cw.beneficiaryPoints;
        const sel: UnitSet = { tokens: { ...action.tokens }, cities: [...new Set(action.cities)] };
        validateCivilWarSelect(s, cw, sel, target);
        if (cw.stage === 'victimSelect') {
          cw.faction1 = sel;
          cw.stage = 'beneficiarySelect';
          log(s, 'calamity.civilwar.select', cw.victim, `${cw.victim} chooses ${unitSetPoints(sel)} unit points for the first Civil War faction (§30.4121).`, { calamity: 'civilwar', points: unitSetPoints(sel), by: 'victim' });
        } else {
          for (const [aid, n] of Object.entries(sel.tokens)) cw.faction1.tokens[aid] = (cw.faction1.tokens[aid] ?? 0) + n;
          cw.faction1.cities.push(...sel.cities);
          cw.faction2 = subtractSet(unitInventory(s, cw.victim), cw.faction1);
          log(s, 'calamity.civilwar.select', cw.beneficiary, `${cw.beneficiary} adds ${unitSetPoints(sel)} of ${cw.victim}'s units to the first faction (§30.4123).`, { calamity: 'civilwar', points: unitSetPoints(sel), by: 'beneficiary', victim: cw.victim });
          if (cw.military) {
            militaryReduceFaction(s, cw.victim, cw.faction1, 5);
            militaryReduceFaction(s, cw.victim, cw.faction2, 5);
            log(s, 'calamity.civilwar.military', cw.victim, `Military makes ${cw.victim}'s Civil War bloodier — 5 unit points removed from each faction (§30.414).`, { calamity: 'civilwar', points: 5 });
          }
          cw.stage = 'victimKeep';
        }
        break; // pause continues for the next step's actor
      }
      case 'civilWarKeep': {
        const cw = s.pendingCivilWar;
        if (!cw) throw new Error('no Civil War is pending');
        if (cw.stage !== 'victimKeep') throw new Error('the Civil War factions are not yet selected');
        if (actor !== cw.victim) throw new Error('only the victim chooses which faction to keep (§30.415)');
        if (action.faction !== 1 && action.faction !== 2) throw new Error('choose faction 1 or 2');
        const annexed = action.faction === 1 ? cw.faction2! : cw.faction1;
        const kept = action.faction === 1 ? cw.faction1 : cw.faction2!;
        annexFaction(s, cw.victim, cw.beneficiary, annexed);
        log(s, 'calamity.civilwar.keep', cw.victim, `${cw.victim} keeps the ${action.faction === 1 ? 'first' : 'second'} faction (${unitSetPoints(kept)} pts); ${cw.beneficiary} annexes the other (${unitSetPoints(annexed)} pts) (§30.415).`, { calamity: 'civilwar', kept: unitSetPoints(kept), annexed: unitSetPoints(annexed), beneficiary: cw.beneficiary });
        const { victim, before, overviewBefore } = cw;
        s.pendingCivilWar = undefined;
        resumeAfterChoice(s, 'civilwar', victim, before, overviewBefore);
        break;
      }
      case 'pickAreas': {
        const pk = s.pendingPick;
        if (!pk) throw new Error('no city selection is pending');
        if (actor !== pk.chooser) throw new Error(`it is not ${actor}'s city selection (§30)`);
        const areas = [...new Set(action.areas)];
        validatePick(s, pk, areas);
        applyPick(s, pk, areas); // applies the effect, then chains or finalizes
        break;
      }
      case 'chooseDiscard': {
        const d = s.pendingDiscard;
        if (!d) throw new Error('no hand-limit discard is pending');
        if (actor !== d.holder) throw new Error('only the over-limit player chooses what to discard (§31.71)');
        const cards = action.cards;
        if (cards.length !== d.count) throw new Error(`discard exactly ${d.count} surplus card${d.count === 1 ? '' : 's'} (§31.71)`);
        const have: Record<string, number> = {};
        for (const c of cards) {
          if (isCalamityCard(c)) throw new Error('calamity cards do not count toward the hand limit');
          have[c] = (have[c] ?? 0) + 1;
          if (have[c] > (player(s, actor).hand[c] ?? 0)) throw new Error(`you do not hold that many ${c}`);
        }
        applyDiscard(s, actor, cards);
        s.pendingDiscard = undefined;
        // Continue trimming any further over-limit players, then resume the phase.
        break;
      }
      default:
        throw new Error(`action ${(action as Action).type} not valid here`);
    }

    normalize(s);
    s.rngState = s.rngState; // (kept; RNG advanced inside auto phases)
    return s;
  }

  legalActions(state: GameState, actor: PlayerId): Action[] {
    if (this.currentActor(state) !== actor) return [];
    // §16.3: any of the nation's in-play start areas (none are shared between nations).
    if (state.pendingStart) return startAreasFor(state.board ?? FULL_BOARD, actor).map((area) => ({ type: 'placeStart', area }) as Action);
    if (state.ninthStack?.awaiting) {
      const p9 = player(state, actor);
      const max = Math.min(Math.floor(p9.treasury / 18), state.trade.stacks[9]?.length ?? 0);
      return [{ type: 'pass' } as Action, ...Array.from({ length: max }, (_, i) => ({ type: 'buyTradeCard', count: i + 1 }) as Action)];
    }
    const p = player(state, actor);
    // §31.71: a pending hand-limit discard (during the auto astAdjustment phase)
    // is the over-limit player's; offer the cheapest-first default. Not a 'pass'.
    if (state.pendingDiscard && state.pendingDiscard.holder === actor) {
      return [{ type: 'chooseDiscard', cards: suggestDiscard(state, actor, state.pendingDiscard.count) }];
    }
    // §26.32: a pending city-support reduction (may arise in the auto removeSurplus
    // phase) — offer the cheapest city to reduce. Not a 'pass'.
    if (state.pendingPillage?.length && state.pendingPillage[0]!.attacker === actor) {
      // §24.52: keep up to three of the pillaged tokens — or fewer, or none.
      const max = state.pendingPillage[0]!.taken;
      return Array.from({ length: max + 1 }, (_, n) => ({ type: 'pillage', count: max - n }) as Action);
    }
    if (state.pendingSupport && state.pendingSupport.holder === actor) {
      return [{ type: 'chooseCities', areas: [suggestSupportReduce(state, state.pendingSupport)] }];
    }
    // §30.221/.514/.91/§19.32: a named chooser selecting cities — can arise outside
    // the calamity phase (the tax-revolt beneficiary acts during populationExpansion).
    if (state.pendingPick && state.pendingPick.chooser === actor) {
      return [{ type: 'pickAreas', areas: suggestPick(state, state.pendingPick) }];
    }
    // §20.2: population expansion "is automatic and may not be voluntarily
    // curtailed" — a player short of stock chooses WHERE their remaining tokens
    // go, not whether to place them. No 'pass' until they are all placed.
    const growthOwed = state.phase === 'populationExpansion'
      && (state.expansion?.remaining[actor] ?? 0) > 0
      && Object.values(state.expansion?.caps[actor] ?? {}).some((c) => c > 0)
      && p.stock > 0;
    const out: Action[] = growthOwed ? [] : [{ type: 'pass' }];
    switch (state.phase) {
      case 'taxation': {
        // A Coinage holder (with cities) picks their rate 1-3, which collects now.
        for (const rate of [1, 2, 3]) out.push({ type: 'setTaxRate', rate });
        break;
      }
      case 'populationExpansion': {
        // Constrained growth: offer placing one token into each area that can
        // still grow (the UI/AI repeat as desired). 'pass' forfeits the rest.
        const caps = state.expansion?.caps[actor] ?? {};
        if ((state.expansion?.remaining[actor] ?? 0) > 0) {
          for (const [aid, cap] of Object.entries(caps)) if (cap > 0) out.push({ type: 'placeTokens', placements: { [aid]: 1 } });
        }
        if (Object.values(state.expansion?.placed?.[actor] ?? {}).some((n) => n > 0)) out.push({ type: 'resetPlacement' });
        break;
      }
      case 'shipConstruction': {
        const inPlay = shipCount(state, actor);
        if (p.shipsAvailable > 0 && inPlay < 4) {
          for (const [aid, a] of Object.entries(state.areas)) {
            if (!isCoastal(state, aid)) continue;
            const occupies = (a.tokens[actor] ?? 0) > 0 || a.city === actor;
            if (occupies && (a.tokens[actor] ?? 0) + p.treasury >= 2) {
              // §22.1/.2: offer paying from local population and/or from treasury.
              if ((a.tokens[actor] ?? 0) > 0) out.push({ type: 'buildShips', builds: [{ area: aid, count: 1, payFrom: 'area' }] });
              if (p.treasury > 0) out.push({ type: 'buildShips', builds: [{ area: aid, count: 1, payFrom: 'treasury' }] });
              // A 1+1 split is distinct from the two above only when both sources hold 2+.
              if ((a.tokens[actor] ?? 0) >= 2 && p.treasury >= 2) out.push({ type: 'buildShips', builds: [{ area: aid, count: 1, payFrom: 'split' }] });
            }
          }
        }
        // §22.3: a player may scrap a ship already in play instead of maintaining it.
        for (const aid of Object.keys(state.areas)) if (scrappableShips(state, actor, aid) > 0) out.push({ type: 'scrapShip', area: aid });
        // §22.3: or maintain one by a levy from its own area (treasury is the default at pass).
        for (const [aid, a] of Object.entries(state.areas)) if (scrappableShips(state, actor, aid) > 0 && (a.tokens[actor] ?? 0) > 0) out.push({ type: 'maintainShip', area: aid });
        if (state.shipSteps?.[actor]?.length) out.push({ type: 'undoShip' });
        break;
      }
      case 'movement': {
        // Offer single-step land moves from each owned area as discrete options.
        for (const [aid, a] of Object.entries(state.areas)) {
          const t = a.tokens[actor] ?? 0;
          if (t > 0) {
            const adj = neighbors(state, aid);
            for (const nb of adj) {
              if (areaById.get(nb)?.isWater) continue;
              out.push({ type: 'move', moves: [{ from: aid, to: nb, count: t }] });
            }
            // §23.31/§32.251 Roadbuilding: move through one clear land area into a
            // second. The pass-through must be land and free of another player's
            // tokens/city or a Pirate city.
            if (has(p, 'roadbuilding')) {
              for (const via of adj) {
                const vArea = areaById.get(via);
                if (!vArea || vArea.isWater) continue;
                const va = state.areas[via];
                if (va && (Object.entries(va.tokens).some(([o, n]) => o !== actor && (n ?? 0) > 0) || (va.city && va.city !== actor))) continue;
                for (const to of neighbors(state, via)) {
                  if (to === aid || adj.includes(to) || areaById.get(to)?.isWater) continue; // single-step moves already cover adjacent
                  out.push({ type: 'move', moves: [{ from: aid, to, count: t, via }] });
                }
              }
            }
          }
          // Naval moves from any area with a ship (§23.5): carries up to 5 tokens,
          // or 0 to relocate an empty ship.
          if ((a.ships?.[actor] ?? 0) > 0) {
            const range = 4 + (has(p, 'clothmaking') ? 1 : 0);
            for (const to of navalDestinations(state, aid, range, has(p, 'astronomy'))) {
              out.push({ type: 'move', moves: [{ from: aid, to, count: Math.min(5, t), byShip: true }] });
            }
          }
        }
        break;
      }
      case 'cityConstruction': {
        for (const [aid, a] of Object.entries(state.areas)) {
          if (a.city) continue;
          const area = areaById.get(aid);
          if (!area || area.isWater) continue;
          const required = citySiteIn(state, aid) ? 6 : 12;
          const onBoard = a.tokens[actor] ?? 0;
          // §32.631: Architecture assists only ONE city per turn — don't offer a
          // treasury-assisted build the player can't actually make (a dead button).
          // Nor where another player or Barbarians have tokens (§32.631/§25.3).
          const shared = Object.entries(a.tokens).some(([o, n]) => o !== actor && (n ?? 0) > 0);
          const arch = has(p, 'architecture') && !p.builtWithTreasuryThisTurn && !shared;
          const maxTreasury = arch ? Math.min(Math.floor(required / 2), p.treasury) : 0;
          const reachable = onBoard + maxTreasury >= required;
          if (reachable && p.citiesAvailable > 0) {
            out.push({ type: 'buildCity', area: aid, useTreasury: Math.max(0, Math.min(maxTreasury, required - onBoard)) });
          }
        }
        break;
      }
      case 'acquireAdvances': {
        // Only commodity cards are spendable currency (not calamity cards). §30.312:
        // Grain locked against Famine this turn isn't spendable either.
        const commHand = spendableHand(p);
        const creditEligible = p.advances.filter((a) => !(p.advancesThisTurn ?? []).includes(a)); // §31.53
        for (const adv of advanceById.values()) {
          if (has(p, adv.id)) continue;
          // §31.62: a prerequisite only counts if it was acquired in an earlier turn.
          if ((adv.prerequisites ?? []).some((pre) => !has(p, pre) || (p.advancesThisTurn ?? []).includes(pre))) continue;
          const credit = creditTowards(creditEligible, adv.id);
          const maxPay = handValue(commHand, { mining: miningAvailable(p) }) + p.treasury + credit;
          if (maxPay >= adv.cost) {
            // Suggest a concrete payment: spend whole commodity hand + needed treasury.
            out.push({ type: 'buyAdvance', advance: adv.id, spendCommodities: { ...commHand }, spendTreasury: Math.max(0, Math.min(p.treasury, adv.cost - credit - handValue(commHand, { mining: miningAvailable(p) }))) });
          }
        }
        break;
      }
      case 'calamity': {
        // §30.321/.711/.811: a pending city choice is the primary victim's; offer
        // a sensible default (sacrifice city-site cities first). UI may pick others.
        if (state.pendingCityChoice && state.pendingCityChoice.holder === actor) {
          return [{ type: 'chooseCities', areas: suggestCities(state, actor, state.pendingCityChoice.count) }];
        }
        // §29.63: a pending unit loss/cede is the victim's; offer the cheapest-first default.
        if (state.pendingUnitLoss && state.pendingUnitLoss.holder === actor) {
          const pul = state.pendingUnitLoss;
          // §30.312: default to committing enough Grain to negate Famine (Pottery).
          if (pul.calamityId === 'famine' && has(p, 'pottery')) {
            const commit = Math.min(Math.max(0, grainCards(p) - (p.grainLockedThisTurn ?? 0)), Math.ceil(pul.points / 4));
            const reduced = { ...pul, points: Math.max(0, pul.points - 4 * commit) };
            return [{ type: 'chooseUnits', ...suggestUnits(state, reduced), grainCommit: commit }];
          }
          return [{ type: 'chooseUnits', ...suggestUnits(state, pul) }];
        }
        // §29.64: a pending secondary allocation is the primary victim's to direct.
        // Offer the leader-targeting default; the UI may submit a custom split.
        if (state.pendingAllocation && state.pendingAllocation.holder === actor) {
          return [{ type: 'allocateLoss', allocation: suggestAllocation(state, state.pendingAllocation) }];
        }
        // §30.41 Civil War: each step is its actor's; offer a sensible default.
        if (state.pendingCivilWar && civilWarActor(state.pendingCivilWar) === actor) {
          const cw = state.pendingCivilWar;
          if (cw.stage === 'victimKeep') {
            return [{ type: 'civilWarKeep', faction: unitSetPoints(cw.faction1) >= unitSetPoints(cw.faction2!) ? 1 : 2 }];
          }
          const sel = suggestCivilWarSelect(state);
          return [{ type: 'civilWarSelect', tokens: sel.tokens, cities: sel.cities }];
        }
        // (pendingPick city selections handled phase-agnostically above.)
        // §29/§32.941: a Monotheism holder may convert one adjacent enemy area.
        if (has(p, 'monotheism') && !p.convertedThisTurn) {
          for (const area of monotheismTargets(state, actor)) out.push({ type: 'convertArea', area });
        }
        break;
      }
      case 'trade': {
        // Trade actions are parameterized (postOffer / respondOffer /
        // acceptResponse) and are constructed by the UI/AI, not enumerated; the
        // safe exit is pass (already added). Gold/Ivory is bought during trade-
        // card collection, not here (§27.51).
        out.push({ type: 'tradeWait' });
        break;
      }
    }
    return out;
  }

  viewFor(state: GameState, _viewer: PlayerId | null): GameState {
    // Hidden info (§27.4): trade-card hands are secret; only the holder sees them.
    if (_viewer == null) return state;
    const v = clone(state);
    for (const [id, p] of Object.entries(v.players)) {
      // The NUMBER of cards a player holds is public (§27.4); expose it so rivals
      // can gauge a hand's size, then hide the actual cards for everyone else.
      p.handCount = Object.values(p.hand).reduce((s, n) => s + n, 0);
      if (id !== _viewer) {
        p.hand = {} as Record<string, number>;
        p.calamities = [];
        delete p.pillagedCards;
      }
    }
    // Open offers & responses: ACTUAL cards are secret (§28.3) — everyone sees
    // the announced `declared` (incl. bluffs) but not the real cards until a deal
    // executes. Completed deals are private to the two traders (§28).
    for (const o of v.negotiation.offers) {
      // Keep the public face (count, named cards, claims); hide only the real cards.
      if (o.from !== _viewer) o.give = { ...o.give, actual: {} };
      for (const r of o.responses) if (r.from !== _viewer) r.give = { ...r.give, actual: {} };
    }
    v.negotiation.completed = (v.negotiation.completed ?? []).filter((d) => d.a === _viewer || d.b === _viewer);
    return v;
  }

  result(state: GameState): GameResult<PlayerId> | null {
    const over = state.finished || (state.maxTurns != null && state.turn >= state.maxTurns && state.phase === 'taxation');
    if (!over) return null;
    // Score every seat, then order best-first. Ranked play (Glicko-2) uses this
    // full finishing ORDER for N-player rating updates — it matters who came 2nd
    // vs last, not just who won. `winners` is the top score (possibly a tie).
    const scored = state.seating
      .map((id) => ({ id, score: victoryScore(state, id) }))
      .sort((a, b) => b.score - a.score);
    const ranking: PlayerId[] = scored.map((s) => s.id);
    const bestScore = scored.length ? scored[0]!.score : -Infinity;
    const winners = scored.filter((s) => s.score === bestScore).map((s) => s.id);
    return { winners, ranking, reason: `final score ${bestScore}` };
  }
}

/** Victory score (rules §35.1). */
export function victoryScore(state: GameState, id: PlayerId): number {
  const p = player(state, id);
  let score = 0;
  if (victoryScoring) {
    score += advancesFaceValue(p.advances);
    // §32.261: Mining lets the holder value one mineable set as one card larger
    // "for Victory condition purposes" too (handValue treats calamity cards as 0).
    score += handValue(p.hand, { mining: miningAvailable(p) });
    score += p.treasury;
    score += p.astSpace * victoryScoring.pointsPerAstSpace;
    score += cityCount(state, id) * victoryScoring.pointsPerCity;
  }
  return score;
}
