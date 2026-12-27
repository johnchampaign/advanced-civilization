import { describe, expect, it } from 'vitest';
import { adapter, createGame, floodPlainOf, FLOOD_SAFE_SITES, supportOutlook } from './index.js';
import { areas, adjacency, areaById, civById, pieceCounts } from '../data/index.js';
import { cityCount, pieceConservationProblems, populationCount } from './helpers.js';
import type { Action, GameState, PlayerId } from './types.js';

const coastal = areas.filter((a) => !a.isWater && (adjacency[a.id] ?? []).some((n) => areaById.get(n)?.isWater));
const land = areas.filter((a) => !a.isWater);

interface Opts { players?: PlayerId[]; tokens?: Record<PlayerId, Record<string, number>>; cities?: Record<PlayerId, string[]>; hands?: Record<PlayerId, Record<string, number>>; tradedFrom?: Record<string, PlayerId>; }

/** Controlled board at the trade phase; ending the trade triggers the calamity
 *  phase, which resolves whatever calamity cards players hold. */
function scenario(o: Opts): GameState {
  const s = createGame({ players: o.players ?? ['egypt', 'babylon'], seed: 1, maxTurns: 60 });
  s.areas = {};
  for (const [owner, places] of Object.entries(o.tokens ?? {})) for (const [aid, n] of Object.entries(places)) (s.areas[aid] ??= { tokens: {} }).tokens[owner] = n;
  for (const [owner, aids] of Object.entries(o.cities ?? {})) for (const aid of aids) (s.areas[aid] ??= { tokens: {} }).city = owner;
  for (const id of s.seating) {
    const p = s.players[id]!;
    let board = 0, c = 0;
    for (const a of Object.values(s.areas)) { board += a.tokens[id] ?? 0; if (a.city === id) c++; }
    p.treasury = 0; p.stock = pieceCounts.tokens - board; p.citiesAvailable = pieceCounts.cities - c; p.advances = [];
    p.hand = o.hands?.[id] ?? {};
  }
  s.calamityTradedFrom = o.tradedFrom ?? {};
  s.phase = 'trade';
  s.activeOrder = [...s.seating];
  s.actedThisPhase = [];
  s.negotiation = { turnPointer: 0, passStreak: 0, actions: 0, nextOfferId: 0, offers: [], completed: [] };
  return s;
}

/** Drive through the trade and calamity phases: pass trading, and for the
 *  interactive calamity steps take the engine's suggested action (leader-targeting
 *  allocation / Monotheism conversion), stopping when a later phase begins. */
function resolve(s: GameState): GameState {
  let guard = 0;
  while (guard++ < 200) {
    const actor = adapter.currentActor(s);
    if (!actor) break;
    if (s.phase === 'trade') { s = adapter.applyAction(s, { type: 'pass' }, actor); continue; }
    if (s.pendingCityChoice || s.pendingUnitLoss || s.pendingAllocation || s.pendingCivilWar || s.pendingPick || s.pendingSupport) {
      const kinds = ['chooseCities', 'chooseUnits', 'allocateLoss', 'civilWarSelect', 'civilWarKeep', 'pickAreas'];
      const suggested = adapter.legalActions(s, actor).find((a) => kinds.includes(a.type));
      s = adapter.applyAction(s, suggested ?? { type: 'pass' }, actor); continue;
    }
    break; // stop at a conversion choice or any later interactive phase
  }
  return s;
}

describe('§30.41 Civil War', () => {
  it('splits into a 35-point first faction; the victim keeps the larger half', () => {
    // egypt (victim) has a big board army; babylon sits in reserve (most stock).
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 40 } },
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    expect(populationCount(s, 'babylon')).toBe(0);
    s = resolve(s);
    // §30.412: the first faction is 35 (15 picked by egypt + 20 by babylon); the
    // second is the remaining 5. §30.415: egypt keeps the larger (35); the 5-point
    // faction is annexed by babylon (the player with the most reserves §30.411).
    expect(populationCount(s, 'egypt')).toBe(35);
    expect(populationCount(s, 'babylon')).toBe(5);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('fizzles when the victim holds the most reserves', () => {
    // egypt has almost nothing on board (huge reserve); babylon also reserve.
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 40 }, babylon: { [land[1]!.id]: 40 } },
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    // Make egypt the reserve leader by emptying its board after stock is set.
    s.players['egypt']!.stock += 40; s.areas[land[0]!.id]!.tokens['egypt'] = 0;
    s = resolve(s);
    expect(populationCount(s, 'babylon')).toBe(40); // unchanged: no defection
  });

  it('fizzles when the nation is too small to leave a second faction (§30.413)', () => {
    // board = 35 = first-faction size (15 + 20); nothing left over → no Civil War.
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 35 } },
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    s = resolve(s);
    expect(populationCount(s, 'egypt')).toBe(35); // intact
    expect(populationCount(s, 'babylon')).toBe(0);
  });

  it('Philosophy: the beneficiary alone picks the 15-point first faction (§30.4124)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 30 } },
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    s.players['egypt']!.advances = ['philosophy'];
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // No victim selection step — it begins with the beneficiary choosing.
    expect(s.pendingCivilWar?.stage).toBe('beneficiarySelect');
    expect(s.pendingCivilWar?.victimPoints).toBe(0);
    expect(s.pendingCivilWar?.beneficiaryPoints).toBe(15);
    s = resolve(s);
    // First faction 15, second 15; egypt keeps the larger (tie → first), babylon annexes 15.
    expect(populationCount(s, 'egypt')).toBe(15);
    expect(populationCount(s, 'babylon')).toBe(15);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('Military removes 5 unit points from each faction (§30.414)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 40 } },
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    s.players['egypt']!.advances = ['military'];
    s = resolve(s);
    // Factions 35 / 5; Military strips 5 from each → 30 / 0. egypt keeps 30; babylon
    // annexes the now-empty second faction, so its population is unchanged.
    expect(populationCount(s, 'egypt')).toBe(30);
    expect(populationCount(s, 'babylon')).toBe(0);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
});

describe('§30.22 Treachery', () => {
  it('a traded card hands one of the victim’s cities to the trader (§30.221)', () => {
    let s = scenario({
      tokens: { babylon: { [land[2]!.id]: 2 } }, // babylon can support the annexed city (§26.3)
      cities: { egypt: [land[1]!.id] },
      hands: { egypt: { 'calamity:treachery': 1 } },
      tradedFrom: { treachery: 'babylon' },
    });
    s = resolve(s);
    expect(s.areas[land[1]!.id]?.city).toBe('babylon'); // the city defected to the trader
  });

  it('the trader chooses WHICH of the victim’s cities defects (§30.221)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 2 }, babylon: { [land[3]!.id]: 2 } }, // support for each kept city
      cities: { egypt: [land[1]!.id, land[2]!.id] },
      hands: { egypt: { 'calamity:treachery': 1 } },
      tradedFrom: { treachery: 'babylon' },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingPick?.stage).toBe('treachery');
    expect(adapter.currentActor(s)).toBe('babylon'); // the trader selects
    s = adapter.applyAction(s, { type: 'pickAreas', areas: [land[2]!.id] }, 'babylon'); // picks the second city
    expect(s.areas[land[2]!.id]?.city).toBe('babylon'); // the chosen city defected
    expect(s.areas[land[1]!.id]?.city).toBe('egypt'); // the other stayed with egypt
  });

  it('a traded card whose trader has no spare city ELIMINATES the city, not reduces it (§30.221)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 2 } },
      cities: { egypt: [land[1]!.id] },
      hands: { egypt: { 'calamity:treachery': 1 } },
      tradedFrom: { treachery: 'babylon' },
    });
    s.players['babylon']!.citiesAvailable = 0; // babylon cannot install a city
    s = resolve(s);
    expect(s.areas[land[1]!.id]?.city).toBeUndefined(); // city destroyed
    expect(s.areas[land[1]!.id]?.tokens['egypt'] ?? 0).toBe(0); // NOT reduced to tokens
    expect(s.areas[land[1]!.id]?.tokens['babylon'] ?? 0).toBe(0); // babylon gained nothing
  });

  it('a drawn (untraded) card merely reduces the city to tokens (§30.222)', () => {
    let s = scenario({
      cities: { egypt: [land[1]!.id] },
      hands: { egypt: { 'calamity:treachery': 1 } },
    });
    s = resolve(s);
    expect(s.areas[land[1]!.id]?.city).toBeUndefined();
    expect(s.areas[land[1]!.id]?.tokens['egypt'] ?? 0).toBeGreaterThan(0); // reduced, not eliminated
  });
});

describe('§30.312 Pottery grain-card lock & §30.612 Epidemic minimums', () => {
  it('Pottery: the player CHOOSES how much Grain to commit, which locks it (§30.312)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 20 } },
      hands: { egypt: { 'calamity:famine': 1, grain: 4 } },
    });
    s.players['egypt']!.advances = ['pottery'];
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // Famine now pauses for the victim's choice (grain is NOT auto-committed).
    expect(s.pendingUnitLoss?.calamityId).toBe('famine');
    expect(s.pendingUnitLoss?.points).toBe(10);
    // Commit 3 Grain (12 pts) to fully negate the loss — choose no units.
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: {}, cities: [], grainCommit: 3 }, 'egypt');
    expect(s.players['egypt']!.grainLockedThisTurn).toBe(3);
    expect(populationCount(s, 'egypt')).toBe(20); // negated — no tokens lost
  });

  it('Pottery: committing no Grain takes the full Famine loss (player declines)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 20 } },
      hands: { egypt: { 'calamity:famine': 1, grain: 4 } },
    });
    s.players['egypt']!.advances = ['pottery'];
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 10 }, cities: [], grainCommit: 0 }, 'egypt');
    expect(s.players['egypt']!.grainLockedThisTurn ?? 0).toBe(0); // no Grain locked
    expect(populationCount(s, 'egypt')).toBe(10); // took the full 10-point loss
  });

  it('Epidemic leaves ≥1 token per area and turns an eliminated city into one token (§30.612)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 10 } },
      cities: { egypt: [land[1]!.id] },
      hands: { egypt: { 'calamity:epidemic': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingUnitLoss?.calamityId).toBe('epidemic');
    // Cannot empty an area — must leave one token (§30.612).
    expect(() => adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 10 }, cities: [] }, 'egypt')).toThrow(/at least one/);
    s = adapter.applyAction(s, adapter.legalActions(s, 'egypt').find((a) => a.type === 'chooseUnits')!, 'egypt');
    expect(s.areas[land[0]!.id]?.tokens['egypt']).toBe(1); // one token left behind
    expect(s.areas[land[1]!.id]?.city).toBeUndefined(); // city eliminated
    expect(s.areas[land[1]!.id]?.tokens['egypt']).toBe(1); // replaced by exactly one token (city = 4 pts)
  });
});

describe('§29.62 cities given up to a calamity', () => {
  const sus2 = land.find((a) => a.sustains === 2 && a.id !== land[0]!.id)!.id;

  it('a Famine city counted as 5 points is eliminated outright — no tokens left', () => {
    let s = scenario({ tokens: { egypt: { [land[0]!.id]: 5 } }, cities: { egypt: [sus2] }, hands: { egypt: { 'calamity:famine': 1 } } });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingUnitLoss?.calamityId).toBe('famine');
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 5 }, cities: [sus2] }, 'egypt');
    expect(s.areas[sus2]?.city).toBeUndefined();
    expect(s.areas[sus2]?.tokens['egypt'] ?? 0).toBe(0);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('the owner may leave tokens where the city stood; each one makes it count a point less', () => {
    let s = scenario({ tokens: { egypt: { [land[0]!.id]: 8 } }, cities: { egypt: [sus2] }, hands: { egypt: { 'calamity:famine': 1 } } });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // city leaving 2 = 3 points; 3 + 5 tokens falls short of 10.
    expect(() => adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 5 }, cities: [sus2], cityKeep: { [sus2]: 2 } }, 'egypt')).toThrow(/give up/);
    expect(() => adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 7 }, cities: [sus2], cityKeep: { [sus2]: 3 } }, 'egypt')).toThrow(/tokens behind/);
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 7 }, cities: [sus2], cityKeep: { [sus2]: 2 } }, 'egypt');
    expect(s.areas[sus2]?.city).toBeUndefined();
    expect(s.areas[sus2]?.tokens['egypt']).toBe(2);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('a city given up past what is owed leaves the overshoot as tokens — the loss is exact (§29.63)', () => {
    let s = scenario({ tokens: { egypt: { [land[0]!.id]: 6 } }, cities: { egypt: [sus2] }, hands: { egypt: { 'calamity:famine': 1 } } });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // 6 tokens + the city (5) = 11 against 10 owed: the site keeps 1 token.
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 6 }, cities: [sus2], cityKeep: { [sus2]: 0 } }, 'egypt');
    expect(s.areas[sus2]?.city).toBeUndefined();
    expect(s.areas[sus2]?.tokens['egypt']).toBe(1);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('Epidemic: a city may leave more than its one mandatory token (§30.612)', () => {
    let s = scenario({ tokens: { egypt: { [land[0]!.id]: 16 } }, cities: { egypt: [sus2] }, hands: { egypt: { 'calamity:epidemic': 1 } } });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingUnitLoss?.calamityId).toBe('epidemic');
    expect(() => adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 12 }, cities: [sus2], cityKeep: { [sus2]: 0 } }, 'egypt')).toThrow(/tokens behind/);
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 13 }, cities: [sus2], cityKeep: { [sus2]: 2 } }, 'egypt');
    expect(s.areas[sus2]?.tokens['egypt']).toBe(2); // 13 + (4 − 1) = 16
    expect(s.areas[land[0]!.id]?.tokens['egypt']).toBe(3);
  });
});

describe('advance modifiers on calamities (§30/§32)', () => {
  const cityAreas = [land[1]!.id, land[2]!.id, land[3]!.id, land[4]!.id, land[5]!.id, land[6]!.id];

  function superstitionCitiesLeft(adv: string[]): number {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 20 } },
      cities: { egypt: cityAreas.slice(0, 4) },
      hands: { egypt: { 'calamity:superstition': 1 } },
    });
    s.players['egypt']!.advances = adv;
    return cityCount(resolve(s), 'egypt');
  }
  it('Superstition reduces 3 cities, softened by the highest Religion card (§30.322)', () => {
    expect(superstitionCitiesLeft([])).toBe(1); // 4 - 3
    expect(superstitionCitiesLeft(['mysticism'])).toBe(2); // 4 - 2
    expect(superstitionCitiesLeft(['deism'])).toBe(3); // 4 - 1
    expect(superstitionCitiesLeft(['enlightenment'])).toBe(4); // nullified
    expect(superstitionCitiesLeft(['mysticism', 'deism', 'enlightenment'])).toBe(4); // highest governs
  });

  function faminePopLeft(adv: string[], grain: number): number {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 10 }, babylon: { [land[7]!.id]: 30 } },
      hands: { egypt: { 'calamity:famine': 1, grain } },
    });
    s.players['egypt']!.advances = adv;
    return populationCount(resolve(s), 'egypt');
  }
  it('Famine costs 10 unit points; Pottery softens 4 per Grain card held (§30.312)', () => {
    expect(faminePopLeft([], 0)).toBe(0); // lost all 10
    expect(faminePopLeft(['pottery'], 2)).toBe(8); // 10 - 8 = 2 lost
    expect(faminePopLeft(['pottery'], 0)).toBe(0); // Pottery without Grain does nothing
  });

  function disorderCitiesLeft(adv: string[]): number {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 20 } },
      cities: { egypt: cityAreas.slice(0, 6) },
      hands: { egypt: { 'calamity:civildisorder': 1 } },
    });
    s.players['egypt']!.advances = adv;
    return cityCount(resolve(s), 'egypt');
  }
  it('Civil Disorder reduces all but 3 cities, ±1 per advance (§30.712-.714)', () => {
    expect(disorderCitiesLeft([])).toBe(3); // 6 → keep 3
    expect(disorderCitiesLeft(['music', 'drama'])).toBe(5); // 3 reduced − 2 = 1 reduced
    expect(disorderCitiesLeft(['music', 'drama', 'law', 'democracy'])).toBe(6); // none reduced
    expect(disorderCitiesLeft(['military'])).toBe(2); // 3 + 1 = 4 reduced
  });

  function slaveRevoltCitiesLeft(adv: string[]): number {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 20 } },
      cities: { egypt: cityAreas.slice(0, 5) },
      hands: { egypt: { 'calamity:slaverevolt': 1 } },
    });
    s.players['egypt']!.advances = adv;
    return cityCount(resolve(s), 'egypt');
  }
  it('Slave Revolt: Enlightenment eases it, Mining worsens it (§30.423)', () => {
    const none = slaveRevoltCitiesLeft([]);
    expect(slaveRevoltCitiesLeft(['enlightenment'])).toBeGreaterThanOrEqual(none);
    expect(slaveRevoltCitiesLeft(['mining'])).toBeLessThanOrEqual(none);
    expect(slaveRevoltCitiesLeft(['mining'])).toBeLessThan(5); // it does bite
  });

  it('Slave Revolt reduces newly-built cities first, then the victim chooses (§30.42/§26.32)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 17 } }, // 17 on board; lock 15 ⇒ 2 support tokens (supports 1 city)
      cities: { egypt: [land[1]!.id, land[2]!.id, land[3]!.id] },
      hands: { egypt: { 'calamity:slaverevolt': 1 } },
    });
    s.players['egypt']!.stock = 0; // reductions place no tokens ⇒ clean support arithmetic
    s.players['egypt']!.citiesBuiltThisTurn = [land[3]!.id]; // land[3] was built this turn
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // §26.32: the newly-built city is reduced first (forced), then a genuine choice
    // remains between the two older cities.
    expect(s.areas[land[3]!.id]?.city).toBeUndefined();
    expect(s.pendingSupport?.mode).toBe('slaverevolt');
    expect(new Set(s.pendingSupport?.candidates)).toEqual(new Set([land[1]!.id, land[2]!.id]));
    // egypt keeps land[1], reduces land[2].
    s = adapter.applyAction(s, { type: 'chooseCities', areas: [land[2]!.id] }, 'egypt');
    expect(s.areas[land[2]!.id]?.city).toBeUndefined(); // the chosen city went
    expect(s.areas[land[1]!.id]?.city).toBe('egypt'); // the other was kept
    expect(s.pendingSupport).toBeUndefined(); // fully resolved
  });

  it('Slave Revolt withholds only the tokens on the board; reduced cities\' tokens support (§30.422)', () => {
    // 9 tokens on board, 3 cities: all 9 are withheld (not a flat 15), so the
    // 4+ tokens a reduced city leaves behind support the other two cities.
    const big = land.slice(1).filter((a) => a.sustains >= 4).slice(0, 3).map((a) => a.id);
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 9 } },
      cities: { egypt: big },
      hands: { egypt: { 'calamity:slaverevolt': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingSupport?.mode).toBe('slaverevolt');
    expect(s.pendingSupport?.lock).toBe(9);
    s = adapter.applyAction(s, { type: 'chooseCities', areas: [s.pendingSupport!.candidates[0]!] }, 'egypt');
    expect(s.pendingSupport).toBeUndefined(); // one reduction was enough
    expect(cityCount(s, 'egypt')).toBe(2); // a flat 15 would have reduced all three
  });

  it('support outlook: says how many cities must go, and its plan is the shortest (report bc69ebcd)', () => {
    // 19 tokens, 15 withheld: 4 support 2 of 6 cities, 8 short. A city leaving 3
    // then one leaving 1 ends it; starting with two that leave 1 costs a third.
    const three = land.slice(1).find((a) => a.sustains === 3)!.id;
    const ones = land.slice(1).filter((a) => a.sustains === 1).slice(0, 5).map((a) => a.id);
    const start = (): GameState => {
      const s = scenario({
        tokens: { egypt: { [land[0]!.id]: 19 } },
        cities: { egypt: [...ones, three] },
        hands: { egypt: { 'calamity:slaverevolt': 1 } },
      });
      let t = s;
      while (t.phase === 'trade') t = adapter.applyAction(t, { type: 'pass' }, adapter.currentActor(t)!);
      return t;
    };
    const play = (s: GameState, pick: (s: GameState) => string) => {
      let n = 0;
      while (s.pendingSupport) { s = adapter.applyAction(s, { type: 'chooseCities', areas: [pick(s)] }, 'egypt'); n++; }
      return n;
    };
    const o = supportOutlook(start(), start().pendingSupport!);
    expect(o.short).toBe(8);
    expect(o.leaves[three]).toBe(3);
    expect(o.plan).toHaveLength(2);
    expect(o.plan[0]).toBe(three);
    expect(play(start(), (s) => supportOutlook(s, s.pendingSupport!).plan[0]!)).toBe(2);
    expect(play(start(), (s) => s.pendingSupport!.candidates.find((c) => c !== three)!)).toBe(3);
  });

  it('Earthquake: Engineering reduces a city instead of destroying an area (§30.213)', () => {
    function quakePop(eng: boolean): number {
      let s = scenario({
        tokens: { egypt: { [land[0]!.id]: 8 } },
        cities: { egypt: [land[1]!.id] },
        hands: { egypt: { 'calamity:volcano': 1 } },
      });
      s.players['egypt']!.advances = eng ? ['engineering'] : [];
      return populationCount(resolve(s), 'egypt');
    }
    expect(quakePop(true)).toBeGreaterThan(quakePop(false)); // keeps the 8-token area
  });

  it('reduced cities are replaced by tokens, +1 with Agriculture (§26.41/§32.241)', () => {
    function sub(adv: string[]): number {
      let s = scenario({
        tokens: { egypt: { [land[0]!.id]: 20 } },
        cities: { egypt: [land[1]!.id] },
        hands: { egypt: { 'calamity:superstition': 1 } },
      });
      s.players['egypt']!.advances = adv;
      s = resolve(s);
      return s.areas[land[1]!.id]?.tokens['egypt'] ?? 0;
    }
    const limit = areaById.get(land[1]!.id)!.sustains;
    expect(sub([])).toBe(limit); // city → max tokens the area allows
    expect(sub(['agriculture'])).toBe(limit + 1); // Agriculture clause 2
  });
});

describe('interactive secondary-victim allocation (§29.64)', () => {
  it('pauses for the primary victim to direct the losses, who may choose the split', () => {
    let s = scenario({
      players: ['egypt', 'babylon', 'crete'],
      tokens: { egypt: { [land[0]!.id]: 20 }, babylon: { [land[1]!.id]: 30 }, crete: { [land[2]!.id]: 30 } },
      hands: { egypt: { 'calamity:epidemic': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // Epidemic's primary loss is itself an interactive unit choice — resolve it first.
    while (s.pendingUnitLoss) s = adapter.applyAction(s, adapter.legalActions(s, 'egypt').find((a) => a.type === 'chooseUnits')!, 'egypt');
    expect(s.pendingAllocation?.calamityId).toBe('epidemic');
    expect(adapter.currentActor(s)).toBe('egypt'); // the primary victim directs
    // Caps are 10 each (§30.611); pool 25 > total capacity 20, so egypt must order 20.
    expect(() => adapter.applyAction(s, { type: 'allocateLoss', allocation: { babylon: 20 } }, 'egypt')).toThrow(); // over cap
    expect(() => adapter.applyAction(s, { type: 'allocateLoss', allocation: { babylon: 10 } }, 'egypt')).toThrow(); // must direct the full 20
    s = adapter.applyAction(s, { type: 'allocateLoss', allocation: { babylon: 10, crete: 10 } }, 'egypt'); // egypt's chosen split
    expect(s.pendingAllocation).toBeUndefined();
    // §30.611: each secondary victim now chooses which of their own units to lose.
    expect(adapter.currentActor(s)).toBe('babylon');
    while (s.pendingUnitLoss) {
      const v = adapter.currentActor(s)!;
      s = adapter.applyAction(s, adapter.legalActions(s, v).find((a) => a.type === 'chooseUnits')!, v);
    }
    expect(populationCount(s, 'babylon')).toBe(20);
    expect(populationCount(s, 'crete')).toBe(20);
  });

  it('a secondary victim chooses which of their OWN units to lose (§30.311)', () => {
    let s = scenario({
      players: ['egypt', 'babylon'],
      tokens: { egypt: { [land[0]!.id]: 20 }, babylon: { [land[1]!.id]: 5, [land[2]!.id]: 5 } },
      hands: { egypt: { 'calamity:famine': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    while (s.pendingUnitLoss) s = adapter.applyAction(s, adapter.legalActions(s, 'egypt').find((a) => a.type === 'chooseUnits')!, 'egypt'); // egypt's own loss
    s = adapter.applyAction(s, { type: 'allocateLoss', allocation: { babylon: 8 } }, 'egypt'); // egypt directs 8 (the §30.311 cap)
    // §30.311: babylon — not egypt — decides which of its units go.
    expect(adapter.currentActor(s)).toBe('babylon');
    expect(s.pendingUnitLoss?.points).toBe(8);
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[1]!.id]: 5, [land[2]!.id]: 3 }, cities: [] }, 'babylon');
    expect(s.areas[land[1]!.id]?.tokens['babylon'] ?? 0).toBe(0); // babylon's chosen split is honoured
    expect(s.areas[land[2]!.id]?.tokens['babylon']).toBe(2);
    expect(s.pendingSecondary).toBeUndefined(); // queue drained; calamity finalized
  });

  it('the engine suggests directing losses at the leader first (§29.64)', () => {
    let s = scenario({
      players: ['egypt', 'babylon', 'crete', 'asia'],
      tokens: { egypt: { [land[0]!.id]: 30 }, babylon: { [land[1]!.id]: 12 }, crete: { [land[2]!.id]: 12 }, asia: { [land[3]!.id]: 12 } },
      hands: { egypt: { 'calamity:epidemic': 1 } },
    });
    s.players['crete']!.advances = ['pottery', 'clothmaking', 'metalworking']; // crete leads, asia trails
    s.players['babylon']!.advances = ['pottery'];
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    while (s.pendingUnitLoss) s = adapter.applyAction(s, adapter.legalActions(s, 'egypt').find((a) => a.type === 'chooseUnits')!, 'egypt'); // resolve egypt's own loss first
    const suggested = (adapter.legalActions(s, 'egypt')[0] as Extract<Action, { type: 'allocateLoss' }>).allocation;
    // Pool 25, caps 10 each: leader and runner-up maxed at 10, the laggard takes the rest.
    expect(suggested['crete']).toBe(10); // leader hit first, to its cap
    expect(suggested['asia']).toBeLessThan(10); // the trailing nation absorbs the remainder
  });
});

describe('interactive unit loss & Civil War cede (§29.63 / §30.41)', () => {
  it('lets the Famine victim choose which tokens to lose', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 8, [land[1]!.id]: 8 } },
      hands: { egypt: { 'calamity:famine': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingUnitLoss?.calamityId).toBe('famine');
    expect(s.pendingUnitLoss?.points).toBe(10);
    expect(() => adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 8 }, cities: [] }, 'egypt')).toThrow(); // only 8 < required 10
    // Egypt concentrates the loss: abandon area 0 entirely (8), shed 2 from area 1.
    s = adapter.applyAction(s, { type: 'chooseUnits', tokens: { [land[0]!.id]: 8, [land[1]!.id]: 2 }, cities: [] }, 'egypt');
    expect(s.pendingUnitLoss).toBeUndefined();
    expect(s.areas[land[0]!.id]?.tokens['egypt'] ?? 0).toBe(0);
    expect(s.areas[land[1]!.id]?.tokens['egypt']).toBe(6);
  });

  it('Civil War: keeping the larger faction by default retains the city (§30.415)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 40 } },
      cities: { egypt: [land[1]!.id] }, // board = 45 (> 35), so a war occurs
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    s = resolve(s); // default keeps the larger faction (the first, which holds the city)
    expect(s.areas[land[1]!.id]?.city).toBe('egypt'); // city retained
    expect(populationCount(s, 'babylon')).toBeGreaterThan(0); // the smaller faction defected
  });

  it('lets the Civil War victim keep the second faction, ceding the city (§30.415)', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 40 } },
      cities: { egypt: [land[1]!.id] },
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // §30.4121: egypt selects 15 token points for the first faction.
    expect(s.pendingCivilWar?.stage).toBe('victimSelect');
    s = adapter.applyAction(s, { type: 'civilWarSelect', tokens: { [land[0]!.id]: 15 }, cities: [] }, 'egypt');
    // §30.4123: babylon (beneficiary) completes the first faction — grabbing the city.
    expect(s.pendingCivilWar?.stage).toBe('beneficiarySelect');
    const bene = adapter.currentActor(s)!;
    expect(bene).toBe('babylon');
    const sug = adapter.legalActions(s, bene).find((a) => a.type === 'civilWarSelect')!;
    s = adapter.applyAction(s, sug, bene);
    expect(s.pendingCivilWar?.stage).toBe('victimKeep');
    expect(s.pendingCivilWar?.faction1.cities).toContain(land[1]!.id); // the city is in the first faction
    // §30.415: egypt keeps the SECOND faction, so the city-bearing first faction defects.
    s = adapter.applyAction(s, { type: 'civilWarKeep', faction: 2 }, 'egypt');
    expect(s.areas[land[1]!.id]?.city).toBe('babylon');
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
});

describe('§30.412 Civil War selections are exact (report acf32a84)', () => {
  it('rejects an 18-point pick for a 15-point step when 15 exactly is possible', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 40 } },
      cities: { egypt: [land[1]!.id] },
      hands: { egypt: { 'calamity:civilwar': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingCivilWar?.stage).toBe('victimSelect');
    expect(() => adapter.applyAction(s, { type: 'civilWarSelect', tokens: { [land[0]!.id]: 18 }, cities: [] }, 'egypt')).toThrow(/exactly 15/);
    expect(() => adapter.applyAction(s, { type: 'civilWarSelect', tokens: { [land[0]!.id]: 13 }, cities: [land[1]!.id] }, 'egypt')).toThrow(/exactly 15/);
    // the suggested pick lands exactly, for the victim and then the beneficiary
    const sug = adapter.legalActions(s, 'egypt').find((a) => a.type === 'civilWarSelect') as Extract<Action, { type: 'civilWarSelect' }>;
    expect(Object.values(sug.tokens).reduce((t, n) => t + n, 0) + sug.cities.length * 5).toBe(15);
    s = adapter.applyAction(s, { type: 'civilWarSelect', tokens: { [land[0]!.id]: 10 }, cities: [land[1]!.id] }, 'egypt');
    const bsug = adapter.legalActions(s, 'babylon').find((a) => a.type === 'civilWarSelect') as Extract<Action, { type: 'civilWarSelect' }>;
    expect(Object.values(bsug.tokens).reduce((t, n) => t + n, 0) + bsug.cities.length * 5).toBe(20);
  });
});

describe('interactive city-reduction choice (§30.321/.711/.811)', () => {
  it('lets the primary victim choose which cities to reduce', () => {
    const cityAreas = [land[1]!.id, land[2]!.id, land[3]!.id, land[4]!.id, land[5]!.id];
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 20 } }, // ample support so nothing extra is reduced
      cities: { egypt: cityAreas },
      hands: { egypt: { 'calamity:superstition': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingCityChoice?.count).toBe(3); // Superstition reduces 3
    expect(adapter.currentActor(s)).toBe('egypt');
    expect(() => adapter.applyAction(s, { type: 'chooseCities', areas: [cityAreas[0]!] }, 'egypt')).toThrow(); // wrong count
    expect(() => adapter.applyAction(s, { type: 'chooseCities', areas: [land[0]!.id, cityAreas[0]!, cityAreas[1]!] }, 'egypt')).toThrow(); // not a city of egypt
    const chosen = [cityAreas[0]!, cityAreas[2]!, cityAreas[4]!];
    s = adapter.applyAction(s, { type: 'chooseCities', areas: chosen }, 'egypt');
    expect(s.pendingCityChoice).toBeUndefined();
    for (const a of chosen) expect(s.areas[a]?.city).toBeUndefined(); // the chosen three fell
    expect(s.areas[cityAreas[1]!]?.city).toBe('egypt'); // the unchosen survived
    expect(s.areas[cityAreas[3]!]?.city).toBe('egypt');
  });
});

describe('Monotheism conversion timing (§29/§32.941)', () => {
  it('is offered during the calamity phase, before advance acquisition', () => {
    const a0 = land[0]!.id;
    const a1 = (adjacency[a0] ?? []).find((n) => !areaById.get(n)?.isWater)!;
    let s = scenario({ tokens: { egypt: { [a0]: 1 }, babylon: { [a1]: 2 } } });
    s.players['egypt']!.advances = ['monotheism'];
    s.players['egypt']!.stock = 10;
    s = resolve(s); // pass through trade
    expect(s.phase).toBe('calamity'); // paused here, not acquireAdvances
    expect(adapter.currentActor(s)).toBe('egypt');
    const conv = adapter.legalActions(s, 'egypt').filter((a) => a.type === 'convertArea');
    expect(conv.length).toBeGreaterThan(0);
    s = adapter.applyAction(s, conv[0]!, 'egypt');
    expect(s.areas[a1]!.tokens['egypt']).toBe(2); // took over babylon's tokens
    expect(s.phase).not.toBe('calamity'); // conversion done → phase advances
  });
});

describe('Flood & Volcano geography (§30.51 / §30.21)', () => {
  const nile = ['alexandria', 'tanis', 'memphis', 'fayum', 'upper-egypt']; // one flood-plain region

  function floodPop(adv: string[]): number {
    const tokens: Record<string, number> = {};
    for (const aid of nile) tokens[aid] = 4; // 20 unit points on the Nile flood plain
    let s = scenario({ tokens: { egypt: tokens }, hands: { egypt: { 'calamity:flood': 1 } } });
    s.players['egypt']!.advances = adv;
    return populationCount(resolve(s), 'egypt');
  }
  it('Flood removes up to 17 unit points from the flood plain, 7 with Engineering (§30.511/.515)', () => {
    expect(floodPop([])).toBe(3); // 20 − 17
    expect(floodPop(['engineering'])).toBe(13); // 20 − 7
  });

  it('Flood: the primary directs 10 points of secondary loss on the same flood plain (§30.512)', () => {
    const tokens: Record<string, number> = {};
    for (const aid of nile.slice(0, 4)) tokens[aid] = 4; // egypt: 16 pts on the Nile
    let s = scenario({
      tokens: { egypt: tokens, babylon: { [nile[4]!]: 12 } }, // babylon: 12 pts on the same plain
      hands: { egypt: { 'calamity:flood': 1 } },
    });
    s = resolve(s); // egypt sheds 16; then directs the 10-point secondary loss onto babylon
    expect(populationCount(s, 'egypt')).toBe(0); // lost its 16 (capped at 17)
    expect(populationCount(s, 'babylon')).toBe(2); // directed to lose 10 of its 12 on the plain
  });

  it('Flood: a secondary victim with Engineering loses at most 7 on the flood plain (§30.515)', () => {
    const tokens: Record<string, number> = {};
    for (const aid of nile.slice(0, 4)) tokens[aid] = 4;
    let s = scenario({
      tokens: { egypt: tokens, babylon: { [nile[4]!]: 12 } },
      hands: { egypt: { 'calamity:flood': 1 } },
    });
    s.players['babylon']!.advances = ['engineering'];
    s = resolve(s);
    expect(populationCount(s, 'babylon')).toBe(5); // capped at 7 → 12 − 7
  });

  it('every flood-plain area belongs to exactly one listed flood plain (§4.42)', () => {
    const fp = areas.filter((a) => a.isFloodplain && !a.isWater).map((a) => a.id).sort();
    expect([...floodPlainOf.keys()].sort()).toEqual(fp);
  });

  it('Flood stays on its own plain: Etruria borders Gaul but they are separate plains (report 132ad04e)', () => {
    let s = scenario({
      tokens: { egypt: { 'etruria-2': 4 }, babylon: { rubicon: 3, gaul: 5 } },
      hands: { egypt: { 'calamity:flood': 1 } },
    });
    s = resolve(s);
    expect(s.areas['rubicon']?.tokens['babylon'] ?? 0).toBe(0); // same plain: hit
    expect(s.areas['gaul']?.tokens['babylon']).toBe(5);        // different plain: untouched
  });

  it('Cities on black sites survive Flood; white sites do not (§30.511)', () => {
    // Susa is a black site on the Tigris-Euphrates plain, Ur a white one.
    let s = scenario({ tokens: { egypt: { mesopotamia: 2, gaza: 8 } }, cities: { egypt: ['susa', 'ur'] }, hands: { egypt: { 'calamity:flood': 1 } } });
    s = resolve(s);
    expect(s.areas['susa']?.city).toBe('egypt');
    expect(s.areas['ur']?.city).toBeUndefined();
    expect(s.areas['mesopotamia']?.tokens['egypt'] ?? 0).toBe(0);
  });

  it('The black flood-plain sites are real flood-plain city sites (§4.43)', () => {
    expect([...FLOOD_SAFE_SITES].sort()).toEqual(['moesia', 'pura', 'shahi-tumo', 'susa']);
    for (const aid of FLOOD_SAFE_SITES) {
      expect(areaById.get(aid)?.isCitySite).toBe(true);
      expect(floodPlainOf.has(aid)).toBe(true);
    }
  });

  it('A primary with only a safe city on the plain loses nothing, and no coastal city, but rivals there still flood (§30.511/.512/.514)', () => {
    const dry = coastal.find((a) => !a.isFloodplain)!.id;
    const support = land.find((a) => !a.isFloodplain && a.id !== dry)!.id;
    let s = scenario({
      tokens: { egypt: { [support]: 8 }, babylon: { ur: 4 } },
      cities: { egypt: ['susa', dry] },
      hands: { egypt: { 'calamity:flood': 1 } },
    });
    s = resolve(s);
    expect(s.areas['susa']?.city).toBe('egypt');
    expect(s.areas[dry]?.city).toBe('egypt');
    expect(s.areas['ur']?.tokens['babylon'] ?? 0).toBe(0);
  });

  it('A rival whose only unit on the plain is a safe city is not a secondary victim (§30.511/.512)', () => {
    let s = scenario({
      tokens: { egypt: { ur: 3 }, babylon: { gaza: 4 } },
      cities: { babylon: ['susa'] },
      hands: { egypt: { 'calamity:flood': 1 } },
    });
    s = resolve(s);
    expect(s.areas['susa']?.city).toBe('babylon');
    expect(s.areas['ur']?.tokens['egypt'] ?? 0).toBe(0);
  });

  it('Flood with no flood-plain units eliminates a coastal city (§30.514)', () => {
    const dry = coastal.find((a) => !a.isFloodplain)!.id; // a coastal, non-flood-plain area
    let s = scenario({ tokens: { egypt: { [dry]: 6 } }, cities: { egypt: [dry] }, hands: { egypt: { 'calamity:flood': 1 } } });
    s = resolve(s);
    expect(s.areas[dry]?.city).toBeUndefined(); // the coastal city is gone
  });

  it('Volcanic Eruption destroys every unit in the volcano’s areas (§30.211)', () => {
    let s = scenario({ tokens: { egypt: { campania: 3, neapolis: 2 } }, cities: { egypt: ['campania'] }, hands: { egypt: { 'calamity:volcano': 1 } } });
    s = resolve(s);
    expect(s.areas['campania']?.city).toBeUndefined();
    expect(populationCount(s, 'egypt')).toBe(0); // Vesuvius wipes campania + neapolis
  });

  it('Volcano: an exact site-damage tie is broken by the primary victim (§30.211)', () => {
    const safe = land.find((a) => !['campania', 'neapolis', 'milazzo', 'syracus', 'thera'].includes(a.id))!.id;
    let s = scenario({
      tokens: { egypt: { [safe]: 4 } }, // support for the surviving city
      cities: { egypt: ['campania', 'milazzo'] }, // one city in each of two volcanoes ⇒ equal damage
      hands: { egypt: { 'calamity:volcano': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingPick?.stage).toBe('volcanoSite');
    expect(s.pendingPick?.candidates).toEqual(['campania', 'milazzo']); // each volcano is offered by the area holding the victim's city
    expect(adapter.currentActor(s)).toBe('egypt'); // the primary chooses
    s = adapter.applyAction(s, { type: 'pickAreas', areas: ['campania'] }, 'egypt'); // erupt Vesuvius
    expect(s.areas['campania']?.city).toBeUndefined(); // erupted
    expect(s.areas['milazzo']?.city).toBe('egypt'); // the other volcano spared
  });

  it('Volcano tie: a two-area volcano is offered by the area holding the city, not its empty neighbour (report aeed468d)', () => {
    const safe = land.find((a) => !['campania', 'neapolis', 'milazzo', 'syracus', 'thera'].includes(a.id))!.id;
    let s = scenario({
      tokens: { egypt: { [safe]: 4 } },
      cities: { egypt: ['syracus', 'thera'] }, // Etna (via Syracus; Milazzo empty) ties with Thera
      hands: { egypt: { 'calamity:volcano': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingPick?.stage).toBe('volcanoSite');
    expect(s.pendingPick?.candidates).toEqual(['syracus', 'thera']);
    s = adapter.applyAction(s, { type: 'pickAreas', areas: ['thera'] }, 'egypt');
    expect(s.areas['thera']?.city).toBeUndefined();
    expect(s.areas['syracus']?.city).toBe('egypt');
  });

  it('volcano-site data matches the three §4.41 volcanoes (guards the engine grouping)', () => {
    const ids = areas.filter((a) => a.isVolcanoSite).map((a) => a.id).sort();
    expect(ids).toEqual(['campania', 'milazzo', 'neapolis', 'syracus', 'thera'].sort());
  });

  it('Earthquake (no volcano-area city) destroys a city; Engineering reduces it instead (§30.212/.213)', () => {
    function quakePop(eng: boolean): number {
      let s = scenario({
        tokens: { egypt: { [land[0]!.id]: 6 } }, // enough to support the surviving city
        cities: { egypt: [land[1]!.id, land[2]!.id] },
        hands: { egypt: { 'calamity:volcano': 1 } },
      });
      s.players['egypt']!.advances = eng ? ['engineering'] : [];
      s = resolve(s);
      expect(cityCount(s, 'egypt')).toBe(1); // exactly one city lost either way
      return populationCount(s, 'egypt');
    }
    expect(quakePop(true)).toBeGreaterThan(quakePop(false)); // Engineering substitutes tokens
  });
});

describe('§30.52 Barbarian Hordes', () => {
  it('lands in a start area, breaks the defenders and razes the city', () => {
    const start = civById.get('egypt')!.start; // barbarians land in a start area
    let s = scenario({
      tokens: { egypt: { [start]: 3 } },
      cities: { egypt: [start] },
      hands: { egypt: { 'calamity:barbarianhordes': 1 } },
    });
    expect(cityCount(s, 'egypt')).toBe(1);
    s = resolve(s);
    expect(cityCount(s, 'egypt')).toBe(0); // 15-horde overwhelms 3 defenders, razes the city
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('Crete is immune as the primary victim', () => {
    const start = civById.get('crete')!.start;
    let s = scenario({
      players: ['crete', 'babylon'],
      tokens: { crete: { [start]: 12 } },
      hands: { crete: { 'calamity:barbarianhordes': 1 } },
    });
    s = resolve(s);
    expect(populationCount(s, 'crete')).toBe(12); // untouched
  });

  it('an exact placement-damage tie is broken by the §30.5251 chooser', () => {
    // egypt has equal token strength in two of its start areas ⇒ a tie.
    let s = scenario({
      tokens: { egypt: { thebes: 3, 'upper-egypt': 3 } },
      hands: { egypt: { 'calamity:barbarianhordes': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingPick?.stage).toBe('barbarian');
    expect(s.pendingPick?.march?.here).toBeNull(); // initial placement choice
    expect(new Set(s.pendingPick?.candidates)).toEqual(new Set(['thebes', 'upper-egypt']));
    // No trader ⇒ the player with the most stock chooses; babylon (nothing on board) leads.
    expect(adapter.currentActor(s)).toBe('babylon');
    s = adapter.applyAction(s, { type: 'pickAreas', areas: ['thebes'] }, 'babylon');
    expect(populationCount(s, 'egypt')).toBeLessThan(6); // the horde landed and fought
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('a march tie right after a landing tie asks again, with fresh choices (report d0b9451d)', () => {
    // Thebes and Upper Egypt tie for the landing; from Thebes, Buhen and
    // Ptolemais tie for the march.
    let s = scenario({
      tokens: { egypt: { thebes: 3, 'upper-egypt': 3, buhen: 2, ptolemais: 2 } },
      hands: { egypt: { 'calamity:barbarianhordes': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    s = adapter.applyAction(s, { type: 'pickAreas', areas: ['thebes'] }, 'babylon');
    expect(s.pendingPick?.stage).toBe('barbarian');
    expect(s.pendingPick?.march?.here).toBe('thebes');
    expect(new Set(s.pendingPick?.candidates)).toEqual(new Set(['buhen', 'ptolemais']));
    expect(adapter.tryApplyAction(s, { type: 'pickAreas', areas: ['thebes'] }, 'babylon').ok).toBe(false);
    s = adapter.applyAction(s, { type: 'pickAreas', areas: ['buhen'] }, 'babylon');
    expect(s.pendingPick).toBeUndefined();
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('cross a water boundary to reach the victim, but never enter the sea (§30.5233)', () => {
    // Africa's only units: one token in Tunisia (a start area, so the horde lands
    // there) and one in Palermo on Sicily, which is cut off from Africa by water —
    // Carthago|Palermo is a border drawn through the sea. Overland Palermo is
    // unreachable; across that water boundary it is the one place left to hurt Africa.
    let s = scenario({
      players: ['africa', 'babylon'],
      tokens: { africa: { 'tunisia-2': 1, palermo: 1 } },
      hands: { africa: { 'calamity:barbarianhordes': 1 } },
    });
    s = resolve(s);
    const marches = s.log.filter((e) => e.kind === 'calamity.barbarians.march').map((e) => e.payload as { from: string; to: string });
    expect(marches.at(-1)).toMatchObject({ from: 'carthago', to: 'palermo' });
    expect(populationCount(s, 'africa')).toBe(0);
    expect(s.areas['palermo']?.tokens['__barbarian__']).toBe(2); // settled at Palermo's limit
    // Barbarians only ever stand in land areas.
    for (const [aid, a] of Object.entries(s.areas)) if (areaById.get(aid)?.isWater) expect(a.tokens['__barbarian__'] ?? 0).toBe(0);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('a Hordes card the victim drew and kept is untraded — the victim does not break the tie (report 982d311f)', () => {
    // Drawing a calamity records the drawer in calamityTradedFrom, so a card that
    // was never traded names its own holder there.
    let s = scenario({
      tokens: { egypt: { thebes: 3, 'upper-egypt': 3 } },
      hands: { egypt: { 'calamity:barbarianhordes': 1 } },
      tradedFrom: { barbarianhordes: 'egypt' },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    expect(s.pendingPick?.stage).toBe('barbarian');
    expect(adapter.currentActor(s)).toBe('babylon'); // most units in stock, not egypt
  });
});

describe('§29.3 upcoming calamities are public while resolving (report dcd11871)', () => {
  it('shows what is still to come, to every player, and clears when done', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 30 }, babylon: { [land[1]!.id]: 30 } },
      hands: { egypt: { 'calamity:famine': 1 }, babylon: { 'calamity:epidemic': 1 } },
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // Famine (level 3) resolves first and pauses for a choice; Epidemic (6) waits.
    expect(s.phase).toBe('calamity');
    expect(adapter.currentActor(s)).not.toBeNull();
    expect(s.calamityQueue).toEqual([{ calamity: 'epidemic', holder: 'babylon' }]);
    // Public: egypt's view carries it even though babylon's hand is hidden from egypt.
    const egyptView = adapter.viewFor(s, 'egypt');
    expect(egyptView.calamityQueue).toEqual([{ calamity: 'epidemic', holder: 'babylon' }]);
    expect(egyptView.players['babylon']!.hand).toEqual({});
    s = resolve(s);
    expect(s.calamityQueue).toBeUndefined();
  });
});

describe('§29.5 at most two calamities per primary victim', () => {
  it('a player holding three has one drawn out at random and returned to its stack (report 78ce4aab)', () => {
    const cards = ['calamity:famine', 'calamity:epidemic', 'calamity:civildisorder'];
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 30 }, babylon: { [land[1]!.id]: 30 } },
      hands: { egypt: Object.fromEntries(cards.map((c) => [c, 1])) },
    });
    const inStacks = (st: GameState, c: string) => [...Object.values(st.trade.stacks), ...Object.values(st.trade.returning ?? {})].flat().filter((x) => x === c).length;
    const before = cards.map((c) => inStacks(s, c));
    s = resolve(s);
    const struck = new Set((s.lastCalamities ?? []).filter((e) => e.holder === 'egypt').map((e) => e.calamityId));
    expect(struck.size).toBe(2);
    const dropped = s.log.filter((e) => e.kind === 'calamity.disregarded');
    expect(dropped).toHaveLength(1);
    const droppedIds = (dropped[0]!.payload as { calamities: string[] }).calamities;
    expect(droppedIds).toHaveLength(1);
    expect(struck.has(droppedIds[0]!)).toBe(false);
    // All three leave the hand and go back to their stacks (§29.5 / §29.7).
    expect(Object.keys(s.players['egypt']!.hand).filter((c) => c.startsWith('calamity:'))).toEqual([]);
    expect(cards.map((c) => inStacks(s, c))).toEqual(before.map((n) => n + 1));
  });

  it('two calamities both strike — the cap only bites above two', () => {
    let s = scenario({
      tokens: { egypt: { [land[0]!.id]: 30 }, babylon: { [land[1]!.id]: 30 } },
      hands: { egypt: { 'calamity:famine': 1, 'calamity:epidemic': 1 } },
    });
    s = resolve(s);
    expect((s.lastCalamities ?? []).filter((e) => e.holder === 'egypt')).toHaveLength(2);
    expect(s.log.some((e) => e.kind === 'calamity.disregarded')).toBe(false);
  });
});

describe('§30.61 Epidemic secondary victims', () => {
  it('orders 25 unit points of loss onto the strongest rival, sparing the trader', () => {
    let s = scenario({
      players: ['egypt', 'babylon', 'crete'],
      tokens: { egypt: { [land[0]!.id]: 20 }, babylon: { [land[1]!.id]: 30 }, crete: { [land[2]!.id]: 30 } },
      hands: { egypt: { 'calamity:epidemic': 1 } },
      tradedFrom: { epidemic: 'crete' }, // crete is exempt from secondary effects
    });
    s = resolve(s);
    expect(populationCount(s, 'egypt')).toBe(20 - 16); // primary -16
    // §30.611: no more than 10 may be ordered from any one player. crete (the
    // trader) is exempt, so babylon — the only eligible rival — absorbs just 10.
    expect(populationCount(s, 'babylon')).toBe(30 - 10);
    expect(populationCount(s, 'crete')).toBe(30); // the trader is untouched
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
});

describe('§30.81 Iconoclasm secondary victims', () => {
  it('reduces 2 rival cities, sparing the trader and any Theology holder', () => {
    const cityAreas = land.filter((a) => a.isCitySite).slice(0, 8).map((a) => a.id);
    const supp = land.filter((a) => !cityAreas.includes(a.id));
    let s = scenario({
      players: ['egypt', 'babylon', 'crete', 'assyria'],
      cities: { egypt: [cityAreas[0]!, cityAreas[1]!], babylon: [cityAreas[2]!, cityAreas[3]!], assyria: [cityAreas[4]!] },
      // support tokens spread one-per-area so they survive (2 per city).
      tokens: {
        egypt: { [supp[0]!.id]: 1, [supp[1]!.id]: 1, [supp[2]!.id]: 1, [supp[3]!.id]: 1 },
        babylon: { [supp[4]!.id]: 1, [supp[5]!.id]: 1, [supp[6]!.id]: 1, [supp[7]!.id]: 1 },
        assyria: { [supp[8]!.id]: 1, [supp[9]!.id]: 1 },
      },
      hands: { egypt: { 'calamity:iconoclasm': 1 } },
      tradedFrom: { iconoclasm: 'crete' },
    });
    s.players['assyria']!.advances = ['enlightenment', 'theology']; // Theology -> immune as secondary
    expect(cityCount(s, 'egypt')).toBe(2);
    s = resolve(s);
    expect(cityCount(s, 'egypt')).toBe(0); // primary loses up to 4 -> both its cities
    expect(cityCount(s, 'babylon')).toBe(0); // 2 secondary cities fall on the strongest rival
    expect(cityCount(s, 'assyria')).toBe(1); // Theology holder spared
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
});

describe('§30.523 Barbarian march', () => {
  it('marches surplus barbarians into an adjacent area with the victim\'s units', () => {
    const start = civById.get('egypt')!.start;
    const nbr = (adjacency[start] ?? []).find((n) => !areaById.get(n)?.isWater)!;
    let s = scenario({
      tokens: { egypt: { [start]: 2, [nbr]: 2 } },
      hands: { egypt: { 'calamity:barbarianhordes': 1 } },
    });
    s = resolve(s);
    // The horde overran the start area and marched on into the neighbour.
    expect(populationCount(s, 'egypt')).toBeLessThan(4);
    expect(s.areas[nbr]!.tokens['egypt'] ?? 0).toBe(0);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
});

describe('§30.5241 Barbarians head for the victim', () => {
  it('march through empty areas toward the nearest victim units, then settle within the limit', () => {
    const start = civById.get('egypt')!.start;
    // An area exactly two land steps from the start area.
    const one = new Set((adjacency[start] ?? []).filter((n) => !areaById.get(n)?.isWater));
    const two = [...one].flatMap((n) => (adjacency[n] ?? []).filter((m) => !areaById.get(m)?.isWater && m !== start && !one.has(m)))[0]!;
    let s = scenario({ tokens: { egypt: { [two]: 2 } }, hands: { egypt: { 'calamity:barbarianhordes': 1 } } });
    s = resolve(s);
    expect(s.areas[two]?.tokens['egypt'] ?? 0).toBe(0); // the horde reached them
    for (const [aid, a] of Object.entries(s.areas)) expect(a.tokens['__barbarian__'] ?? 0).toBeLessThanOrEqual(areaById.get(aid)!.sustains);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
});

describe('§30.91 Piracy', () => {
  it('turns the victim\'s and secondary victims\' coastal cities into pirate cities', () => {
    let s = scenario({
      players: ['egypt', 'babylon', 'crete'],
      cities: { egypt: [coastal[0]!.id, coastal[1]!.id], babylon: [coastal[2]!.id] },
      tokens: { egypt: { [land[5]!.id]: 4 }, babylon: { [land[6]!.id]: 4 } }, // support
      hands: { egypt: { 'calamity:piracy': 1 } },
      tradedFrom: { piracy: 'crete' }, // crete (the trader) cannot be a secondary victim
    });
    expect(cityCount(s, 'egypt')).toBe(2);
    expect(cityCount(s, 'babylon')).toBe(1);
    s = resolve(s);
    expect(cityCount(s, 'egypt')).toBe(0); // both coastal cities lost
    expect(cityCount(s, 'babylon')).toBe(0); // secondary victim lost its coastal city
    // Pirate cities now stand on those coasts.
    expect(s.areas[coastal[0]!.id]!.city).toBe('__pirate__');
    expect(s.areas[coastal[0]!.id]!.pirateCity).toBe(true);
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('the trader picks the victim’s cities, then the primary picks the secondaries’ (§30.911-912)', () => {
    const c0 = coastal[0]!.id, c1 = coastal[1]!.id, c2 = coastal[2]!.id, c3 = coastal[3]!.id;
    let s = scenario({
      players: ['egypt', 'babylon', 'crete'],
      cities: { egypt: [c0, c1], babylon: [c2], crete: [c3] },
      tokens: { crete: { [land[7]!.id]: 2 } }, // crete keeps its (un-pirated) city supported
      hands: { egypt: { 'calamity:piracy': 1 } },
      tradedFrom: { piracy: 'crete' }, // crete traded it ⇒ exempt as a secondary (§30.912)
    });
    while (s.phase === 'trade') s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
    // §30.911: the trader (crete) selects the victim's two coastal cities.
    expect(s.pendingPick?.stage).toBe('piracyPrimary');
    expect(adapter.currentActor(s)).toBe('crete');
    s = adapter.applyAction(s, { type: 'pickAreas', areas: [c0, c1] }, 'crete');
    expect(s.areas[c0]?.pirateCity).toBe(true);
    expect(s.areas[c1]?.pirateCity).toBe(true);
    // §30.912: the primary (egypt) selects the secondary victims' cities — crete is
    // exempt as the trader, so only babylon's coast is a candidate.
    expect(s.pendingPick?.stage).toBe('piracySecondary');
    expect(adapter.currentActor(s)).toBe('egypt');
    expect(s.pendingPick?.candidates).toEqual([c2]);
    s = adapter.applyAction(s, { type: 'pickAreas', areas: [c2] }, 'egypt');
    expect(s.areas[c2]?.pirateCity).toBe(true);
    expect(s.areas[c3]?.city).toBe('crete'); // the trader's coast is untouched
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
});
