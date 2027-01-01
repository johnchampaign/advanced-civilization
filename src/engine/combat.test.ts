import { describe, expect, it } from 'vitest';
import { adapter, cityAssaultNeed, createGame } from './index.js';
import { areas, pieceCounts } from '../data/index.js';
import { pieceConservationProblems } from './helpers.js';
import type { GameState, PlayerId } from './types.js';

const sus1 = areas.find((a) => !a.isWater && a.sustains === 1)!;
const sus2 = areas.find((a) => !a.isWater && a.sustains === 2)!;
const cityArea = areas.find((a) => !a.isWater && a.id !== sus1.id && a.id !== sus2.id)!;
const elsewhere = areas.filter((a) => !a.isWater && ![sus1.id, sus2.id, cityArea.id].includes(a.id));

interface Opts { advances?: Partial<Record<PlayerId, string[]>>; hands?: Partial<Record<PlayerId, Record<string, number>>>; seed?: number; }

/** Controlled board at the movement phase (conflict runs next). */
function scenario(tokens: Record<PlayerId, Record<string, number>>, cities: Record<PlayerId, string[]>, opts: Opts = {}): GameState {
  const s = createGame({ players: ['egypt', 'babylon'], seed: opts.seed ?? 1, maxTurns: 60 });
  s.areas = {};
  for (const [owner, places] of Object.entries(tokens)) for (const [aid, n] of Object.entries(places)) (s.areas[aid] ??= { tokens: {} }).tokens[owner] = n;
  for (const [owner, aids] of Object.entries(cities)) for (const aid of aids) (s.areas[aid] ??= { tokens: {} }).city = owner;
  for (const id of s.seating) {
    const p = s.players[id]!;
    let board = 0, c = 0;
    for (const a of Object.values(s.areas)) { board += a.tokens[id] ?? 0; if (a.city === id) c++; }
    p.treasury = 0; p.stock = pieceCounts.tokens - board; p.citiesAvailable = pieceCounts.cities - c;
    p.advances = opts.advances?.[id] ?? [];
    p.hand = opts.hands?.[id] ?? {};
  }
  s.phase = 'movement';
  s.activeOrder = ['egypt', 'babylon'];
  s.actedThisPhase = [];
  s.negotiation = { turnPointer: 0, passStreak: 0, actions: 0, nextOfferId: 0, offers: [], completed: [] };
  return s;
}

/** Pass through movement so conflict (auto) resolves; settles at cityConstruction. */
function runConflict(s: GameState): GameState {
  let guard = 0;
  while (s.phase === 'movement' && guard++ < 10) s = adapter.applyAction(s, { type: 'pass' }, adapter.currentActor(s)!);
  return s;
}

describe('§24.2 token attrition', () => {
  it('eliminates the weaker nation; the stronger keeps the difference', () => {
    let s = scenario({ egypt: { [sus1.id]: 3 }, babylon: { [sus1.id]: 5 } }, {});
    s = runConflict(s);
    expect(s.areas[sus1.id]!.tokens['egypt'] ?? 0).toBe(0);
    expect(s.areas[sus1.id]!.tokens['babylon']).toBe(3); // 5 - 2 alternating losses
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('allows coexistence once the total no longer exceeds the area limit', () => {
    let s = scenario({ egypt: { [sus2.id]: 2 }, babylon: { [sus2.id]: 2 } }, {});
    s = runConflict(s);
    expect(s.areas[sus2.id]!.tokens['egypt']).toBe(1);
    expect(s.areas[sus2.id]!.tokens['babylon']).toBe(1);
  });

  it('equal forces in a one-token area remove simultaneously and depopulate it (§24.22)', () => {
    let s = scenario({ egypt: { [sus1.id]: 1 }, babylon: { [sus1.id]: 1 } }, {});
    s = runConflict(s);
    expect(s.areas[sus1.id]!.tokens['egypt'] ?? 0).toBe(0);
    expect(s.areas[sus1.id]!.tokens['babylon'] ?? 0).toBe(0); // both go — no arbitrary survivor
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('Metalworking removes last, so it wins an otherwise-even fight', () => {
    // Even 2v2 in a limit-1 area: without Metalworking the first remover (by seat)
    // loses; egypt with Metalworking forces babylon to remove first and survives.
    let s = scenario({ egypt: { [sus1.id]: 2 }, babylon: { [sus1.id]: 2 } }, {}, { advances: { egypt: ['metalworking'] } });
    s = runConflict(s);
    expect(s.areas[sus1.id]!.tokens['egypt']).toBe(1);
    expect(s.areas[sus1.id]!.tokens['babylon'] ?? 0).toBe(0);
  });
});

describe('§24.3 city assault', () => {
  it('leaves the city standing when the attacker brings fewer than 7 tokens', () => {
    let s = scenario({ egypt: { [cityArea.id]: 5 } }, { babylon: [cityArea.id] });
    s = runConflict(s);
    expect(s.areas[cityArea.id]!.city).toBe('babylon');
    expect(s.areas[cityArea.id]!.tokens['egypt'] ?? 0).toBe(0); // attackers removed
  });

  it('storms the city with 7+ tokens: city falls, attacker pillages and steals a card', () => {
    let s = scenario({ egypt: { [cityArea.id]: 7 } }, { babylon: [cityArea.id] }, { hands: { babylon: { ochre: 2 } } });
    s = runConflict(s);
    expect(s.areas[cityArea.id]!.city).toBeUndefined();
    // City replaced by 6 defenders; 7 vs 6 round-robin -> attacker keeps 2.
    expect(s.areas[cityArea.id]!.tokens['egypt']).toBe(2);
    expect(s.players['babylon']!.citiesAvailable).toBe(pieceCounts.cities); // city returned
    expect(s.players['egypt']!.treasury).toBe(3); // pillage (was 0)
    // Stole one of babylon's ochre cards.
    expect(s.players['egypt']!.hand['ochre']).toBe(1);
    expect(s.players['babylon']!.hand['ochre']).toBe(1);
    // The taker is told what they drew; nobody else sees it (report 605b96e6).
    expect(s.players['egypt']!.pillagedCards).toEqual([{ from: 'babylon', card: 'ochre', turn: s.turn, area: cityArea.id }]); // area: named in the pillage panel (report ba5f5637)
    expect(adapter.viewFor(s, 'egypt').players['egypt']!.pillagedCards).toHaveLength(1);
    expect(adapter.viewFor(s, 'babylon').players['egypt']!.pillagedCards).toBeUndefined();
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });

  it('pillage is up to three tokens, and the attacker may take fewer (§24.52, report 8e136395)', () => {
    let s = scenario({ egypt: { [cityArea.id]: 7 } }, { babylon: [cityArea.id] });
    s = runConflict(s);
    // The game stops and asks: it is the attacker's choice, not an automatic 3.
    expect(adapter.currentActor(s)).toBe('egypt');
    expect(s.pendingPillage?.[0]).toMatchObject({ attacker: 'egypt', area: cityArea.id, taken: 3 });
    expect(adapter.legalActions(s, 'egypt').map((a) => a.type === 'pillage' ? a.count : a.type)).toEqual([3, 2, 1, 0]);
    const stockBefore = s.players['egypt']!.stock;
    const one = adapter.applyAction(s, { type: 'pillage', count: 1 }, 'egypt');
    expect(one.players['egypt']!.treasury).toBe(1);
    expect(one.players['egypt']!.stock).toBe(stockBefore + 2); // the other two stay in stock
    expect(one.pendingPillage).toBeUndefined();
    expect(pieceConservationProblems(one, pieceCounts)).toEqual([]);
    // Declining entirely is legal too.
    const none = adapter.applyAction(s, { type: 'pillage', count: 0 }, 'egypt');
    expect(none.players['egypt']!.treasury).toBe(0);
    expect(none.players['egypt']!.stock).toBe(stockBefore + 3);
    expect(() => adapter.applyAction(s, { type: 'pillage', count: 4 }, 'egypt')).toThrow(/24\.52/);
  });

  it('Engineering lets an attacker storm a city with only 6 tokens', () => {
    const without = runConflict(scenario({ egypt: { [cityArea.id]: 6 } }, { babylon: [cityArea.id] }));
    expect(without.areas[cityArea.id]!.city).toBe('babylon'); // 6 < 7, fails

    const withEng = runConflict(scenario({ egypt: { [cityArea.id]: 6 } }, { babylon: [cityArea.id] }, { advances: { egypt: ['engineering'] } }));
    expect(withEng.areas[cityArea.id]!.city).toBeUndefined(); // 6 >= 6, succeeds
  });

  it('a defender with Engineering needs the attacker to bring 8', () => {
    const seven = runConflict(scenario({ egypt: { [cityArea.id]: 7 } }, { babylon: [cityArea.id] }, { advances: { babylon: ['engineering'] } }));
    expect(seven.areas[cityArea.id]!.city).toBe('babylon'); // 7 < 8, fails
  });
});

describe('combat step-through capture (lastCombats)', () => {
  it('records before forces, losses and the Metalworking modifier per area', () => {
    const s = runConflict(scenario({ egypt: { [sus1.id]: 3 }, babylon: { [sus1.id]: 5 } }, {}, { advances: { babylon: ['metalworking'] } }));
    const ev = s.lastCombats?.find((c) => c.area === sus1.id);
    expect(ev).toBeTruthy();
    expect(ev!.before.map((f) => f.id).sort()).toEqual(['babylon', 'egypt']);
    expect(ev!.before.find((f) => f.id === 'egypt')!.tokens).toBe(3); // forces at the start
    expect(ev!.modifiers.some((m) => /Metalworking/.test(m))).toBe(true); // §32.231 surfaced
    expect(ev!.after.find((f) => f.id === 'egypt')?.tokens ?? 0).toBe(0); // egypt wiped
  });

  it('keeps the starting forces after a pillage choice pauses the phase (report 734383c6)', () => {
    const second = elsewhere[0]!;
    const paused = runConflict(scenario(
      { egypt: { [cityArea.id]: 9, [second.id]: 9, [sus2.id]: 4 }, babylon: { [sus2.id]: 4 } },
      { babylon: [cityArea.id, second.id] },
    ));
    const report = paused.lastCombats;
    expect(report!.map((c) => c.area).sort()).toEqual([cityArea.id, second.id, sus2.id].sort());
    expect(paused.pendingPillage).toHaveLength(2);
    let s = adapter.applyAction(paused, { type: 'pillage', count: 3 }, 'egypt');
    expect(s.lastCombats).toEqual(report); // still one choice to go
    s = adapter.applyAction(s, { type: 'pillage', count: 3 }, 'egypt');
    expect(s.phase).not.toBe('conflict');
    expect(s.lastCombats).toEqual(report);
    expect(s.lastCombats!.find((c) => c.area === sus2.id)!.before.map((f) => f.tokens)).toEqual([4, 4]);
    expect(s.conflictResolved).toBeUndefined(); // next turn's conflicts run
  });
});

describe('§24.35 cityAssaultNeed', () => {
  it.each([
    [[], [], 7], [['engineering'], [], 6], [[], ['engineering'], 8], [['engineering'], ['engineering'], 7],
  ] as [string[], string[], number][])('attacker %j, defender %j needs %i', (egypt, babylon, need) => {
    const at = (n: number) => runConflict(scenario({ egypt: { [cityArea.id]: n } }, { babylon: [cityArea.id] }, { advances: { egypt, babylon } }));
    expect(cityAssaultNeed(scenario({}, {}, { advances: { egypt, babylon } }), 'egypt', 'babylon')).toBe(need);
    expect(at(need - 1).areas[cityArea.id]!.city).toBe('babylon');
    expect(at(need).areas[cityArea.id]!.city).toBeUndefined();
  });
});

describe('§24.34 pirate city assault', () => {
  const storm = (n: number, adv: string[]) => {
    let s = scenario({ egypt: { [cityArea.id]: n } }, {}, { advances: { egypt: adv } });
    s.areas[cityArea.id]!.city = '__pirate__'; s.areas[cityArea.id]!.pirateCity = true;
    s = runConflict(s);
    return s;
  };
  it('7 attackers vs 6 pirate defenders: the pirates remove first, 2 attackers survive', () => {
    const s = storm(7, []);
    expect(s.areas[cityArea.id]?.city).toBeUndefined();
    expect(s.areas[cityArea.id]?.tokens['egypt']).toBe(2);
    expect(s.areas[cityArea.id]?.tokens['__pirate__']).toBeUndefined();
    expect(pieceConservationProblems(s, pieceCounts)).toEqual([]);
  });
  it('Engineering applies to pirate cities: 6 attack, 5 defend (§24.35)', () => {
    const s6 = storm(6, ['engineering']);
    expect(s6.areas[cityArea.id]?.city).toBeUndefined();
    const s7 = storm(7, ['engineering', 'metalworking']);
    expect(s7.areas[cityArea.id]?.tokens['egypt']).toBe(3);
  });
});

