// A simple heuristic AI controller for Advanced Civilization. It implements the
// framework's PlayerController. Strategy per interactive phase:
//   - movement: one order set per turn — ferry by ship to empty land, gather 6
//     tokens onto every city site population can support, and spread surplus
//     into fresh land so it isn't lost.
//   - cityConstruction: always build a city when able (cities drive everything).
//   - acquireAdvances: buy a basket of advances in one pooled payment, new card
//     groups first, then best value per point paid; pay with whole commodity
//     sets chosen to overpay least, the rest exactly from treasury.
//   - trade: seek mutually-beneficial set-building swaps (give a partner the
//     commodity they collect for the commodity we collect), opportunistically
//     dumping a tradable calamity among the undeclared cards; accept incoming
//     offers that grow our sets or let us offload a calamity.
// It is deliberately greedy and fast, good enough for solo play and as a
// baseline opponent. It is multiplayer-fair: it only ever reads its OWN hand
// (the trade planner proposes blind, never inspecting opponents' cards).

import type { PlayerController, ControllerContext } from 'digital-boardgame-framework';
import { advanceById, areaById, astTrackFor, calamityById, civById, commodityById, epochs } from '../data/index.js';
import { bundleFace, cardGroupsHeld, cityCount, citySiteIn, commoditySetValue, creditTowards, handValue, landNeighbors, navalDestinations, neighbors, populationCount } from '../engine/helpers.js';
import { areaLimitFor, FLOOD_SAFE_SITES } from '../engine/engine.js';
import type { Action, GameState, PendingUnitLoss, PlayerId, TradeBundle } from '../engine/types.js';

export class HeuristicAI implements PlayerController<GameState, Action, PlayerId> {
  /** `aggressive: false` turns off attacking rivals and `defensive: false`
   *  defending cities (both kept for comparison runs). */
  constructor(private readonly opts: { aggressive?: boolean; defensive?: boolean; epochFirst?: boolean; saveForGroup?: boolean } = {}) {}

  async selectAction(ctx: ControllerContext<GameState, Action, PlayerId>): Promise<Action> {
    const { state, actor, adapter } = ctx;
    const actions = adapter.legalActions(state, actor);
    if (actions.length === 0) return { type: 'pass' };

    // §27.51: a ninth-stack (Gold/Ivory) window right after drawing — 18 treasury
    // a card, the tokens returning to stock.
    if (state.ninthStack?.awaiting) return planNinthStack(state, actor, actions);

    // §16.3: choose where the first token goes (before turn 1).
    if (state.pendingStart) {
      const starts = actions.filter((a) => a.type === 'placeStart') as Extract<Action, { type: 'placeStart' }>[];
      if (starts.length) return bestStart(state, actor, starts);
    }

    // §31.71: a pending hand-limit discard can surface in the auto astAdjustment
    // phase — take the engine's cheapest-first suggestion.
    const discard = actions.find((a) => a.type === 'chooseDiscard');
    if (discard) return discard;
    // §24.52: a stormed city may be pillaged for up to three tokens — take the
    // lot (treasury pays for cities and ships; the AI is never short of stock).
    if (state.pendingPillage?.length) {
      const pill = (actions.filter((a) => a.type === 'pillage') as Extract<Action, { type: 'pillage' }>[])
        .sort((a, b) => b.count - a.count)[0];
      if (pill) return pill;
    }
    // §26.32: a city-support reduction (can surface in the auto removeSurplus phase
    // or during Slave Revolt) — the one that ends the shortfall soonest.
    if (state.pendingSupport?.holder === actor) return { type: 'chooseCities', areas: [supportReduction(state, actor)] };
    // §19.32/§30.x: a city-selection pick (e.g. tax-revolt beneficiary) can surface
    // outside the calamity phase — take the engine's suggested pick.
    if (state.pendingPick) { const pk = actions.find((a) => a.type === 'pickAreas'); if (pk) return pk; }

    switch (state.phase) {
      case 'cityConstruction': {
        // Only build a city we can actually support: an area with a city holds
        // no tokens (§26.1), so support comes from tokens elsewhere — 2 per city
        // across all cities (§26.31) — counted after the surplus removal that
        // follows straight on (each area keeps only its population limit).
        const builds = actions.filter((a) => a.type === 'buildCity') as Extract<Action, { type: 'buildCity' }>[];
        const cities = cityCount(state, actor);
        const tokens = Object.fromEntries(Object.entries(state.areas).map(([aid, a]) => [aid, a.tokens[actor] ?? 0]));
        const supported = builds.find((b) => supportAfter(state, actor, tokens, new Set([b.area])) >= 2 * (cities + 1));
        return supported ?? { type: 'pass' };
      }
      case 'calamity': {
        // §30: choosing which of your own cities to reduce (Superstition etc.).
        if (state.pendingCityChoice?.holder === actor) {
          return { type: 'chooseCities', areas: ownCities(state, actor).sort(cityLossOrder(state, actor)).slice(0, state.pendingCityChoice.count) };
        }
        // §29.63: choosing which units to lose/cede — plan a loss from the
        // board, or take the cheapest-first default for a cession (Civil War).
        const unitChoice = actions.find((a) => a.type === 'chooseUnits') as Extract<Action, { type: 'chooseUnits' }> | undefined;
        if (unitChoice) {
          const pul = state.pendingUnitLoss!;
          return pul.mode === 'remove' ? planUnitLoss(state, actor, pul, unitChoice.grainCommit) : unitChoice;
        }
        // §30.41 Civil War: faction selection and which faction to keep, weighing
        // cities at their real worth (planCivilWarSelect / planCivilWarKeep).
        const cwSelect = actions.find((a) => a.type === 'civilWarSelect');
        if (cwSelect) return planCivilWarSelect(state) ?? cwSelect;
        const cwKeep = actions.find((a) => a.type === 'civilWarKeep');
        if (cwKeep) return planCivilWarKeep(state) ?? cwKeep;
        // §30.221/.514/.91: city selections (Treachery/Flood/Piracy) — take the
        // engine's suggested pick (self-loss = cheapest; adversarial = leaders).
        const pick = actions.find((a) => a.type === 'pickAreas');
        if (pick) return pick;
        // §29.64: directing secondary losses — take the engine's leader-targeting
        // suggestion (the strategic choice: hit the current front-runner).
        const alloc = actions.find((a) => a.type === 'allocateLoss');
        if (alloc) return alloc;
        // §29/§32.94: Monotheism conversion — grab the richest target (a city
        // beats tokens; otherwise the most tokens).
        const converts = actions.filter((a) => a.type === 'convertArea') as Extract<Action, { type: 'convertArea' }>[];
        if (converts.length > 0) return converts.slice().sort((x, y) => convertValue(state, y.area) - convertValue(state, x.area))[0]!;
        return { type: 'pass' };
      }
      case 'acquireAdvances': {
        const buys = actions.filter((a) => a.type === 'buyAdvance') as Extract<Action, { type: 'buyAdvance' }>[];
        if (buys.length === 0) return { type: 'pass' };
        // Next turn's tax comes out of stock, 2 a city (§19.1), and nothing
        // refills stock before then except treasury spent here; any shortfall
        // means revolting cities, handed to a rival (§19.31-.32).
        const me = state.players[actor]!;
        const taxShort = Math.max(0, 2 * cityCount(state, actor) - me.stock);
        const groupsShort = this.opts.epochFirst !== false && epochGroupsShort(actor, me);
        if (this.opts.saveForGroup !== false && groupsShort && taxShort === 0 && savingForGroup(me, cityCount(state, actor))) return { type: 'pass' };
        return planAdvancePurchase(me, buys.map((b) => b.advance ?? b.advances?.[0] ?? ''), taxShort, cityCount(state, actor), groupsShort) ?? buys[0]!;
      }
      case 'shipConstruction': {
        // §22.3: every ship costs upkeep each turn, so decline it (scrap) for a
        // ship that can't be used — too few of our tokens beside it to ferry, or
        // no unoccupied land in reach, e.g. on Nineveh's lake (report c2fa4b00).
        const scrap = (actions.filter((a) => a.type === 'scrapShip') as Extract<Action, { type: 'scrapShip' }>[])
          .find((a) => !shipUseful(state, actor, a.area, state.areas[a.area]?.tokens[actor] ?? 0));
        if (scrap) return scrap;
        // Build a fleet of up to 3, one ship an area (each makes one voyage), where
        // it can carry at least 3 tokens straight away (movement follows directly)
        // to land worth settling; ships finish cities overseas. Paying from treasury
        // keeps the tokens on the shore to sail, and the largest stack sails most.
        const builds = actions.filter((a) => a.type === 'buildShips') as Extract<Action, { type: 'buildShips' }>[];
        if (builds.length === 0 || shipCount(state, actor) >= 3) return { type: 'pass' };
        const levy = { treasury: 0, split: 1, area: 2 } as const;
        const best = builds
          .filter((b) => { const { area, payFrom } = b.builds[0]!; return !state.areas[area]?.ships?.[actor] && shipUseful(state, actor, area, (state.areas[area]?.tokens[actor] ?? 0) - levy[payFrom ?? 'area']); })
          .sort((x, y) => levy[x.builds[0]!.payFrom ?? 'area'] - levy[y.builds[0]!.payFrom ?? 'area']
            || (state.areas[y.builds[0]!.area]?.tokens[actor] ?? 0) - (state.areas[x.builds[0]!.area]?.tokens[actor] ?? 0))[0];
        return best ?? { type: 'pass' };
      }
      case 'movement': {
        // A nation moves once per phase (§23), so everything worth doing this
        // turn goes into ONE order set: ferrying, gathering 6 tokens onto city
        // sites, and spreading surplus into fresh land.
        const plan = planMovement(state, actor, this.opts.aggressive ?? true, this.opts.defensive ?? true);
        if (plan) return plan;

        const moves = actions.filter((a) => a.type === 'move') as Extract<Action, { type: 'move' }>[];
        if (moves.length === 0) return { type: 'pass' };
        // Otherwise spread into empty, higher-sustains land to grow population
        // (which both feeds future cities and provides their support).
        // Never walk into a rival's city or tokens this way: it moves the whole
        // stack, and an unguarded city is not "empty" — the tokens die (§24.31).
        const scored = moves.filter((m) => !rivalsIn(state, actor, m.moves[0]!.to)).map((m) => {
          const dest = m.moves[0]!.to;
          const da = state.areas[dest];
          const area = areaById.get(dest);
          const empty = !da || Object.values(da.tokens).every((n) => n === 0) ? 1 : 0;
          const sustain = area?.sustains ?? 0;
          const site = citySiteIn(state, dest) ? 2 : 0;
          return { m, score: empty * 3 + sustain + site };
        });
        scored.sort((x, y) => y.score - x.score);
        return scored[0] && scored[0].score >= 3 ? scored[0].m : { type: 'pass' };
      }
      case 'taxation': {
        // Coinage holder (§19.2): tax higher (3), to fund advances, only while
        // treasury is smaller than the stock the tax leaves behind; otherwise the
        // standard rate 2 — or 1 when stock can't pay 2 a city, since unpaid
        // cities revolt (§19.31). Tokens in treasury can't grow the population
        // or hold cities (report 062aca74: Asia sat on 27 with two cities). In
        // 128 mixed 8-nation games this beat taxing 3 whenever treasury was
        // under 40, +81 points a nation on average and 78 games to 50.
        const me = state.players[actor]!;
        const cities = Object.values(state.areas).filter((a) => a.city === actor).length;
        const rate = me.treasury < me.stock - cities * 3 ? 3 : me.stock >= cities * 2 ? 2 : 1;
        return { type: 'setTaxRate', rate };
      }
      case 'trade':
        return planTradeTurn(state, actor, ctx.rng) ?? { type: 'pass' };
      case 'populationExpansion': {
        // Place limited growth one at a time: first where it brings a city nearer
        // (on or beside an open site), then biggest-area-first (highest cap). In
        // 8-nation games this alone took points from 2551 to 2749.
        const caps = state.expansion?.caps[actor] ?? {};
        if ((state.expansion?.remaining[actor] ?? 0) > 0) {
          const openSite = (aid: string) => !state.areas[aid]?.city && citySiteIn(state, aid) && !rivalsIn(state, actor, aid);
          const beside = (aid: string) => (openSite(aid) || neighbors(state, aid).some(openSite) ? 1 : 0);
          const best = Object.entries(caps).filter(([, c]) => c > 0).sort((a, b) => beside(b[0]) - beside(a[0]) || b[1] - a[1])[0];
          if (best) return { type: 'placeTokens', placements: { [best[0]]: 1 } };
        }
        return { type: 'pass' };
      }
      default:
        return { type: 'pass' };
    }
  }
}

type Move = Extract<Action, { type: 'move' }>['moves'][number];

/** Tokens left to support cities once surplus is removed (§26.31): every area
 *  without a city keeps at most its population limit (one more with
 *  Agriculture where we're alone, §32.241). `skip` are areas about
 *  to become cities (their tokens go into the city). */
function supportAfter(state: GameState, actor: PlayerId, tokens: Record<string, number>, skip: ReadonlySet<string>): number {
  const agri = !!state.players[actor]?.advances.includes('agriculture');
  let n = 0;
  for (const [aid, t] of Object.entries(tokens)) {
    if (t <= 0 || skip.has(aid) || state.areas[aid]?.city) continue;
    const limit = (areaById.get(aid)?.sustains ?? 0) + (agri && !rivalsIn(state, actor, aid) ? 1 : 0); // §32.241
    n += Math.min(t, limit);
  }
  return n;
}

const ownCities = (state: GameState, actor: PlayerId) => Object.keys(state.areas).filter((aid) => state.areas[aid]!.city === actor);

/** Which of our cities to lose first: a city site rebuilds with 6 tokens, not
 *  12 (§25.2), and the more tokens replace the city (§26.41) the more the
 *  others are supported and the sooner it rebuilds. */
const cityLossOrder = (state: GameState, actor: PlayerId) => (x: string, y: string) =>
  (areaById.get(x)?.isCitySite ? 0 : 1) - (areaById.get(y)?.isCitySite ? 0 : 1)
  || areaLimitFor(state, y, actor) - areaLimitFor(state, x, actor);

/** §26.32: the city to reduce for support. One whose replacement tokens end the
 *  shortfall outright comes first — each reduction also frees 2 tokens of support. */
function supportReduction(state: GameState, actor: PlayerId): string {
  const sup = state.pendingSupport!;
  const short = 2 * cityCount(state, actor) + sup.lock - populationCount(state, actor);
  const ends = (aid: string) => (areaLimitFor(state, aid, actor) + 2 >= short ? 0 : 1);
  const order = cityLossOrder(state, actor);
  return [...sup.candidates].sort((x, y) => ends(x) - ends(y) || order(x, y))[0]!;
}

/** Tokens an area holds after next turn's growth (§20.1): one token becomes two,
 *  two or more gain two, even past the limit; an empty area stays empty. */
const regrown = (k: number) => k + (k === 0 ? 0 : k === 1 ? 1 : 2);

/** §29.62/.63: how to give up `u.points` of units. Tokens alone keep every city
 *  if enough remain to support them, but when they wouldn't, the shortfall
 *  reduces a city anyway (§26.31) on top of the tokens lost — so that city
 *  should go towards the loss, where it counts for up to five points and saves
 *  those tokens. Tokens go where next turn's growth replaces them. In 16 simulated
 *  games this cut support reductions by 44% and cities lost by 5%; scores barely moved. */
function planUnitLoss(state: GameState, actor: PlayerId, u: PendingUnitLoss, grainCommit?: number): Action {
  const floor = u.calamityId === 'epidemic' ? 1 : 0; // §30.612
  const held: Record<string, number> = {};
  for (const aid of u.areas ?? Object.keys(state.areas)) {
    if ((state.areas[aid]?.tokens[actor] ?? 0) > 0) held[aid] = state.areas[aid]!.tokens[actor]!;
  }
  const mine = ownCities(state, actor);
  const scope = u.areas ? new Set(u.areas) : null;
  const order = cityLossOrder(state, actor);
  const givable = mine.filter((aid) => !scope || (scope.has(aid) && !FLOOD_SAFE_SITES.has(aid))).sort(order);
  const limit = (aid: string) => areaLimitFor(state, aid, actor);
  const room = Object.values(held).reduce((t, n) => t + Math.max(0, n - floor), 0);
  const need = Math.min(Math.max(0, u.points - 4 * (grainCommit ?? 0)), room + givable.length * u.cityWorth);
  const pop = populationCount(state, actor);

  // The fewest cities given up that leave the most cities standing once the
  // support check has run, then the most tokens.
  let best = { give: 0, left: -1, tokens: -1 };
  for (let give = 0; give <= givable.length; give++) {
    if (give > 0 && (give - 1) * u.cityWorth >= need) break; // §29.63: a needless extra city
    const worth = give * u.cityWorth;
    if (need - worth > room) continue;
    let tokens = pop - Math.max(0, need - worth) + Math.min(Math.max(0, worth - need), givable.slice(0, give).reduce((t, aid) => t + Math.max(0, limit(aid) - floor), 0));
    let left = mine.length - give;
    const rest = mine.filter((aid) => !givable.slice(0, give).includes(aid)).sort((x, y) => limit(y) - limit(x));
    while (left > 0 && tokens < 2 * left) { tokens += limit(rest.shift()!); left--; }
    if (left > best.left || (left === best.left && tokens > best.tokens)) best = { give, left, tokens };
  }

  const cities = givable.slice(0, best.give);
  const cityKeep: Record<string, number> = Object.fromEntries(cities.map((aid) => [aid, floor]));
  const tokens: Record<string, number> = {};
  const after = { ...held };
  /** The token growth misses least, from an area that can spare one. */
  const cheapest = () => Object.keys(after).filter((aid) => after[aid]! > floor).map((aid) => ({ aid, cost: regrown(after[aid]!) - regrown(after[aid]! - 1) }))
    .sort((x, y) => x.cost - y.cost || after[y.aid]! - after[x.aid]!)[0];
  const take = (aid: string) => { after[aid]!--; tokens[aid] = (tokens[aid] ?? 0) + 1; };
  let owed = need - best.give * u.cityWorth;
  for (; owed > 0; owed--) take(cheapest()!.aid);
  // Each token left in a given-up city's place counts a point less (§29.62): use
  // any points over what's owed, then trade tokens that next turn's growth
  // would replace for ones that hold the site.
  for (const aid of cities) {
    while (cityKeep[aid]! < limit(aid)) {
      const gain = regrown(cityKeep[aid]! + 1) - regrown(cityKeep[aid]!);
      if (owed < 0) { owed++; cityKeep[aid]!++; continue; }
      const c = cheapest();
      if (!c || c.cost >= gain) break;
      take(c.aid); cityKeep[aid]!++;
    }
  }
  return { type: 'chooseUnits', tokens, cities, cityKeep, ...(grainCommit ? { grainCommit } : {}) };
}

/** Two-sided token fight as the engine resolves it (§24.2): alternate removals,
 *  fewest first, a Metalworking holder last (§24.24), equal sides together,
 *  until one side is gone or the total fits the limit (0 at a city). Returns
 *  the [attacker, defender] survivors. */
function fight(att: number, def: number, limit: number, attMetal: boolean, defMetal: boolean): [number, number] {
  let a = att, d = def;
  while (a > 0 && d > 0 && a + d > limit) {
    const aFirst = attMetal !== defMetal ? defMetal : a < d;
    if (attMetal === defMetal && a === d) { a--; d--; continue; }
    if (aFirst) { a--; if (a > 0 && a + d > limit) d--; }
    else { d--; if (d > 0 && a + d > limit) a--; }
  }
  return [a, d];
}

const BARBARIAN = '__barbarian__';

const rivalsIn = (state: GameState, actor: PlayerId, aid: string) => {
  const a = state.areas[aid];
  return !!a && ((!!a.city && a.city !== actor) || Object.entries(a.tokens).some(([o, n]) => o !== actor && n > 0));
};

/** Population, on top of the 2 tokens each city in play needs, at which a
 *  nation with no city site in reach puts 12 tokens into a city on open land
 *  (§25.2). It was 30, which nations averaging 26 tokens rarely reached: on
 *  about 40% of turns they built nothing, often with 12 tokens to hand (report
 *  e60eddc9). In 64 mixed games on the standard 8-nation board 18 beat 30 in
 *  all four seed sets, +76 points a nation on average and 44 games to 20; on
 *  the main board alone it was even (+25, 32 of 64). 14 was no better than 30
 *  (16 games). */
const FIELD_CITY_POP = 18;

/** The whole movement turn as one order set. Each token moves once, so the plan
 *  only ever moves tokens that started the phase in an area (`free`), while
 *  `after` tracks where everything ends up.
 *   1. Ferry spare tokens by ship to unoccupied land (ship moves go first:
 *      tokens that arrived overland may not embark, §23.51).
 *   2. Defend (when defensive) any city a rival could storm this turn.
 *   3. Gather 6 tokens onto as many city sites as population can support
 *      (6 per city + 2 per city in play, §25.2/§26.31), or 12 onto open land
 *      when there is no site to use and population is large.
 *   4. Attack (when aggressive): storm rival cities we can take while our own
 *      cities stay supported, throw surplus — tokens surplus removal would
 *      take anyway (§26.1) — at rival tokens on land we can clear, and clear
 *      Barbarians off land with regular tokens too.
 *   5. Spread the remaining surplus into empty land, toward city sites further
 *      off, then into our own areas with room. */
function planMovement(state: GameState, actor: PlayerId, aggressive: boolean, defensive: boolean): Action | null {
  const free: Record<string, number> = {};
  for (const [aid, a] of Object.entries(state.areas)) {
    const t = a.tokens[actor] ?? 0;
    if (t > 0 && !areaById.get(aid)?.isWater) free[aid] = t;
  }
  const after: Record<string, number> = { ...free };
  const moves: Move[] = [];
  const shift = (from: string, to: string, count: number, byShip = false) => {
    if (count <= 0) return;
    free[from] = (free[from] ?? 0) - count;
    after[from] = (after[from] ?? 0) - count;
    after[to] = (after[to] ?? 0) + count;
    const last = moves[moves.length - 1];
    if (!byShip && last && !last.byShip && last.from === from && last.to === to) last.count += count;
    else moves.push(byShip ? { from, to, count, byShip: true } : { from, to, count });
  };
  // Population limits as surplus removal applies them: Agriculture adds one
  // where we're alone (§32.241) — and a contested area, the only place a fight
  // happens, keeps its printed limit, as the rule says for conflicts.
  const agri = state.players[actor]!.advances.includes('agriculture');
  const sustains = (aid: string) => (areaById.get(aid)?.sustains ?? 0) + (agri && !rivalsIn(state, actor, aid) ? 1 : 0);
  const land = (aid: string) => neighbors(state, aid).filter((n) => !areaById.get(n)?.isWater);
  const targets = new Set<string>(); // city sites being filled this turn

  // Ships (§23.51): each makes one voyage a turn, landing up to 5 tokens.
  const sailed = new Set<string>(); // areas whose ship has made its voyage this turn
  const p = state.players[actor]!;
  const range = 4 + (p.advances.includes('clothmaking') ? 1 : 0);
  const astro = p.advances.includes('astronomy');
  const reach = new Map<string, Set<string>>(); // from each of our fleets
  for (const [aid, a] of Object.entries(state.areas)) if ((a.ships?.[actor] ?? 0) > 0) reach.set(aid, navalDestinations(state, aid, range, astro));

  const metal = (id: string) => !!state.players[id]?.advances.includes('metalworking');
  const eng = (id: string) => !!state.players[id]?.advances.includes('engineering');
  /** Tokens a nation needs to storm a city of `def` (§24.31/§24.35). */
  const toStorm = (att: string, def: string) => (eng(att) && !eng(def) ? 6 : eng(def) && !eng(att) ? 8 : 7);

  // 2. Defence (§24.41: defenders must be beaten before a city can be stormed).
  // A city a rival could storm this turn gets just enough defenders that too
  // few attackers would survive to assault it. Defenders are lost to surplus
  // removal afterwards (a city area holds no tokens, §26.1), so only the
  // cheapest sufficient defence goes in, from neighbours that keep a token.
  if (defensive) {
    const acted = new Set(state.actedThisPhase);
    for (const [aid, a] of Object.entries(state.areas)) {
      if (a.city !== actor) continue;
      const donors = land(aid).filter((n) => !state.areas[n]?.city && (free[n] ?? 0) > 1);
      let need = 0;
      for (const foe of Object.keys(state.players)) {
        if (foe === actor) continue;
        // Tokens already in the city, plus — if the rival has yet to move —
        // what it could bring from next door (keeping one in each area).
        const threat = (a.tokens[foe] ?? 0) + (acted.has(foe) ? 0
          : land(aid).reduce((t, n) => t + Math.max(0, (state.areas[n]?.tokens[foe] ?? 0) - 1), 0));
        const req = toStorm(foe, actor);
        if (threat < req) continue;
        let d = after[aid] ?? 0;
        while (d < 8 && fight(threat, d, 0, metal(foe), metal(actor))[0] >= req) d++;
        need = Math.max(need, d - (after[aid] ?? 0));
      }
      const spare = donors.reduce((t, n) => t + free[n]! - 1, 0);
      if (need <= 0 || need > 5 || spare < need) continue;
      const snapFree = { ...free }, snapAfter = { ...after }, snapMoves = moves.map((m) => ({ ...m }));
      donors.sort((x, y) => ((after[y] ?? 0) - sustains(y)) - ((after[x] ?? 0) - sustains(x)));
      let left = need;
      for (const n of donors) { if (left <= 0) break; const k = Math.min(left, free[n]! - 1); shift(n, aid, k); left -= k; }
      if (supportAfter(state, actor, after, targets) >= 2 * cityCount(state, actor)) { free[aid] = 0; continue; }
      Object.assign(free, snapFree); for (const k of Object.keys(after)) after[k] = snapAfter[k] ?? 0;
      moves.length = 0; moves.push(...snapMoves);
    }
  }

  // 3. Cities: gather 6 tokens onto as many printed city sites as population can
  // support (6 to build + 2 support per city), from the site, its neighbours and
  // ships in range. Sailing to sites took 8-nation games from 2210 to 2551 points.
  // Failing any site, a large population may build on open land with 12 (§25.2).
  const pop = populationCount(state, actor);
  const cities = cityCount(state, actor);
  const open = (aid: string) => !targets.has(aid) && !areaById.get(aid)?.isWater && !state.areas[aid]?.city && !rivalsIn(state, actor, aid);
  /** Fleets that can reach `site`, and what each can land while leaving a token behind. */
  const fleetsTo = (site: string) => [...reach.keys()].filter((x) => reach.get(x)!.has(site) && !sailed.has(x) && !targets.has(x) && x !== site
    && !land(site).includes(x) && (free[x] ?? 0) > 1);
  const cargo = (x: string) => Math.min(5, free[x]! - 1);
  const gatherable = (site: string) => (after[site] ?? 0) + land(site).reduce((t, n) => t + (targets.has(n) ? 0 : Math.max(0, free[n] ?? 0)), 0)
    + fleetsTo(site).reduce((t, x) => t + cargo(x), 0);
  const areaIds = [...new Set([...Object.keys(state.areas), ...Object.keys(after)])];
  /** Tentatively gather `need` tokens onto `site`; keep it only if the cities
   *  planned so far stay supported, else roll back. */
  const tryGather = (site: string, need: number): boolean => {
    const snapFree = { ...free }, snapAfter = { ...after }, snapMoves = moves.map((m) => ({ ...m }));
    const snapSailed = new Set(sailed);
    const donors = land(site).filter((n) => !targets.has(n) && (free[n] ?? 0) > 0)
      .sort((x, y) => ((after[y] ?? 0) - sustains(y)) - ((after[x] ?? 0) - sustains(x)));
    for (const n of donors) {
      const short = need - (after[site] ?? 0);
      if (short <= 0) break;
      shift(n, site, Math.min(short, free[n]!));
    }
    for (const x of fleetsTo(site).sort((a, b) => ((after[b] ?? 0) - sustains(b)) - ((after[a] ?? 0) - sustains(a)))) {
      const short = need - (after[site] ?? 0);
      if (short <= 0) break;
      shift(x, site, Math.min(short, cargo(x)), true);
      sailed.add(x);
    }
    if ((after[site] ?? 0) >= need && supportAfter(state, actor, after, new Set([...targets, site])) >= 2 * (cities + targets.size + 1)) {
      targets.add(site); free[site] = 0; // its tokens stay to build the city
      return true;
    }
    sailed.clear(); for (const x of snapSailed) sailed.add(x);
    Object.assign(free, snapFree); for (const k of Object.keys(after)) after[k] = snapAfter[k] ?? 0;
    moves.length = 0; moves.push(...snapMoves);
    return false;
  };
  while (targets.size < p.citiesAvailable && pop >= 8 * (targets.size + 1) + 2 * cities) {
    const sites = areaIds.filter((aid) => open(aid) && citySiteIn(state, aid) && gatherable(aid) >= 6)
      .sort((x, y) => (after[y] ?? 0) - (after[x] ?? 0));
    if (!sites.some((site) => tryGather(site, 6))) break;
  }
  if (targets.size === 0 && p.citiesAvailable > 0 && pop >= FIELD_CITY_POP + 2 * cities) {
    const fields = areaIds.filter((aid) => open(aid) && !citySiteIn(state, aid) && gatherable(aid) >= 12)
      .sort((x, y) => (after[y] ?? 0) - (after[x] ?? 0));
    fields.some((aid) => tryGather(aid, 12));
  }

  // 4. Attacks. Rivals are everyone else — other nations, human or AI, plus
  // Barbarians and Pirates.
  if (aggressive) {
    const stormed = new Set<string>();
    const leader = (id: string) => (state.players[id] ? cityCount(state, id) * 10 + state.players[id]!.astSpace : 0);
    // City storms (§24.3): the cheapest force that still takes the city, drawn
    // from neighbours that each keep a token (and from ships in range), while
    // our own cities stay supported.
    const rivalCities = areaIds.filter((aid) => {
      const a = state.areas[aid];
      return !!a?.city && a.city !== actor && Object.entries(a.tokens).every(([o, n]) => o === a.city || n <= 0);
    }).sort((x, y) => leader(state.areas[y]!.city!) - leader(state.areas[x]!.city!));
    for (const aid of rivalCities) {
      if (stormed.size >= 2) break;
      const def = state.areas[aid]!.city!;
      const pirate = !state.players[def];
      const required = pirate ? (eng(actor) ? 6 : 7) : toStorm(actor, def);
      // A nation that moves after us can still bring in tokens from next door
      // (keeping one in each area), so beat those too: in one 8-nation game 5 of
      // 6 storms that ignored them failed, and all 29 others came off (report
      // 0603c11c). With the calamity tracking in mayReturnOurCalamity this scored
      // even over 64 mixed games (-7 points a nation, standard error 42).
      const reserve = !pirate && state.activeOrder.indexOf(def) > state.activeOrder.indexOf(actor)
        ? land(aid).reduce((t, n) => t + (state.areas[n]?.city ? 0 : Math.max(0, (state.areas[n]?.tokens[def] ?? 0) - 1)), 0) : 0;
      const defenders = (state.areas[aid]!.tokens[def] ?? 0) + reserve;
      // Defending tokens fight first (§24.41); enough must survive to assault.
      let force = required;
      while (force < 20 && fight(force, defenders, 0, metal(actor), metal(def))[0] < required) force++;
      const donors = land(aid).filter((n) => !targets.has(n) && !state.areas[n]?.city && (free[n] ?? 0) > 1);
      // Ships within range can land up to 5 more each (§23.51) to make up the force.
      const fleets = Object.keys(state.areas).filter((x) => (state.areas[x]!.ships?.[actor] ?? 0) > 0 && !sailed.has(x)
        && !donors.includes(x) && (free[x] ?? 0) > 1 && navalDestinations(state, x, range, astro).has(aid));
      const landSpare = donors.reduce((t, n) => t + free[n]! - 1, 0);
      const spare = landSpare + fleets.reduce((t, x) => t + Math.min(5, free[x]! - 1), 0);
      if (spare < force || pop < force + 4 + 2 * (cities + targets.size)) continue;
      const snapFree = { ...free }, snapAfter = { ...after }, snapMoves = moves.map((m) => ({ ...m }));
      const snapSailed = new Set(sailed);
      donors.sort((x, y) => ((after[y] ?? 0) - sustains(y)) - ((after[x] ?? 0) - sustains(x)));
      for (const n of donors) { const short = force - (after[aid] ?? 0); if (short <= 0) break; shift(n, aid, Math.min(short, free[n]! - 1)); }
      for (const x of fleets) { const short = force - (after[aid] ?? 0); if (short <= 0) break; shift(x, aid, Math.min(short, 5, free[x]! - 1), true); sailed.add(x); }
      if (supportAfter(state, actor, after, targets) >= 2 * (cities + targets.size)) { stormed.add(aid); free[aid] = 0; continue; }
      sailed.clear(); for (const x of snapSailed) sailed.add(x);
      Object.assign(free, snapFree); for (const k of Object.keys(after)) after[k] = snapAfter[k] ?? 0;
      moves.length = 0; moves.push(...snapMoves);
    }
    // Land fights (§24.2): clear a rival's tokens off land worth holding.
    // Against nations, only with surplus — tokens surplus removal would take
    // anyway (§26.1). Barbarians stay put until someone clears them, blocking
    // the land, so against them regular tokens go in too (each donor keeps
    // one) while our cities stay supported (report 39184c86).
    let barbFights = 0;
    for (const aid of areaIds) {
      const a = state.areas[aid];
      if (!a || a.city || areaById.get(aid)?.isWater || sustains(aid) < 1) continue;
      const foes = Object.entries(a.tokens).filter(([o, n]) => o !== actor && n > 0);
      if (foes.length !== 1) continue;
      const [foe, r] = foes[0]!;
      const barbarian = foe === BARBARIAN;
      if (barbarian && barbFights >= 2) continue;
      const surplus = (n: string) => Math.max(0, Math.min(free[n] ?? 0, (after[n] ?? 0) - sustains(n)));
      const usable = (n: string) => (barbarian ? Math.max(0, (free[n] ?? 0) - 1, surplus(n)) : surplus(n));
      const donors = land(aid).filter((n) => !targets.has(n) && !stormed.has(n) && !state.areas[n]?.city && usable(n) > 0)
        .sort((x, y) => surplus(y) - surplus(x));
      const pool = donors.reduce((t, n) => t + usable(n), 0);
      let force = 0;
      for (let f = 1; f <= pool; f++) { const [mine, theirs] = fight(f, r, sustains(aid), metal(actor), metal(foe)); if (theirs === 0 && mine > 0) { force = f; break; } }
      if (!force) continue;
      const snapFree = { ...free }, snapAfter = { ...after }, snapMoves = moves.map((m) => ({ ...m }));
      for (const n of donors) { const short = force - (after[aid] ?? 0); if (short <= 0) break; shift(n, aid, Math.min(short, usable(n))); }
      if (!barbarian || supportAfter(state, actor, after, targets) >= 2 * (cities + targets.size)) {
        free[aid] = 0; if (barbarian) barbFights++;
        continue;
      }
      Object.assign(free, snapFree); for (const k of Object.keys(after)) after[k] = snapAfter[k] ?? 0;
      moves.length = 0; moves.push(...snapMoves);
    }
  }

  // Ships left over carry tokens to fresh land overseas — never to a city of
  // ours: a city holds no tokens, so all that land there are lost (§26.1). An
  // own city looked like the best empty site going, and Thrace threw away
  // up to seven tokens a turn that way (report 0eb57050). In 96 mixed 8-nation
  // games this beat the AI without it by 273 points a nation on the main board
  // alone (35 games of 48) and 137 on the standard board (31 of 48).
  for (const [aid, a] of Object.entries(state.areas)) {
    if ((a.ships?.[actor] ?? 0) <= 0 || sailed.has(aid) || (free[aid] ?? 0) < 3) continue;
    let best: string | null = null, bestScore = 0;
    for (const to of overseas(state, aid, range, astro)) {
      const area = areaById.get(to);
      if (!area || area.isWater || (after[to] ?? 0) > 0 || state.areas[to]?.city || rivalsIn(state, actor, to)) continue;
      const score = area.sustains + (citySiteIn(state, to) ? 3 : 0);
      if (score > bestScore) { bestScore = score; best = to; }
    }
    if (best) { shift(aid, best, Math.min(5, free[aid]! - 2), true); sailed.add(aid); }
  }

  // March surplus toward an open city site that is out of reach this turn, so
  // the tokens can be gathered onto it next turn — and, when aggressive, toward
  // rival cities, massing in our areas beside them for a later storm.
  const dist = new Map<string, number>();
  let ring = areaIds.filter((aid) => (open(aid) && citySiteIn(state, aid))
    || (aggressive && !!state.areas[aid]?.city && state.areas[aid]!.city !== actor));
  for (const aid of ring) dist.set(aid, 0);
  for (let d = 1; d <= 3 && ring.length; d++) {
    const next: string[] = [];
    for (const aid of ring) for (const n of land(aid)) if (!dist.has(n) && !rivalsIn(state, actor, n)) { dist.set(n, d); next.push(n); }
    ring = next;
  }

  // 5. Surplus: seed empty land (one token each), march toward city sites, then
  // top up our own areas that are below their limit. Surplus left where it is
  // goes back to stock at surplus removal (§26.1), and next turn's tax is paid
  // from stock, 2 a city (§19.1), before anything else refills it — unpaid
  // cities revolt to a rival (§19.31). So spread only what stock can spare,
  // counting from treasury only what the ninth stack is sure to turn back into
  // stock (18 a card, §27.51): an advance may be out of reach. With all 8 nations
  // playing it, over 8 seeds, this and the over-limit buy below took revolted cities
  // from 164 to 64; counting no treasury at all cost points (2279 vs 2341).
  const refillable = (state.trade.stacks[9]?.length ?? 0) > 0 ? 18 * Math.floor(p.treasury / 18) : 0;
  const surplusNow = Object.keys(after).reduce((t, aid) =>
    t + (targets.has(aid) || state.areas[aid]?.city ? 0 : Math.max(0, (after[aid] ?? 0) - sustains(aid))), 0);
  let spreadable = Math.max(0, p.stock + 6 * targets.size + refillable + surplusNow - 2 * (cities + targets.size) - 2);
  const spread = (from: string, to: string, k: number) => { const n = Math.min(k, spreadable); if (n > 0) { shift(from, to, n); spreadable -= n; } };
  const besideSite = (aid: string) => (open(aid) && citySiteIn(state, aid)) || land(aid).some((n) => open(n) && citySiteIn(state, n)) ? 1 : 0;
  for (const pass of ['seed', 'march', 'fill'] as const) {
    for (const aid of Object.keys(free)) {
      if (targets.has(aid) || state.areas[aid]?.city) continue;
      for (const n of land(aid).sort((x, y) => besideSite(y) - besideSite(x))) {
        const excess = Math.min(free[aid] ?? 0, (after[aid] ?? 0) - sustains(aid));
        if (excess <= 0) break;
        if (targets.has(n) || state.areas[n]?.city || rivalsIn(state, actor, n) || sustains(n) <= 0) continue;
        if (pass === 'seed' && (after[n] ?? 0) === 0) spread(aid, n, 1);
        else if (pass === 'march' && (dist.get(aid) ?? 0) >= 2 && dist.get(n) === dist.get(aid)! - 1) spread(aid, n, excess);
        else if (pass === 'fill' && (after[n] ?? 0) > 0) spread(aid, n, Math.min(excess, sustains(n) - (after[n] ?? 0)));
      }
    }
  }

  return moves.length ? { type: 'move', moves } : null;
}

// ---- Civil War ----------------------------------------------------------
//
// §30.41: the victim picks 15+ unit points for the first faction, the
// beneficiary adds 20, and the victim keeps either faction; the beneficiary
// annexes the other. The engine's defaults counted a city as its 5 unit points,
// so a victim kept whichever faction had more points: a human beneficiary filled
// the first faction with tokens, the victim kept that pile, and every city went
// to the human. And an AI beneficiary grabbed the cities for the first faction,
// which the victim then kept (report 82b2876f: Asia annexed 4 points). Counting
// a city as 10 tokens, the victim keeps the faction worth more, the beneficiary
// balances the two (it gets the lesser), and the victim picks expecting that.
// In 64 mixed 8-nation games: +35 and +61 points a nation, games even.

/** A city's worth in tokens when weighing Civil War factions: it costs 6 to 12
 *  tokens to build and brings a trade card every turn. */
const CIVIL_WAR_CITY_WORTH = 10;
const cwValue = (t: number, c: number) => t + CIVIL_WAR_CITY_WORTH * c;
type CwInv = { tokens: Record<string, number>; cities: string[] };
const cwCount = (u: CwInv) => ({ t: Object.values(u.tokens).reduce((a, b) => a + b, 0), c: u.cities.length });
function cwInventory(state: GameState, victim: PlayerId, minus?: CwInv): CwInv {
  const tokens: Record<string, number> = {}; const cities: string[] = [];
  for (const [aid, a] of Object.entries(state.areas)) {
    const n = (a.tokens[victim] ?? 0) - (minus?.tokens[aid] ?? 0);
    if (n > 0) tokens[aid] = n;
    if (a.city === victim && !minus?.cities.includes(aid)) cities.push(aid);
  }
  return { tokens, cities };
}
/** Ways to make exactly `pts` unit points from t tokens and c cities: [cities, tokens]. */
function cwSplits(pts: number, t: number, c: number): [number, number][] {
  const out: [number, number][] = [];
  for (let k = 0; k <= c; k++) { const n = pts - 5 * k; if (n >= 0 && n <= t) out.push([k, n]); }
  return out;
}
/** The beneficiary's best completion of the first faction: it gets whichever
 *  faction the victim doesn't keep, so it balances their worth. */
function cwBestAdd(f1: { t: number; c: number }, rest: { t: number; c: number }, pts: number): [number, number] | null {
  let best: [number, number] | null = null, bv = -Infinity;
  for (const [k, n] of cwSplits(pts, rest.t, rest.c)) {
    const v = Math.min(cwValue(f1.t + n, f1.c + k), cwValue(rest.t - n, rest.c - k));
    if (v > bv) { bv = v; best = [k, n]; }
  }
  return best;
}
function cwPick(inv: CwInv, k: number, n: number): { tokens: Record<string, number>; cities: string[] } {
  const tokens: Record<string, number> = {}; let need = n;
  for (const [aid, m] of Object.entries(inv.tokens)) { const x = Math.min(need, m); if (x > 0) { tokens[aid] = x; need -= x; } }
  return { tokens, cities: inv.cities.slice(0, k) };
}
function planCivilWarSelect(state: GameState): Action | null {
  const cw = state.pendingCivilWar; if (!cw) return null;
  if (cw.stage === 'victimSelect') {
    const inv = cwInventory(state, cw.victim); const all = cwCount(inv);
    let best: [number, number] | null = null, bv = -Infinity;
    for (const [k, n] of cwSplits(cw.victimPoints, all.t, all.c)) {
      const f1 = { t: n, c: k }, rest = { t: all.t - n, c: all.c - k };
      const add = cwBestAdd(f1, rest, cw.beneficiaryPoints); if (!add) continue;
      const v = Math.max(cwValue(f1.t + add[1], f1.c + add[0]), cwValue(rest.t - add[1], rest.c - add[0]));
      if (v > bv) { bv = v; best = [k, n]; }
    }
    return best ? { type: 'civilWarSelect', ...cwPick(inv, best[0], best[1]) } : null;
  }
  if (cw.stage === 'beneficiarySelect') {
    const inv = cwInventory(state, cw.victim, cw.faction1);
    const add = cwBestAdd(cwCount(cw.faction1), cwCount(inv), cw.beneficiaryPoints);
    return add ? { type: 'civilWarSelect', ...cwPick(inv, add[0], add[1]) } : null;
  }
  return null;
}
function planCivilWarKeep(state: GameState): Action | null {
  const cw = state.pendingCivilWar; if (!cw?.faction2) return null;
  const a = cwCount(cw.faction1), b = cwCount(cw.faction2);
  return { type: 'civilWarKeep', faction: cwValue(a.t, a.c) >= cwValue(b.t, b.c) ? 1 : 2 };
}

// ---- Ninth stack -----------------------------------------------------------

/** Buy Gold/Ivory from the ninth stack (§27.51). Treasury piles up once the
 *  cheap advances are bought, and with 47 or 55 tokens in all a big treasury
 *  starves stock — next turn's tax (2 a city from stock, §19.1) then falls short
 *  and cities revolt to a rival (§19.31-.32). Each card bought puts 18 tokens
 *  back in stock. So buy enough to cover that tax, even past the 8-card hand
 *  limit (§31.71, only applied after advances, and a discard costs less than a
 *  city); otherwise one card to grow a Gold or Ivory set already in hand (sets
 *  score n² × 9; a lone random card is worth only 9 of the 18 paid), within it. */
function planNinthStack(state: GameState, actor: PlayerId, actions: Action[]): Action {
  const p = state.players[actor]!;
  const offered = actions.filter((a) => a.type === 'buyTradeCard') as Extract<Action, { type: 'buyTradeCard' }>[];
  const most = offered.reduce((m, a) => Math.max(m, a.count), 0);
  const held = Object.entries(p.hand).reduce((t, [c, k]) => t + (isCal(c) ? 0 : k), 0);
  const room = Math.max(0, 8 - held);
  const taxShort = Math.max(0, 2 * cityCount(state, actor) - p.stock);
  const growing = (p.hand['gold'] ?? 0) + (p.hand['ivory'] ?? 0) > 0;
  const want = taxShort > 0 ? Math.ceil(taxShort / 18) : growing && p.treasury >= 18 ? 1 : 0;
  const count = Math.min(want, most, taxShort > 0 ? most : room);
  return count > 0 ? { type: 'buyTradeCard', count } : { type: 'pass' };
}

// ---- Advances --------------------------------------------------------------// ---- Advances --------------------------------------------------------------

/** Extra weight for advances whose effect is worth more than their price:
 *  Agriculture's +1 population limit in every area held alone (§32.241) feeds
 *  every city and trade card after it — "the most important card" for a
 *  nation short of land, per the rulebook's strategy notes. */
const ADVANCE_BONUS: Record<string, number> = { agriculture: 3 };

/** Extra weight for advances that soften the calamities costing the AI the most
 *  cities in simulated games: Earthquake (Engineering reduces the city instead
 *  of destroying it, §30.213), Superstition (Deism 1 city, Enlightenment none,
 *  §30.322), Epidemic (Medicine halves it, §30.61), Slave Revolt (Enlightenment,
 *  §30.42) and Iconoclasm/Civil Disorder (Law, §30.712/§30.81). Scaled by how
 *  many cities there are to lose. In 16 mixed 8-nation games this weighting won
 *  12 to 4 over the same AI without it; weighting it 2.5x crowded out
 *  Agriculture and did worse. */
const CALAMITY_GUARD: Record<string, number> = { engineering: 2, medicine: 1.5, deism: 1, enlightenment: 1.5, law: 1 };

/** Epidemic is the calamity that costs the AI the most cities (about 4 a game
 *  in all-AI play; Medicine halves the loss, §30.61), and Earthquake and Flood
 *  are softened by Engineering (§30.213, §30.515). The small guard above left
 *  both waiting behind every advance that opens a new colour group, so Medicine
 *  came at turn 29 on average. Once there are three cities to lose, they rank
 *  with a new colour group instead and are bought as soon as they're
 *  affordable (Medicine by turn 25, Engineering by 20). In 64 mixed 8-nation
 *  games this beat the AI without it in all four seed sets, +65 points a nation
 *  on average and 36 games to 28; Medicine alone was mixed. */
const CITY_SAVERS = new Set(['engineering', 'medicine']);

/** Strong players rank a card by the credits it gives toward cards not yet
 *  owned against its cost (report dbaad59a): Pottery and Cloth Making each
 *  give 80 points of credit for 45, so they pay for themselves over the next
 *  purchases. Added to the face-value-per-point term at twice its weight. In
 *  64 mixed 8-nation games this beat the AI without it in all four seed sets,
 *  +113 points a nation on average and 39 games to 25; at equal weight it was
 *  smaller and mixed. */
const CREDIT_GIVEN_WEIGHT = 2;

/** Credit `id` would give toward the advances the player doesn't own yet,
 *  per point of its cost (§31.5). */
function creditGivenRatio(id: string, owned: string[]): number {
  let given = 0;
  for (const t of advanceById.keys()) if (t !== id && !owned.includes(t)) given += creditTowards([id], t);
  return given / Math.max(1, advanceById.get(id)?.cost ?? 1);
}

/** A new colour group outranks everything, Medicine and Engineering included,
 *  while the A.S.T. marker stands at the edge of an epoch that needs more
 *  groups than the nation holds (§33.2): each turn spent frozen there is a
 *  space, 100 points, lost for good. In report ba3b47b6 Crete sat seven turns
 *  short of Civics and bought Engineering, then Medicine, with Literacy
 *  affordable both times. */
const EPOCH_GROUP_WEIGHT = 3000;

/** True when the player's next A.S.T. space opens an epoch whose colour-group
 *  entry requirement it doesn't meet yet (§33.2): buying now, before the A.S.T.
 *  step, avoids the freeze. In 64 mixed 8-nation games this beat the AI without
 *  it in all four seed sets, +30 points a nation on average and 38 games to 26;
 *  starting three spaces early did no better. */
function epochGroupsShort(actor: string, p: { advances: string[]; astSpace: number; epoch: string }): boolean {
  const i = epochs.findIndex((e) => e.id === p.epoch);
  const next = epochs[i + 1];
  if (!next?.requirements.cardGroups) return false;
  const start = (astTrackFor(actor).epochStart as Record<string, number>)[next.id];
  if (start === undefined || start - p.astSpace > 1) return false;
  return cardGroupsHeld(p.advances).size < next.requirements.cardGroups;
}

/** Most points short of a missing colour group's cheapest card that are worth
 *  waiting a turn for. */
const SAVE_FOR_GROUP_GAP = 30;

/** True when a nation held up at an epoch for want of a colour group (see
 *  epochGroupsShort) can't buy that colour now but is within SAVE_FOR_GROUP_GAP
 *  of it: better to keep the cards than spend them on a colour it already has.
 *  In report 6175053d Assyria, frozen without a Civics card, was about 8 points
 *  short of Literacy, bought Deism, and was still frozen turns later. In 64
 *  mixed 8-nation games this beat the AI without it in all four seed sets, +89
 *  points a nation on average and 38 games to 26. */
function savingForGroup(p: { advances: string[]; advancesThisTurn?: string[]; hand: Record<string, number>; treasury: number; grainLockedThisTurn?: number }, cities: number): boolean {
  if (cities < 3) return false;
  const groups = cardGroupsHeld(p.advances);
  const eligible = p.advances.filter((a) => !(p.advancesThisTurn ?? []).includes(a));
  const hand = Object.fromEntries(Object.entries(p.hand).filter(([c, n]) => !isCal(c) && n > 0));
  if (hand['grain']) hand['grain'] -= p.grainLockedThisTurn ?? 0;
  const budget = handValue(hand) + p.treasury;
  const price = Math.min(...[...advanceById.values()]
    .filter((a) => !p.advances.includes(a.id) && (a.prerequisites ?? []).every((x) => eligible.includes(x)) && a.groups.some((g) => !groups.has(g)))
    .map((a) => Math.max(0, a.cost - creditTowards(eligible, a.id))));
  return budget < price && price - budget <= SAVE_FOR_GROUP_GAP;
}

/** One pooled purchase (§31): a basket of advances and the cheapest way to pay.
 *  Excess card value is lost (§31.58) and a commodity set is worth n² × value,
 *  so the AI pays with whole sets — splitting one throws value away — choosing
 *  the sets that overpay least, and makes up the rest exactly from treasury. */
function planAdvancePurchase(p: { advances: string[]; advancesThisTurn?: string[]; hand: Record<string, number>; treasury: number; grainLockedThisTurn?: number }, candidates: string[], taxShort = 0, cities = 0, groupsShort = false): Action | null {
  // Spendable cards: commodities only, minus Grain locked against Famine (§30.312).
  const hand: Record<string, number> = {};
  for (const [c, n] of Object.entries(p.hand)) if (!isCal(c) && n > 0) hand[c] = n;
  if (hand['grain']) { hand['grain'] -= p.grainLockedThisTurn ?? 0; if (hand['grain'] <= 0) delete hand['grain']; }
  // §31.53: cards bought earlier this turn give no credit yet.
  const eligible = p.advances.filter((a) => !(p.advancesThisTurn ?? []).includes(a));
  const net = (id: string) => Math.max(0, (advanceById.get(id)?.cost ?? Infinity) - creditTowards(eligible, id));
  const budget = handValue(hand) + p.treasury;

  // Basket: best first — the most new colour groups (A.S.T. entry needs them,
  // §33; two-colour Mysticism beats one-colour Pottery, reports 2542b4ad and
  // 06164e25), then the most face value per point actually paid — while the
  // budget lasts.
  const basket: string[] = [];
  const groups = cardGroupsHeld(p.advances);
  let need = 0;
  const pool = candidates.filter((id) => advanceById.has(id));
  while (pool.length) {
    pool.sort((x, y) => score(y) - score(x));
    const pick = pool.shift()!;
    if (need + net(pick) > budget) continue;
    basket.push(pick); need += net(pick);
    for (const g of advanceById.get(pick)!.groups) groups.add(g);
  }
  function score(id: string): number {
    const adv = advanceById.get(id)!;
    // Deism adds nothing once Enlightenment is held (§30.322: not cumulative).
    const guard = id === 'deism' && p.advances.includes('enlightenment') ? 0 : CALAMITY_GUARD[id] ?? 0;
    return (groupsShort ? EPOCH_GROUP_WEIGHT : 1000) * adv.groups.filter((g) => !groups.has(g)).length + adv.cost / Math.max(1, net(id)) + (ADVANCE_BONUS[id] ?? 0)
      + guard * Math.min(1, cities / 3) + (cities >= 3 && CITY_SAVERS.has(id) ? 1000 : 0)
      + CREDIT_GIVEN_WEIGHT * creditGivenRatio(id, p.advances);
  }
  if (basket.length === 0) return null;

  // Payment: the subset of whole sets that, with treasury, covers `need` while
  // overpaying least; ties keep more treasury — unless stock is short for next
  // turn's tax, when spending treasury (which returns to stock) comes first.
  const sets = Object.keys(hand).map((c) => ({ c, v: commoditySetValue(c, hand[c]!) }));
  const refill = Math.min(taxShort, need, p.treasury);
  let best: { mask: number; short: number; waste: number; treasury: number } | null = null;
  for (let mask = 0; mask < 1 << sets.length; mask++) {
    let v = 0;
    sets.forEach((x, i) => { if (mask & (1 << i)) v += x.v; });
    const treasury = Math.max(0, need - v);
    if (treasury > p.treasury) continue;
    const short = Math.max(0, refill - treasury);
    const waste = Math.max(0, v - need);
    if (!best || short < best.short || (short === best.short && (waste < best.waste || (waste === best.waste && treasury < best.treasury)))) best = { mask, short, waste, treasury };
  }
  if (!best) return null;
  const spendCommodities: Record<string, number> = {};
  sets.forEach((x, i) => { if (best!.mask & (1 << i)) spendCommodities[x.c] = hand[x.c]!; });
  return basket.length === 1
    ? { type: 'buyAdvance', advance: basket[0]!, spendCommodities, spendTreasury: best.treasury }
    : { type: 'buyAdvance', advances: basket, spendCommodities, spendTreasury: best.treasury };
}

// ---- Trade ----------------------------------------------------------------

/** Worth of a Monotheism conversion target: a city is worth a lot; otherwise the
 *  token count. */
function convertValue(state: GameState, aid: string): number {
  const a = state.areas[aid];
  if (!a) return 0;
  const cityBonus = a.city && a.city in state.players ? 12 : 0;
  const tokens = Object.entries(a.tokens).filter(([o]) => o in state.players).reduce((m, [, n]) => Math.max(m, n), 0);
  return cityBonus + tokens;
}

const isCal = (c: string) => c.startsWith('calamity:');
const isTradableCal = (c: string) => isCal(c) && calamityById.get(c.slice(9))?.tradable === true;
const commValue = (c: string) => commodityById.get(c)?.value ?? 0;

/** Hand entries that may be offered in trade (commodities + tradable calamities). */
function givable(hand: Record<string, number>): [string, number][] {
  return Object.entries(hand).filter(([c, n]) => n > 0 && (!isCal(c) || isTradableCal(c)));
}
function totalGivable(hand: Record<string, number>): number {
  return givable(hand).reduce((s, [, n]) => s + n, 0);
}
/** The commodity the player most wants more of: the one whose set value grows the
 *  most from one more card (§28.51 — a set is n²×value, so the marginal gain is
 *  (2n+1)×value). This favours valuable commodities and near-complete sets, rather
 *  than just whatever you hold the most cheap cards of (e.g. ochre/hides). */
function topCommodity(hand: Record<string, number>): string | null {
  let best: string | null = null, bestGain = 0;
  for (const [c, n] of Object.entries(hand)) {
    if (isCal(c) || n <= 0) continue;
    const gain = commoditySetValue(c, n + 1) - commoditySetValue(c, n);
    if (gain > bestGain) { bestGain = gain; best = c; }
  }
  return best;
}
/** Cheapest commodity cards (as ids, with repeats), excluding `except`. */
function cheapCommodities(hand: Record<string, number>, except: Set<string>): string[] {
  const out: string[] = [];
  for (const [c, n] of Object.entries(hand)) if (!isCal(c) && !except.has(c)) for (let i = 0; i < n; i++) out.push(c);
  return out.sort((a, b) => commValue(a) - commValue(b));
}

/** What a slipped-in calamity is claimed to be (claims are non-binding, so the
 *  bluff is legal): the card an honest bundle would have held in its place — our
 *  next-cheapest spare, if it's no better than the named cards — else the
 *  cheapest commodity the bundle doesn't name. Never the card we ask for: "3
 *  Hides and an Ochre" for an Ochre gave the calamity away (report dc441634).
 *  Always claiming Ochre gave it away too: in AI games 58% of Ochre claims hid
 *  a calamity, and an offer without one almost never did (report 03bd5aec).
 *  This way no claim points to a calamity much more than the 40% base rate. */
function calamityCover(cards: string[], hand: Record<string, number>, want?: string): string {
  const named = cards.filter((c) => !isCal(c)).slice(0, 2);
  const used: Record<string, number> = {};
  for (const c of cards) used[c] = (used[c] ?? 0) + 1;
  const next = Object.keys(hand)
    .filter((c) => !isCal(c) && c !== want && (hand[c] ?? 0) > (used[c] ?? 0))
    .sort((a, b) => commValue(a) - commValue(b))[0];
  if (next && commValue(next) <= Math.min(...named.map(commValue))) return next;
  return [...commodityById.values()].sort((a, b) => a.value - b.value).find((c) => !named.includes(c.id) && c.id !== want)?.id ?? 'ochre';
}

/** Build a §28.3 bundle from a list of card ids: an honest count, two real
 *  commodities NAMED (binding), and claims about the rest — truthful for
 *  commodities, while a slipped-in calamity is claimed as calamityCover. */
function buildBundle(cards: string[], hand: Record<string, number>, want?: string): TradeBundle {
  const actual: Record<string, number> = {};
  const declared: Record<string, number> = {};
  const claimed: Record<string, number> = {};
  let named = 0;
  const bluff = calamityCover(cards, hand, want);
  for (const c of cards) {
    actual[c] = (actual[c] ?? 0) + 1;
    if (!isCal(c) && named < 2) { declared[c] = (declared[c] ?? 0) + 1; named += 1; continue; }
    const name = isCal(c) ? bluff : c;
    claimed[name] = (claimed[name] ?? 0) + 1;
  }
  return { actual, declared, count: cards.length, claimed };
}

/** Every card name a bundle mentions — guaranteed or merely claimed. */
const mentioned = (b: TradeBundle) => Object.keys({ ...bundleFace(b).guaranteed, ...bundleFace(b).claimed });
/** The cards a bundle NAMES (binding). Choosing which offers and replies to take
 *  up by their claims too made bluffs pay: an Ochre claim drew everyone holding
 *  Ochre, and that's where the hidden calamities were (report 03bd5aec). */
const namedIn = (b: TradeBundle) => Object.keys(bundleFace(b).guaranteed);

/** Harm a tradable calamity would do its holder, for choosing which to pass on
 *  first: its level, or 0 if it can't hurt us — Superstition with Enlightenment
 *  (§30.322) or Barbarian Hordes for Crete (§30.527). Keeping those is free,
 *  so they go after any calamity that would cost us (report 0786bcf7). */
function calamityHarm(me: { id?: string; advances?: string[] }, card: string): number {
  const id = card.slice('calamity:'.length);
  if (id === 'superstition' && me.advances?.includes('enlightenment')) return 0;
  if (id === 'barbarianhordes' && me.id === 'crete') return 0;
  return calamityById.get(id)?.level ?? 1;
}

/** The tradable calamity to slip into a bundle: the one that would hurt us most. */
function calamityToShed(me: { id?: string; hand: Record<string, number>; advances?: string[] }): string | undefined {
  return givable(me.hand).map(([c]) => c).filter(isTradableCal).sort((a, b) => calamityHarm(me, b) - calamityHarm(me, a))[0];
}

/** Three+ cards to give away: a tradable calamity to offload (if held) plus the
 *  cheapest spares we aren't collecting, and optionally a wanted commodity. */
function buildGive(me: { id?: string; hand: Record<string, number>; advances?: string[] }, collect: string, wantToInclude?: string, allowCollect = false, alsoWanted: string[] = [], keep: ReadonlySet<string> = new Set()): TradeBundle | null {
  const cards: string[] = [];
  const committed: Record<string, number> = {};
  const take = (c: string) => { committed[c] = (committed[c] ?? 0) + 1; cards.push(c); };
  const cal = calamityToShed(me);
  if (cal) take(cal);
  if (wantToInclude && !isCal(wantToInclude) && (allowCollect || wantToInclude !== collect) && (me.hand[wantToInclude] ?? 0) > (committed[wantToInclude] ?? 0)) take(wantToInclude);
  for (const c of alsoWanted) take(c);
  for (const c of cheapCommodities(me.hand, new Set([collect, ...keep]))) {
    if (cards.length >= 3) break;
    if ((me.hand[c] ?? 0) <= (committed[c] ?? 0)) continue;
    take(c);
  }
  if (cards.length < 3 || cards.filter((c) => !isCal(c)).length < 2) return null; // need ≥3 & ≥2 truthful
  return buildBundle(cards, me.hand);
}

/** Commodities we'd like more of, best set-value gain first (see topCommodity). */
function wantsByGain(hand: Record<string, number>): string[] {
  const gain = (c: string) => commoditySetValue(c, (hand[c] ?? 0) + 1) - commoditySetValue(c, hand[c] ?? 0);
  return Object.keys(hand).filter((c) => !isCal(c) && (hand[c] ?? 0) > 0).sort((a, b) => gain(b) - gain(a));
}

/** A bundle to post when asking for `want`, worth at least what we ask in return:
 *  the answer is `want` plus two more cards, so we offer face value ≥ its value
 *  + 2, from our cheapest spares — never the set we're collecting most — (and a tradable calamity, if held — it counts
 *  for nothing). The best two cards are the named, binding ones. Null if our
 *  spares can't make a fair offer. */
function buildFairGive(me: { id?: string; hand: Record<string, number>; advances?: string[] }, want: string, collect: string): TradeBundle | null {
  return buildWorthGive(me, commValue(want) + 2, new Set([want, collect]), commValue(want), want);
}

/** Three+ of our cheapest spares (not `exclude`, none worth more than `cap`),
 *  plus a tradable calamity if held, whose face value reaches `target`. The best
 *  two cards are the named, binding ones. Null if our spares fall short. */
function buildWorthGive(me: { id?: string; hand: Record<string, number>; advances?: string[] }, target: number, exclude: Set<string>, cap = Infinity, want?: string): TradeBundle | null {
  const cards: string[] = [];
  const cal = calamityToShed(me);
  if (cal) cards.push(cal);
  let worth = 0;
  for (const c of cheapCommodities(me.hand, exclude)) {
    if (cards.length >= 3 && worth >= target) break;
    if (commValue(c) > cap) break; // never pay a better card for a worse one
    cards.push(c);
    worth += commValue(c);
  }
  // Adding cheapest first can overshoot: Ochre, 2 Salt and Wine for a Gold, when
  // 2 Salt and Wine already pay. Drop the cards the price doesn't need.
  for (const c of cards.filter((x) => !isCal(x))) {
    if (cards.length <= 3 || worth - commValue(c) < target) break;
    cards.splice(cards.indexOf(c), 1);
    worth -= commValue(c);
  }
  if (worth < target || cards.length < 3 || cards.filter((c) => !isCal(c)).length < 2) return null;
  return buildBundle(cards.sort((a, b) => commValue(b) - commValue(a)), me.hand, want);
}

/** Face value of an offer's NAMED (binding) commodity cards. */
const guaranteedWorth = (b: TradeBundle) =>
  Object.entries(bundleFace(b).guaranteed).reduce((t, [c, k]) => t + (isCal(c) ? 0 : commValue(c) * k), 0);

/** Set value we'd gain from an offer's NAMED (binding) cards — the claimed rest
 *  may be bluffs, so it counts for nothing. */
function guaranteedGain(hand: Record<string, number>, b: TradeBundle): number {
  let gain = 0;
  for (const [c, k] of Object.entries(bundleFace(b).guaranteed)) {
    if (isCal(c) || k <= 0) continue;
    const n = hand[c] ?? 0;
    gain += commoditySetValue(c, n + k) - commoditySetValue(c, n);
  }
  return gain;
}
/** Set value lost by parting with one card of `c`. */
const partingCost = (hand: Record<string, number>, c: string) => commoditySetValue(c, hand[c] ?? 0) - commoditySetValue(c, (hand[c] ?? 0) - 1);
/** A card the offer asks for that we'd hand over even though it's a good one:
 *  the cheapest-to-lose wanted card whose loss the offer's named cards repay. */
function wantedWorthGiving(hand: Record<string, number>, o: { wants: string[]; give: TradeBundle }): string | undefined {
  const gain = guaranteedGain(hand, o.give);
  return o.wants
    .filter((w) => !isCal(w) && (hand[w] ?? 0) >= 1 && partingCost(hand, w) <= gain)
    .sort((a, b) => partingCost(hand, a) - partingCost(hand, b))[0];
}

/** Wanted cards an answer of ours adds beyond `first`: the rest of what the offer
 *  asks for that we can spare, while the offer's named cards still pay for them
 *  all ("I want Salt and Grain" gets both when it can). */
function alsoWantedSpares(hand: Record<string, number>, o: { wants: string[]; give: TradeBundle }, first: string, myWant: string | null): string[] {
  let room = guaranteedWorth(o.give) - commValue(first);
  const out: string[] = [];
  for (const w of o.wants) {
    if (w === first || w === myWant || isCal(w) || (hand[w] ?? 0) < 1 || commValue(w) > room) continue;
    room -= commValue(w);
    out.push(w);
  }
  return out;
}

/** Whether swapping `give` for a reply's named cards alone keeps our hand's set
 *  value. Its unnamed cards count for nothing: about two computer bundles in
 *  five hide a calamity there, and keeping a slightly poorer hand beats taking
 *  that risk (report cd26d8c5). Counting them at 2 apiece lost to this in all six sets of
 *  a mixed A/B: 73 of 128 games, +69 points a nation with 8 nations and +142
 *  with 4. Offloading a calamity pays for itself.
 *  Tried alongside and dropped: the leader leaving the market after one deal
 *  (worse; no better when only near the end), and refusing to deal with the
 *  leader near the end (much worse). */
function dealPaysUs(hand: Record<string, number>, give: TradeBundle, reply: TradeBundle): boolean {
  if (Object.keys(give.actual).some(isCal)) return true;
  const after = { ...hand };
  for (const [c, k] of Object.entries(give.actual)) after[c] = (after[c] ?? 0) - k;
  for (const [c, k] of Object.entries(bundleFace(reply).guaranteed)) after[c] = (after[c] ?? 0) + k;
  return handValue(after) >= handValue(hand);
}

/** Whether `partner`'s bundle might be handing back a calamity we slipped them
 *  this trade phase: we gave them one (our own completed deals — no peeking),
 *  it isn't back in our hand, and the bundle has cards it doesn't name. At a
 *  table nobody takes three unnamed cards from the player they just stuck with
 *  Treachery; the computer did, and got it straight back (report f36dc5b2).
 *  Whoever they have traded with since may hold it too (report 0603c11c): in one
 *  8-nation game 68 of 77 bundles from such nations hid a calamity. Who traded
 *  with whom is public (it's in the log); what they swapped is not, and isn't
 *  read here. */
function mayReturnOurCalamity(state: GameState, actor: PlayerId, partner: PlayerId, b: TradeBundle): boolean {
  const face = bundleFace(b);
  const named = Object.values(face.guaranteed).reduce((t, k) => t + k, 0);
  if (face.count <= named) return false;
  const hand = state.players[actor]!.hand;
  const holders = new Set<string>(); // deals run oldest first
  for (const d of state.negotiation.completed ?? []) {
    const gave = d.a === actor ? d.aGave : d.b === actor ? d.bGave : null;
    if (gave) {
      if (Object.keys(gave.actual).some((c) => isCal(c) && (hand[c] ?? 0) < 1)) holders.add(d.a === actor ? d.b : d.a);
    } else if (holders.has(d.a) || holders.has(d.b)) { holders.add(d.a); holders.add(d.b); }
  }
  return holders.has(partner);
}

/** Most cards a computer player's offer may give. An offer naming several wanted
 *  cards, paid for with a pile of seven or nine spares, let a human answer with
 *  the cheapest wanted card and take the pile (Mike Scott's 6-nation study:
 *  Egypt once gave nine cards for three Cloth and a calamity). So each offer
 *  asks for one card and gives at most three; if a fair offer for the card it
 *  wants most needs more, it asks for the next one instead. In 64 mixed
 *  8-nation games this beat the AI without it in all four seed sets, +232
 *  points a nation on average and 44 games to 20; capping the size but still
 *  naming alternates did less well (+179). This replaces the alternates added
 *  for report c53fa825.
 *  The cap was four until report b5f50579: a player took the four cards and
 *  gave back three. Three is the fewest §28.3 allows, so no offer gives a card
 *  away. With buildWorthGive trimming cards the price doesn't need, that beat
 *  four by 72 points a nation in 64 mixed 8-nation games (37 to 27) and by 112
 *  in 24 with 5 nations (12 to 12). */
const AI_OFFER_MAX_CARDS = 3;

/** Offers a computer player posts per trade phase before it only answers others'. */
const AI_OFFERS_PER_PHASE = 3;

/** One trade action per turn (multiplayer-fair — only our own hand is read):
 *  accept a good response to our offer, else post one offer, else respond to an
 *  offer that grows our set / lets us offload a calamity, else wait (or pass
 *  when nobody else is still trading or we're down to fewer than 3 cards). */
function planTradeTurn(state: GameState, actor: PlayerId, _rng: { pick<T>(a: readonly T[]): T }): Action | null {
  const me = state.players[actor]!;
  const n = state.negotiation;
  const myWant = topCommodity(me.hand);

  // (a) Accept a response to our own offer (judged on its declared cards) — but
  // only a fair one: it names a card we asked for, or names cards worth what we
  // named. Taking any answer made a reply of cheap cards with a hidden calamity
  // pure profit for the responder. And it must leave our own hand no worse off:
  // a fair-looking deal could still break up our sets (report f0b85dae).
  const mine = n.offers.find((o) => o.from === actor);
  if (mine && mine.responses.length) {
    const fair = (r: { give: TradeBundle }) =>
      mine.wants.some((w) => (bundleFace(r.give).guaranteed[w] ?? 0) > 0) || guaranteedWorth(r.give) >= guaranteedWorth(mine.give);
    const ok = mine.responses.filter((r) => fair(r) && dealPaysUs(me.hand, mine.give, r.give) && !mayReturnOurCalamity(state, actor, r.from, r.give));
    const good = ok.find((r) => namedIn(r.give).some((c) => !isCal(c) && (mine.wants.includes(c) || (me.hand[c] ?? 0) >= 1))) ?? ok[0];
    if (good) return { type: 'acceptResponse', offerId: mine.id, responder: good.from };
  }

  // (b) Post one standing offer if we have none — a fair one: asking for a
  // valuable card with a handful of ochre and hides just gets declined. Only a
  // few per phase: computer players re-posting after every deal kept trading
  // with each other until the phase hit its cap and closed on the human
  // (reports 34c4f05f, 576e4a53). We still answer offers after that.
  if (!mine && (n.posted?.[actor] ?? 0) < AI_OFFERS_PER_PHASE && totalGivable(me.hand) >= 3) {
    for (const want of wantsByGain(me.hand)) {
      const give = buildFairGive(me, want, myWant ?? want);
      if (give && Object.values(give.actual).reduce((t, k) => t + k, 0) <= AI_OFFER_MAX_CARDS) return { type: 'postOffer', give, wants: [want] };
    }
    // No fair offer, but a calamity to offload: still put up the cheap bundle —
    // asking for the cheapest commodity it doesn't already mention, so it reads
    // as a fair swap someone might take. (Asking for, say, Gold with two Hides
    // gets no takers and just looks silly, report 8697595a.)
    if (givable(me.hand).some(([c]) => isTradableCal(c))) {
      const give = buildGive(me, myWant ?? '');
      const named = give ? mentioned(give) : [];
      const want = [...commodityById.values()].sort((a, b) => a.value - b.value).find((c) => !named.includes(c.id))?.id;
      if (give && want) return { type: 'postOffer', give, wants: [want] };
    }
  }

  // (c) Respond to another player's offer that benefits us (or takes a calamity
  // off our hands) and we haven't answered. The answer carries a card the offer
  // asks for, or else is worth at least what the offer guarantees: a reply of
  // ochre, hides and a hidden calamity to an offer of good cards just looked
  // like junk (report 11132aca). Least-answered offers first: walking the board
  // oldest-first left a newly posted offer (often the human's) unanswered until
  // every older one had been dealt with (report 43513804).
  const byFewestReplies = n.offers.map((o, i) => ({ o, i })).sort((a, b) => a.o.responses.length - b.o.responses.length || a.i - b.i).map((x) => x.o);
  for (const o of byFewestReplies) {
    if (o.from === actor || o.responses.some((r) => r.from === actor)) continue;
    if (mayReturnOurCalamity(state, actor, o.from, o.give)) continue;
    const grows = namedIn(o.give).some((c) => !isCal(c) && (me.hand[c] ?? 0) >= 1);
    // A wanted card we'll part with even if it's one we're collecting, when the
    // offer's named cards are worth more to us than it is (so asking for a good
    // card with a fair offer gets a real answer, not just ochre and hides).
    const worthIt = wantedWorthGiving(me.hand, o);
    const spare = o.wants.find((w) => !isCal(w) && w !== myWant && (me.hand[w] ?? 0) >= 1);
    const haveCal = givable(me.hand).some(([c]) => isTradableCal(c));
    // Rather not pad the answer with the goods the offer names as given —
    // answering a Grain offer with Grain looks like no trade at all (report
    // d382881b) — unless no other spares can make an answer.
    const named = Object.keys(bundleFace(o.give).guaranteed).filter((c) => !isCal(c));
    const answer = (offered: ReadonlySet<string>) => worthIt ? buildGive(me, myWant ?? '', worthIt, true, alsoWantedSpares(me.hand, o, worthIt, myWant), offered)
      : spare && (grows || haveCal) ? buildGive(me, myWant ?? '', spare, false, alsoWantedSpares(me.hand, o, spare, myWant), offered)
      : grows || haveCal ? buildWorthGive(me, guaranteedWorth(o.give), new Set([myWant ?? '', ...offered]))
      : null;
    // And, as when accepting replies to our own offers, only a deal that keeps
    // our hand's set value: answering whatever mentioned a card we hold gave a
    // quarter of answers away at a loss, often for a hidden calamity, and a
    // player picking the best answer off the board took the gain (reports
    // e97fe3be, 2ee47c26). In 32 mixed 8-nation games this won 3236 to 3041.
    const give = answer(new Set(named)) ?? answer(new Set());
    // An answer naming only goods the offer already names is the offer handed
    // straight back — Oil and Papyrus for Oil and Papyrus (report 19339a81). It
    // keeps our hand's value, so dealPaysUs lets it through, but it's no trade.
    const ours = give ? Object.keys(bundleFace(give).guaranteed).filter((c) => !isCal(c)) : [];
    const mirrors = give !== null && ours.length > 0 && !Object.keys(give.actual).some(isTradableCal)
      && ours.every((c) => named.includes(c));
    if (give && !mirrors && dealPaysUs(me.hand, give, o.give)) return { type: 'respondOffer', offerId: o.id, give };
  }

  // Nothing to do this turn — but while we hold three cards and anyone else is
  // still trading, wait rather than leave: AIs that all went "done" before a
  // human's first turn left them auto-skipped with nobody to trade with
  // (report d17b8c78). Trading still ends after a full round of waiting.
  const others = state.activeOrder.some((p) => p !== actor && !(n.done ?? []).includes(p));
  return others && totalGivable(me.hand) >= 3 ? { type: 'tradeWait' } : { type: 'pass' };
}

// ---- Ships ----------------------------------------------------------------

function shipCount(state: GameState, actor: PlayerId): number {
  let n = 0;
  for (const a of Object.values(state.areas)) n += a.ships?.[actor] ?? 0;
  return n;
}

/** Land a ship at `aid` can carry tokens to that they couldn't walk to in the
 *  same move — a hop to an area `aid` borders by land is a wasted ship (e.g.
 *  Elam to Nineveh across their shared lake, report 03a70fab). */
function overseas(state: GameState, aid: string, range: number, astro: boolean): Set<string> {
  const walk = new Set(landNeighbors(state, aid));
  return new Set([...navalDestinations(state, aid, range, astro)].filter((to) => !walk.has(to)));
}

/** Whether a ship in `aid` earns its upkeep: at least 3 of our tokens there to
 *  carry (two stay behind, see planMovement) and, within range but not on foot,
 *  land unoccupied by rivals: empty land to settle, or an open city site, where
 *  it can land tokens beside ours to finish a city. */
function shipUseful(state: GameState, actor: PlayerId, aid: string, tokensThere: number): boolean {
  if (tokensThere < 3) return false;
  const p = state.players[actor]!;
  const range = 4 + (p.advances.includes('clothmaking') ? 1 : 0);
  return [...overseas(state, aid, range, p.advances.includes('astronomy'))].some((to) => {
    const area = areaById.get(to);
    if (!area || area.isWater || state.areas[to]?.city || rivalsIn(state, actor, to)) return false;
    return (area.sustains > 0 && !state.areas[to]?.tokens[actor]) || citySiteIn(state, to);
  });
}

/** §16.3 start-area choice: favour a fertile area with fertile land to grow into,
 *  steer clear of rivals who have already placed next door (early conflict only
 *  costs tokens), and lean slightly toward the nation's customary start. */
function bestStart(state: GameState, actor: PlayerId, starts: Extract<Action, { type: 'placeStart' }>[]): Action {
  const rivalNear = (aid: string) => [aid, ...neighbors(state, aid)].some((n) =>
    Object.entries(state.areas[n]?.tokens ?? {}).some(([owner, k]) => owner !== actor && k > 0));
  const score = (aid: string) => {
    const room = neighbors(state, aid).filter((n) => !areaById.get(n)?.isWater).reduce((t, n) => t + (areaById.get(n)?.sustains ?? 0), 0);
    return 2 * (areaById.get(aid)?.sustains ?? 0) + 0.5 * room - (rivalNear(aid) ? 6 : 0) + (civById.get(actor)?.start === aid ? 1 : 0);
  };
  return starts.reduce((best, a) => (score(a.area) > score(best.area) ? a : best));
}

