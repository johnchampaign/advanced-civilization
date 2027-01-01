import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type CSSProperties } from 'react';
import { Rng, recordPlay, recordFinish } from 'digital-boardgame-framework';
import { adapter, createGame, victoryScore, astRank, areaLimitFor, supportOutlook, cityAssaultNeed, FLOOD_SAFE_SITES, VOLCANO_GROUPS } from '../engine/index.js';
import type { Action, GameState, PlayerId, CalamityEvent, CombatEvent, TradeBundle } from '../engine/index.js';
import { advanceById, advances as ALL_ADVANCES, adjacency, areaById, astTrackFor, calamityById, civById, civilizations, commodityById, epochs, playAreas, shipNeighbors, ADVANCE_EFFECTS, CALAMITY_DESC } from '../data/index.js';
import type { AstTrack } from '../data/index.js';
import { HeuristicAI } from '../ai/heuristic.js';
import { availableNations, boardPresets, seatOnBoard, unavailableReason, type BoardPreset } from '../engine/boards.js';
import { bundleFace, handValue, miningAvailable, creditTowards, commoditySetValue, advancesFaceValue, outOfPlay, citySiteIn, civilWarSelectionOk } from '../engine/helpers.js';
import { submitStandaloneReport, fetchMyReports, resolutionNote, type MyReport } from '../client/api.js';
import { REPORT_CATEGORY } from '../report-meta.js';
import { anchors, BOARD_VIEWBOX, MAP_PANELS, ALL_SHAPES, COAST_SUBS, mainToCombined } from './anchors.js';
// Territory polygon per area id, for full-polygon selection/highlight on the board.
const SHAPE_BY_ID = new Map(ALL_SHAPES.map((s) => [s.id, s]));
import { useMapArt, type MapArt } from './mapArt.js';

// The rules-default four-player game (§16.6, eastern panels): these are exactly
// the four nations §16.6 makes available, so the default picks are legal.
const DEFAULT_PLAYERS: PlayerId[] = ['egypt', 'babylon', 'assyria', 'asia'];
const ai = new HeuristicAI();
const BARB = '__barbarian__';
const PIRATE = '__pirate__';
export type View = 'map' | 'ast' | 'census' | 'tools' | 'goods' | 'log';

// ---- Local autosave (report f60ac6cf) -------------------------------------
// One slot: the in-progress hotseat/AI game is written after every action and
// offered for resume on the setup screen. Device-local by design — server-side
// persistence (and rated play) is what Online → vs AI already provides.
const AUTOSAVE_KEY = 'advciv-autosave';
// The last game to finish, kept so its final scores can be looked at again after
// closing the browser (report 6cd376c1). Replaced when the next game ends.
const FINISHED_KEY = 'advciv-last-finished';
interface SavedGame { savedAt: number; config: { players: PlayerId[]; human: PlayerId }; seats: Record<PlayerId, 'human' | 'ai'>; state: GameState }
function loadAutosave(key = AUTOSAVE_KEY): SavedGame | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const s = JSON.parse(raw) as SavedGame;
    // A save from a different engine schema can't be trusted to resume — but a
    // known older version is upgraded via the adapter's migrate() (v1→v2: prose
    // log lines become structured entries).
    if (s?.state?.schemaVersion !== adapter.schemaVersion) {
      if (typeof s?.state?.schemaVersion === 'number' && s.state.schemaVersion < adapter.schemaVersion && adapter.migrate) {
        s.state = adapter.migrate(s.state, s.state.schemaVersion);
      } else return null;
    }
    if (!Array.isArray(s.config?.players) || !s.config.players.every((p) => !!s.state.players?.[p])) return null;
    if (!s.seats || s.config.players.some((p) => s.seats[p] !== 'human' && s.seats[p] !== 'ai')) return null;
    return s;
  } catch { return null; }
}
function clearAutosave() { try { localStorage.removeItem(AUTOSAVE_KEY); } catch { /* ignore */ } }

/** The board preset in effect for a player count: the chosen one if it exists
 *  at that count, else the rules default (first preset). */
export function effectiveBoardPreset(numPlayers: number, presetId: string | null): BoardPreset {
  const presets = boardPresets(numPlayers);
  return presets.find((b) => b.id === presetId) ?? presets[0]!;
}

/** Rules-§16 board picker: the legal board configurations for the player count
 *  (plus the full-map house variant). Shared by the hotseat setup and the
 *  online lobby. */
export function BoardPicker({ numPlayers, presetId, onPick }: { numPlayers: number; presetId: string | null; onPick: (id: string) => void }) {
  const presets = boardPresets(numPlayers);
  const sel = effectiveBoardPreset(numPlayers, presetId);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
      <div style={{ fontSize: 13, color: 'var(--civ-gold)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5 }}>Board — {numPlayers} player{numPlayers === 1 ? '' : 's'}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'center', maxWidth: 700 }}>
        {presets.map((b) => (
          <button key={b.id} className={`civ-btn ${sel.id === b.id ? 'on' : ''}`} onClick={() => onPick(b.id)}
            title={b.id === 'main-only' ? 'House variant: the main board alone, without the Western Extension' : b.rule === 'house' ? 'Every board and nation (house variant)' : `Rules ${b.rule}: ${b.tokensPerPlayer} tokens per player`}
            style={{ fontWeight: sel.id === b.id ? 700 : 400, opacity: sel.id === b.id ? 1 : 0.7 }}>
            {sel.id === b.id ? '● ' : ''}{b.label} <span style={{ color: '#aaa' }}>· {b.tokensPerPlayer} tokens{b.rule !== 'house' ? ` · ${b.rule}` : ''}</span>
          </button>
        ))}
      </div>
      {sel.id === 'main-only' && numPlayers >= 7 && (
        <div style={{ fontSize: 12, color: 'var(--civ-amber)', maxWidth: 560, textAlign: 'center' }}>
          {numPlayers} nations share less land on the main board alone. The rules add the Western Extension for 7 or 8 players.
        </div>
      )}
    </div>
  );
}

/** Pre-game screen: the human picks the board (rules §16 for the player count),
 *  which civilization to play and which AI opponents to face. */
function CivSetup({ onStart, initial }: { onStart: (human: PlayerId, opponents: PlayerId[], boardPreset: string) => void; initial: PlayerId }) {
  const all = useMemo(() => [...civilizations].sort((a, b) => a.astOrder - b.astOrder), []);
  const [human, setHuman] = useState<PlayerId>(initial);
  const [opps, setOpps] = useState<PlayerId[]>(() => DEFAULT_PLAYERS.filter((p) => p !== initial).slice(0, 3));
  const [presetId, setPresetId] = useState<string | null>(null); // null = rules default for the count
  const numPlayers = 1 + opps.length;
  const preset = effectiveBoardPreset(numPlayers, presetId);
  // §16.6-16.8/§16.12: only these nations may be seated on the chosen board.
  const avail = useMemo(() => new Set(availableNations(preset.config)), [preset]);
  // Italy/Iberia follow the board: the pick swaps to whichever the board fields.
  useEffect(() => {
    const h = seatOnBoard(preset.config, human);
    if (h !== human) setHuman(h);
    setOpps((o) => { const n = [...new Set(o.map((x) => seatOnBoard(preset.config, x)))].filter((x) => x !== h); return n.length === o.length && n.every((x, i) => x === o[i]) ? o : n; });
  }, [preset, human]);
  const pickHuman = (id: PlayerId) => { setHuman(id); setOpps((o) => o.filter((x) => x !== id)); };
  // §16.1: two to eight players, so up to seven AI opponents.
  const toggleOpp = (id: PlayerId) => setOpps((o) => (o.includes(id) ? o.filter((x) => x !== id) : o.length < 7 ? [...o, id] : o));
  const invalid = [human, ...opps].filter((id) => !avail.has(id));
  const ok = opps.length >= 1 && opps.length <= 7 && invalid.length === 0;
  const swatch = (color: string, on: boolean, allowed: boolean) => ({
    borderLeft: `6px solid ${color}`,
    opacity: allowed ? (on ? 1 : 0.6) : 0.3,
    fontWeight: on ? 700 : 400,
    ...(on && !allowed ? { outline: '2px solid #e05555', opacity: 0.9 } : {}),
  } as const);
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, color: 'var(--civ-ink)', padding: 24, overflowY: 'auto' }}>
      <h1 style={{ margin: 0 }}>Advanced Civilization</h1>
      <BoardPicker numPlayers={numPlayers} presetId={presetId} onPick={setPresetId} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
        <div style={{ fontSize: 13, color: 'var(--civ-gold)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5 }}>Play as</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'center', maxWidth: 700 }}>
          {all.map((c) => (
            <button key={c.id} className={`civ-btn ${human === c.id ? 'on' : ''}`} onClick={() => pickHuman(c.id)} disabled={!avail.has(c.id) && human !== c.id}
              title={unavailableReason(preset.config, c.id)}
              style={swatch(c.color, human === c.id, avail.has(c.id))}>{human === c.id ? '★ ' : ''}{c.name}</button>
          ))}
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
        <div style={{ fontSize: 13, color: 'var(--civ-gold)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5 }}>Opponents — AI ({opps.length})</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'center', maxWidth: 700 }}>
          {all.filter((c) => c.id !== human).map((c) => (
            <button key={c.id} className={`civ-btn ${opps.includes(c.id) ? 'on' : ''}`} onClick={() => toggleOpp(c.id)} disabled={!avail.has(c.id) && !opps.includes(c.id)}
              title={unavailableReason(preset.config, c.id)}
              style={swatch(c.color, opps.includes(c.id), avail.has(c.id))}>{opps.includes(c.id) ? '✓ ' : ''}{c.name}</button>
          ))}
        </div>
      </div>
      <button className="civ-btn" disabled={!ok} style={{ fontSize: 16, padding: '10px 22px', fontWeight: 700 }} onClick={() => onStart(human, opps, preset.id)}>Begin as {civById.get(human)?.name} →</button>
      {invalid.length > 0
        ? <p className="civ-lbl" style={{ color: 'var(--civ-bad)', maxWidth: 560, textAlign: 'center' }}>{invalid.map((id) => civById.get(id)?.name ?? id).join(', ')} {invalid.length === 1 ? 'is' : 'are'} not available on this board (rules {preset.rule}) — unselect {invalid.length === 1 ? 'it' : 'them'}, or pick another board.</p>
        : <p className="civ-lbl" style={{ color: 'var(--civ-ink3)', maxWidth: 560, textAlign: 'center' }}>You play {civById.get(human)?.name}; the others are run by the AI. Choose 1–7 opponents. {preset.rule !== 'house' ? `Rules ${preset.rule}: ${preset.tokensPerPlayer} tokens per player.` : preset.id === 'main-only' ? `House variant: main board only, ${preset.tokensPerPlayer} tokens per player.` : `Full map: every nation, ${preset.tokensPerPlayer} tokens per player.`}</p>}
      <PlayCount />
      <ThemeToggle />
    </div>
  );
}

/** Light or dark background for the screens around the board — the setup,
 *  log, AST, census, tools and goods views and the pop-up windows. Dark is the
 *  default; some players find a light page easier to read and to copy text
 *  from (report 525be7fc). Remembered on this device; index.html applies it
 *  before the first paint. The board itself keeps its sea colours. */
const THEME_KEY = 'civ-theme';
export function ThemeToggle() {
  const [light, setLight] = useState(() => document.documentElement.classList.contains('civ-light'));
  const flip = () => {
    const next = !light;
    document.documentElement.classList.toggle('civ-light', next);
    try { if (next) localStorage.setItem(THEME_KEY, 'light'); else localStorage.removeItem(THEME_KEY); } catch { /* ignore */ }
    setLight(next);
  };
  return <button className="civ-btn" onClick={flip} title="Switch the page between a dark and a light background">{light ? '☾ Dark background' : '☀ Light background'}</button>;
}

/** Larger text in the action and status panels, with a taller bar to hold it (a
 *  smaller map). The trade screen rarely fits the usual 42% of the window, and
 *  its text was hard to read (reports 720557e9, 3788881a). Remembered on this
 *  device and applied before first paint, like the theme. */
const TEXT_KEY = 'civ-text';
export function TextSizeToggle() {
  const [large, setLarge] = useState(() => document.documentElement.classList.contains('civ-large'));
  const flip = () => {
    const next = !large;
    document.documentElement.classList.toggle('civ-large', next);
    try { if (next) localStorage.setItem(TEXT_KEY, 'large'); else localStorage.removeItem(TEXT_KEY); } catch { /* ignore */ }
    setLarge(next);
  };
  return <button className="civ-btn" onClick={flip} title="Make the bottom panel taller and its text larger, or put it back">{large ? '🔎 Normal text' : '🔎 Larger text'}</button>;
}

/** Best-effort "games played" counter from the games hub. Renders nothing until
 *  (and unless) the count loads — a down/slow counter never affects the screen. */
function PlayCount() {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    fetch('https://games-hub-5vo.pages.dev/stats?game=advanced-civilization')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live && d && typeof d.count === 'number') setN(d.count); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  if (!n) return null; // hide until there's a real (non-zero) count
  return <p className="civ-lbl" style={{ color: '#888' }}>{n.toLocaleString()} game{n === 1 ? '' : 's'} played</p>;
}

export default function App() {
  // Pre-game civilization picker: the human chooses which civ to play (and its
  // AI opponents) instead of always being seated as Egypt.
  const [started, setStarted] = useState(false);
  const [config, setConfig] = useState<{ players: PlayerId[]; human: PlayerId }>(
    () => ({ players: DEFAULT_PLAYERS, human: DEFAULT_PLAYERS[0]! }),
  );
  const [seats, setSeats] = useState<Record<PlayerId, 'human' | 'ai'>>(
    () => Object.fromEntries(DEFAULT_PLAYERS.map((p, i) => [p, i === 0 ? 'human' : 'ai'])) as Record<PlayerId, 'human' | 'ai'>,
  );
  const [state, setState] = useState<GameState>(() => createGame({ players: DEFAULT_PLAYERS, seed: 7, maxTurns: 60 }));
  const [selectedArea, setSelectedArea] = useState<string | null>(null);
  const [view, setView] = useState<View>('map');
  const rng = useRef(new Rng(7));

  const startGame = useCallback((human: PlayerId, opponents: PlayerId[], boardPreset: string) => {
    const players = [human, ...opponents];
    const seed = Date.now() & 0xffff;
    rng.current = new Rng(seed);
    setConfig({ players, human });
    setSeats(Object.fromEntries(players.map((p) => [p, p === human ? 'human' : 'ai'])) as Record<PlayerId, 'human' | 'ai'>);
    setState(createGame({ players, seed, maxTurns: 60, boardPreset, chooseStartAreas: true, autoSkip: true }));
    setView('map');
    setStarted(true);
    // Best-effort games-played counter (once per local game start). Local games
    // always include AI opponents, so the mode is 'ai'. Never throws/blocks.
    void recordPlay('advanced-civilization', 'ai');
  }, []);

  const actor = adapter.currentActor(state);
  const result = adapter.result(state);

  // Best-effort "game finished" beacon, paired with the recordPlay above (same
  // 'ai' mode). Fires once, on the live transition into game-over — the ref
  // starts true for an already-finished state, so re-renders, returning to the
  // setup screen, or resuming a save never re-fire it. Outcome is from the
  // human's seat: sole top score = win, tied top score = draw, otherwise loss.
  const wasOver = useRef(!!result);
  useEffect(() => {
    const over = !!result;
    if (started && over && !wasOver.current && result) {
      const w = result.winners;
      const outcome = w.length === 0 ? 'draw'
        : !w.includes(config.human) ? 'loss'
        : w.length === 1 ? 'win' : 'draw';
      void recordFinish('advanced-civilization', 'ai', { outcome });
    }
    wasOver.current = over;
  }, [started, result, config.human]);

  const legal = useMemo(() => (actor ? adapter.legalActions(state, actor) : []), [state, actor]);

  // Autosave the live game after every change; once it ends, move it to the
  // finished slot so the final scores can still be viewed later.
  const [saved, setSaved] = useState<SavedGame | null>(() => loadAutosave());
  const [finished, setFinished] = useState<SavedGame | null>(() => loadAutosave(FINISHED_KEY));
  useEffect(() => {
    if (!started) return;
    try {
      const snap: SavedGame = { savedAt: Date.now(), config, seats, state };
      if (result) { localStorage.removeItem(AUTOSAVE_KEY); localStorage.setItem(FINISHED_KEY, JSON.stringify(snap)); }
      else localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(snap));
    } catch { /* storage full/blocked — playing on without autosave is fine */ }
  }, [started, state, result, config, seats]);

  const resumeGame = useCallback(() => {
    const s = loadAutosave();
    if (!s) { setSaved(null); return; }
    rng.current = new Rng(Date.now() & 0xffff); // fresh randomness; all game data lives in the saved state
    setConfig(s.config); setSeats(s.seats); setState(s.state); setView('map'); setStarted(true);
  }, []);
  const viewFinished = useCallback(() => {
    const s = loadAutosave(FINISHED_KEY);
    if (!s) { setFinished(null); return; }
    wasOver.current = true; // already counted when it ended — don't report the finish again
    setConfig(s.config); setSeats(s.seats); setState(s.state); setView('map'); setStarted(true);
  }, []);

  useEffect(() => {
    if (!actor || result || seats[actor] !== 'ai') return;
    const t = setTimeout(async () => {
      const action = await ai.selectAction({ state, actor, adapter, rng: rng.current });
      setState((s) => { const r = adapter.tryApplyAction(s, action, actor); return r.ok ? r.state : adapter.applyAction(s, { type: 'pass' }, actor); });
    }, 220);
    return () => clearTimeout(t);
  }, [state, actor, result, seats]);

  // Why the last action bounced. A silently-swallowed rejection reads as a dead
  // button — a player whose ship batch was refused just saw "Finish moving" do
  // nothing at all (report ce1713db). Show the reason instead.
  const [rejected, setRejected] = useState<string | null>(null);
  const apply = useCallback((a: Action) => {
    if (!actor) return;
    // Use tryApplyAction so a now-illegal action (e.g. accepting an offer the AI
    // just consumed) is reported rather than throwing and blanking the screen.
    const r = adapter.tryApplyAction(state, a, actor);
    if (!r.ok) { console.warn('action rejected:', r.reason, a); setRejected(r.reason ?? 'That move is not allowed.'); return; }
    setRejected(null);
    setState(r.state);
    setSelectedArea(null);
  }, [actor, state]);
  useEffect(() => { setRejected(null); }, [state.phase, state.turn, actor]);

  const planner = useMovementPlanner(state, actor, legal, apply);
  const inMovement = !!actor && seats[actor] === 'human' && state.phase === 'movement';
  // Population-expansion placement by clicking the map (areas that can still grow).
  const inPlacement = !!actor && seats[actor] === 'human' && state.phase === 'populationExpansion';
  const placeCaps = (inPlacement && actor ? state.expansion?.caps[actor] : undefined) ?? {};
  const placeHighlight = useMemo(() => new Set(Object.entries(placeCaps).filter(([, c]) => c > 0).map(([a]) => a)), [placeCaps]);
  const onPlaceClick = useCallback((area: string | null) => { if (area && (placeCaps[area] ?? 0) > 0) apply({ type: 'placeTokens', placements: { [area]: 1 } }); }, [placeCaps, apply]);

  const boardRef = useRef<HTMLDivElement>(null);
  const recenterKey = useRef('');
  useEffect(() => {
    if (view !== 'map') return;
    // Finishing a move clears the origin; don't yank the view back to the
    // nation's heartland every time (report df6826ad) — only recenter on the
    // homeland when the actor, phase or view actually changes.
    if (inMovement && !planner.origin && recenterKey.current === `${actor}|${state.phase}|${view}`) return;
    recenterKey.current = `${actor}|${state.phase}|${view}`;
    const target = inMovement && planner.origin ? planner.origin : (actor ? nationFocusArea(state, actor) : null);
    const t = setTimeout(() => scrollBoardTo(boardRef.current, target), 60);
    return () => clearTimeout(t);
  }, [actor, state.phase, view, inMovement, planner.origin]);

  // "Show on the map" in the combat report (report fb36aaf7). The delay lets the
  // recentring effect above go first when this also switches back to the map.
  const showArea = useCallback((area: string) => { setView('map'); setTimeout(() => scrollBoardTo(boardRef.current, area), 150); }, []);

  const mapArt = useMapArt(); // bring-your-own board artwork (none shipped)
  // Back to the civilization picker. SYSTEM reads like a settings menu, so keep
  // the guard (report f60ac6cf) — but with autosave the game is recoverable, so
  // say so instead of threatening data loss.
  const newGame = () => { if (result || confirm('Return to the setup screen? Your game is auto-saved — you can resume it from there.')) { setSaved(loadAutosave()); setFinished(loadAutosave(FINISHED_KEY)); setStarted(false); } };

  // Gate AFTER all hooks (hooks must run unconditionally on every render).
  const finishedWinners = finished ? adapter.result(finished.state)?.winners ?? [] : [];
  if (!started) return (
    <>
      <div style={{ position: 'fixed', top: 10, left: '50%', transform: 'translateX(-50%)', zIndex: 200, maxWidth: '94vw', display: 'flex', flexDirection: 'column', gap: 6 }}>
      {saved && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', background: '#1a2f14', border: '1px solid #7fd17f', borderRadius: 8, padding: '8px 12px', boxShadow: '0 4px 18px #000c', color: '#e8f5e0', fontSize: 13 }}>
          <span>💾 Saved game — turn {saved.state.turn}, you are <b>{civById.get(saved.config.human)?.name ?? saved.config.human}</b> vs {saved.config.players.filter((p) => p !== saved.config.human).map((p) => civById.get(p)?.name ?? p).join(', ')}. <span style={{ color: '#a8c79a' }}>(Starting a new game replaces this save.)</span></span>
          <button className="civ-btn" onClick={resumeGame}>Resume</button>
          <button className="civ-btn" onClick={() => { clearAutosave(); setSaved(null); }}>Discard</button>
        </div>
      )}
      {finished && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', background: '#2a2414', border: '1px solid #c79a3a', borderRadius: 8, padding: '8px 12px', boxShadow: '0 4px 18px #000c', color: '#f3e6c8', fontSize: 13 }}>
          <span>🏁 Last finished game — turn {finished.state.turn}, you played <b>{civById.get(finished.config.human)?.name ?? finished.config.human}</b>{finishedWinners.length ? <>; won by <b>{finishedWinners.map((w) => civById.get(w)?.name ?? w).join(', ')}</b></> : ''}.</span>
          <button className="civ-btn" onClick={viewFinished}>View final scores</button>
        </div>
      )}
      </div>
      <CivSetup onStart={startGame} initial={config.human} />
    </>
  );

  // The nation shown in the status/info panels: the current actor, else seat 0.
  const focus = actor ?? state.seating[0]!;

  return (
    <AreaPeekProvider>
      <div ref={boardRef} style={{ flex: 1, position: 'relative', overflow: 'auto', background: view === 'map' ? '#0d3a4a' : 'var(--civ-view)' }}>
        <CombatModal events={state.lastCombats ?? []} you={focus} onShowArea={showArea} />
        {/* Replay calamities only once the phase is fully resolved (interactive
            choices happen inline during the phase, not via this replay). */}
        {/* "You" is the human's nation, not whoever is acting: keyed on the
            actor, the recap of your own calamity popped up every time an AI
            took a trade turn and vanished when it was yours again (report 5e7a71c1). */}
        <CalamityModal events={state.phase === 'calamity' ? [] : (state.lastCalamities ?? [])} you={config.human} />
        {view === 'map'
          ? <Board
              state={inMovement ? planner.previewState : state}
              selected={inMovement ? planner.origin : selectedArea}
              onSelect={inMovement ? planner.onBoardClick : inPlacement ? onPlaceClick : setSelectedArea}
              highlight={inMovement ? planner.highlight : inPlacement ? placeHighlight : legalAreas(legal, state.phase)}
              origin={inMovement ? (planner.voyage ? planner.voyage[planner.voyage.length - 1]!.area : planner.origin) : null}
              moved={inMovement ? planner.moved : undefined}
              zoomTo={inMovement ? planner.origin : null}
              art={mapArt.art}
            />
          : <InfoView view={view} state={state} focus={focus} />}
        {view === 'map' && <MapArtBanner mapArt={mapArt} />}
      </div>

      <div className="civ-bar" style={{ display: 'flex', gap: 6, padding: 6, minHeight: 170, maxHeight: 'var(--civ-bar-max, 42vh)' }}>
        {/* left nav */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, width: 78 }}>
          {(['map', 'ast', 'census', 'tools', 'goods', 'log'] as View[]).map((v) => (
            <button key={v} className={`civ-nav ${view === v ? 'on' : ''}`} onClick={() => setView(v)}>{v.toUpperCase()}</button>
          ))}
          <button className="civ-nav" onClick={newGame}>SYSTEM</button>
        </div>

        <StatusPanel state={state} id={focus} />

        {/* center: phase, message, actions */}
        <div className="civ-panel civ-grow" style={{ flex: 1, padding: 8, display: 'flex', flexDirection: 'column', gap: 6, overflow: 'auto' }}>
          {result ? (
            <div className="civ-msg" style={{ padding: 10 }}>
              <div>Game over — winner: <b>{result.winners.map((w) => civById.get(w)?.name).join(', ')}</b></div>
              <table style={{ marginTop: 8, fontSize: 13, borderCollapse: 'collapse' }}><tbody>
                {state.seating.map((id) => ({ id, score: victoryScore(state, id) })).sort((a, b) => b.score - a.score).map((r, i) => (
                  <tr key={r.id} style={{ fontWeight: result.winners.includes(r.id) ? 800 : 400 }}>
                    <td style={{ padding: '1px 8px', textAlign: 'right', color: '#9a8d6a' }}>{i + 1}.</td>
                    <td style={{ padding: '1px 8px' }}><span style={{ ...panelName(r.id), fontWeight: 'inherit' }}>{civById.get(r.id)?.name}</span>{result.winners.includes(r.id) ? ' 👑' : ''}</td>
                    <td style={{ padding: '1px 8px', textAlign: 'right', fontWeight: 700 }}>{r.score}</td>
                  </tr>
                ))}
              </tbody></table>
              <small style={{ color: '#9a8d6a' }}>Score = advances + commodity sets + treasury + A.S.T. position + cities (§35).</small>
            </div>
          ) : (
            <>
              <div className="civ-msg" style={{ padding: '6px 10px', textAlign: 'center' }}>
                {actor ? <><b style={panelName(actor)}>{civById.get(actor)?.name}</b> — {state.pendingStart ? 'is choosing a start area' : state.ninthStack?.awaiting ? 'may buy Gold/Ivory' : messageFor(state.phase)}</> : 'Resolving…'}
              </div>
              {rejected && (
                <div className="civ-msg" style={{ padding: '6px 10px', background: 'rgba(120,42,42,0.5)', border: '1px solid #c66', display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ flex: 1 }}>⚠ That didn’t go through: {rejected}</span>
                  <button className="civ-btn" style={{ padding: '0 8px' }} onClick={() => setRejected(null)}>✕</button>
                </div>
              )}
              <UpcomingCalamities state={state} />
              {actor && seats[actor] === 'human'
                ? (inMovement
                    ? <MovementControls planner={planner} />
                    : <ActionList legal={legal} selectedArea={selectedArea} phase={state.phase} onApply={apply} state={state} actor={actor} />)
                : <div className="civ-lbl" style={{ textAlign: 'center', padding: 8 }}>AI is taking its turn…</div>}
            </>
          )}
        </div>

        {/* right: phase + minimap */}
        <div className="civ-panel" style={{ width: 200, padding: 6, display: 'flex', flexDirection: 'column', gap: 4, overflowY: 'auto', minHeight: 0 }}>
          <div style={{ textAlign: 'center', fontWeight: 800, letterSpacing: 1 }}>{phaseLabel(state).toUpperCase()}</div>
          <div className="civ-lbl">Turn {state.turn}</div>
          <div style={{ flex: 1, border: '2px solid #7a4a18', background: '#0d3a4a', overflow: 'hidden', minHeight: 60 }} title="Click to jump the map here">
            <svg viewBox={`0 0 ${BOARD_VIEWBOX.w} ${BOARD_VIEWBOX.h}`} style={{ width: '100%', display: 'block', cursor: 'pointer' }}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
                setView('map');
                setTimeout(() => { const el = boardRef.current; if (el) el.scrollTo({ left: fx * el.scrollWidth - el.clientWidth / 2, top: fy * el.scrollHeight - el.clientHeight / 2, behavior: 'smooth' }); }, 80);
              }}>
              <rect x={0} y={0} width={BOARD_VIEWBOX.w} height={BOARD_VIEWBOX.h} fill="#14506a" />
              {ALL_SHAPES.filter((s) => !s.isWater).map((s) => <polygon key={s.id} points={s.points} fill="#c8a86a" stroke="none" />)}
            </svg>
          </div>
          <TextSizeToggle />
          <ThemeToggle />
          <HotseatReport state={state} focus={focus} />
        </div>
      </div>

      {/* turn-order tabs */}
      <div style={{ display: 'flex' }}>
        {state.activeOrder.map((id) => (
          <div key={id} className={`civ-tab ${actor === id ? 'act' : ''}`}>
            <span style={{ display: 'inline-block', width: 9, height: 9, background: civById.get(id)?.color, marginRight: 4, borderRadius: 2 }} />
            {civById.get(id)?.name}{seats[id] === 'ai' ? ' (AI)' : ''}
          </div>
        ))}
      </div>
    </AreaPeekProvider>
  );
}

function messageFor(phase: string): string {
  const verbs: Record<string, string> = {
    movement: 'is moving', cityConstruction: 'is building cities', trade: 'is trading', acquireAdvances: 'is acquiring advances',
  };
  return verbs[phase] ?? prettyPhase(phase);
}

/** The area best representing a nation's position (largest stack / a city), used
 *  to recenter the map on the player. */
export function nationFocusArea(state: GameState, id: PlayerId): string | null {
  let best: string | null = null, bestScore = -1;
  for (const [aid, a] of Object.entries(state.areas)) {
    if (!anchors[aid]) continue;
    const score = (a.tokens[id] ?? 0) + (a.city === id ? 6 : 0);
    if (score > bestScore && score > 0) { bestScore = score; best = aid; }
  }
  // Nothing on the board yet (choosing a start area, §16.3): the nation's usual start.
  const home = civById.get(id)?.start;
  return best ?? (home && anchors[home] ? home : null);
}

/** Smoothly scroll the board's scroll container so `areaId` is centered. The map
 *  SVG has no height until it loads, so defer until the image is ready. */
export function scrollBoardTo(container: HTMLElement | null, areaId: string | null) {
  if (!container || !areaId) return;
  const an = anchors[areaId];
  const svg = container.querySelector('svg') as SVGSVGElement | null; // the combined board canvas
  if (!an || !svg) return;
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const sx = rect.width / BOARD_VIEWBOX.w, sy = rect.height / BOARD_VIEWBOX.h;
  container.scrollTo({ left: an.x * sx - container.clientWidth / 2, top: an.y * sy - container.clientHeight / 2, behavior: 'smooth' });
}

export function legalAreas(legal: Action[], _phase: string): Set<string> {
  const set = new Set<string>();
  for (const a of legal) {
    if (a.type === 'move') a.moves.forEach((m) => set.add(m.to));
    if (a.type === 'buildCity') set.add(a.area);
    if (a.type === 'placeStart') set.add(a.area);
  }
  return set;
}

// ---- Board ---------------------------------------------------------------

/** Shared style for the small overlay control buttons on the board (zoom, terrain). */
const MAP_BTN: CSSProperties = { cursor: 'pointer', fontSize: 12, padding: '4px 9px', borderRadius: 6, border: '1px solid #7a4a18', background: 'rgba(13,58,74,0.88)', color: '#fff' };
/** Board magnification steps (report de3c488e). 1 = fit the window width. */
const ZOOM_LEVELS = [1, 1.5, 2, 3];

/** Regular n-gon centred at (cx,cy), `rot` degrees clockwise from "flat top".
 *  Population tokens are square, like the wooden cubes in the box; cities are a
 *  flat-topped octagon, reading as a ring of walls rather than another cube
 *  (reports 77d720f5, 998a60fc — markers must stay distinguishable at a glance). */
function polyPoints(cx: number, cy: number, r: number, sides: number, rot = 0): string {
  let pts = '';
  for (let k = 0; k < sides; k++) {
    const ang = (Math.PI / 180) * ((360 / sides) * k - 90 + rot);
    pts += `${(cx + r * Math.cos(ang)).toFixed(1)},${(cy + r * Math.sin(ang)).toFixed(1)} `;
  }
  return pts.trim();
}
/** Population token: a square, as on the original board. */
const tokenPoints = (cx: number, cy: number, r: number) => polyPoints(cx, cy, r * 1.32, 4, 45);
/** City: a flat-topped octagon (a walled footprint, not a square). */
const cityPoints = (cx: number, cy: number, r: number) => polyPoints(cx, cy, r * 1.3, 8, 22.5);

/** Hover-to-locate (report d0217cc6). Panels that list areas — cities to build,
 *  cities to reduce, units to give up — flag the area under the pointer here, and
 *  the board outlines it so you can see WHERE the name on the button is. */
const PeekCtx = createContext<{
  peek: ReadonlySet<string>; setPeek: (a: ReadonlySet<string>) => void;
  /** An area a report is showing on the map. Kept apart from `peek`, which any
   *  button the pointer passes over would clear. */
  spot: string | null; setSpot: (a: string | null) => void;
}>({ peek: new Set(), setPeek: () => {}, spot: null, setSpot: () => {} });
const NO_PEEK: ReadonlySet<string> = new Set();

export function AreaPeekProvider({ children }: { children: ReactNode }) {
  const [peek, setPeek] = useState<ReadonlySet<string>>(NO_PEEK);
  const [spot, setSpot] = useState<string | null>(null);
  const value = useMemo(() => ({ peek, setPeek, spot, setSpot }), [peek, spot]);
  return <PeekCtx.Provider value={value}>{children}</PeekCtx.Provider>;
}

/** Returns a factory for the hover/focus handlers that light an area (or a
 *  group of areas) up on the board — spread it onto a button: `{...peek(areaId)}`. */
export function useAreaPeek() {
  const { setPeek } = useContext(PeekCtx);
  // A button that vanishes when clicked (Civil War's "Keep the first faction")
  // never gets its mouse-leave, so the highlight stuck into the next turn
  // (report 70512871): clear it on press, and when the panel goes away.
  useEffect(() => () => setPeek(NO_PEEK), [setPeek]);
  return useCallback((area: string | readonly string[]) => {
    const on = () => setPeek(new Set(typeof area === 'string' ? [area] : area));
    const off = () => setPeek(NO_PEEK);
    return { onMouseEnter: on, onMouseLeave: off, onFocus: on, onBlur: off, onPointerDown: off };
  }, [setPeek]);
}

export function Board({ state, selected, onSelect, highlight, zoomTo, origin, moved, art }: {
  state: GameState; selected: string | null; onSelect: (a: string | null) => void; highlight: Set<string>;
  /** When set, the board zooms in toward this area's anchor (e.g. a chosen move origin). */
  zoomTo?: string | null;
  /** The move origin, drawn with a distinct marker so destinations read clearly. */
  origin?: string | null;
  /** Areas that received planned-but-not-official moves (dashed marker). */
  moved?: Set<string>;
  /** Bring-your-own map artwork (object-URLs per panel), or null to draw from geometry. */
  art?: MapArt | null;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  // The area a side-panel button is currently pointing at (report d0217cc6).
  const { peek, spot } = useContext(PeekCtx);
  // Optional terrain HUD (report e6de51c9): overlay glyphs for the printed
  // volcano / city-site / flood-plain markers so they can be read at a glance
  // without hovering each area. Off by default to keep the board uncluttered.
  const [showTerrain, setShowTerrain] = useState(false);
  // Board magnification (report de3c488e). Zooming widens the board's LAYOUT
  // width rather than applying a CSS transform — a transform doesn't create
  // scrollable overflow, which is exactly why the old scale-zoom was removed
  // (it hid edge territories). A wider layout box lets the parent
  // overflow:auto container pan the whole enlarged map naturally.
  const [zoom, setZoomRaw] = useState<number>(() => {
    try { const v = Number(localStorage.getItem('advciv-board-zoom')); return ZOOM_LEVELS.includes(v) ? v : 1; } catch { return 1; }
  });
  const wrapRef = useRef<HTMLDivElement>(null);
  const pendingCenter = useRef<{ fx: number; fy: number } | null>(null);
  const setZoom = (z: number) => {
    const el = wrapRef.current?.parentElement; // the overflow:auto board container
    if (el && el.scrollWidth > 0 && el.scrollHeight > 0) {
      pendingCenter.current = { fx: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth, fy: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight };
    }
    setZoomRaw(z);
    try { localStorage.setItem('advciv-board-zoom', String(z)); } catch { /* ignore */ }
  };
  // Restore the view centre right after the resized board lays out (and before
  // paint), so zooming feels anchored instead of snapping to the top-left.
  useLayoutEffect(() => {
    const p = pendingCenter.current; pendingCenter.current = null;
    const el = wrapRef.current?.parentElement;
    if (p && el) el.scrollTo({ left: p.fx * el.scrollWidth - el.clientWidth / 2, top: p.fy * el.scrollHeight - el.clientHeight / 2 });
  }, [zoom]);
  const zi = ZOOM_LEVELS.indexOf(zoom);
  void zoomTo; // (was a CSS scale-zoom; removed — it created overflow that the
  // scroll container couldn't pan, hiding edge territories. We scroll-center on
  // the origin instead, which keeps the whole map reachable.)
  // Rules-§16 play area: out-of-play areas draw greyed and take no interaction.
  const outSet = outOfPlay(state);
  const panelOn = (k: 'western' | 'main' | 'eastern') =>
    !state.board || (k === 'western' ? state.board.west : k === 'eastern' ? state.board.east : true);
  // The module's own greyout cover outline for each active crop, mapped into the
  // stitched canvas. Cover coordinates are NATIVE VASSAL main-panel space, which is
  // no longer the space area polygons live in, so they need the real transform —
  // the old BOARD_OFFSET.main shift is (0,0) and left the veil badly misregistered.
  const cropCovers = (state.board?.crops ?? [])
    .map((c) => ({
      key: c,
      pts: (playAreas.coverPolygons?.[c] ?? [])
        .map((p) => { const [x, y] = mainToCombined(p); return `${x.toFixed(1)},${y.toFixed(1)}`; })
        .join(' '),
    }))
    .filter((c) => c.pts.length > 0);
  return (
    <div ref={wrapRef} style={{ position: 'relative', width: zoom === 1 ? BOARD_VIEWBOX.w : `${zoom * 100}%`, maxWidth: zoom === 1 ? '100%' : undefined, margin: '0 auto' }}>
      {/* Map controls — sticky so they stay in view while panning a zoomed board. */}
      <div style={{ position: 'sticky', top: 10, left: 10, zIndex: 25, height: 0, width: 0, overflow: 'visible' }}>
        <div style={{ display: 'flex', gap: 5, width: 'max-content' }}>
          <button onClick={() => setZoom(ZOOM_LEVELS[zi - 1] ?? 1)} disabled={zi <= 0} title="Zoom out"
            style={{ ...MAP_BTN, minWidth: 28, fontWeight: 700, opacity: zi <= 0 ? 0.5 : 1 }}>−</button>
          <button onClick={() => setZoom(1)} title="Reset zoom to fit the window" style={MAP_BTN}>🔍 {Math.round(zoom * 100)}%</button>
          <button onClick={() => setZoom(ZOOM_LEVELS[zi + 1] ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1]!)} disabled={zi >= ZOOM_LEVELS.length - 1} title="Zoom in"
            style={{ ...MAP_BTN, minWidth: 28, fontWeight: 700, opacity: zi >= ZOOM_LEVELS.length - 1 ? 0.5 : 1 }}>+</button>
          <button
            onClick={() => setShowTerrain((s) => !s)}
            title="Show/hide terrain markers (🌋 volcano · 🏛 city site · 🌊 flood plain) and every land area's population limit (≤N)"
            style={{ ...MAP_BTN, background: showTerrain ? '#3a5a2a' : MAP_BTN.background }}>
            🌋 Terrain: {showTerrain ? 'on' : 'off'}
          </button>
        </div>
      </div>
      <svg viewBox={`0 0 ${BOARD_VIEWBOX.w} ${BOARD_VIEWBOX.h}`} style={{ width: '100%', display: 'block', background: '#0d3a4a' }}>
        {/* Board art: if the player has loaded their VASSAL module, draw the three
            map panels (West · Main · East). Otherwise draw from our own geometry:
            only ~13 sea zones are defined as areas, so painting every water polygon
            over a dark canvas leaves most of the sea as void. Instead paint the whole
            canvas sea-colour and draw only the LAND areas on top — unzoned space then
            correctly reads as sea, and the board looks like land masses in a sea. */}
        {art
          ? MAP_PANELS.filter((m) => panelOn(m.key)).map((m) => <image key={m.key} href={art[m.key]} x={m.x} y={m.y} width={m.w} height={m.h} />)
          : <>
              {/* Own geometry: every area is a full territory polygon. Draw water
                  first, then land, so island land sits over the sea it's cut into.
                  Coastal territories include their own coast, so they read as land. */}
              <rect x={0} y={0} width={BOARD_VIEWBOX.w} height={BOARD_VIEWBOX.h} fill="#14506a" />
              {[...ALL_SHAPES].sort((a, b) => (a.isWater ? 0 : 1) - (b.isWater ? 0 : 1)).map((s) => {
                // In-play coastal territories paint their coast (sea vs land sub-areas);
                // everything else is one flat fill by water/land/out.
                const subs = !outSet.has(s.id) ? COAST_SUBS[s.id] : undefined;
                if (subs) return (
                  <g key={s.id} pointerEvents="none">
                    {subs.map((sub, i) => (
                      <polygon key={i} points={sub.points} strokeLinejoin="round" strokeWidth={0.8}
                        fill={sub.kind === 'sea' ? '#14506a' : '#c8a86a'} stroke={sub.kind === 'sea' ? '#123f52' : '#9c7d3e'} />
                    ))}
                  </g>
                );
                return (
                  <polygon key={s.id} points={s.points} pointerEvents="none" strokeLinejoin="round" strokeWidth={1}
                    fill={outSet.has(s.id) ? '#59564c' : s.isWater ? '#14506a' : '#c8a86a'}
                    stroke={outSet.has(s.id) ? '#44423a' : s.isWater ? '#123f52' : '#9c7d3e'} />
                );
              })}
            </>}
        {/* §16: extension boards not in this game darken whole; main-board crops
            draw the module's own greyout cover outline as a veil. */}
        {MAP_PANELS.filter((m) => !panelOn(m.key)).map((m) => (
          <rect key={`off-${m.key}`} x={m.x} y={m.y} width={m.w} height={m.h} fill="#10141a" opacity={0.82} pointerEvents="none" />
        ))}
        {cropCovers.map((c) => (
          <polygon key={`crop-${c.key}`} points={c.pts} fill="#10141a" opacity={0.62}
            stroke="#e6e7e8" strokeWidth={2.5} strokeDasharray="10 6" strokeLinejoin="round" pointerEvents="none" />
        ))}
        {/* Render every anchored IN-PLAY area (not just occupied ones) so empty
            destination areas are clickable during movement; out-of-play areas
            (§16) take no markers and no clicks. */}
        {Object.keys(anchors).filter((aid) => !outSet.has(aid)).map((aid) => {
          const an = anchors[aid]!;
          const sh = SHAPE_BY_ID.get(aid);
          const a = state.areas[aid] ?? { tokens: {} as Record<string, number> };
          const meta = areaById.get(aid);
          const owners = Object.entries(a.tokens).filter(([, n]) => n > 0);
          // Carrying-capacity tag, shown when tokens/city would cover the printed
          // number on the map (occupied non-water areas) — and on every land area
          // while the Terrain layer is on, for planning ahead (report ba5f5637).
          const showCap = !!meta && !meta.isWater && (owners.length > 0 || !!a.city || showTerrain) && meta.sustains > 0;
          const agriHere = showCap && !a.city && !!agricultureHolder(state, aid);
          const isHi = highlight.has(aid);
          const isSel = selected === aid;
          const isPeek = peek.has(aid) || spot === aid;
          const isOrigin = origin === aid;
          const isMoved = !!moved?.has(aid);
          const isPirate = a.city === PIRATE;
          const cityColor = a.city ? (isPirate ? '#111' : (civById.get(a.city)?.color ?? '#444')) : null;
          const ships = Object.entries(a.ships ?? {}).filter(([, n]) => n > 0);
          return (
            <g key={aid} data-area={aid} onClick={() => onSelect(isSel ? null : aid)} onMouseEnter={() => setHovered(aid)} onMouseLeave={() => setHovered((h) => (h === aid ? null : h))} style={{ cursor: 'pointer' }}>
              {/* The whole territory polygon is the hit target (falls back to a
                  small circle only if an area has no polygon). */}
              {sh
                ? <polygon points={sh.points} fill={isSel ? '#ffffff22' : isOrigin ? '#ffd23f22' : 'transparent'} pointerEvents="all" />
                : <circle cx={an.x} cy={an.y} r={an.r + 6} fill="transparent" />}
              {(isHi || isSel || isOrigin) && sh && <polygon points={sh.points} fill="none" stroke={isOrigin ? '#ffd23f' : isSel ? '#fff' : '#5cf'} strokeWidth={isOrigin ? 4 : 3} strokeLinejoin="round" pointerEvents="none" />}
              {isMoved && sh && <polygon points={sh.points} fill="none" stroke="#ffd23f" strokeWidth={2.5} strokeDasharray="8 5" strokeLinejoin="round" pointerEvents="none" />}
              {/* Hover-to-locate: the area named by the button under the pointer. */}
              {isPeek && (sh
                ? <polygon points={sh.points} fill="#ff5cf133" stroke="#ff5cf1" strokeWidth={5} strokeLinejoin="round" pointerEvents="none" />
                : <circle cx={an.x} cy={an.y} r={an.r + 9} fill="none" stroke="#ff5cf1" strokeWidth={5} pointerEvents="none" />)}
              {a.city && <polygon points={cityPoints(an.x, an.y, an.r)} fill={cityColor!} stroke="#000" strokeWidth={2} strokeLinejoin="round" />}
              {isPirate && <text x={an.x} y={an.y + an.r * 0.45} textAnchor="middle" fontSize={an.r * 1.3} fill="#fff">☠</text>}
              {owners.map(([owner, n], i) => {
                const barb = owner === BARB;
                return (
                  <g key={owner}>
                    <polygon points={tokenPoints(an.x + i * 6, an.y, an.r)} fill={barb ? '#1a1a1a' : (civById.get(owner)?.color ?? '#888')} stroke={barb ? '#c33' : '#000'} strokeWidth={2} strokeLinejoin="round" opacity={0.95} />
                    <text x={an.x + i * 6} y={an.y + an.r * 0.4} textAnchor="middle" fontSize={an.r * 1.1} fontWeight="bold" fill={barb ? '#f55' : '#fff'}>{n}</text>
                  </g>
                );
              })}
              {ships.map(([owner, n], i) => (
                <g key={'s' + owner}>
                  <text x={an.x - an.r + i * 7} y={an.y - an.r - 2} fontSize={an.r * 0.9} fill={civById.get(owner)?.color ?? '#888'}>⛵</text>
                  {/* Two ships in one area drew as one sail, so scrapping one looked
                      like it hadn't worked (report 3f596192) — show the count. */}
                  {n > 1 && <text x={an.x - an.r + i * 7 + an.r * 0.8} y={an.y - an.r - 2} fontSize={an.r * 0.75} fontWeight="bold" fill="#fff" stroke="#000" strokeWidth={2.5} paintOrder="stroke" pointerEvents="none">{n}</text>}
                </g>
              ))}
              {showCap && (
                // Carrying-capacity hint, shown as "≤N" so it reads as a limit,
                // not a token/city. (Hover the area for the full breakdown.)
                <g pointerEvents="none">
                  <rect x={an.x + an.r - 2} y={an.y - an.r - 9} width={17} height={11} rx={5} fill="#0d3a4a" stroke="#cfe8ff" strokeWidth={0.5} opacity={0.85} />
                  {/* The limit that applies: one more for a nation alone here with
                      Agriculture (§32.241), shown in green (report 4c390266). */}
                  <text x={an.x + an.r + 6.5} y={an.y - an.r - 0.5} textAnchor="middle" fontSize={8} fontWeight="bold" fill={agriHere ? '#9be89b' : '#cfe8ff'}>≤{meta!.sustains + (agriHere ? 1 : 0)}</text>
                </g>
              )}
              {showTerrain && meta && (() => {
                const glyphs = [meta.isVolcanoSite && '🌋', meta.isCitySite && '🏛', meta.isFloodplain && '🌊'].filter(Boolean).join('');
                if (!glyphs) return null;
                return <text x={an.x} y={an.y + an.r + 11} textAnchor="middle" fontSize={an.r * 1.15} pointerEvents="none">{glyphs}</text>;
              })()}
            </g>
          );
        })}
      </svg>
      {hovered && anchors[hovered] && <AreaTooltip areaId={hovered} state={state} zoomed={!!zoomTo} />}
    </div>
  );
}

/** Always-available control to load the original board art from a VASSAL module.
 *  The shipped board is drawn from our own geometry (a rough schematic); loading
 *  the module swaps in the real maps locally. Collapses to a corner pill rather
 *  than vanishing, so the real-art path is reachable at any time. */
function MapArtBanner({ mapArt }: { mapArt: ReturnType<typeof useMapArt> }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('civ-art-banner-hidden') === '1');
  const collapse = () => { localStorage.setItem('civ-art-banner-hidden', '1'); setCollapsed(true); };
  const expand = () => { localStorage.removeItem('civ-art-banner-hidden'); setCollapsed(false); };
  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => { const f = e.target.files?.[0]; if (f) mapArt.importVmod(f); };
  if (mapArt.status === 'loading') return null;

  const pill = (label: string, onClick: () => void, accent = false) => (
    <button onClick={onClick} style={{
      position: 'absolute', left: 10, bottom: 10, zIndex: 25, cursor: 'pointer',
      background: accent ? '#ffd23f' : 'rgba(26,20,16,0.92)', color: accent ? '#1a1410' : '#ffd23f',
      border: '1px solid #ffd23f', borderRadius: 6, padding: '5px 11px', fontSize: 12, fontWeight: 700,
      boxShadow: '0 1px 6px rgba(0,0,0,0.5)',
    }}>{label}</button>
  );

  // Real art is loaded: small confirmation pill that can switch back to schematic.
  if (mapArt.status === 'ready') return pill('Board art: original ✓ · use schematic', mapArt.clearArt);
  // Collapsed and nothing to act on: a small pill that reopens the loader.
  if (collapsed && mapArt.status !== 'importing' && mapArt.status !== 'error') return pill('Load original board art…', expand, true);

  return (
    <div style={{
      position: 'absolute', left: 10, bottom: 10, zIndex: 25, maxWidth: 360,
      background: 'rgba(26,20,16,0.96)', color: '#fff', border: '2px solid #ffd23f',
      borderRadius: 8, padding: '10px 12px', fontSize: 13, lineHeight: 1.4, boxShadow: '0 2px 12px rgba(0,0,0,0.6)',
    }}>
      <div style={{ fontWeight: 800, marginBottom: 4 }}>Use the original board art</div>
      <div style={{ opacity: 0.9 }}>
        This build draws a plain schematic from its own map data. If you own the Advanced Civilization
        <b> VASSAL module</b>, load it here to play on the real maps — extracted in your browser and stored
        only on this device. Nothing is uploaded.
      </div>
      <div style={{ marginTop: 6, fontSize: 12 }}>
        Don’t have it?{' '}
        <a href="https://obj.vassalengine.org/images/e/ee/AdvancedCivilization_v1.0.vmod" target="_blank" rel="noopener noreferrer" style={{ color: '#ffd23f', fontWeight: 700 }}>
          Download the VASSAL module (.vmod)
        </a>{' '}from vassalengine.org, then load it above.
      </div>
      {mapArt.status === 'error' && <div style={{ color: '#ff9', marginTop: 6 }}>Couldn’t read that file: {mapArt.error}</div>}
      <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
        <label className="civ-btn" style={{ cursor: 'pointer', background: '#ffd23f', color: '#1a1410', fontWeight: 700, padding: '4px 10px', borderRadius: 5 }}>
          {mapArt.status === 'importing' ? 'Reading…' : 'Load .vmod…'}
          <input type="file" accept=".vmod,.zip,application/zip" onChange={onFile} style={{ display: 'none' }} disabled={mapArt.status === 'importing'} />
        </label>
        <button onClick={collapse} style={{ background: 'none', border: 'none', color: '#cfe8ff', cursor: 'pointer', fontSize: 12 }}>Use the schematic</button>
      </div>
    </div>
  );
}

/** The nation whose Agriculture raises this area's population limit by one: it
 *  must hold the area alone (§32.241) — in a contested area the printed limit
 *  stands. Null when nobody qualifies. */
function agricultureHolder(state: GameState, aid: string): PlayerId | null {
  const owners = Object.entries(state.areas[aid]?.tokens ?? {}).filter(([, n]) => n > 0).map(([o]) => o);
  return owners.length === 1 && !!state.players[owners[0]!]?.advances.includes('agriculture') ? owners[0]! : null;
}

/** Hover detail card for an area — shows population limit and occupants, since
 *  token markers can cover the printed carrying-capacity number on the map. */
function AreaTooltip({ areaId, state, zoomed }: { areaId: string; state: GameState; zoomed: boolean }) {
  const an = anchors[areaId]!;
  const meta = areaById.get(areaId);
  const a = state.areas[areaId];
  const owners = Object.entries(a?.tokens ?? {}).filter(([, n]) => n > 0);
  const ships = Object.entries(a?.ships ?? {}).filter(([, n]) => n > 0);
  const cityOwner = a?.city;
  const right = an.x > BOARD_VIEWBOX.w * 0.75; // flip to the left near the east edge
  const flags = [meta?.isCitySite && 'city site', meta?.isFloodplain && (FLOOD_SAFE_SITES.has(areaId) ? 'floodplain (city here is flood-safe)' : 'floodplain'), meta?.isVolcanoSite && 'volcano', meta?.isOpenSea && 'open sea'].filter(Boolean).join(' · ');
  const nameOf = (o: string) => (o === BARB ? 'Barbarians' : o === PIRATE ? 'Pirates' : civById.get(o)?.name ?? o);
  const agri = meta && !meta.isWater ? agricultureHolder(state, areaId) : null;
  return (
    <div style={{
      position: 'absolute', left: `${(an.x / BOARD_VIEWBOX.w) * 100}%`, top: `${(an.y / BOARD_VIEWBOX.h) * 100}%`,
      transform: `translate(${right ? 'calc(-100% - 14px)' : '14px'}, -50%) scale(${zoomed ? 0.56 : 1})`,
      transformOrigin: right ? 'right center' : 'left center',
      zIndex: 20, pointerEvents: 'none', background: 'rgba(26,20,16,0.96)', color: '#fff',
      border: '2px solid #ffd23f', borderRadius: 6, padding: '6px 9px', fontSize: 13, lineHeight: 1.35,
      maxWidth: 230, boxShadow: '0 2px 10px rgba(0,0,0,0.6)',
    }}>
      <div style={{ fontWeight: 800 }}>{meta?.name ?? areaId}</div>
      <div style={{ fontSize: 11, opacity: 0.85 }}>{meta?.isWater ? 'Sea' : `Population limit: ${meta?.sustains ?? '?'}`}{agri && meta ? ` · ${meta.sustains + 1} for ${nameOf(agri)} (Agriculture, alone here)` : ''}{flags && ` · ${flags}`}</div>
      {cityOwner && <div style={{ marginTop: 2 }}>🏛 {nameOf(cityOwner)} city</div>}
      {owners.length > 0 && (
        <div style={{ marginTop: 2, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {owners.map(([o, n]) => (
            <span key={o}><span style={{ display: 'inline-block', width: 9, height: 9, background: o === BARB ? '#1a1a1a' : (civById.get(o)?.color ?? '#888'), borderRadius: 2, marginRight: 3, verticalAlign: 'middle' }} />{nameOf(o)} {o === BARB ? `⚔ ${n}` : n}</span>
          ))}
        </div>
      )}
      {ships.length > 0 && <div style={{ marginTop: 2 }}>⛵ {ships.map(([o, n]) => `${nameOf(o)} ${n}`).join(', ')}</div>}
      {owners.length === 0 && !cityOwner && !meta?.isWater && <div style={{ fontSize: 11, opacity: 0.7 }}>empty</div>}
    </div>
  );
}

// ---- Status panel (In Stock / On Map / Treasury) -------------------------

export function StatusPanel({ state, id }: { state: GameState; id: PlayerId }) {
  const p = state.players[id]!;
  let boardTokens = 0, boardCities = 0;
  for (const a of Object.values(state.areas)) { boardTokens += a.tokens[id] ?? 0; if (a.city === id) boardCities += 1; }
  const Row = ({ label, vals }: { label: string; vals: [string, number][] }) => (
    <div>
      <div className="civ-lbl">{label}</div>
      <div style={{ display: 'flex', gap: 10, fontWeight: 800 }}>{vals.map(([t, n]) => <span key={t}>{t}{n}</span>)}</div>
    </div>
  );
  return (
    <div className="civ-panel civ-grow" style={{ width: 150, padding: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ background: civById.get(id)?.color, color: '#fff', textAlign: 'center', fontWeight: 800, padding: 2, borderRadius: 3 }}>
        {civById.get(id)?.name.toUpperCase()}
      </div>
      <Row label="IN STOCK" vals={[['◾', p.stock + unsettledPillage(state, id)], ['🏛', p.citiesAvailable], ['⛵', p.shipsAvailable]]} />
      <Row label="ON MAP" vals={[['◾', boardTokens], ['🏛', boardCities]]} />
      <Row label="TREASURY" vals={[['💰', p.treasury - unsettledPillage(state, id)]]} />
      <div className="civ-lbl">AST space {p.astSpace} · {epochs.find((e) => e.id === p.epoch)?.name}</div>
      {(() => {
        // Always-visible reminder of any calamity cards in hand (the player needs to
        // know they're holding e.g. Famine — and that non-tradables can't be passed on).
        const cals = Object.entries(p.hand).filter(([c, n]) => c.startsWith('calamity:') && n > 0).map(([c]) => c.slice(9));
        if (!cals.length) return null;
        return (
          <div style={{ background: '#7a2a2a', border: '1px solid #c97', borderRadius: 3, padding: 4 }}>
            <div className="civ-lbl" style={{ color: '#ffd2d2', fontWeight: 800 }}>⚠ CALAMITIES HELD</div>
            {cals.map((cid) => { const c = calamityById.get(cid); return <div key={cid} style={{ fontSize: 11, color: '#fff' }}>{c?.name ?? cid}{c && !c.tradable ? ' · can’t trade away' : ' · tradable'}</div>; })}
          </div>
        );
      })()}
    </div>
  );
}

// ---- Info views (AST / Census / Tools / Goods) ---------------------------

export function InfoView({ view, state, focus }: { view: View; state: GameState; focus: PlayerId }) {
  if (view === 'ast') return <AstView state={state} />;
  if (view === 'census') return <CensusView state={state} />;
  if (view === 'tools') return <ToolsView state={state} focus={focus} />;
  if (view === 'log') return <LogView state={state} />;
  return <GoodsView state={state} focus={focus} />;
}

/** The running game log (§ every recorded change), most-recent first so the
 *  latest events are visible without scrolling. `state.log` is the same record
 *  offered as a downloadable file; this just makes it browsable in-game. */
/** Render one log entry's text. Entries are structured (log-format v2, `msg`
 *  carries the prose) but a not-yet-migrated snapshot may still hold strings. */
function logMsg(l: GameState['log'][number] | string): string {
  return typeof l === 'string' ? l : l.msg ?? l.kind;
}

const PHASE_SHORT: Record<string, string> = {
  taxation: 'tax', populationExpansion: 'grow', census: 'census', shipConstruction: 'ships',
  movement: 'move', conflict: 'conflict', cityConstruction: 'cities', removeSurplus: 'surplus',
  tradeAcquisition: 'cards', trade: 'trade', calamity: 'calamity', acquireAdvances: 'advances',
  astAdjustment: 'ast',
};

function LogView({ state }: { state: GameState }) {
  const all = state.log ?? [];
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();
  const lines = q ? all.filter((l) => `${logMsg(l)} ${typeof l === 'string' ? '' : `${l.side ?? ''} ${l.kind} ${l.phase ?? ''}`}`.toLowerCase().includes(q)) : all;
  return (
    <div style={{ padding: 16, color: 'var(--civ-ink)' }}>
      <h2 style={{ marginTop: 0 }}>Game Log</h2>
      <div className="civ-lbl" style={{ color: 'var(--civ-ink3)', marginBottom: 8, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <span>Every state change and decision, most recent first — #id is the entry's permanent number ({q ? `${lines.length} of ${all.length}` : all.length} entries).</span>
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="filter (civ, area, phase, §rule…)"
          style={{ background: 'var(--civ-well)', color: 'var(--civ-ink)', border: '1px solid var(--civ-rule)', borderRadius: 4, padding: '2px 8px', fontSize: 12, width: 220 }} />
      </div>
      <div style={{ background: 'var(--civ-well)', borderRadius: 4, padding: 10, fontSize: 12, lineHeight: 1.7, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', maxWidth: 980 }}>
        {lines.length === 0 && <span className="civ-lbl">{q ? '(no entries match the filter)' : '(nothing has happened yet)'}</span>}
        {[...lines].reverse().map((l, i, rev) => {
          const e = typeof l === 'string' ? null : l;
          const side = e?.side ?? null;
          // A rule between phases, so a phase is easy to find when scrolling
          // back (report 605b96e6). The list is newest-first, so the line sits
          // under the last entry of the newer phase.
          const prev = i > 0 ? rev[i - 1] : undefined;
          const pe = prev && typeof prev !== 'string' ? prev : null;
          const newPhase = !!e && !!pe && (pe.turn !== e.turn || pe.phase !== e.phase);
          return (
            <div key={e?.seq ?? `legacy-${i}`} style={{ display: 'flex', gap: 8, alignItems: 'baseline', ...(newPhase ? { borderTop: '1px solid var(--civ-rule)', marginTop: 6, paddingTop: 4 } : {}) }}>
              <span style={{ color: 'var(--civ-faint)', minWidth: 42, textAlign: 'right', userSelect: 'none' }}>#{e ? e.seq + 1 : '·'}</span>
              <span style={{ color: 'var(--civ-dim)', minWidth: 74, userSelect: 'none', fontSize: 10 }}>
                {e ? `t${e.turn}·${PHASE_SHORT[e.phase ?? ''] ?? e.phase ?? ''}` : ''}
              </span>
              {side && <span style={{ color: civById.get(side)?.color ?? '#999', minWidth: 8, userSelect: 'none' }}>●</span>}
              <span style={{ whiteSpace: 'pre-wrap', flex: 1 }}>{logMsg(l)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const EPOCH_COLOR: Record<string, string> = {
  stone: '#8a5bb0', earlyBronze: '#3aa0d8', lateBronze: '#46b35a', earlyIron: '#e8c84a', lateIron: '#e07a3a',
};

/** The five civilization-card groups (§33.24 needs a card from each). */
const GROUP_COLOR: Record<string, string> = {
  Crafts: '#d98a3a', Arts: '#c0504d', Civics: '#8064a2', Sciences: '#4f9a52', Religion: '#3a8fc7',
};
/** Small colored dots for an advance's group(s). */
function GroupDots({ groups }: { groups: string[] }) {
  return <>{groups.map((g) => <span key={g} title={g} style={{ display: 'inline-block', width: 9, height: 9, borderRadius: '50%', background: GROUP_COLOR[g] ?? '#999', marginRight: 3, verticalAlign: 'middle' }} />)}</>;
}

/** §33.21-.25: a plain-language summary of an epoch's entry requirements. */
function epochRequirement(r: { cities?: number; cards?: number; cardGroups?: number; perSpaceCardValue?: boolean }): string {
  const parts: string[] = [];
  if (r.cities) parts.push(`${r.cities} cit${r.cities === 1 ? 'y' : 'ies'} in play`);
  if (r.cards) parts.push(`${r.cards} advance cards`);
  if (r.cardGroups) parts.push(r.cardGroups >= 5 ? 'a card from all 5 groups' : `cards from ${r.cardGroups} groups`);
  if (r.perSpaceCardValue) parts.push('the card-value points shown on each space');
  return parts.length ? parts.join(' · ') : 'no requirement (start)';
}

function AstView({ state }: { state: GameState }) {
  // Each nation's track splits its spaces among the ages differently, so the rows
  // are padded age by age: every age then starts in the same column, as the
  // columns of the printed table do (report fbe3ef74).
  const epochOf = (track: AstTrack, space: number) => [...epochs].reverse().find((e) => space >= (track.epochStart[e.id] ?? 1))!.id;
  const spacesByEpoch = (id: string) => {
    const track = astTrackFor(id);
    const by: Record<string, number[]> = {};
    for (let space = 1; space <= track.finishSpace; space++) (by[epochOf(track, space)] ??= []).push(space);
    return by;
  };
  const widths = Object.fromEntries(epochs.map((e) => [e.id, Math.max(0, ...state.seating.map((id) => spacesByEpoch(id)[e.id]?.length ?? 0))]));
  return (
    <div style={{ padding: 16, color: 'var(--civ-ink)' }}>
      <h2 style={{ marginTop: 0 }}>Archaeological Succession Table</h2>
      <table style={{ borderCollapse: 'collapse', fontSize: 11 }}>
        <thead>
          {/* Each age's entry requirements sit right above its own columns, so the
              coloured box lines up with the coloured spaces (report 55aa44fb). */}
          <tr>
            <td colSpan={2} style={{ padding: '2px 8px', verticalAlign: 'bottom', color: 'var(--civ-gold)', fontWeight: 800, fontSize: 11 }}>To enter each age you must have (§33):</td>
            {epochs.filter((e) => widths[e.id]! > 0).map((e) => (
              <td key={e.id} colSpan={widths[e.id]} style={{ padding: '4px 6px', verticalAlign: 'bottom', background: 'var(--civ-well)', borderLeft: '2px solid var(--civ-rule)', borderBottom: `5px solid ${EPOCH_COLOR[e.id]}` }}>
                <div style={{ fontWeight: 800, fontSize: 12 }}>{e.name}</div>
                <div style={{ fontSize: 11, color: 'var(--civ-ink2)' }}>{epochRequirement(e.requirements)}</div>
              </td>
            ))}
            <td />
          </tr>
        </thead>
        <tbody>
          {state.seating.map((id) => {
            const track = astTrackFor(id);
            const p = state.players[id]!;
            const liaStart = track.epochStart['lateIron'] ?? track.finishSpace;
            const by = spacesByEpoch(id);
            return (
              <tr key={id}>
                <td style={{ padding: '2px 8px', fontWeight: 800, color: civById.get(id)?.color }}>{civById.get(id)?.name}</td>
                <td style={{ padding: '2px 6px', textAlign: 'right', color: 'var(--civ-gold2)', fontWeight: 700 }} title="Total advance points (§33.25)">{advancesFaceValue(p.advances)}</td>
                {epochs.flatMap((e) => [
                  ...(by[e.id] ?? []).map((space) => {
                    const here = p.astSpace === space;
                    const liaVal = track.lateIronThresholds?.[space - liaStart];
                    return (
                      <td key={space} style={{ width: 38, height: 26, textAlign: 'center', background: EPOCH_COLOR[e.id], border: '1px solid var(--civ-rule)', color: '#1a1a1a', position: 'relative' }}>
                        {liaVal ?? ''}
                        {here && <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                          <span style={{ width: 14, height: 14, borderRadius: '50%', background: civById.get(id)?.color, border: '2px solid #fff' }} /></span>}
                      </td>
                    );
                  }),
                  ...Array.from({ length: widths[e.id]! - (by[e.id]?.length ?? 0) }, (_, k) => <td key={`${e.id}-pad${k}`} style={{ width: 38 }} />),
                ])}
                <td style={{ padding: '2px 6px' }}>🏁</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="civ-lbl" style={{ color: 'var(--civ-ink2)' }}>The gold number after each nation is its current advance-point total. Numbers in Late Iron Age spaces are the civilization-card point total needed to enter (§33.25). Dots are nation markers.</p>
    </div>
  );
}

function CensusView({ state }: { state: GameState }) {
  const rows = state.seating.map((id) => {
    const p = state.players[id]!;
    let tokens = 0, cities = 0, ships = 0;
    const shipAreas: [string, number][] = [];
    for (const [aid, a] of Object.entries(state.areas)) {
      tokens += a.tokens[id] ?? 0; if (a.city === id) cities++;
      const k = a.ships?.[id] ?? 0;
      if (k > 0) { ships += k; shipAreas.push([aid, k]); }
    }
    // handCount is set by viewFor for redacted (online) views; fall back to the
    // visible hand (hotseat / one's own seat) where the cards aren't hidden.
    const cards = p.handCount ?? Object.values(p.hand).reduce((s, n) => s + n, 0);
    return { id, tokens, cities, ships, shipAreas, cards, advances: p.advances, advPoints: advancesFaceValue(p.advances), stock: p.stock + unsettledPillage(state, id), treasury: p.treasury - unsettledPillage(state, id) };
  }).sort((a, b) => b.tokens - a.tokens || astRank(a.id) - astRank(b.id)); // §21.2: ties in A.S.T. order, as movement order uses
  const cell: CSSProperties = { padding: '3px 12px 3px 0', textAlign: 'right' };
  const head: CSSProperties = { ...cell, fontWeight: 700, color: 'var(--civ-ink2)' };
  return (
    <div style={{ padding: 16, color: 'var(--civ-ink)' }}>
      <h2 style={{ marginTop: 0 }}>Census &amp; Standings</h2>
      <div className="civ-lbl" style={{ color: 'var(--civ-ink3)', marginBottom: 10, maxWidth: 640 }}>
        Public information for every nation. A rival's advances, tokens and treasury are open knowledge — only their trade-card <i>contents</i> stay secret (§27.4), so just the number of cards they hold is shown.
      </div>
      <table style={{ fontSize: 14, borderCollapse: 'collapse' }}><tbody>
        <tr style={{ textAlign: 'right' }}>
          <th style={{ ...head, textAlign: 'left' }}>#</th>
          <th style={{ ...head, textAlign: 'left' }}>Nation</th>
          <th style={head}>Pop</th><th style={head}>Cities</th><th style={head} title="Ships on the board">Ships</th><th style={head}>Cards</th>
          <th style={head}>Advances</th><th style={head} title="Total face value of advances owned (Late Iron Age, §33.25)">Adv. points</th><th style={head}>Stock</th><th style={head}>Treasury</th>
        </tr>
        {rows.map((r, i) => (
          <tr key={r.id} style={{ borderTop: '1px solid var(--civ-rule)' }}>
            <td style={{ ...cell, textAlign: 'left' }}>{i + 1}</td>
            <td style={{ ...cell, textAlign: 'left', color: civById.get(r.id)?.color, fontWeight: 700 }}>{civById.get(r.id)?.name}</td>
            <td style={cell}>{r.tokens}</td>
            <td style={cell}>{r.cities}</td>
            <td style={cell}>{r.ships}</td>
            <td style={cell}>{r.cards}</td>
            <td style={cell}>{r.advances.length}</td>
            <td style={cell}>{r.advPoints}</td>
            <td style={cell}>{r.stock}</td>
            <td style={cell}>{r.treasury}</td>
          </tr>
        ))}
      </tbody></table>
      <StackChart state={state} />
      {/* Where every nation's ships are, so seapower can be gauged without
          hunting the map (report 605b96e6). */}
      {rows.some((r) => r.ships > 0) && (
        <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div className="civ-lbl" style={{ color: 'var(--civ-ink2)', fontWeight: 700 }}>Ships at sea and in port</div>
          {rows.filter((r) => r.ships > 0).map((r) => (
            <div key={r.id} style={{ fontSize: 12 }}>
              <span style={{ color: civById.get(r.id)?.color, fontWeight: 700, marginRight: 8 }}>{civById.get(r.id)?.name}</span>
              {r.shipAreas.map(([aid, k]) => `${areaById.get(aid)?.name ?? aid}${k > 1 ? ` ×${k}` : ''}`).sort().join(' · ')}
            </div>
          ))}
        </div>
      )}
      <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div className="civ-lbl" style={{ color: 'var(--civ-ink2)', fontWeight: 700 }}>Advances owned <span style={{ fontWeight: 400, color: 'var(--civ-dim)' }}>— in the order bought, earliest first</span></div>
        {rows.map((r) => (
          <div key={r.id} style={{ lineHeight: 1.9 }}>
            <span style={{ color: civById.get(r.id)?.color, fontWeight: 700, marginRight: 8 }}>{civById.get(r.id)?.name}</span>
            {r.advances.length === 0
              ? <span className="civ-lbl" style={{ color: 'var(--civ-dim)' }}>none yet</span>
              : r.advances.map((aid, n) => {
                  // Purchase order, numbered: an alphabetical list read as if
                  // Mysticism and Pottery were always bought last (report e0ceb10d).
                  const a = advanceById.get(aid); if (!a) return null;
                  return <span key={aid} title={`${a.groups.join(' / ')} · purchase #${n + 1}`} style={{ display: 'inline-block', fontSize: 11, padding: '1px 6px', margin: '0 4px 2px 0', borderRadius: 3, border: '1px solid var(--civ-rule)', borderLeft: `4px solid ${GROUP_COLOR[a.groups[0]!] ?? '#999'}`, background: 'var(--civ-chip)' }}><span style={{ color: 'var(--civ-dim)', marginRight: 4 }}>{n + 1}</span>{a.name}</span>;
                })}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Concise credit summary for an advance (what buying it discounts later). */
function creditSummary(id: string): string {
  const a = advanceById.get(id); if (!a) return '';
  const parts: string[] = [];
  for (const [g, v] of Object.entries(a.credits.byGroup)) parts.push(`+${v} to other ${g}`);
  for (const [c, v] of Object.entries(a.credits.byCard)) parts.push(`+${v} to ${advanceById.get(c)?.name ?? c}`);
  return parts.join(', ');
}

/** Full-details hover panel for an advance (groups, cost, prereqs, effect, credits). */
function AdvanceTip({ id }: { id: string }) {
  const a = advanceById.get(id)!;
  const credits = creditSummary(id);
  return (
    <div style={{ position: 'absolute', top: '100%', left: 0, marginTop: 3, zIndex: 60, width: 270, background: 'var(--civ-pop)', border: '1px solid #c79a3a', borderRadius: 6, padding: 10, boxShadow: '0 6px 24px #000', color: 'var(--civ-ink)', fontSize: 12, lineHeight: 1.5, textAlign: 'left', whiteSpace: 'normal' }}>
      <div style={{ fontWeight: 800, color: 'var(--civ-gold2)' }}>{a.name}</div>
      <div style={{ color: 'var(--civ-ink3)' }}><GroupDots groups={a.groups} />{a.groups.join(' / ')} · cost {a.cost}{a.prerequisites?.length ? ` · needs ${a.prerequisites.map((p) => advanceById.get(p)?.name ?? p).join(', ')}` : ''}</div>
      <div style={{ margin: '6px 0', color: 'var(--civ-ink2)' }}>{ADVANCE_EFFECTS[id] ?? ''}</div>
      {credits && <div style={{ color: 'var(--civ-cool)' }}>Credits: {credits}</div>}
    </div>
  );
}

/** An advance cell that reveals full details on hover. */
function AdvanceChip({ id, owned }: { id: string; owned: boolean }) {
  const a = advanceById.get(id)!;
  const [hover, setHover] = useState(false);
  return (
    <div onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      // While hovered, lift this cell above its neighbours (report bf94bb5e).
      // The "not yet bought" dimming lives on the label wrapper below, NOT on
      // this cell: an opacity < 1 here also faded the hover panel (which is a
      // child) and made it hard to read (report a2c57f6d) — and it created a
      // stacking context that trapped the panel's z-index inside the cell.
      style={{ position: 'relative', zIndex: hover ? 10 : undefined, padding: 6, borderRadius: 4, border: '1px solid var(--civ-rule)', borderLeft: `5px solid ${GROUP_COLOR[a.groups[0]!] ?? '#999'}`, background: owned ? 'var(--civ-owned)' : 'var(--civ-chip)', cursor: 'help' }}>
      <div style={{ opacity: owned ? 1 : 0.6 }}>
        <b>{a.name}</b><br /><small><GroupDots groups={a.groups} />{a.groups.join('/')} · {a.cost}</small>
      </div>
      {hover && <AdvanceTip id={id} />}
    </div>
  );
}

function ToolsView({ state, focus }: { state: GameState; focus: PlayerId }) {
  const owned = new Set(state.players[focus]!.advances);
  // §33: cards from how many distinct groups the player owns (Iron Age needs all 5).
  const groupNames = Object.keys(GROUP_COLOR);
  const ownedByGroup = (g: string) => ALL_ADVANCES.filter((a) => owned.has(a.id) && (a.groups as string[]).includes(g)).length;
  const represented = groupNames.filter((g) => ownedByGroup(g) > 0).length;
  const totalValue = advancesFaceValue(state.players[focus]!.advances); // §33.25: compared to Late Iron Age space values
  return (
    <div style={{ padding: 16, color: 'var(--civ-ink)' }}>
      <h2 style={{ marginTop: 0 }}>Civilization Advances — {civById.get(focus)?.name}</h2>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', marginBottom: 8 }}>
        <span style={{ fontSize: 22, fontWeight: 800, color: 'var(--civ-gold2)' }}>{totalValue}</span>
        <span className="civ-lbl" style={{ color: 'var(--civ-ink2)' }}>total advance value — must reach the point value of each Late Iron Age space to enter it (§33.25)</span>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
        {groupNames.map((g) => (
          <span key={g} style={{ fontSize: 12, padding: '2px 8px', borderRadius: 10, border: `1px solid ${GROUP_COLOR[g]}`, background: ownedByGroup(g) > 0 ? GROUP_COLOR[g] : 'transparent', color: ownedByGroup(g) > 0 ? '#1a1a1a' : 'var(--civ-ink2)', fontWeight: 700 }}>
            {g} · {ownedByGroup(g)}
          </span>
        ))}
        <span className="civ-lbl" style={{ color: represented >= 5 ? 'var(--civ-good)' : 'var(--civ-gold)', fontWeight: 700 }}>{represented}/5 groups represented (Iron Age needs all 5, §33.24)</span>
      </div>
      <div className="civ-lbl" style={{ color: 'var(--civ-ink3)', marginBottom: 8 }}>Hover any advance for its full effect, prerequisites and credits.</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 6, maxWidth: 720 }}>
        {ALL_ADVANCES.map((a) => <AdvanceChip key={a.id} id={a.id} owned={owned.has(a.id)} />)}
      </div>
    </div>
  );
}

function GoodsView({ state, focus }: { state: GameState; focus: PlayerId }) {
  const hand = state.players[focus]!.hand;
  const mining = miningAvailable(state.players[focus]!);
  const entries = Object.entries(hand).filter(([, n]) => n > 0).sort(([a], [b]) => byCardValue(a, b));
  const commCount = entries.filter(([c]) => !isCal(c)).reduce((a, [, n]) => a + n, 0);
  return (
    <div style={{ padding: 16, color: 'var(--civ-ink)' }}>
      <h2 style={{ marginTop: 0 }}>Trade Cards — {civById.get(focus)?.name}</h2>
      <p className="civ-lbl" style={{ marginTop: 0 }}>
        {commCount} commodity card{commCount === 1 ? '' : 's'} · total value <b>{handValue(hand, { mining })}</b>
        {' '}— a card alone is worth its number; a set of n of the same commodity is worth n² × its value, so collecting pays off.
      </p>
      {/* What plundering a city drew this turn (§24.51) — private to the taker (report 605b96e6). */}
      {(state.players[focus]!.pillagedCards ?? []).filter((t) => t.turn === state.turn).map((t, i) => (
        <p key={i} className="civ-lbl" style={{ marginTop: 0, color: 'var(--civ-gold2)' }}>
          Plundered from {civById.get(t.from)?.name ?? t.from} this turn: <b>{isCal(t.card) ? `⚠ ${calamityById.get(t.card.slice(9))?.name ?? t.card.slice(9)}` : commodityById.get(t.card)?.name ?? t.card}</b>
        </p>
      ))}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {entries.length === 0 && <span>(no cards)</span>}
        {entries.map(([c, n]) => {
          const cal = isCal(c);
          const calData = cal ? calamityById.get(c.slice(9)) : undefined;
          const setVal = cal ? 0 : commoditySetValue(c, n);
          return (
            <div key={c} style={{ padding: 8, borderRadius: 4, background: cal ? 'var(--civ-calcard)' : 'var(--civ-card)', minWidth: 90 }}>
              <b>{cal ? `⚠ ${calData?.name ?? c.slice(9)}` : commodityById.get(c)?.name ?? c}</b><br />
              <small>{cal ? (calData?.tradable ? 'calamity · tradable' : 'calamity · can’t trade away') : `value ${commodityById.get(c)?.value} ×${n} = ${setVal}`}</small>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---- Movement planner (click origin → set count → click destination) -----

interface QueuedMove { from: string; to: string; count: number; byShip?: boolean; via?: string }
interface VoyageStep { area: string; load?: number; unload?: number }

/** Walk a planned voyage from its start, mirroring the engine's §23.5 rules:
 *  areas entered, cargo aboard after each stop (unload then load, as the engine
 *  applies them), the §23.57 coastline side the ship is currently on, and which
 *  areas are legal next hops. Pure — used for live planning feedback. */
function walkVoyage(steps: VoyageStep[], range: number, astronomy: boolean, outSet: ReadonlySet<string>) {
  let sides: (string | null)[] = [null]; // every coastline the ship may be on (§23.57)
  let cargo = 0;
  const cargoAfter: number[] = [];
  for (const [i, st] of steps.entries()) {
    cargo -= st.unload ?? 0;
    cargo += st.load ?? 0;
    cargoAfter.push(cargo);
    if (i < steps.length - 1) {
      const next = steps[i + 1]!.area;
      const hops = (shipNeighbors.get(st.area) ?? []).filter((h) => h.to === next
        && (i === 0 || sides.some((side) => side == null || h.side == null || h.side === side)));
      sides = hops.length ? [...new Set(hops.map((h) => h.toSide))] : [null];
    }
  }
  const used = steps.length - 1;
  const last = steps[steps.length - 1]!;
  const legalNext = new Set<string>();
  if (used < range) {
    for (const h of shipNeighbors.get(last.area) ?? []) {
      if (steps.length > 1 && h.side != null && !sides.some((side) => side == null || side === h.side)) continue; // §23.57
      const a = areaById.get(h.to);
      if (!a || outSet.has(h.to)) continue;
      if (a.isOpenSea && !astronomy) continue; // §23.52/.54
      legalNext.add(h.to);
    }
  }
  const endsAtSea = !!areaById.get(last.area)?.isWater;
  const endsOnOpenSea = !!areaById.get(last.area)?.isOpenSea;
  return { used, cargo, cargoAfter, legalNext, endsAtSea, endsOnOpenSea };
}

export interface MovementPlanner {
  active: boolean;
  origin: string | null;
  count: number;
  queued: QueuedMove[];
  /** Areas to ring on the board: legal destinations when an origin is picked,
   *  else all areas the actor can move tokens out of. */
  highlight: Set<string>;
  /** Tokens still available to move out of `area` (start count minus queued). */
  available: (area: string) => number;
  /** Reachable destinations from the current origin (for off-screen fallback buttons). */
  destinations: { to: string; byShip?: boolean }[];
  /** When a coastal origin offers no embarkation, a plain-language reason why. */
  embarkHint: string | null;
  /** Areas where, as planned, tokens would be thrown away as surplus population
   *  at the end of the turn (§26.1) — shown as a confirm step before finishing. */
  surplusWarnings: { area: string; name: string; tokens: number; keep: number; lost: number; canBuild: boolean }[];
  /** Attacks on cities planned with too few tokens, which would all be lost (§24.31). */
  assaultWarnings: { area: string; name: string; city: PlayerId; tokens: number; need: number }[];
  /** What building a city on every site the plan fills would leave: supporting
   *  tokens against the 2 a city needs (§26.31) and stock for next turn's tax
   *  (§19.31). Null when the plan fills no city site. */
  cityOutlook: { builds: number; cities: number; support: number; short: number; stock: number; tax: number; revolt: number } | null;
  onBoardClick: (area: string | null) => void;
  setCount: (n: number) => void;
  removeQueued: (i: number) => void;
  /** Multi-stop voyage being planned (§23.56 ferrying), null when not planning.
   *  steps[0] is the ship's start; later stops were added by map clicks. */
  voyage: VoyageStep[] | null;
  /** Live §23.5 numbers for the voyage in progress. */
  voyageInfo: { used: number; range: number; cargo: number; cargoAfter: number[]; canFinish: boolean } | null;
  startVoyage: () => void;
  cancelVoyage: () => void;
  undoStop: () => void;
  finishVoyage: () => void;
  /** Adjust cargo at a stop; values are clamped to what the engine will accept. */
  setStopLoad: (i: number, n: number) => void;
  setStopUnload: (i: number, n: number) => void;
  queuedVoyages: VoyageStep[][];
  removeQueuedVoyage: (i: number) => void;
  /** Ships still unassigned at an area (after planned sailings/voyages). */
  shipsAt: (area: string) => number;
  /** Undo the most recently planned move. */
  undoLast: () => void;
  /** Submit the queued moves as one `move` action (player then done for phase). */
  commit: () => void;
  /** Pass without moving. */
  pass: () => void;
  /** The board state with all queued moves applied — render this during movement
   *  so planned moves show as already done (units sitting at their destinations). */
  previewState: GameState;
  /** Areas that received queued (not-yet-official) tokens, to mark on the board. */
  moved: Set<string>;
}

/** Drives the click-to-move flow, shared by hotseat and online clients. Pass the
 *  per-seat `legal` actions; the engine accepts any subset count, so we build the
 *  move from the chosen origin/destination/count rather than the enumerated
 *  full-stack options. */
export function useMovementPlanner(
  state: GameState, actor: PlayerId | null, legal: Action[], onApply: (a: Action) => void,
): MovementPlanner {
  const active = !!actor && state.phase === 'movement';
  const [origin, setOrigin] = useState<string | null>(null);
  const [count, setCountRaw] = useState(1);
  const [queued, setQueued] = useState<QueuedMove[]>([]);
  const [voyage, setVoyage] = useState<VoyageStep[] | null>(null);
  const [queuedVoyages, setQueuedVoyages] = useState<VoyageStep[][]>([]);

  // Reset whenever the turn, phase, or seat changes (e.g. after a commit/pass).
  useEffect(() => { setOrigin(null); setQueued([]); setCountRaw(1); setVoyage(null); setQueuedVoyages([]); }, [actor, state.phase, state.turn]);

  const advancesOf = state.players[actor ?? '']?.advances ?? [];
  const range = 4 + (advancesOf.includes('clothmaking') ? 1 : 0); // §23.52/.53
  const astronomy = advancesOf.includes('astronomy');
  const outSet = useMemo(() => outOfPlay(state), [state]);

  // Legal move options grouped by origin: to-area -> { max, byShip, via }.
  const moveOpts = useMemo(() => {
    const byFrom = new Map<string, Map<string, { max: number; byShip?: boolean; via?: string }>>();
    for (const a of legal) {
      if (a.type !== 'move') continue;
      const m = a.moves[0]!;
      if (!byFrom.has(m.from)) byFrom.set(m.from, new Map());
      const dest = byFrom.get(m.from)!;
      // Prefer the land option if an area is reachable both ways.
      if (!dest.has(m.to) || (!m.byShip && dest.get(m.to)!.byShip)) {
        dest.set(m.to, { max: m.count, ...(m.byShip ? { byShip: true } : {}), ...(m.via ? { via: m.via } : {}) });
      }
    }
    return byFrom;
  }, [legal]);

  const queuedFrom = useCallback((area: string) => queued.filter((q) => q.from === area).reduce((s, q) => s + q.count, 0)
    + [...queuedVoyages, ...(voyage ? [voyage] : [])].flat().filter((st) => st.area === area).reduce((s, st) => s + (st.load ?? 0), 0), [queued, queuedVoyages, voyage]);
  const available = useCallback((area: string) => (state.areas?.[area]?.tokens[actor ?? ''] ?? 0) - queuedFrom(area), [state, actor, queuedFrom]);
  // Ships are consumed by planning too: each planned sailing (or voyage) takes
  // one ship out of its start area. Without this the planner would let a single
  // ship be sent to several destinations at once — the preview then showed a
  // ship arriving in every one of them, and the engine rejected the whole batch,
  // so "Finish moving" appeared to do nothing (report ce1713db).
  const shipsLeft = useCallback((area: string) => (state.areas?.[area]?.ships?.[actor ?? ''] ?? 0)
    - queued.filter((q) => q.byShip && q.from === area).length
    - queuedVoyages.filter((v) => v[0]!.area === area).length
    - (voyage && voyage[0]!.area === area ? 1 : 0), [state, actor, queued, queuedVoyages, voyage]);

  const origins = useMemo(() => {
    const set = new Set<string>();
    // An area is a move origin if it has tokens to move, OR a ship that can relocate
    // (even with no tokens to carry) — §23.5.
    for (const [from, opts] of moveOpts) if (available(from) > 0 || (shipsLeft(from) > 0 && [...opts.values()].some((o) => o.byShip))) set.add(from);
    return set;
  }, [moveOpts, available, shipsLeft]);

  // Hide sailings once the origin's ships are all committed; a land option to the
  // same area stays available.
  const dests = useMemo(() => {
    const all = origin ? moveOpts.get(origin) : undefined;
    if (!all || !origin || shipsLeft(origin) > 0) return all;
    const out = new Map(all);
    for (const [to, o] of all) if (o.byShip) out.delete(to);
    return out;
  }, [origin, moveOpts, shipsLeft]);
  // ---- §23.56 voyage planning (multi-stop ferrying) ----
  const walk = useMemo(() => (voyage ? walkVoyage(voyage, range, astronomy, outSet) : null), [voyage, range, astronomy, outSet]);
  const voyageInfo = useMemo(() => (voyage && walk ? {
    used: walk.used, range, cargo: walk.cargo, cargoAfter: walk.cargoAfter,
    canFinish: walk.used >= 1 && walk.cargo === 0 && !walk.endsOnOpenSea,
  } : null), [voyage, walk, range]);

  const startVoyage = useCallback(() => {
    if (!origin || shipsLeft(origin) <= 0) return;
    setVoyage([{ area: origin }]);
    setOrigin(null);
  }, [origin, shipsLeft]);
  const cancelVoyage = useCallback(() => setVoyage(null), []);
  const undoStop = useCallback(() => setVoyage((v) => (v && v.length > 1 ? v.slice(0, -1) : v)), []);
  const finishVoyage = useCallback(() => {
    // NOTE: read `voyage` directly — enqueueing inside a setVoyage updater
    // double-fires under StrictMode (updaters must be pure).
    if (voyage && voyage.length >= 2) {
      setQueuedVoyages((qs) => [...qs, voyage]);
      setVoyage(null);
    }
  }, [voyage]);
  const setStopLoad = useCallback((i: number, n: number) => {
    setVoyage((v) => {
      if (!v) return v;
      const st = v[i]!;
      const meta = areaById.get(st.area);
      if (!meta || meta.isWater) return v; // tokens embark from land only
      // Clamp: what the area still has (adding back this stop's current load),
      // and the 5-token hold after this stop's unload (§23.51).
      const w = walkVoyage(v, range, astronomy, outSet);
      const cargoBefore = (w.cargoAfter[i] ?? 0) - (st.load ?? 0);
      const maxByHold = 5 - cargoBefore;
      const maxByTokens = available(st.area) + (st.load ?? 0);
      const load = Math.max(0, Math.min(n, maxByHold, maxByTokens));
      return v.map((s, j) => (j === i ? { ...s, load: load || undefined } : s));
    });
  }, [range, astronomy, outSet, available]);
  const setStopUnload = useCallback((i: number, n: number) => {
    setVoyage((v) => {
      if (!v) return v;
      const st = v[i]!;
      const meta = areaById.get(st.area);
      if (!meta || meta.isWater) return v; // tokens debark onto land only
      const w = walkVoyage(v, range, astronomy, outSet);
      // Cargo aboard when arriving at this stop (before its own unload/load).
      const cargoArriving = (w.cargoAfter[i] ?? 0) + (st.unload ?? 0) - (st.load ?? 0);
      const unload = Math.max(0, Math.min(n, cargoArriving));
      return v.map((s, j) => (j === i ? { ...s, unload: unload || undefined } : s));
    });
  }, [range, astronomy, outSet]);
  const removeQueuedVoyage = useCallback((i: number) => setQueuedVoyages((qs) => qs.filter((_, j) => j !== i)), []);

  const highlight = useMemo(() => new Set(
    voyage && walk ? [...walk.legalNext]
      : origin && dests ? [...dests.keys()] : [...origins],
  ), [voyage, walk, origin, dests, origins]);

  const setCount = useCallback((n: number) => {
    const cap = origin ? available(origin) : 1;
    setCountRaw(Math.max(1, Math.min(n, Math.max(1, cap))));
  }, [origin, available]);

  const onBoardClick = useCallback((area: string | null) => {
    if (!active || !area) return;
    if (voyage && walk) {
      // Planning a voyage: a click on a legal next hop appends it as a stop.
      if (walk.legalNext.has(area)) setVoyage([...voyage, { area }]);
      return;
    }
    if (!origin) {
      if (origins.has(area)) { setOrigin(area); setCountRaw(1); }
      return;
    }
    if (area === origin) { setOrigin(null); return; }
    const opt = dests?.get(area);
    if (opt) {
      const max = Math.min(available(origin), opt.byShip ? 5 : Infinity);
      // A ship may sail with 0 tokens (relocate); a land move always moves ≥1.
      const n = opt.byShip ? Math.min(count, max) : Math.max(1, Math.min(count, max));
      setQueued((q) => [...q, { from: origin, to: area, count: n, ...(opt.byShip ? { byShip: true } : {}), ...(opt.via ? { via: opt.via } : {}) }]);
      setOrigin(null); setCountRaw(1);
      return;
    }
    if (origins.has(area)) { setOrigin(area); setCountRaw(1); } // switch origin
  }, [active, origin, origins, dests, count, available, voyage, walk]);

  const removeQueued = useCallback((i: number) => setQueued((q) => q.filter((_, j) => j !== i)), []);
  const undoLast = useCallback(() => setQueued((q) => q.slice(0, -1)), []);
  const commit = useCallback(() => {
    if (queued.length || queuedVoyages.length) {
      onApply({ type: 'move', moves: queued, ...(queuedVoyages.length ? { voyages: queuedVoyages } : {}) });
    }
  }, [queued, queuedVoyages, onApply]);
  const pass = useCallback(() => onApply({ type: 'pass' }), [onApply]);

  // Preview: apply queued moves + voyages to a clone so the board shows them as done.
  const previewState = useMemo(() => {
    if (!active || !actor || (queued.length === 0 && queuedVoyages.length === 0)) return state;
    const clone: GameState = JSON.parse(JSON.stringify(state));
    for (const q of queued) {
      const from = clone.areas[q.from] ?? (clone.areas[q.from] = { tokens: {} });
      const to = clone.areas[q.to] ?? (clone.areas[q.to] = { tokens: {} });
      from.tokens[actor] = (from.tokens[actor] ?? 0) - q.count;
      if ((from.tokens[actor] ?? 0) <= 0) delete from.tokens[actor];
      to.tokens[actor] = (to.tokens[actor] ?? 0) + q.count;
      if (q.byShip) {
        from.ships = from.ships ?? {}; to.ships = to.ships ?? {};
        from.ships[actor] = (from.ships[actor] ?? 0) - 1;
        if ((from.ships[actor] ?? 0) <= 0) delete from.ships[actor];
        to.ships[actor] = (to.ships[actor] ?? 0) + 1;
      }
    }
    for (const v of queuedVoyages) {
      for (const st of v) {
        const a = clone.areas[st.area] ?? (clone.areas[st.area] = { tokens: {} });
        if (st.unload) a.tokens[actor] = (a.tokens[actor] ?? 0) + st.unload;
        if (st.load) { a.tokens[actor] = (a.tokens[actor] ?? 0) - st.load; if ((a.tokens[actor] ?? 0) <= 0) delete a.tokens[actor]; }
      }
      const from = clone.areas[v[0]!.area]!;
      const to = clone.areas[v[v.length - 1]!.area] ?? (clone.areas[v[v.length - 1]!.area] = { tokens: {} });
      from.ships = from.ships ?? {}; to.ships = to.ships ?? {};
      from.ships[actor] = (from.ships[actor] ?? 0) - 1;
      if ((from.ships[actor] ?? 0) <= 0) delete from.ships[actor];
      to.ships[actor] = (to.ships[actor] ?? 0) + 1;
    }
    return clone;
  }, [active, actor, state, queued, queuedVoyages]);

  const moved = useMemo(() => new Set([
    ...queued.map((q) => q.to),
    ...queuedVoyages.flatMap((v) => v.filter((st) => st.unload).map((st) => st.area)),
  ]), [queued, queuedVoyages]);

  const destinations = origin && dests ? [...dests.entries()].map(([to, o]) => ({ to, ...(o.byShip ? { byShip: true as const } : {}) })) : [];
  // Explain WHY a selected coastal area offers no embarkation — otherwise the
  // absence of any ⛵ option reads as a bug (GitHub issue #1, itowlson).
  const embarkHint = (() => {
    if (!origin || !actor) return null;
    if (dests && [...dests.values()].some((o) => o.byShip)) return null; // embarking is available — no hint
    const meta = areaById.get(origin);
    if (!meta || meta.isWater) return null;
    // Every ship here is already carrying a planned sailing this phase (§23.52:
    // one voyage per ship per movement phase in our model).
    if ((state.areas?.[origin]?.ships?.[actor] ?? 0) > 0 && shipsLeft(origin) <= 0) {
      return 'every ship here already has a sailing planned this phase — undo one of the planned moves to send it somewhere else.';
    }
    const a = state.areas?.[origin];
    if ((a?.tokens?.[actor] ?? 0) <= 0) return null; // no tokens here to embark
    const waters = (adjacency[origin] ?? []).filter((n) => areaById.get(n)?.isWater);
    if (waters.length === 0) return null; // landlocked — embarking isn't expected
    if ((a?.ships?.[actor] ?? 0) <= 0) return 'To embark, one of your own ships must be in this area — sail or build one here first.';
    const allOpenSea = waters.every((n) => areaById.get(n)?.isOpenSea);
    const hasAstronomy = !!state.players[actor]?.advances?.includes('astronomy');
    if (allOpenSea && !hasAstronomy) return 'This coast faces only open sea, which ships can enter only with the Astronomy advance (§23.52). Move overland to a coast on an enclosed sea, or acquire Astronomy.';
    return null;
  })();

  // Surplus-population check on the planned board (§26.1). Anything above an
  // area's population limit is returned to stock at the end of the turn, and an
  // area holding a city may keep no tokens at all — so a stack left one short of
  // (or a few over) a city is silently thrown away. Warn before movement is
  // finalised, while the tokens can still be redistributed (report 88068532).
  const surplusWarnings = useMemo(() => {
    if (!active || !actor) return [];
    const agriculture = !!state.players[actor]?.advances?.includes('agriculture');
    const out: MovementPlanner['surplusWarnings'] = [];
    for (const [aid, a] of Object.entries(previewState.areas)) {
      const tokens = a.tokens[actor] ?? 0;
      if (tokens <= 0) continue;
      const meta = areaById.get(aid);
      if (!meta || meta.isWater) continue;
      // Only flag quiet areas: where someone else is present the conflict phase
      // decides the count first, so any number here is a fighting decision.
      // A rival's city — pirate and barbarian ones included — is an attack too,
      // even with no tokens beside it (report c9ce179f: a 7-token assault on a
      // pirate city was warned about as surplus).
      const contested = (!!a.city && a.city !== actor) || Object.entries(a.tokens).some(([o, n]) => o !== actor && (n ?? 0) > 0);
      if (contested) continue;
      const limit = a.city ? 0 : meta.sustains + (agriculture ? 1 : 0);
      // A stack big enough for a city is deliberate — only the leftovers are lost.
      const needed = citySiteIn(previewState, aid) ? 6 : 12;
      const canBuild = !a.city && tokens >= needed && (state.players[actor]?.citiesAvailable ?? 0) > 0;
      const keep = canBuild ? needed : limit;
      const lost = tokens - keep;
      if (lost > 0) out.push({ area: aid, name: meta.name, tokens, keep, lost, canBuild });
    }
    return out.sort((x, y) => y.lost - x.lost);
  }, [active, actor, state, previewState]);

  // A city shrugs off an attack that is too small and every attacker is lost
  // (§24.31). One wrong click split a 7-token attack into 5 on one city and 2 on
  // the city next door (report 0c9a7441), so say so before the moves are final.
  const assaultWarnings = useMemo(() => {
    if (!active || !actor) return [];
    const out: MovementPlanner['assaultWarnings'] = [];
    for (const [aid, a] of Object.entries(previewState.areas)) {
      const tokens = a.tokens[actor] ?? 0;
      if (tokens <= 0 || !a.city || a.city === actor) continue;
      const need = cityAssaultNeed(state, actor, a.city);
      if (tokens < need) out.push({ area: aid, name: areaById.get(aid)?.name ?? aid, city: a.city, tokens, need });
    }
    return out;
  }, [active, actor, state, previewState]);

  // The city-building outlook, while tokens can still be moved: six tokens on
  // each of four sites builds four cities but leaves nothing to support them
  // (report a4a9c043). Tokens on the sites become cities; the rest stay up to
  // each area's limit, and everything else goes to stock.
  const cityOutlook = useMemo(() => {
    if (!active || !actor) return null;
    const p = state.players[actor];
    if (!p) return null;
    const agriculture = p.advances.includes('agriculture');
    let builds = 0, support = 0, onBoard = 0;
    for (const [aid, a] of Object.entries(previewState.areas)) {
      const tokens = a.tokens[actor] ?? 0;
      onBoard += tokens;
      const meta = areaById.get(aid);
      if (tokens <= 0 || !meta || meta.isWater) continue;
      const contested = (!!a.city && a.city !== actor) || Object.entries(a.tokens).some(([o, n]) => o !== actor && (n ?? 0) > 0);
      if (!contested && !a.city && builds < p.citiesAvailable && tokens >= (citySiteIn(previewState, aid) ? 6 : 12)) { builds++; continue; }
      support += a.city ? 0 : Math.min(tokens, meta.sustains + (agriculture ? 1 : 0));
    }
    if (builds === 0) return null;
    const cities = builds + Object.values(state.areas).filter((a) => a.city === actor).length;
    const stock = p.stock + onBoard - support;
    const rate = p.advances.includes('coinage') ? 1 : 2;
    return {
      builds, cities, support, short: Math.min(cities, Math.max(0, Math.ceil((2 * cities - support) / 2))),
      stock, tax: rate * cities, revolt: p.advances.includes('democracy') ? 0 : Math.max(0, cities - Math.floor(stock / rate)),
    };
  }, [active, actor, state, previewState]);

  return { active, origin, count, queued, highlight, available, destinations, embarkHint, surplusWarnings, assaultWarnings, cityOutlook, onBoardClick, setCount, removeQueued, undoLast, commit, pass, previewState, moved,
    voyage, voyageInfo, startVoyage, cancelVoyage, undoStop, finishVoyage, setStopLoad, setStopUnload, queuedVoyages, removeQueuedVoyage,
    shipsAt: shipsLeft };
}

export function MovementControls({ planner }: { planner: MovementPlanner }) {
  const { origin, count, queued, available, setCount, removeQueued, undoLast, commit, pass, surplusWarnings, assaultWarnings, cityOutlook } = planner;
  const cap = origin ? available(origin) : 0;
  const name = (a: string) => areaById.get(a)?.name ?? a;
  // "Are you sure?" step before finishing, when the plan would throw tokens away
  // as surplus population (report 88068532). Confirm once, then it goes through.
  const [confirming, setConfirming] = useState(false);
  useEffect(() => { setConfirming(false); }, [queued, planner.queuedVoyages]);
  const finish = () => {
    if ((assaultWarnings.length || surplusWarnings.length || cityOutlook?.short) && !confirming) { setConfirming(true); return; }
    if (queued.length || planner.queuedVoyages.length) commit(); else pass();
  };
  const voyage = planner.voyage, vInfo = planner.voyageInfo;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {voyage && vInfo ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span className="civ-lbl">
            ⛵ <b>Voyage</b> from <b>{name(voyage[0]!.area)}</b> — click highlighted areas to add stops (the ship may retrace its route).
            {' '}Areas entered: <b>{vInfo.used}</b> of {vInfo.range}{vInfo.range === 5 ? ' (Cloth Making)' : ''} · aboard: <b>{vInfo.cargo}</b>/5
          </span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 130, overflowY: 'auto', paddingRight: 4 }}>
            {voyage.map((st, i) => {
              const meta = areaById.get(st.area);
              const water = !!meta?.isWater;
              return (
                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <span style={{ width: 14, textAlign: 'right', color: '#8a8570' }}>{i === 0 ? '⚓' : i}</span>
                  <span style={{ minWidth: 110, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name(st.area)}{water ? ' 〜' : ''}</span>
                  {!water && (
                    <>
                      <span className="civ-lbl">load</span>
                      <button className="civ-btn" style={{ padding: '0 5px' }} onClick={() => planner.setStopLoad(i, (st.load ?? 0) - 1)} disabled={!st.load}>−</button>
                      <b>{st.load ?? 0}</b>
                      <button className="civ-btn" style={{ padding: '0 5px' }} onClick={() => planner.setStopLoad(i, (st.load ?? 0) + 1)}>+</button>
                      {i > 0 && (
                        <>
                          <span className="civ-lbl" style={{ marginLeft: 6 }}>drop</span>
                          <button className="civ-btn" style={{ padding: '0 5px' }} onClick={() => planner.setStopUnload(i, (st.unload ?? 0) - 1)} disabled={!st.unload}>−</button>
                          <b>{st.unload ?? 0}</b>
                          <button className="civ-btn" style={{ padding: '0 5px' }} onClick={() => planner.setStopUnload(i, (st.unload ?? 0) + 1)}>+</button>
                        </>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
          {vInfo.cargo > 0 && <span className="civ-lbl" style={{ color: '#e0b060' }}>⚠ {vInfo.cargo} token{vInfo.cargo === 1 ? '' : 's'} still aboard — every token must be dropped at a land stop before the voyage ends (§23.56).</span>}
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <button className="civ-btn" onClick={planner.finishVoyage} disabled={!vInfo.canFinish}
              title={vInfo.canFinish ? undefined : 'Needs at least one stop, no cargo left aboard, and may not end on open sea (§23.55/.56)'}>
              ✓ Done — add voyage to the plan
            </button>
            <button className="civ-btn" onClick={planner.undoStop} disabled={voyage.length < 2}>↶ Undo stop</button>
            <button className="civ-btn" onClick={planner.cancelVoyage}>Cancel voyage</button>
          </div>
        </div>
      ) : !origin ? (
        <>
          <span className="civ-lbl">Click an area with your tokens to move <b>from</b>. Planned moves show on the map right away (dashed marker) and aren't final until you finish.</span>
          {/* Every area you can still move from, so a small island or a stack
              sharing an area with a rival isn't missed (report b51038a9). */}
          {planner.highlight.size > 0 && (
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="civ-lbl">Your tokens:</span>
              {[...planner.highlight].sort((a, b) => name(a).localeCompare(name(b))).map((a) => (
                <button className="civ-btn" key={a} onClick={() => planner.onBoardClick(a)}>
                  {name(a)} ({available(a)}{planner.shipsAt(a) > 0 ? ` + ${planner.shipsAt(a)}⛵` : ''})
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span className="civ-lbl">From <b>{name(origin)}</b> — choose how many, then click a highlighted destination on the map <i>or a button below</i>:</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button className="civ-btn" onClick={() => setCount(count - 1)} disabled={count <= 1}>−</button>
            <input type="range" min={1} max={Math.max(1, cap)} value={count} onChange={(e) => setCount(+e.target.value)} style={{ width: 120 }} />
            <button className="civ-btn" onClick={() => setCount(count + 1)} disabled={count >= cap}>+</button>
            <b>{count}</b> <span className="civ-lbl">of {cap}</span>
            <button className="civ-btn" onClick={() => setCount(cap)}>All</button>
            <button className="civ-btn" onClick={() => planner.onBoardClick(origin)}>Cancel</button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {planner.destinations.map((d) => (
              <button className="civ-btn" key={d.to} onClick={() => planner.onBoardClick(d.to)}
                style={d.byShip ? { borderColor: '#5cf', color: '#cfe8ff' } : undefined}
                title={d.byShip ? 'Embark these tokens onto your ship here and sail to this sea zone' : undefined}>
                {d.byShip ? `⛵ Embark → ${name(d.to)}` : `→ ${name(d.to)}`}
              </button>
            ))}
          </div>
          {planner.shipsAt(origin) > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button className="civ-btn" style={{ borderColor: '#5cf', color: '#cfe8ff' }} onClick={planner.startVoyage}
                title="Plan the ship's route stop by stop: load and drop tokens at several coasts in one movement phase (§23.56), or anchor at sea.">
                ⛵ Plan a voyage (multi-stop ferry)
              </button>
              <span className="civ-lbl">…or click a ⛵ destination for a simple one-way sailing.</span>
            </div>
          )}
          {planner.destinations.some((d) => d.byShip) && (
            <span className="civ-lbl" style={{ color: '#9cd' }}>⛵ These tokens can <b>embark</b> onto a ship here — click a ⛵ sea zone to load them aboard, then move the ship (and debark on a far coast) on a later click.</span>
          )}
          {planner.embarkHint && (
            <span className="civ-lbl" style={{ color: '#e0b060' }}>⚓ No embarkation from here: {planner.embarkHint}</span>
          )}
        </div>
      )}

      {planner.queuedVoyages.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="civ-lbl">Planned voyages — {planner.queuedVoyages.length} (not final):</span>
          {planner.queuedVoyages.map((v, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                ⛵ {v.map((st) => `${name(st.area)}${st.load ? ` +${st.load}` : ''}${st.unload ? ` −${st.unload}` : ''}`).join(' → ')}
              </span>
              <button className="civ-btn" style={{ padding: '0 6px', lineHeight: '18px' }} onClick={() => planner.removeQueuedVoyage(i)}>✕</button>
            </div>
          ))}
        </div>
      )}

      {queued.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minHeight: 0 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <span className="civ-lbl">Planned moves — {queued.length} (not final):</span>
            <button className="civ-btn" onClick={undoLast}>↶ Undo last</button>
          </div>
          {/* Compact, scrollable grid so a long move list never crowds out the map. */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: '2px 8px', maxHeight: 96, overflowY: 'auto', paddingRight: 4 }}>
            {queued.map((q, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{q.byShip ? '⛵ Embark: ' : ''}{name(q.from)} → {name(q.to)} ({q.count})</span>
                <button className="civ-btn" style={{ padding: '0 6px', lineHeight: '18px' }} onClick={() => removeQueued(i)}>✕</button>
              </div>
            ))}
          </div>
        </div>
      )}

      {cityOutlook && (
        <span className="civ-lbl" style={cityOutlook.short || cityOutlook.revolt ? { color: '#9b1c1c' } : undefined}>
          As planned, you could build {cityOutlook.builds === 1 ? '1 city' : `${cityOutlook.builds} cities`}, for {cityOutlook.cities} in all:
          {' '}{cityOutlook.support} supporting tokens left for the {2 * cityOutlook.cities} needed {cityOutlook.short ? `⚠ — about ${cityOutlook.short} cit${cityOutlook.short === 1 ? 'y' : 'ies'} would be reduced (§26.31)` : '✓'};
          {' '}{cityOutlook.stock} tokens in stock for next turn's tax of {cityOutlook.tax} {cityOutlook.revolt ? `⚠ — ${cityOutlook.revolt} cit${cityOutlook.revolt === 1 ? 'y' : 'ies'} would revolt (§19.31)` : '✓'}.
          {' '}(Before any fighting.)
        </span>
      )}

      {confirming && (
        <div className="civ-msg" style={{ padding: '6px 10px', border: '1px solid #c9a24a', background: 'rgba(120,90,30,0.35)', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 3 }}>
          {assaultWarnings.length > 0 && <b style={{ color: '#ffd98a' }}>⚠ Too few tokens to take a city — every attacker would be lost</b>}
          {assaultWarnings.map((w) => (
            <span key={`assault-${w.area}`}>
              <b>{w.name}</b>: {w.tokens} token{w.tokens === 1 ? '' : 's'} against a city held by {nationName(w.city)} — you need <b>{w.need}</b> (§24.3).
            </span>
          ))}
          {surplusWarnings.length > 0 && <b style={{ color: '#ffd98a' }}>⚠ Surplus population — tokens would be thrown away</b>}
          {surplusWarnings.map((w) => (
            <span key={w.area}>
              <b>{w.name}</b>: {w.tokens} token{w.tokens === 1 ? '' : 's'}, but only {w.keep} {w.canBuild ? `are needed to build the city` : `can stay (population limit)`} — <b style={{ color: '#ffb0b0' }}>{w.lost} lost</b>.
            </span>
          ))}
          {!!cityOutlook?.short && (
            <span><b style={{ color: '#ffd98a' }}>⚠ Too few supporting tokens</b>: building every city you've set up would leave {cityOutlook.support} tokens to support {cityOutlook.cities} cities, which need {2 * cityOutlook.cities} — about {cityOutlook.short} would be reduced.</span>
          )}
          <span className="civ-lbl">{surplusWarnings.length ? 'Move them somewhere they can live' : cityOutlook?.short ? 'Spread tokens out to support the new cities, or plan to build fewer' : 'Undo a move, or send more tokens'}, or finish anyway.</span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 4 }}>
        <button className="civ-btn" onClick={finish}>
          {confirming ? 'Finish anyway — I accept the losses'
            : (queued.length + planner.queuedVoyages.length) ? `Finish moving — make ${queued.length + planner.queuedVoyages.length} move${queued.length + planner.queuedVoyages.length === 1 ? '' : 's'} official` : 'Finish moving (no move)'}
        </button>
        {confirming && <button className="civ-btn" onClick={() => setConfirming(false)}>↩ Keep moving</button>}
      </div>
    </div>
  );
}

// ---- Per-phase action controls (reused) ----------------------------------

export function ActionList({ legal, selectedArea, phase, onApply, state, actor }: {
  legal: Action[]; selectedArea: string | null; phase: string; onApply: (a: Action) => void; state: GameState; actor: PlayerId;
}) {
  const peek = useAreaPeek();
  const pass = legal.find((a) => a.type === 'pass');
  if (state.pendingStart?.order[0] === actor) return <StartControls state={state} legal={legal} selectedArea={selectedArea} onApply={onApply} actor={actor} />;
  if (state.ninthStack?.awaiting) return <NinthStackControls state={state} legal={legal} onApply={onApply} actor={actor} />;
  if (state.pendingDiscard?.holder === actor) return <DiscardControls state={state} onApply={onApply} />;
  if (state.pendingPillage?.length && state.pendingPillage[0]!.attacker === actor) return <PillageControls state={state} legal={legal} onApply={onApply} />;
  if (state.pendingSupport?.holder === actor) return <SupportControls state={state} onApply={onApply} />;
  // Keyed on the whole choice, not just its stage: a Barbarian horde that ties
  // again on its march is a second 'barbarian' pick, and reusing the first one's
  // selection left the player stuck on the landing area (report d0b9451d).
  if (state.pendingPick?.chooser === actor) { const pk = state.pendingPick; return <PickControls key={`${pk.stage}|${pk.victim}|${pk.march?.here ?? ''}|${pk.candidates.join(',')}`} state={state} legal={legal} onApply={onApply} />; }
  if (phase === 'taxation') {
    const rates = legal.filter((a) => a.type === 'setTaxRate') as Extract<Action, { type: 'setTaxRate' }>[];
    const cities = Object.values(state.areas).filter((a) => a.city === actor).length;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span className="civ-lbl"><b>Coinage</b> — choose your tax rate (§32.421). You collect <b>cities × rate</b> ({cities} cit{cities === 1 ? 'y' : 'ies'}) tokens from stock into your treasury:</span>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {rates.map((r) => <button className="civ-btn" key={r.rate} onClick={() => onApply(r)}>Rate {r.rate} → collect {cities * r.rate}</button>)}
        </div>
      </div>
    );
  }
  if (phase === 'populationExpansion') {
    const places = legal.filter((a) => a.type === 'placeTokens') as Extract<Action, { type: 'placeTokens' }>[];
    const rem = state.expansion?.remaining[actor] ?? 0;
    const reset = legal.find((a) => a.type === 'resetPlacement');
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {/* The 10px label was too small to read here (report 4421db66). */}
        {rem > 0
          ? <span className="civ-lbl" style={{ fontSize: 14 }}>Not enough tokens in stock for full growth — you choose <b>where</b> your last <b style={CW_BIG}>{rem}</b> token{rem === 1 ? '' : 's'} go, but growth may not be curtailed, so all of them must be placed (§20.2): <b>click a highlighted area on the map</b> to add one, or use a button below.</span>
          : <span className="civ-lbl" style={{ fontSize: 14 }}>All your tokens are placed. Click <b>Done placing</b> to confirm, or <b>Reset placement</b> to start over.</span>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {places.map((b, i) => { const aid = Object.keys(b.placements)[0]!; return <button className="civ-btn" key={i} style={{ fontSize: 14 }} {...peek(aid)} onClick={() => onApply(b)}>+1 {areaById.get(aid)?.name}</button>; })}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {reset && <button className="civ-btn" title="Take back every token you've placed this phase and place them again" onClick={() => onApply(reset)}>↺ Reset placement</button>}
          {pass && <button className="civ-btn" onClick={() => onApply(pass)}>Done placing</button>}
        </div>
      </div>
    );
  }
  if (phase === 'shipConstruction') {
    const builds = legal.filter((a) => a.type === 'buildShips') as Extract<Action, { type: 'buildShips' }>[];
    const scraps = legal.filter((a) => a.type === 'scrapShip') as Extract<Action, { type: 'scrapShip' }>[];
    const levies = legal.filter((a) => a.type === 'maintainShip') as Extract<Action, { type: 'maintainShip' }>[];
    const owed = state.shipMaintOwed?.[actor] ?? 0;
    // One row per coastal area, its payment choices side by side (§22.1).
    const buildRows = new Map<string, typeof builds>();
    const payLabel = (b: (typeof builds)[number]) => {
      const bd = b.builds[0]!, here = state.areas[bd.area]?.tokens[actor] ?? 0, tr = state.players[actor]!.treasury;
      if (bd.payFrom === 'split') return '1 pop + 1 treasury';
      if (bd.payFrom === 'treasury') return tr >= 2 ? '2 treasury' : '1 treasury + 1 pop';
      return here >= 2 ? '2 pop' : '1 pop + 1 treasury';
    };
    for (const b of builds) { // skip a second button that would pay the same way
      const aid = b.builds[0]!.area, row = buildRows.get(aid) ?? [];
      if (!row.some((r) => payLabel(r) === payLabel(b))) buildRows.set(aid, [...row, b]);
    }
    const undo = legal.find((a) => a.type === 'undoShip');
    const steps = state.shipSteps?.[actor] ?? [];
    const built = state.shipsBuiltThisPhase?.[actor] ?? {};
    // Every ship you have now, marking the ones built this phase (they can't be
    // scrapped, so they'd otherwise vanish from the panel — report 87b486cd).
    const fleet = Object.entries(state.areas).filter(([, a]) => (a.ships?.[actor] ?? 0) > 0)
      .map(([aid, a]) => { const n = a.ships![actor]!; const nb = Math.min(n, built[aid] ?? 0); return `${areaById.get(aid)?.name ?? aid}${n > 1 ? ` ×${n}` : ''}${nb ? ` (${nb === n ? '' : `${nb} `}new)` : ''}`; });
    // Ships in an area still unpaid (mirrors the engine's count), so a button that
    // covers several ships shows it's not done after one click (report 2dd860b0).
    const unpaidIn = (aid: string) => Math.max(0, Math.min((state.areas[aid]?.ships?.[actor] ?? 0) - (built[aid] ?? 0)
      - steps.filter((st) => st.kind === 'maintain' && st.area === aid).length, owed));
    const stepText = (st: (typeof steps)[number]) => st.kind === 'build'
      ? `built a ship in ${areaById.get(st.area)?.name} (paid ${[st.fromArea && `${st.fromArea} from population`, st.fromTreasury && `${st.fromTreasury} from treasury`].filter(Boolean).join(' + ')})`
      : st.kind === 'maintain' ? `maintained the ship in ${areaById.get(st.area)?.name} with a token from there`
      : `scrapped a ship in ${areaById.get(st.area)?.name}`;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span className="civ-lbl">⛵ Your ships: {fleet.length ? fleet.join(', ') : 'none'}</span>
        {steps.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="civ-lbl">This phase you {steps.map(stepText).join('; then ')}.</span>
            {undo && <button className="civ-btn" style={{ fontSize: 11 }} onClick={() => onApply(undo)}>↶ Undo last ({({ build: 'refunds the 2 tokens', maintain: 'returns the token', scrap: 'keeps the ship' } as const)[steps[steps.length - 1]!.kind]})</button>}
          </div>
        )}
        {builds.length === 0 && <span className="civ-lbl">No ship can be built (need a coastal area + 2 tokens, max 4 ships).</span>}
        {[...buildRows].map(([aid, row]) => (
          <div key={aid} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 }}>
            <span className="civ-lbl">⛵ Build in {areaById.get(aid)?.name}:</span>
            {row.map((b, i) => <button className="civ-btn" key={i} style={{ fontSize: 11 }} onClick={() => onApply(b)}>{payLabel(b)}</button>)}
          </div>
        ))}
        {(scraps.length > 0 || levies.length > 0) && <>
          <span className="civ-lbl" style={{ color: '#cdc4ad' }}>You owe 1 token maintenance per ship you keep (§22.3) — {owed} unpaid, taken from treasury when you finish. Pay one from the ship's own area instead, or scrap a ship to avoid it:</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {levies.map((m, i) => { const left = unpaidIn(m.area); return <button className="civ-btn" key={`m${i}`} style={{ fontSize: 11 }} onClick={() => onApply(m)}>⚓ Maintain {left > 1 ? 'a ship' : 'ship'} in {areaById.get(m.area)?.name}{left > 1 ? ` (${left} unpaid there)` : ''} — 1 pop from there</button>; })}
            {scraps.map((sc, i) => { const there = state.areas[sc.area]?.ships?.[actor] ?? 0; return <button className="civ-btn" key={i} style={{ fontSize: 11 }} onClick={() => onApply(sc)}>✗ Scrap {there > 1 ? 'one ship' : 'ship'} in {areaById.get(sc.area)?.name}{there > 1 ? ` (${there} there)` : ''}</button>; })}
          </div>
        </>}
        {pass && <button className="civ-btn" onClick={() => onApply(pass)}>Done — keep & maintain remaining ships (pass)</button>}
      </div>
    );
  }
  // Movement is handled by <MovementControls> (click origin → count → destination).
  if (phase === 'cityConstruction') {
    const builds = legal.filter((a) => a.type === 'buildCity') as Extract<Action, { type: 'buildCity' }>[];
    // §26.31: each city needs 2 supporting tokens elsewhere on the board (a city
    // area holds none; over-limit tokens are culled). Warn if a build would lose
    // the city for lack of support, so it isn't an instant, silent loss.
    const cities = Object.values(state.areas).filter((a) => a.city === actor).length;
    const supportAfter = (buildArea: string) => Object.entries(state.areas)
      .filter(([aid]) => aid !== buildArea)
      .reduce((sum, [aid, a]) => sum + Math.min(a.tokens[actor] ?? 0, a.city ? 0 : areaLimitFor(state, aid, actor)), 0); // engine's §26.1 limit (Agriculture +1)
    const p = state.players[actor]!;
    // §32.631 Architecture: treasury may make up to half of ONE city per turn.
    const archReady = p.advances.includes('architecture') && !p.builtWithTreasuryThisTurn;
    const anyUnsupported = builds.some((b) => supportAfter(b.area) < 2 * (cities + 1));
    // Building EVERY offered site at once, as the last of several builds can tip
    // support over (report a4a9c043): what's left to support them (§26.31), and
    // what stock holds for next turn's tax, 2 a city — the minimum 1 with
    // Coinage — where unpaid cities revolt to a rival (§19.31, report 9ea9f295).
    // Tokens not kept on the board (built-on, in cities, over the limit) go to stock.
    const allSites = [...new Set(builds.map((b) => b.area))];
    const keptIfAll = Object.entries(state.areas)
      .filter(([aid]) => !allSites.includes(aid))
      .reduce((sum, [aid, a]) => sum + Math.min(a.tokens[actor] ?? 0, a.city ? 0 : areaLimitFor(state, aid, actor)), 0);
    const onBoard = Object.values(state.areas).reduce((sum, a) => sum + (a.tokens[actor] ?? 0), 0);
    const citiesIfAll = cities + allSites.length;
    const stockIfAll = p.stock + onBoard - keptIfAll;
    const rate = p.advances.includes('coinage') ? 1 : 2;
    const unsupportedIfAll = Math.max(0, Math.ceil((2 * citiesIfAll - keptIfAll) / 2));
    const revoltIfAll = p.advances.includes('democracy') ? 0 : Math.max(0, citiesIfAll - Math.floor(stockIfAll / rate));
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {builds.length === 0 && <span className="civ-lbl">No city can be built (need 6 tokens on a city site{archReady ? ', or 3 with Architecture and 3 treasury' : ''}).</span>}
        {allSites.length > 0 && (
          <span className="civ-lbl" style={unsupportedIfAll || revoltIfAll ? { color: '#9b1c1c' } : undefined}>
            If you build {allSites.length === 1 ? 'this city' : `all ${allSites.length}`}, you'll have {citiesIfAll} cities:
            {' '}{keptIfAll} supporting tokens for the {2 * citiesIfAll} needed {unsupportedIfAll ? `⚠ — about ${unsupportedIfAll} of this turn's new cities would be reduced (you pick which, §26.32)` : '✓'};
            {' '}{stockIfAll} tokens in stock for next turn's tax of {rate * citiesIfAll}{rate === 1 ? ' (at rate 1)' : ''} {revoltIfAll ? `⚠ — ${revoltIfAll} cit${revoltIfAll === 1 ? 'y' : 'ies'} would revolt (§19.31), unless calamities or treasury spending put tokens back in stock first` : '✓'}.
          </span>
        )}
        {builds.length > 0 && !anyUnsupported
          ? <span className="civ-lbl">✓ You have enough supporting tokens elsewhere for any one of these cities (§26.31: 2 per city).</span>
          : <span className="civ-lbl">A city needs <b>2 supporting tokens elsewhere</b> on the board (§26.31) — tokens left in the city's own area are returned to stock.{anyUnsupported ? ' Builds marked ⚠ would be lost for lack of support.' : ''}</span>}
        {archReady && <span className="civ-lbl">Architecture: one city this turn may be built with up to half its tokens from treasury ({p.treasury} in treasury) (§32.631).</span>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {builds.map((b, i) => {
            const unsupported = supportAfter(b.area) < 2 * (cities + 1);
            const fromTreasury = b.useTreasury ?? 0;
            return (
              <button className="civ-btn" key={i} style={unsupported ? { borderColor: '#c0392b' } : undefined} {...peek(b.area)}
                title={unsupported ? "You lack 2 supporting tokens elsewhere — one of this turn's new cities would be reduced (§26.32)." : ''}
                onClick={() => { if (!unsupported || confirm(`You don't have 2 supporting tokens elsewhere for a city in ${areaById.get(b.area)?.name}: when city building ends you'll have to reduce one of this turn's new cities (§26.32). Build anyway?`)) onApply(b); }}>
                Build city in {areaById.get(b.area)?.name}{fromTreasury > 0 ? ` (Architecture: ${fromTreasury} from treasury)` : ''}{unsupported ? ' ⚠' : ''}
              </button>
            );
          })}
        </div>
        {pass && <button className="civ-btn" onClick={() => onApply(pass)}>Done building (pass)</button>}
      </div>
    );
  }
  if (phase === 'calamity' && state.pendingCityChoice?.holder === actor) return <CityChoiceControls state={state} legal={legal} onApply={onApply} />;
  if (phase === 'calamity' && state.pendingUnitLoss?.holder === actor) return <UnitLossControls state={state} legal={legal} onApply={onApply} />;
  if (phase === 'calamity' && state.pendingAllocation?.holder === actor) return <AllocationControls state={state} legal={legal} onApply={onApply} />;
  if (phase === 'calamity' && state.pendingCivilWar && (state.pendingCivilWar.stage === 'beneficiarySelect' ? state.pendingCivilWar.beneficiary : state.pendingCivilWar.victim) === actor) return <CivilWarControls key={state.pendingCivilWar.stage} state={state} legal={legal} onApply={onApply} />;
  if (phase === 'calamity') return <ConversionControls state={state} legal={legal} onApply={onApply} />;
  if (phase === 'acquireAdvances') return <AdvancePicker state={state} actor={actor} onApply={onApply} />;
  if (phase === 'trade') return <TradeControls state={state} actor={actor} onApply={onApply} />;
  return <button className="civ-btn" onClick={() => pass && onApply(pass)}>Continue</button>;
}

const isCal = (c: string) => c.startsWith('calamity:');
/** A card you may put in a trade offer: any commodity, or a TRADABLE calamity
 *  (non-tradable ones — Volcano/Famine/Civil War/Flood — can't be passed, §9.1). */
const isGivableCard = (c: string) => !isCal(c) || calamityById.get(c.slice(9))?.tradable === true;
const cardLabel = (c: string) => (isCal(c) ? `⚠ ${c.slice(9)}` : c);
/** Sort card ids: commodities ascending by value, calamities last. */
// Ties (e.g. Ochre and Hides, both worth 1) fall back to COMMODITY_ORDER, so a
// hand lists in the same order as the want picker below it (report 0bac26cf).
const byCardValue = (a: string, b: string) => (isCal(a) ? 1000 : commodityById.get(a)?.value ?? 0) - (isCal(b) ? 1000 : commodityById.get(b)?.value ?? 0)
  || COMMODITY_ORDER.indexOf(a) - COMMODITY_ORDER.indexOf(b) || a.localeCompare(b);

const COMMODITY_ORDER = ['ochre', 'hides', 'iron', 'papyrus', 'salt', 'timber', 'grain', 'oil', 'cloth', 'wine', 'bronze', 'silver', 'resin', 'spices', 'dye', 'gems', 'gold', 'ivory'];

/** Acquire-advances panel (§31): pick an advance, then choose exactly which
 *  commodity cards to spend and how much treasury — instead of auto-paying. */
/** §29/§32.94 Monotheism conversion picker, shown during the calamity phase. */
/** §29.63 / §30.31/.51/.61: choose which of your own units to lose (Famine /
 *  Epidemic / Flood) — tokens per area + whole cities, covering the required loss.
 *  A big running "N more points to choose" banner keeps the target unmistakable. */
function UnitLossControls({ state, legal, onApply }: { state: GameState; legal: Action[]; onApply: (a: Action) => void }) {
  const u = state.pendingUnitLoss!;
  // §30.612: Epidemic must leave at least one token in each area, so a single-token
  // area has nothing removable (and isn't shown as an unusable option).
  const epidemic = u.calamityId === 'epidemic';
  const scope = u.areas ?? Object.keys(state.areas);
  const inv = scope.map((aid) => {
    const tokens = state.areas[aid]?.tokens[u.holder] ?? 0;
    // u.areas is a flood plain: cities on its black sites can't be lost (§30.511).
    const city = state.areas[aid]?.city === u.holder && !(u.areas && FLOOD_SAFE_SITES.has(aid));
    return { aid, tokens, city, removable: epidemic ? Math.max(0, tokens - 1) : tokens };
  }).filter((x) => x.removable > 0 || x.city);
  // Start with NO pre-selection (reporters disliked the auto-picked default); a
  // Suggest button fills in the sensible play if wanted.
  const [tok, setTok] = useState<Record<string, number>>({});
  const [cities, setCities] = useState<string[]>([]);
  const [grain, setGrain] = useState(0);
  // §29.62: tokens left standing where a surrendered city was (each makes it
  // count one point less). Default: none — Epidemic's mandatory one (§30.612).
  const [keep, setKeep] = useState<Record<string, number>>({});
  const keepMin = epidemic ? 1 : 0;
  const keepMax = (aid: string) => Math.max(keepMin, (areaById.get(aid)?.sustains ?? 0) + (state.players[u.holder]!.advances.includes('agriculture') ? 1 : 0));
  const chosenKeep = (aid: string) => Math.max(keepMin, Math.min(keepMax(aid), keep[aid] ?? keepMin));
  const peek = useAreaPeek();
  // §30.312: a Pottery holder MAY commit Grain to soften Famine (−4 each, locks it).
  const holderP = state.players[u.holder]!;
  const grainAvail = (holderP.hand['grain'] ?? 0) - (holderP.grainLockedThisTurn ?? 0);
  const maxGrain = u.calamityId === 'famine' && holderP.advances.includes('pottery') ? Math.min(grainAvail, Math.ceil(u.points / 4)) : 0;
  const g = Math.min(grain, maxGrain);
  const reducedPoints = u.calamityId === 'famine' ? Math.max(0, u.points - 4 * g) : u.points;
  const avail = inv.reduce((t, x) => t + x.removable + (x.city ? u.cityWorth : 0), 0);
  const target = Math.min(reducedPoints, avail);
  // §29.63: a city given up past what's owed leaves the overshoot standing as
  // tokens in its place (as the engine applies it), so the loss comes out exact.
  const tokTotal = Object.values(tok).reduce((t, n) => t + n, 0);
  let over = tokTotal + cities.reduce((t, aid) => t + u.cityWorth - (chosenKeep(aid) - keepMin), 0) - target;
  const autoKeep: Record<string, number> = {};
  for (const aid of cities) { const add = Math.max(0, Math.min(over, keepMax(aid) - chosenKeep(aid))); autoKeep[aid] = chosenKeep(aid) + add; over -= add; }
  const keepOf = (aid: string) => autoKeep[aid] ?? chosenKeep(aid);
  const cityPts = (aid: string) => u.cityWorth - (keepOf(aid) - keepMin);
  const total = tokTotal + cities.reduce((t, aid) => t + cityPts(aid), 0);
  const remaining = Math.max(0, target - total);
  const ok = total >= target && total - target < u.cityWorth;
  const setT = (aid: string, max: number, d: number) => setTok((s) => ({ ...s, [aid]: Math.max(0, Math.min(max, (s[aid] ?? 0) + d)) }));
  const sugg = (legal.find((x) => x.type === 'chooseUnits') as Extract<Action, { type: 'chooseUnits' }> | undefined);
  const calName = calamityById.get(u.calamityId)?.name ?? u.calamityId;
  const primary = state.pendingSecondary?.primary;
  // Prominent status line (the reporters wanted the tally big and obvious, not a
  // faint green note tucked at the bottom).
  const banner = remaining > 0 ? `${remaining} more unit point${remaining === 1 ? '' : 's'} to choose`
    : total > target ? `Selected — ${total} points (${total - target} over)` : `Ready — ${total} points selected`;
  const bannerColor = remaining > 0 ? '#ffd23f' : '#7fd17f';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ background: 'rgba(0,0,0,0.28)', border: `2px solid ${bannerColor}`, borderRadius: 8, padding: '8px 12px' }}>
        <div style={{ fontWeight: 800, color: '#ffd23f', textTransform: 'uppercase', letterSpacing: 0.5, fontSize: 12 }}>⚠ {calName} — choose units to lose{u.areas ? ' (flood plain)' : ''}</div>
        <div style={{ fontSize: 22, fontWeight: 800, color: bannerColor, lineHeight: 1.2 }}>{banner}</div>
        <div style={{ fontSize: 12, color: '#cdc4ad' }}>You must give up <b>{target}</b> unit point{target === 1 ? '' : 's'} (a token = 1, a city = {u.cityWorth}{keepMin ? ', leaving 1 token' : ''} — one less for each extra token you leave in its place).</div>
        {/* A secondary victim: say whose calamity this is, so it isn't mistaken
            for their own draw (report 6aab6ad4 expected to share losses out). */}
        {primary && primary !== u.holder && <div style={{ fontSize: 12, color: '#cdc4ad' }}>{civById.get(primary)?.name ?? primary} drew this {calName} and chose these points for you; the nation that draws it decides how the losses are shared out (§29.64).</div>}
      </div>
      {maxGrain > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', background: 'rgba(80,140,60,0.18)', border: '1px solid #5a8c4a', borderRadius: 6, padding: '5px 9px' }}>
          <span className="civ-lbl" style={{ color: '#cfe8c0' }}>🌾 Pottery: commit Grain to soften the loss (−4 each; committed Grain is locked from buying advances until next turn, §30.312):</span>
          <button className="civ-btn" style={{ padding: '0 7px' }} onClick={() => setGrain((v) => Math.max(0, v - 1))} disabled={g <= 0}>−</button>
          <b>{g}</b><span className="civ-lbl">/ {maxGrain}</span>
          <button className="civ-btn" style={{ padding: '0 7px' }} onClick={() => setGrain((v) => Math.min(maxGrain, v + 1))} disabled={g >= maxGrain}>+</button>
          <span className="civ-lbl" style={{ color: '#5a3410' }}>loss {u.points} → <b>{reducedPoints}</b></span>
        </div>
      )}
      {CALAMITY_DESC[u.calamityId] && <span className="civ-lbl" style={{ color: '#5a3410' }}>{CALAMITY_DESC[u.calamityId]}</span>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: '30vh', overflowY: 'auto' }}>
        {inv.map((x) => (
          <div key={x.aid} style={{ display: 'flex', alignItems: 'center', gap: 6 }} {...peek(x.aid)}>
            {/* Panel-brown text with a nation-colour stripe: nation colours like Thrace's orange vanish as text on this panel. */}
            <span style={{ width: 110, color: '#3a2207', fontWeight: 700, borderLeft: `5px solid ${nationColor(u.holder)}`, paddingLeft: 6 }}>{areaById.get(x.aid)?.name ?? x.aid}</span>
            {x.removable > 0 && <>
              <button className="civ-btn" style={{ padding: '0 7px' }} onClick={() => setT(x.aid, x.removable, -1)}>−</button>
              <b style={{ width: 36, textAlign: 'center' }}>{tok[x.aid] ?? 0}/{x.removable}</b>
              <button className="civ-btn" style={{ padding: '0 7px' }} onClick={() => setT(x.aid, x.removable, +1)}>+</button>
              <span className="civ-lbl" style={{ color: '#5a3410' }}>tokens{epidemic ? ' (1 stays)' : ''}</span>
            </>}
            {x.city && <button className={`civ-btn ${cities.includes(x.aid) ? 'on' : ''}`} style={{ fontSize: 11 }} onClick={() => setCities((c) => c.includes(x.aid) ? c.filter((y) => y !== x.aid) : [...c, x.aid])}>{cities.includes(x.aid) ? '✗ ' : ''}city ({cities.includes(x.aid) ? cityPts(x.aid) : u.cityWorth})</button>}
            {x.city && cities.includes(x.aid) && keepMax(x.aid) > keepMin && <>
              <span className="civ-lbl" style={{ color: '#5a3410' }}>leave</span>
              <button className="civ-btn" style={{ padding: '0 7px' }} disabled={keepOf(x.aid) <= keepMin} onClick={() => setKeep((k) => ({ ...k, [x.aid]: keepOf(x.aid) - 1 }))}>−</button>
              <b>{keepOf(x.aid)}</b>
              <button className="civ-btn" style={{ padding: '0 7px' }} disabled={keepOf(x.aid) >= keepMax(x.aid)} onClick={() => setKeep((k) => ({ ...k, [x.aid]: keepOf(x.aid) + 1 }))}>+</button>
              <span className="civ-lbl" style={{ color: '#5a3410' }}>token{keepOf(x.aid) === 1 ? '' : 's'} behind</span>
            </>}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
        {sugg && <button className="civ-btn" style={{ fontSize: 11 }} onClick={() => { setTok({ ...sugg.tokens }); setCities([...(sugg.cities ?? [])]); setGrain(sugg.grainCommit ?? 0); setKeep({}); }}>Suggest</button>}
        <button className="civ-btn" disabled={!ok} onClick={() => onApply({ type: 'chooseUnits', tokens: tok, cities, cityKeep: Object.fromEntries(cities.map((aid) => [aid, keepOf(aid)])), grainCommit: g })}>Lose these</button>
      </div>
    </div>
  );
}

/** §30.41 Civil War: the multi-step split. Two selection steps (the victim picks
 *  its share of the first faction, then the beneficiary seizes more of the
 *  victim's units), then the victim chooses which faction to keep. */
// The point target (usually 15) and running tally were too small to read (report ddd5b470).
const CW_BIG: CSSProperties = { fontSize: 18, fontWeight: 700 };

function CivilWarControls({ state, legal, onApply }: { state: GameState; legal: Action[]; onApply: (a: Action) => void }) {
  const cw = state.pendingCivilWar!;
  const factionDesc = (f: { tokens: Record<string, number>; cities: string[] }) => {
    const toks = Object.values(f.tokens).reduce((t, n) => t + n, 0);
    const parts: string[] = [];
    // Say WHERE the tokens are, not just how many (report acf32a84).
    const where = Object.entries(f.tokens).filter(([, n]) => n > 0)
      .map(([a, n]) => `${areaById.get(a)?.name ?? a} ${n}`).join(', ');
    if (toks) parts.push(`${toks} token${toks === 1 ? '' : 's'}: ${where}`);
    if (f.cities.length) parts.push(`${f.cities.length} cit${f.cities.length === 1 ? 'y' : 'ies'} (${f.cities.map((a) => areaById.get(a)?.name ?? a).join(', ')})`);
    return parts.join(' + ') || 'nothing';
  };
  const fpts = (f: { tokens: Record<string, number>; cities: string[] }) => Object.values(f.tokens).reduce((t, n) => t + n, 0) + f.cities.length * 5;
  // Hovering a "keep" choice lights up every area of that faction (report 34dea7fa).
  const factionAreas = (f: { tokens: Record<string, number>; cities: string[] }) => [...Object.keys(f.tokens).filter((a) => (f.tokens[a] ?? 0) > 0), ...f.cities];
  const peek = useAreaPeek();
  // Hooks must run unconditionally — declared before the victimKeep early return
  // (unused there). Selection state for the two faction-selection steps.
  const [tok, setTok] = useState<Record<string, number>>({});
  const [cities, setCities] = useState<string[]>([]);
  // Keeping a faction can't be undone, and the two buttons sit close together:
  // a quick click kept the small faction by mistake (report d207ebc3). Pick, then confirm.
  const [keep, setKeep] = useState<1 | 2 | null>(null);

  // ---- Final step: choose which faction to keep (§30.415) ----
  if (cw.stage === 'victimKeep') {
    const f1 = fpts(cw.faction1), f2 = fpts(cw.faction2!);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span className="civ-lbl">Your nation has split in two (§30.415). Choose which faction to <b>keep playing</b>; <b style={panelName(cw.beneficiary)}>{nationName(cw.beneficiary)}</b> annexes the other:</span>
        <button className={`civ-btn${keep === 1 ? ' on' : ''}`} aria-pressed={keep === 1} {...peek(factionAreas(cw.faction1))} onClick={() => setKeep(1)}>{keep === 1 ? '✔ ' : ''}Keep the first faction — <b>{f1} pts</b> ({factionDesc(cw.faction1)})</button>
        <button className={`civ-btn${keep === 2 ? ' on' : ''}`} aria-pressed={keep === 2} {...peek(factionAreas(cw.faction2!))} onClick={() => setKeep(2)}>{keep === 2 ? '✔ ' : ''}Keep the second faction — <b>{f2} pts</b> ({factionDesc(cw.faction2!)})</button>
        <button className="civ-btn" disabled={keep === null} onClick={() => keep && onApply({ type: 'civilWarKeep', faction: keep })}>
          {keep === null ? 'Pick a faction above, then confirm' : <>Confirm: keep the {keep === 1 ? 'first' : 'second'} faction (<b>{keep === 1 ? f1 : f2} pts</b>)</>}
        </button>
      </div>
    );
  }

  // ---- Selection step: pick units totalling the step's target ----
  const victimSelect = cw.stage === 'victimSelect';
  const target = victimSelect ? cw.victimPoints : cw.beneficiaryPoints;
  // The victim's units still available to select (beneficiary can't re-pick the victim's own share).
  const tokensAvail: Record<string, number> = {}; const citiesAvail: string[] = [];
  for (const [aid, a] of Object.entries(state.areas)) { if ((a.tokens[cw.victim] ?? 0) > 0) tokensAvail[aid] = a.tokens[cw.victim]!; if (a.city === cw.victim) citiesAvail.push(aid); }
  if (!victimSelect) {
    for (const [aid, n] of Object.entries(cw.faction1.tokens)) { tokensAvail[aid] = (tokensAvail[aid] ?? 0) - n; if (tokensAvail[aid]! <= 0) delete tokensAvail[aid]; }
    const taken = new Set(cw.faction1.cities);
    for (let i = citiesAvail.length - 1; i >= 0; i--) if (taken.has(citiesAvail[i]!)) citiesAvail.splice(i, 1);
  }
  const inv = Object.keys(tokensAvail).map((aid) => ({ aid, tokens: tokensAvail[aid]!, city: false }))
    .concat(citiesAvail.map((aid) => ({ aid, tokens: 0, city: true })));
  const total = Object.values(tok).reduce((t, n) => t + n, 0) + cities.length * 5;
  const ok = civilWarSelectionOk(total, target, Object.values(tokensAvail).reduce((t, n) => t + n, 0), citiesAvail.length);
  const setT = (aid: string, max: number, d: number) => setTok((s) => ({ ...s, [aid]: Math.max(0, Math.min(max, (s[aid] ?? 0) + d)) }));
  // What the second faction will hold once this selection is made (§30.413).
  const restPts = Math.max(0, Object.values(tokensAvail).reduce((t, n) => t + n, 0) + citiesAvail.length * 5 - target);
  const sugg = legal.find((x) => x.type === 'civilWarSelect') as Extract<Action, { type: 'civilWarSelect' }> | undefined;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl">⚔ Civil War (§30.41){victimSelect ? '' : ` — you are ${nationName(cw.beneficiary)}, the beneficiary`}</span>
      <span className="civ-lbl">{victimSelect
        ? <>Select <b style={CW_BIG}>{target}</b> unit points of your own to form the first faction (§30.4121). Keep your weakest here — you'll choose which faction to keep at the end.</>
        : <>Choose <b style={CW_BIG}>{target}</b> of <b style={panelName(cw.victim)}>{nationName(cw.victim)}</b>'s unit points to complete the first faction (§30.4123).</>}</span>
      {/* The beneficiary's picks are not what it annexes: the victim keeps either
          faction and the beneficiary gets the other (report 49f4b91c). */}
      {!victimSelect && (
        <span className="civ-lbl" style={{ color: '#5a3410' }}>
          You are <b>not</b> taking these units yet. <b style={panelName(cw.victim)}>{nationName(cw.victim)}</b> then chooses which faction to keep — the first ({fpts(cw.faction1) + target} pts, including your picks) or the second (everything else, {restPts} pts) — and you annex the <b>other</b> one (§30.415).
        </span>
      )}
      {/* Units the victim already put into the first faction aren't listed below;
          say what they were so a missing city isn't a mystery (report 7e1ef278). */}
      {!victimSelect && fpts(cw.faction1) > 0 && (
        <span className="civ-lbl" {...peek(factionAreas(cw.faction1))} style={{ color: '#5a3410' }}>
          Already in the first faction (chosen by {nationName(cw.victim)}): {fpts(cw.faction1)} pts — {factionDesc(cw.faction1)}. Their remaining units are listed below.
        </span>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: '30vh', overflowY: 'auto' }}>
        {inv.map((x) => (
          <div key={x.aid + (x.city ? ':c' : '')} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 110, color: '#3a2207', fontWeight: 700, borderLeft: `5px solid ${nationColor(cw.victim)}`, paddingLeft: 6 }}>{areaById.get(x.aid)?.name ?? x.aid}</span>
            {!x.city && <>
              <button className="civ-btn" style={TRADE_STEP} onClick={() => setT(x.aid, x.tokens, -1)}>−</button>
              <b style={{ width: 44, textAlign: 'center', fontSize: 16 }}>{tok[x.aid] ?? 0}/{x.tokens}</b>
              <button className="civ-btn" style={TRADE_STEP} onClick={() => setT(x.aid, x.tokens, +1)}>+</button>
              <span className="civ-lbl" style={{ color: '#5a3410' }}>tokens</span>
            </>}
            {x.city && <button className={`civ-btn ${cities.includes(x.aid) ? 'on' : ''}`} style={{ fontSize: 11 }} onClick={() => setCities((c) => c.includes(x.aid) ? c.filter((y) => y !== x.aid) : [...c, x.aid])}>{cities.includes(x.aid) ? '✓ ' : ''}city (5)</button>}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span className="civ-lbl" style={{ color: ok ? '#7caa6a' : '#caa05a' }}><b style={CW_BIG}>{total} / {target}</b> points</span>
        <div style={{ display: 'flex', gap: 4 }}>
          {sugg && <button className="civ-btn" style={{ fontSize: 11 }} onClick={() => { setTok({ ...sugg.tokens }); setCities([...(sugg.cities ?? [])]); }}>Suggest</button>}
          <button className="civ-btn" disabled={!ok} onClick={() => onApply({ type: 'civilWarSelect', tokens: tok, cities })}>Confirm faction</button>
        </div>
      </div>
    </div>
  );
}

/** §24.52: after storming a city the attacker may move UP TO three tokens from
 *  stock to treasury — or fewer, or none, as they wish. */
/** Pillage the engine has provisionally moved from stock to treasury while the
 *  attacker chooses how much to keep (§24.52). Displays show stock and treasury
 *  without it until the choice is made, so a player deciding doesn't count on
 *  tokens they may hand back (report 3e9b18cb). */
function unsettledPillage(state: GameState, id: PlayerId): number {
  return (state.pendingPillage ?? []).filter((x) => x.attacker === id).reduce((t, x) => t + x.taken, 0);
}

function PillageControls({ state, legal, onApply }: { state: GameState; legal: Action[]; onApply: (a: Action) => void }) {
  const pl = state.pendingPillage![0]!;
  const before = state.players[pl.attacker]!.treasury - unsettledPillage(state, pl.attacker);
  const peek = useAreaPeek();
  const counts = (legal.filter((a) => a.type === 'pillage') as Extract<Action, { type: 'pillage' }>[]).map((a) => a.count).sort((a, b) => b - a);
  // The card drawn when this city fell (a Pirate city has no hand to draw from).
  const plundered = (state.players[pl.attacker]!.pillagedCards ?? []).filter((t) => t.turn === state.turn && t.area === pl.area);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl">
        💰 <b>Pillage</b> — you destroyed the city in <b {...peek(pl.area)}>{areaById.get(pl.area)?.name ?? pl.area}</b>. You may move
        {' '}<b>up to {pl.taken}</b> token{pl.taken === 1 ? '' : 's'} from stock to treasury, or fewer if you'd rather keep them in stock for population growth (§24.52):
      </span>
      {/* The card drawn from the victim's hand (§24.51), named here where the
          player is looking rather than only on the Goods tab (report ba5f5637). */}
      {plundered.map((t, i) => (
        <span key={i} className="civ-lbl" style={{ color: '#ffd98a' }}>
          🃏 Card taken from {nationName(t.from)}'s hand: <b>{isCal(t.card) ? `⚠ ${calamityById.get(t.card.slice(9))?.name ?? t.card.slice(9)}` : commodityById.get(t.card)?.name ?? t.card}</b>
        </span>
      ))}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {counts.map((n) => (
          <button key={n} className={`civ-btn ${n === pl.taken ? 'on' : ''}`} onClick={() => onApply({ type: 'pillage', count: n })}>
            {n === 0 ? 'Pillage nothing' : `Take ${n} token${n === 1 ? '' : 's'}`} → treasury {before + n}
          </button>
        ))}
      </div>
    </div>
  );
}

/** §26.32: short of city support (or hit by Slave Revolt §30.42) — choose which
 *  city to reduce, newly-built cities first. */
function SupportControls({ state, onApply }: { state: GameState; onApply: (a: Action) => void }) {
  const sup = state.pendingSupport!;
  const peek = useAreaPeek();
  // The prompt used to say only "Reduce one", then came back after each click (report bc69ebcd).
  const { short, leaves, plan } = supportOutlook(state, sup);
  const cities = Object.values(state.areas).filter((a) => a.city === sup.holder).length;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl">{sup.mode === 'slaverevolt' ? '⛓ Slave Revolt' : '🏛 City support'} — you can't support all your cities ({cities}). {plan.length > 1 ? <>At least <b>{plan.length}</b> must be reduced, one at a time. Pick the next one</> : <>Reducing <b>one</b> can be enough. Pick one</>}{sup.candidates.length < cities ? ' of your newly-built cities (§26.32)' : ''}:</span>
      <span className="civ-lbl" style={{ color: '#cfc7b4' }}>
        You're {short} supporting token{short === 1 ? '' : 's'} short{sup.lock ? ` (${sup.lock} withheld by the revolt)` : ''}. Each city reduced needs 2 fewer, and the tokens it leaves behind help support the rest, so picking cities that leave more can save another city. The highlighted one saves the most.
      </span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {sup.candidates.map((aid) => (
          <button key={aid} className={`civ-btn ${plan[0] === aid ? 'on' : ''}`} style={{ fontSize: 11 }} {...peek(aid)} onClick={() => onApply({ type: 'chooseCities', areas: [aid] })}>
            {areaById.get(aid)?.name ?? aid}{areaById.get(aid)?.isCitySite ? ' (site)' : ''} · leaves {leaves[aid] ?? 0}
          </button>
        ))}
      </div>
    </div>
  );
}

/** While calamities resolve, the ones still to come (§29.6 order). They're all
 *  revealed once trading ends (§29.3), so showing them lets a player plan for
 *  being named a secondary victim of one (report dcd11871). */
export function UpcomingCalamities({ state }: { state: GameState }) {
  const q = state.calamityQueue ?? [];
  if (!q.length) return null;
  return (
    <div className="civ-msg" style={{ padding: '4px 8px', fontSize: 12, background: 'rgba(120,42,42,0.35)' }}>
      ⚠ Still to resolve this turn: {q.map((c, i) => (
        <span key={i}>{i ? ' · ' : ''}<b>{calamityById.get(c.calamity)?.name ?? c.calamity}</b> → <span style={panelName(c.holder)}>{civById.get(c.holder)?.name ?? c.holder}</span></span>
      ))} <span className="civ-lbl">(all calamities are revealed once trading ends, §29.3)</span>
    </div>
  );
}

/** Every stack's public count: what a player at the table could keep track of
 *  (report c6f3f282). Draws are made in the open, returned cards are shown first
 *  (§31.71), and the calamities each stack holds are printed in the rules. */
function StackChart({ state }: { state: GameState }) {
  const cell: CSSProperties = { padding: '3px 12px 3px 0', textAlign: 'right' };
  const head: CSSProperties = { ...cell, fontWeight: 700, color: 'var(--civ-ink2)' };
  const stacks = Object.keys(state.trade.stacks).map(Number).sort((a, b) => a - b);
  return (
    <div style={{ marginTop: 16 }}>
      <div className="civ-lbl" style={{ color: 'var(--civ-ink2)', fontWeight: 700 }}>Trade card stacks</div>
      <table style={{ fontSize: 13, borderCollapse: 'collapse' }}><tbody>
        <tr>
          <th style={{ ...head, textAlign: 'left' }}>Stack</th><th style={{ ...head, textAlign: 'left' }}>Holds</th>
          <th style={head}>Started</th><th style={head} title="Cards drawn or bought so far">Drawn</th><th style={head} title="Cards put back on the bottom so far">Returned</th>
          <th style={head}>In stack</th><th style={head} title="Cards from the original stack still to come, before any returned card">New left</th>
        </tr>
        {stacks.map((n) => {
          const goods = [...commodityById.values()].filter((c) => c.stack === n);
          const cals = [...calamityById.values()].filter((c) => c.level === n);
          const started = goods.reduce((t, c) => t + c.count, 0) + cals.length;
          const left = state.trade.stacks[n]!.length;
          const returned = state.trade.returned?.[n] ?? 0;
          // A game saved before this chart has no draw count: infer what it can.
          const drawn = Math.max(state.trade.drawn?.[n] ?? 0, started + returned - left);
          return (
            <tr key={n} style={{ borderTop: '1px solid var(--civ-rule)' }}>
              <td style={{ ...cell, textAlign: 'left' }}>{n}</td>
              <td style={{ ...cell, textAlign: 'left' }}>{goods.map((c) => c.name).join(', ')}{cals.length > 0 && <span style={{ color: 'var(--civ-bad)' }}> + {cals.map((c) => c.name).join(', ')}</span>}</td>
              <td style={cell}>{started}</td><td style={cell}>{drawn}</td><td style={cell}>{returned}</td><td style={cell}>{left}</td>
              <td style={cell}>{Math.max(0, started - drawn)}</td>
            </tr>
          );
        })}
      </tbody></table>
      <div className="civ-lbl" style={{ color: 'var(--civ-ink3)', marginTop: 6, maxWidth: 640 }}>
        Returned cards go to the bottom, so they can't come up again until "New left" runs out. A calamity that has already struck is one of them.
      </div>
    </div>
  );
}

/** §27.51: right after collecting your trade cards, buy Gold/Ivory from the
 *  ninth stack (18 treasury each) — before the next player draws — or skip. */
function NinthStackControls({ state, legal, onApply, actor }: { state: GameState; legal: Action[]; onApply: (a: Action) => void; actor: PlayerId }) {
  const buys = legal.filter((a) => a.type === 'buyTradeCard') as Extract<Action, { type: 'buyTradeCard' }>[];
  const p = state.players[actor]!;
  const left = state.trade.stacks[9]?.length ?? 0;
  // This window opens by itself, in the spot where the last button was clicked
  // (a pillage choice, "Done building"), so a double-click answered "Don't buy"
  // before the player saw it — and §27.51 gives no second chance that turn
  // (report c64346fc). The buttons stay inert for a moment after it appears.
  const [armed, setArmed] = useState(false);
  useEffect(() => { const t = setTimeout(() => setArmed(true), 1200); return () => clearTimeout(t); }, []);
  return (
    <div role="alert" style={{ display: 'flex', flexDirection: 'column', gap: 6, border: '2px solid #ffd23f', borderRadius: 4, padding: 6 }}>
      <span className="civ-lbl">💰 You've collected your trade cards. You may now <b>buy from the Gold/Ivory stack</b> at 18 treasury a card — only now, before the next player draws (§27.51). Treasury: <b>{p.treasury}</b> · cards left in the stack: <b>{left}</b>. (The stack can also hold a Piracy calamity.)</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {buys.map((b) => <button key={b.count} className="civ-btn" disabled={!armed} style={armed ? undefined : { opacity: 0.5 }} onClick={() => onApply(b)}>Buy {b.count} card{b.count === 1 ? '' : 's'} ({18 * b.count})</button>)}
        <button className="civ-btn" disabled={!armed} style={armed ? undefined : { opacity: 0.5 }} onClick={() => onApply({ type: 'pass' })}>Don't buy</button>
      </div>
      <span className="civ-lbl">This is the only chance to buy Gold/Ivory this turn — each card bought returns 18 tokens from treasury to your stock.</span>
    </div>
  );
}

/** §16.3: choose which of your nation's start areas takes your first token.
 *  Nations place in a random order, so earlier choices are shown. */
function StartControls({ state, legal, selectedArea, onApply, actor }: { state: GameState; legal: Action[]; selectedArea: string | null; onApply: (a: Action) => void; actor: PlayerId }) {
  const peek = useAreaPeek();
  const starts = legal.filter((a) => a.type === 'placeStart') as Extract<Action, { type: 'placeStart' }>[];
  const after = state.pendingStart!.order.slice(1);
  const placed = Object.entries(state.areas).flatMap(([aid, a]) =>
    Object.entries(a.tokens).filter(([owner, k]) => owner !== actor && k > 0).map(([owner]) => ({ owner, aid })));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl">🏁 Choose your <b>starting area</b> — your first token goes here (§16.3). Nations choose in a random order{after.length ? <>; still to choose after you: {after.map((id) => nationName(id)).join(', ')}</> : ''}.</span>
      {placed.length > 0 && (
        <span className="civ-lbl">Already placed: {placed.map(({ owner, aid }, i) => (
          <span key={owner}>{i ? ', ' : ''}<b style={panelName(owner)}>{nationName(owner)}</b> in {areaById.get(aid)?.name ?? aid}</span>
        ))}</span>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {starts.map((a) => {
          const area = areaById.get(a.area);
          return (
            <button key={a.area} className={`civ-btn ${selectedArea === a.area ? 'on' : ''}`} {...peek(a.area)} onClick={() => onApply(a)}
              title={`Population limit ${area?.sustains ?? '?'}${area?.isCitySite ? ' · city site' : ''}`}>
              Start in {area?.name ?? a.area} · supports {area?.sustains ?? '?'}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** §30.221/.514/.91: a named chooser (trader or primary victim) selects which
 *  cities are affected by Treachery / Flood / Piracy. */
function PickControls({ state, legal, onApply }: { state: GameState; legal: Action[]; onApply: (a: Action) => void }) {
  const pk = state.pendingPick!;
  const peek = useAreaPeek();
  const suggested = (legal.find((a) => a.type === 'pickAreas') as Extract<Action, { type: 'pickAreas' }> | undefined)?.areas ?? [];
  const need = suggested.length;
  const [picked, setSel] = useState<string[]>([]);
  // Only areas still on offer count — never a leftover from an earlier choice.
  const sel = picked.filter((aid) => pk.candidates.includes(aid));
  const ownerOf = (aid: string) => state.areas[aid]?.city as string | undefined;
  const toggle = (aid: string) => setSel((prev) => {
    const s = prev.filter((x) => pk.candidates.includes(x));
    if (s.includes(aid)) return s.filter((x) => x !== aid);
    if (s.length >= need) return s;
    // §30.912: at most one city per owner for the Piracy secondary step.
    if (pk.stage === 'piracySecondary' && s.some((x) => ownerOf(x) === ownerOf(aid))) return s;
    return [...s, aid];
  });
  const ok = sel.length === need;
  const prompt = pk.stage === 'treachery' ? `Choose ${pk.chooser === pk.victim ? 'which of your cities is lost' : `which of ${nationName(pk.victim)}'s cities to seize`}`
    : pk.stage === 'floodCity' ? 'Choose which of your coastal cities the Flood takes'
    : pk.stage === 'volcanoSite' ? 'Two volcanoes would do equal damage — choose which erupts; every unit in each area it touches is destroyed (§30.211)'
    : pk.stage === 'earthquakeSite' ? 'Choose which of your cities the earthquake destroys (§30.212)'
    : pk.stage === 'barbarian' ? `Barbarians have an equal-damage choice — pick where they ${pk.march?.here == null ? 'land' : 'march'} (§30.5251)`
    : pk.stage === 'taxRevolt' ? `${nationName(pk.victim)}'s cities are revolting — choose which to take over (§19.32)`
    : pk.stage === 'piracyPrimary' ? `Choose which of ${pk.chooser === pk.victim ? 'your' : nationName(pk.victim) + "'s"} coastal cities the pirates seize`
    : 'Choose other players’ coastal cities for the pirates (one each)';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl">⚓ {prompt} — pick <b>{need}</b>:</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {pk.candidates.map((aid) => (
          <button key={aid} className={`civ-btn ${sel.includes(aid) ? 'on' : ''}`} style={{ fontSize: 11, borderLeft: `5px solid ${nationColor(ownerOf(aid) ?? '')}` }} {...peek(aid)} onClick={() => toggle(aid)}>
            {sel.includes(aid) ? '✓ ' : ''}{pk.stage === 'volcanoSite' ? (VOLCANO_GROUPS.find((g) => g.includes(aid)) ?? [aid]).map((x) => areaById.get(x)?.name ?? x).join(' & ') : areaById.get(aid)?.name ?? aid}{ownerOf(aid) && ownerOf(aid) !== pk.victim ? ` (${nationName(ownerOf(aid)!)})` : ''}
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span className="civ-lbl" style={{ color: ok ? '#7caa6a' : '#caa05a' }}>{sel.length} / {need} chosen</span>
        <div style={{ display: 'flex', gap: 4 }}>
          {suggested.length > 0 && <button className="civ-btn" style={{ fontSize: 11 }} onClick={() => setSel([...suggested])}>Suggest</button>}
          <button className="civ-btn" disabled={!ok} onClick={() => onApply({ type: 'pickAreas', areas: sel })}>Confirm</button>
        </div>
      </div>
    </div>
  );
}

/** §31.71: over the 8-card hand limit — choose which surplus commodity cards to
 *  surrender (the rest are kept). */
function DiscardControls({ state, onApply }: { state: GameState; onApply: (a: Action) => void }) {
  const d = state.pendingDiscard!;
  const hand = state.players[d.holder]!.hand;
  const cards = Object.entries(hand).filter(([c, n]) => !isCal(c) && n > 0).flatMap(([c, n]) => Array<string>(n).fill(c)).sort((a, b) => byCardValue(a, b));
  const [sel, setSel] = useState<string[]>([]); // start empty — the player picks
  // Toggle one physical card by index (cards may repeat by name).
  const toggle = (i: number) => setSel((s) => { const next = [...s]; const at = next.indexOf(String(i)); if (at >= 0) next.splice(at, 1); else if (next.length < d.count) next.push(String(i)); return next; });
  const ok = sel.length === d.count;
  const submit = () => onApply({ type: 'chooseDiscard', cards: sel.map((i) => cards[Number(i)]!) });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl">You hold {cards.length} commodity cards — over the limit of 8 (§31.71). Choose <b>{d.count}</b> to discard; you keep the rest:</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
        {cards.map((c, i) => (
          <button key={i} className={`civ-btn ${sel.includes(String(i)) ? 'on' : ''}`} style={{ fontSize: 11 }} onClick={() => toggle(i)}>
            {sel.includes(String(i)) ? '✗ ' : ''}{commodityById.get(c)?.name ?? c} ({commodityById.get(c)?.value ?? '?'})
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span className="civ-lbl" style={{ color: ok ? '#7caa6a' : '#caa05a' }}>{sel.length} / {d.count} to discard</span>
        <div style={{ display: 'flex', gap: 4 }}>
          <button className="civ-btn" style={{ fontSize: 11 }} onClick={() => setSel(cards.map((_, i) => String(i)).slice(0, d.count))}>Cheapest</button>
          <button className="civ-btn" disabled={!ok} onClick={submit}>Discard these</button>
        </div>
      </div>
    </div>
  );
}

/** §30.321/.711/.811: as the primary victim of Superstition/Civil Disorder/
 *  Iconoclasm, choose which of your cities to reduce. */
function CityChoiceControls({ state, legal, onApply }: { state: GameState; legal: Action[]; onApply: (a: Action) => void }) {
  const c = state.pendingCityChoice!;
  const peek = useAreaPeek();
  const cities = Object.keys(state.areas).filter((a) => state.areas[a]!.city === c.holder);
  const suggested = (legal.find((x) => x.type === 'chooseCities') as Extract<Action, { type: 'chooseCities' }> | undefined)?.areas ?? [];
  const [sel, setSel] = useState<string[]>(suggested);
  const toggle = (aid: string) => setSel((s) => (s.includes(aid) ? s.filter((x) => x !== aid) : s.length < c.count ? [...s, aid] : s));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {CALAMITY_DESC[c.calamityId] && <span className="civ-lbl" style={{ color: '#cfc7b4' }}>⚠ {CALAMITY_DESC[c.calamityId]}</span>}
      <span className="civ-lbl">Choose <b>{c.count}</b> of your cit{c.count === 1 ? 'y' : 'ies'} to reduce:</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
        {cities.map((aid) => (
          <button key={aid} className={`civ-btn ${sel.includes(aid) ? 'on' : ''}`} style={{ fontSize: 11 }} {...peek(aid)} onClick={() => toggle(aid)}>
            {sel.includes(aid) ? '✗ ' : ''}{areaById.get(aid)?.name ?? aid}{areaById.get(aid)?.isCitySite ? ' ⬚' : ''}
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span className="civ-lbl" style={{ color: sel.length === c.count ? '#7caa6a' : '#caa05a' }}>{sel.length} / {c.count} chosen</span>
        <button className="civ-btn" disabled={sel.length !== c.count} onClick={() => onApply({ type: 'chooseCities', areas: sel })}>Reduce these</button>
      </div>
    </div>
  );
}

/** §29.64: as the primary victim of Famine/Epidemic/Iconoclasm, distribute the
 *  ordered secondary losses among rivals — you must direct the full amount. */
function AllocationControls({ state, legal, onApply }: { state: GameState; legal: Action[]; onApply: (a: Action) => void }) {
  const a = state.pendingAllocation!;
  const rivals = Object.keys(a.caps);
  const maxTotal = Math.min(a.pool, rivals.reduce((t, v) => t + a.caps[v]!, 0));
  const suggested = (legal.find((x) => x.type === 'allocateLoss') as Extract<Action, { type: 'allocateLoss' }> | undefined)?.allocation ?? {};
  const [alloc, setAlloc] = useState<Record<string, number>>(suggested);
  const total = rivals.reduce((t, v) => t + (alloc[v] ?? 0), 0);
  const unit = a.kind === 'cities' ? 'cities' : 'unit points';
  const set = (v: string, d: number) => setAlloc((s) => {
    const cur = s[v] ?? 0;
    const next = Math.max(0, Math.min(a.caps[v]!, cur + d));
    const others = total - cur;
    if (others + next > maxTotal) return s; // can't exceed the ordered amount
    return { ...s, [v]: next };
  });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl" style={{ color: '#5a1e06', fontWeight: 700 }}>§29.64 — as the victim you direct the secondary losses:</span>
      <span className="civ-lbl">Direct <b>{maxTotal} {unit}</b> of loss onto rival nations (max {a.kind === 'cities' ? '' : `${a.pool === 20 ? 8 : 10} `}per nation):</span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        {rivals.map((v) => (
          <div key={v} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 90, color: '#3a2207', fontWeight: 700, borderLeft: `5px solid ${nationColor(v)}`, paddingLeft: 6 }}>{nationName(v)}</span>
            <button className="civ-btn" style={{ padding: '0 8px' }} onClick={() => set(v, -1)}>−</button>
            <b style={{ width: 24, textAlign: 'center' }}>{alloc[v] ?? 0}</b>
            <button className="civ-btn" style={{ padding: '0 8px' }} onClick={() => set(v, +1)}>+</button>
            <span className="civ-lbl" style={{ color: '#9a8d6a' }}>/ {a.caps[v]} max</span>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span className="civ-lbl" style={{ color: total === maxTotal ? '#7caa6a' : '#caa05a' }}>directed {total} / {maxTotal}</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="civ-btn" onClick={() => setAlloc(suggested)}>Target the leader</button>
          <button className="civ-btn" disabled={total !== maxTotal} onClick={() => onApply({ type: 'allocateLoss', allocation: alloc })}>Confirm</button>
        </div>
      </div>
    </div>
  );
}

function ConversionControls({ state, legal, onApply }: { state: GameState; legal: Action[]; onApply: (a: Action) => void }) {
  const converts = legal.filter((a) => a.type === 'convertArea') as Extract<Action, { type: 'convertArea' }>[];
  const desc = (aid: string) => {
    const a = state.areas[aid]; const nm = areaById.get(aid)?.name ?? aid;
    const victim = a?.city && a.city in state.players ? a.city : Object.keys(a?.tokens ?? {}).find((o) => o in state.players);
    const cityHere = a?.city && a.city in state.players;
    const toks = victim ? a?.tokens[victim] ?? 0 : 0;
    return `${nm} — ${cityHere ? 'city' : ''}${cityHere && toks ? ' + ' : ''}${toks ? `${toks} token${toks > 1 ? 's' : ''}` : ''} of ${civById.get(victim ?? '')?.name ?? victim}`;
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl"><b>Monotheism</b> (§32.94) — convert <i>one</i> adjacent enemy area, replacing their pieces with your own (from stock):</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
        {converts.map((c) => <button key={c.area} className="civ-btn" style={{ fontSize: 11 }} onClick={() => onApply(c)}>✝ Convert {desc(c.area)}</button>)}
      </div>
      <button className="civ-btn" onClick={() => onApply({ type: 'pass' })}>Don't convert (pass)</button>
    </div>
  );
}

/** Advisory notes in the purchase panel: dark rust reads on the tan panel (the
 *  old gold #c9a227 was ~1.1:1 contrast against it — effectively invisible). */
const NOTE: CSSProperties = { color: '#5a1e06', fontWeight: 600 };

function AdvancePicker({ state, actor, onApply }: { state: GameState; actor: PlayerId; onApply: (a: Action) => void }) {
  const p = state.players[actor]!;
  const mining = miningAvailable(p);
  const [sel, setSel] = useState<string[]>([]);
  const [tip, setTip] = useState<string>('');
  const [spend, setSpend] = useState<Record<string, number>>({});
  const [treasury, setTreasury] = useState(0);
  const cName = (c: string) => commodityById.get(c)?.name ?? c;
  const owned = new Set(p.advances);
  const boughtThisTurn = p.advancesThisTurn ?? [];
  // §31.53: credits only count from cards owned BEFORE this turn — anything
  // bought this turn (or sitting in this basket) gives no discount yet.
  const creditEligible = p.advances.filter((a) => !boughtThisTurn.includes(a));
  const creditFor = (id: string) => creditTowards(creditEligible, id);
  // §31.62: a prerequisite only counts if it was acquired in an EARLIER turn, so
  // a card whose prerequisite you bought this turn isn't available yet.
  const available = ALL_ADVANCES.filter((a) => !owned.has(a.id)
    && (a.prerequisites ?? []).every((pre) => owned.has(pre) && !boughtThisTurn.includes(pre)));
  const basket = sel.map((id) => advanceById.get(id)!).filter(Boolean);
  const commHand = Object.entries(p.hand).filter(([c, n]) => !isCal(c) && n > 0).sort((a, b) => byCardValue(a[0], b[0]));
  // Most a player could pay from cards: their WHOLE commodity hand (§30.312: Grain
  // locked against Famine isn't spendable). Used to flag which advances are within
  // reach with all their goods + treasury + credits.
  const spendableHand: Record<string, number> = Object.fromEntries(commHand);
  if (spendableHand['grain']) { spendableHand['grain'] -= (p.grainLockedThisTurn ?? 0); if (spendableHand['grain'] <= 0) delete spendableHand['grain']; }
  const maxCardVal = handValue(spendableHand, { mining });
  const affordable = (a: { id: string; cost: number }) => maxCardVal + p.treasury + creditFor(a.id) >= a.cost;
  const cardVal = handValue(spend, { mining });
  // §31.54: an older card's credit applies once towards EACH new card, so the
  // basket's credits simply add up. §31.58: any excess value is lost — no change.
  const credit = basket.reduce((t, a) => t + creditFor(a.id), 0);
  const cost = basket.reduce((t, a) => t + a.cost, 0);
  // You pay only the remaining cost from treasury — never overpay (§31.41).
  const treasuryNeeded = Math.max(0, cost - cardVal - credit);
  const maxTreasury = Math.min(p.treasury, treasuryNeeded);
  const treasuryUsed = Math.min(treasury, maxTreasury);
  const paid = cardVal + treasuryUsed + credit;
  const canBuy = basket.length > 0 && paid >= cost;
  // §30.312: Grain committed against Famine is face up until next turn — not spendable.
  const grainLocked = Math.min(p.grainLockedThisTurn ?? 0, p.hand['grain'] ?? 0);
  const spendable = (c: string) => (p.hand[c] ?? 0) - (c === 'grain' ? grainLocked : 0);
  const addSpend = (c: string) => setSpend((s) => ((s[c] ?? 0) >= spendable(c) ? s : { ...s, [c]: (s[c] ?? 0) + 1 }));
  const rmSpend = (c: string) => setSpend((s) => { const n = (s[c] ?? 0) - 1; const o = { ...s }; if (n <= 0) delete o[c]; else o[c] = n; return o; });
  const toggle = (id: string) => setSel((l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]));
  const buy = () => { onApply({ type: 'buyAdvance', advances: sel, spendCommodities: spend, spendTreasury: treasuryUsed }); setSel([]); setSpend({}); setTreasury(0); };
  // §31.71: anything over 8 commodity cards is surrendered once buying ends, so
  // warn before a "Done" that would force a discard (or abandon a picked basket).
  const handCount = commHand.reduce((t, [, n]) => t + n, 0);
  // A native OK/Cancel box read as "OK, take me back" and passed the phase with
  // the basket unbought (report 4ce5540b). The warning now sits in the panel
  // with buttons that say what they do, and going back is the prominent one.
  const [leaving, setLeaving] = useState(false);
  const warn = [
    basket.length > 0 ? `You picked ${basket.map((a) => a.name).join(' + ')} but haven't clicked Buy yet — nothing has been bought.` : '',
    handCount > 8 ? `You hold ${handCount} commodity cards — only 8 can be kept, so you'll have to discard ${handCount - 8} (§31.71).` : '',
  ].filter(Boolean);
  const done = () => { if (warn.length) setLeaving(true); else onApply({ type: 'pass' }); };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span className="civ-lbl">Acquire advances — pick <b>as many as you want</b>, then pay for the whole basket at once (cards + treasury + credits). Treasury available: {p.treasury}. <span style={{ color: '#7fd17f', fontWeight: 700 }}>Green-bordered advances are affordable</span> on their own with all your goods + treasury. Leftover value is lost (§31.58), so buying several together wastes less.</span>
      {grainLocked > 0 && <span className="civ-lbl" style={NOTE}>🔒 {grainLocked} Grain card{grainLocked === 1 ? ' is' : 's are'} locked — used against Famine this turn, so {grainLocked === 1 ? 'it' : 'they'} can’t be spent until next turn (§30.312).</span>}
      {p.advances.includes('mining') && !mining && <span className="civ-lbl" style={NOTE}>⛏ Mining has already been used this turn — it’s back next turn (§32.261).</span>}
      {boughtThisTurn.length > 0 && <span className="civ-lbl" style={NOTE}>Bought this turn: {boughtThisTurn.map((id) => advanceById.get(id)?.name ?? id).join(', ')} — their credits don’t apply until next turn (§31.53).</span>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
        {available.length === 0 && <span className="civ-lbl">No advance available (prerequisites unmet).</span>}
        {available.map((a) => {
          const aff = affordable(a);
          const on = sel.includes(a.id);
          return (
          <span key={a.id} style={{ position: 'relative', display: 'inline-block' }} onMouseEnter={() => setTip(a.id)} onMouseLeave={() => setTip((t) => (t === a.id ? '' : t))}>
            <button className={`civ-btn ${on ? 'on' : ''}`} style={{ fontSize: 11, border: `2px solid ${on ? '#e6b85a' : aff ? '#5fbf6a' : 'transparent'}`, opacity: aff || on ? 1 : 0.55 }} onClick={() => toggle(a.id)}>
              {on ? '● ' : aff ? '✓ ' : ''}{a.name} ({a.cost}{creditFor(a.id) ? `, −${creditFor(a.id)} credit` : ''})
            </button>
            {tip === a.id && <AdvanceTip id={a.id} />}
          </span>
          );
        })}
      </div>
      {basket.length > 0 && (
        <div style={{ border: '1px solid #7a4a18', borderRadius: 4, padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div className="civ-lbl">Buying <b>{basket.map((a) => a.name).join(' + ')}</b> — total cost {cost}{credit ? `, ${credit} free from cards you already owned` : ''}. Click cards to spend:</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
            {commHand.length === 0 && <span className="civ-lbl">(no commodity cards)</span>}
            {commHand.map(([c, n]) => (
              <span key={c} style={{ display: 'inline-flex', alignItems: 'center', gap: 2, border: '1px solid #7a4a18', borderRadius: 4, padding: '0 3px', background: (spend[c] ?? 0) ? 'rgba(90,140,106,0.35)' : undefined }}>
                <button className="civ-btn" style={{ padding: '0 5px' }} disabled={spendable(c) <= 0} onClick={() => addSpend(c)}
                  title={c === 'grain' && grainLocked ? `${grainLocked} locked against Famine until next turn (§30.312)` : undefined}>
                  {cName(c)} {spend[c] ? `${spend[c]}/${spendable(c)}` : `×${n}`}{c === 'grain' && grainLocked ? ` 🔒${grainLocked}` : ''}
                </button>
                {(spend[c] ?? 0) > 0 && <button className="civ-btn" style={{ padding: '0 4px' }} onClick={() => rmSpend(c)}>−</button>}
              </span>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="civ-lbl">Treasury</span>
            <input type="range" min={0} max={Math.max(0, maxTreasury)} value={treasuryUsed} onChange={(e) => setTreasury(+e.target.value)} style={{ width: 110 }} disabled={maxTreasury <= 0} />
            <b>{treasuryUsed}</b>
            <span className="civ-lbl">· paid <b style={{ color: canBuy ? '#2e6b3a' : '#8a3b12' }}>{paid}</b> / {cost} (cards {cardVal}{credit ? ` + ${credit} credit` : ''} + {treasuryUsed} treasury){paid > cost ? ` — ${paid - cost} wasted, add another advance to soak it up` : ''}</span>
          </div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <button className="civ-btn" disabled={!canBuy} onClick={buy}>{canBuy ? `Buy ${basket.length === 1 ? basket[0]!.name : `${basket.length} advances`}` : `Need ${cost - paid} more`}</button>
            <button className="civ-btn" onClick={() => { setSel([]); setSpend({}); setTreasury(0); }}>Clear basket</button>
          </div>
        </div>
      )}
      {leaving && warn.length > 0 ? (
        <div role="alert" style={{ border: '2px solid #8a3b12', borderRadius: 4, padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
          {warn.map((w) => <span key={w} className="civ-lbl" style={NOTE}>⚠ {w}</span>)}
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <button className="civ-btn on" onClick={() => setLeaving(false)}>← Go back{basket.length > 0 ? ' and finish the purchase' : ''}</button>
            {canBuy && <button className="civ-btn" onClick={() => { buy(); setLeaving(false); }}>Buy {basket.length === 1 ? basket[0]!.name : `${basket.length} advances`} now</button>}
            <button className="civ-btn" onClick={() => { setLeaving(false); onApply({ type: 'pass' }); }}>End buying{basket.length > 0 ? ' without this purchase' : ' anyway'}</button>
          </div>
        </div>
      ) : (
        <button className="civ-btn" onClick={done}>Done buying (pass)</button>
      )}
    </div>
  );
}

const TRADE_STEP: CSSProperties = { padding: '1px 10px', fontSize: 17, fontWeight: 700, lineHeight: 1.1 };

/** Build a give bundle the §28.3 way: pick cards from your hand (the real
 *  `actual`), NAME at least two of them — named cards are guaranteed, so they
 *  must be ones you're really giving — and for the rest either say nothing or
 *  make a non-binding claim (true or a bluff). Used both to post an offer and
 *  to respond to one. */
function OfferBuilder({ me, submitLabel, onSubmit, wantPicker, receive }: {
  me: { hand: Record<string, number> };
  submitLabel: string;
  onSubmit: (give: TradeBundle, wants: string[]) => void;
  wantPicker: boolean;
  /** When responding: the offer's bundle, so the builder can show a live
   *  hand-value gain (if its claims are true) as cards are added. */
  receive?: TradeBundle;
}) {
  const [give, setGive] = useState<Record<string, number>>({});
  const [guar, setGuar] = useState<Record<string, number>>({}); // card -> how many of it are named (guaranteed)
  const [claim, setClaim] = useState<Record<string, string>>({}); // card -> name claimed for its unnamed copies ('' = say nothing)
  const [wants, setWants] = useState<string[]>([]);
  const cName = (c: string) => (isCal(c) ? `⚠ ${c.slice(9)}` : commodityById.get(c)?.name ?? c);
  const total = Object.values(give).reduce((a, b) => a + b, 0);
  const named = Object.values(guar).reduce((a, b) => a + b, 0);
  const declared: Record<string, number> = {};
  const claimed: Record<string, number> = {};
  for (const [c, n] of Object.entries(give)) {
    const g = Math.min(n, guar[c] ?? 0);
    if (g > 0) declared[c] = g;
    const said = claim[c] ?? '';
    if (n - g > 0 && said) claimed[said] = (claimed[said] ?? 0) + (n - g);
  }
  const wantsOk = !wantPicker || (wants.length >= 1 && wants.length <= 5);
  const ok = total >= 3 && named >= 2 && wantsOk;
  // Adding a commodity names it automatically until two are named (the usual case).
  const add = (c: string) => {
    if ((give[c] ?? 0) >= (me.hand[c] ?? 0)) return;
    setGive((g) => ({ ...g, [c]: (g[c] ?? 0) + 1 }));
    if (!isCal(c) && named < 2) setGuar((g) => ({ ...g, [c]: (g[c] ?? 0) + 1 }));
  };
  const rm = (c: string) => {
    const n = (give[c] ?? 0) - 1;
    setGive((g) => { const o = { ...g }; if (n <= 0) delete o[c]; else o[c] = n; return o; });
    setGuar((g) => { const o = { ...g }; if (n <= 0) delete o[c]; else if ((o[c] ?? 0) > n) o[c] = n; return o; });
  };
  const bumpGuar = (c: string, d: number) => setGuar((g) => ({ ...g, [c]: Math.max(0, Math.min(give[c] ?? 0, (g[c] ?? 0) + d)) }));
  const toggleWant = (c: string) => setWants((w) => (w.includes(c) ? w.filter((x) => x !== c) : w.length < 5 ? [...w, c] : w));
  const submit = () => { onSubmit({ actual: give, declared, count: total, claimed }, wants); setGive({}); setGuar({}); setClaim({}); setWants([]); };
  // Live value of the deal if the offer's claims are true: lose the cards
  // you're adding, gain its named + claimed cards (same sum as on responses).
  const gain = (() => {
    if (!receive) return null;
    const rf = bundleFace(receive);
    const after = { ...me.hand };
    for (const [c, k] of Object.entries(give)) { after[c] = (after[c] ?? 0) - k; if (after[c]! <= 0) delete after[c]; }
    for (const m of [rf.guaranteed, rf.claimed]) for (const [c, k] of Object.entries(m)) after[c] = (after[c] ?? 0) + k;
    return handValue(after) - handValue(me.hand);
  })();
  const hint = total < 3 ? 'Pick at least 3 cards to give.' : named < 2 ? 'Name at least 2 of the cards you give — named cards are guaranteed (§28.3).' : !wantsOk ? 'Pick 1–5 commodities you want.' : '';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, border: '1px solid #7a4a18', borderRadius: 4, padding: 6 }}>
      <span className="civ-lbl">Your hand (worth <b>{handValue(me.hand)}</b>) — click to add to the offer:</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
        {Object.entries(me.hand).filter(([c, n]) => n > 0 && isGivableCard(c)).sort((a, b) => byCardValue(a[0], b[0])).map(([c, n]) => (
          <button className="civ-btn" key={c} disabled={(give[c] ?? 0) >= n} onClick={() => add(c)}>{cName(c)} ×{n - (give[c] ?? 0)}</button>
        ))}
        {Object.keys(me.hand).filter((c) => (me.hand[c] ?? 0) > 0 && isGivableCard(c)).length === 0 && <span className="civ-lbl">(no tradable cards)</span>}
      </div>
      {total > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="civ-lbl">You give {total} card{total === 1 ? '' : 's'}. The other player is told the number, plus the cards you <b>name</b> — at least 2, and named cards are guaranteed. About the rest you can say nothing, or make a claim (it may be a bluff) — §28.3.</span>
          {/* Click order, so the cards you name read in the order you picked them (report aa3a026f). */}
          {Object.entries(give).map(([c, n]) => {
            const g = Math.min(n, guar[c] ?? 0);
            return (
              <div key={c} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, flexWrap: 'wrap' }}>
                <span style={{ minWidth: 70 }}>{cName(c)} ×{n}</span>
                <span className="civ-lbl">named:</span>
                {/* Larger steppers and count — small ones were hard to read (report 720557e9). */}
                <button className="civ-btn" style={TRADE_STEP} disabled={g <= 0} onClick={() => bumpGuar(c, -1)}>−</button>
                <b style={{ fontSize: 16, minWidth: 14, textAlign: 'center' }}>{g}</b>
                <button className="civ-btn" style={TRADE_STEP} disabled={g >= n} onClick={() => bumpGuar(c, 1)}>+</button>
                {n - g > 0 && (
                  <>
                    <span className="civ-lbl">{g > 0 ? 'the other' : 'these'} {n - g}:</span>
                    <select value={claim[c] ?? ''} onChange={(e) => setClaim((m) => ({ ...m, [c]: e.target.value }))}>
                      <option value="">say nothing</option>
                      {!isCal(c) && <option value={c}>claim {commodityById.get(c)?.name ?? c} (true)</option>}
                      {COMMODITY_ORDER.filter((x) => x !== c).map((x) => <option key={x} value={x}>claim {commodityById.get(x)?.name} (bluff)</option>)}
                    </select>
                  </>
                )}
                <button className="civ-btn" style={{ padding: '0 6px' }} onClick={() => rm(c)}>✕</button>
              </div>
            );
          })}
          <span className="civ-lbl">Named: <b>{named}</b>{named < 2 ? ' (need at least 2)' : ''}
            {' '}· cards given are worth <b>{handValue(give)}</b> · your hand after giving them: <b>{handValue(Object.fromEntries(Object.entries(me.hand).map(([c, k]) => [c, k - (give[c] ?? 0)])))}</b></span>
        </div>
      )}
      {wantPicker && (
        <div>
          <span className="civ-lbl">You want (1–5, any or all of them): {wants.map(cName).join(' and/or ') || '—'}</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, marginTop: 2 }}>
            {COMMODITY_ORDER.map((c) => <button key={c} className={`civ-btn ${wants.includes(c) ? 'on' : ''}`} style={{ padding: '0 6px', fontSize: 11 }} onClick={() => toggleWant(c)}>{commodityById.get(c)?.name}</button>)}
          </div>
        </div>
      )}
      {gain !== null && (
        <span className="civ-lbl">Value of this deal to you <i>if their claims are true</i>: <b style={{ color: gain >= 0 ? '#2e6b3a' : '#8a3b12', fontSize: 17 }}>{gain >= 0 ? '+' : ''}{gain}</b></span>
      )}
      {hint && <span className="civ-lbl" style={{ color: '#8a3b12' }}>{hint}</span>}
      <button className="civ-btn" disabled={!ok} onClick={submit}>{submitLabel}</button>
    </div>
  );
}

/** Trade panel (§28) — the open-offer board, after the 1995 game's trade screens:
 *  post one standing offer (with bluffs + up to 5 wanted commodities), see every
 *  player's offers, respond to any, and (as owner) accept a response to close the
 *  deal. Completed deals reveal what each side really gave (incl. the partner's
 *  bluff) — privately, to the two traders. */
function TradeControls({ state, actor, onApply }: { state: GameState; actor: PlayerId; onApply: (a: Action) => void }) {
  const me = state.players[actor]!;
  const n = state.negotiation;
  const myOffer = n.offers.find((o) => o.from === actor);
  const otherOffers = n.offers.filter((o) => o.from !== actor);
  const [respondTo, setRespondTo] = useState<number | null>(null);
  const cName = (c: string) => (isCal(c) ? `⚠ ${c.slice(9)}` : commodityById.get(c)?.name ?? c);
  const chips = (m: Record<string, number>) => Object.entries(m).map(([c, k]) => `${k}× ${cName(c)}`).join(', ') || '—';
  // What the other side is told about a bundle (§28.3): the count, the named
  // (guaranteed) cards, and any unverified claims. Pre-§28.3 offers named every
  // card with only "at least two" true, so none of their names is guaranteed.
  const describe = (b: TradeBundle) => {
    const f = bundleFace(b);
    if (f.legacy) return <>{f.count} cards (announced {chips(f.claimed)}; at least two true)</>;
    return (
      <>{f.count} cards: <b>{chips(f.guaranteed)}</b> guaranteed
        {Object.keys(f.claimed).length > 0 && <>; claims {chips(f.claimed)} <i>(unverified)</i></>}
        {f.unspecified > 0 && <>; {f.unspecified} unspecified</>}</>
    );
  };

  const handCards = Object.entries(me.hand).filter(([c, k]) => !isCal(c) && k > 0);
  const handTotal = handCards.reduce((a, [, k]) => a + k, 0);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="civ-lbl">Your hand: <b>{handTotal}</b> commodity card{handTotal === 1 ? '' : 's'} · rough value <b>{handValue(me.hand)}</b> (sets count more — value grows with the square of a set).</div>
      {(() => {
        const cals = Object.keys(me.hand).filter((c) => isCal(c) && (me.hand[c] ?? 0) > 0);
        if (cals.length === 0) return null;
        const tradable = cals.filter((c) => !c.startsWith('calamity:volcano') && !c.startsWith('calamity:famine') && !c.startsWith('calamity:civilwar') && !c.startsWith('calamity:flood'));
        return (
          <div className="civ-msg" style={{ padding: 6, fontSize: 12, background: 'rgba(120,42,42,0.5)' }}>
            ⚠ You hold {cals.length} calamity card{cals.length === 1 ? '' : 's'}: {cals.map((c) => c.slice(9)).join(', ')}. Whatever you still hold when trading ends <b>strikes you</b>. You can slip a <i>tradable</i> calamity into an offer to pass it on{tradable.length < cals.length ? '; the non-tradable ones (Volcano/Famine/Civil War/Flood) can’t be passed and will hit you' : ''}.
          </div>
        );
      })()}
      {/* Completed deals (Trade Details — private to you). Hotseat renders the
          unredacted state, so filter to the viewer's own deals here too (viewFor
          does this for online seats) — other players' cards are secret (§28). */}
      {(n.completed ?? []).filter((d) => d.a === actor || d.b === actor).map((d, i) => {
        const youAreA = d.a === actor;
        const gave = youAreA ? d.aGave : d.bGave;
        const got = youAreA ? d.bGave : d.aGave;
        const partner = youAreA ? d.b : d.a;
        // What the partner really gave vs what they said: cards beyond their
        // named + claimed ones were either a bluff (if they claimed something
        // else) or simply unspecified (§28.3).
        const face = bundleFace(got);
        const said: Record<string, number> = { ...face.guaranteed };
        for (const [c, k] of Object.entries(face.claimed)) said[c] = (said[c] ?? 0) + k;
        const bluff: Record<string, number> = {};
        for (const [c, k] of Object.entries(got.actual)) { if (k > (said[c] ?? 0)) bluff[c] = k - (said[c] ?? 0); }
        const claimedSomething = Object.keys(face.claimed).length > 0;
        // Who the partner has traded with since this deal — that trades happen
        // is public, only the cards are secret (§28). A calamity passed to them
        // may have moved on, and this was only readable in the log (report 1e27869d).
        const dealsLog = state.log.filter((e) => e.turn === state.turn && e.kind === 'trade.complete');
        const other = (e: typeof dealsLog[number]) => String((e.payload as { with?: string } | undefined)?.with ?? '');
        const nth = (n.completed ?? []).filter((x) => x.a === actor || x.b === actor).slice(0, i)
          .filter((x) => x.a === partner || x.b === partner).length;
        const mine = dealsLog.filter((e) => (e.side === actor && other(e) === partner) || (e.side === partner && other(e) === actor))[nth];
        const since = mine ? [...new Set(dealsLog.filter((e) => e.seq > mine.seq && (e.side === partner || other(e) === partner) && e.side !== actor && other(e) !== actor)
          .map((e) => (e.side === partner ? other(e) : String(e.side))))] : [];
        const passedCal = Object.keys(gave.actual).filter(isCal);
        return (
          <div key={i} className="civ-msg" style={{ padding: 6, fontSize: 12 }}>
            ✅ Trade with <b style={panelName(partner)}>{civById.get(partner)?.name}</b>: you gave {chips(gave.actual)}; you received <b>{chips(got.actual)}</b>.
            {Object.keys(bluff).length > 0 && <> <span style={{ color: '#8a3b12' }}>({civById.get(partner)?.name} {claimedSomething ? 'bluffed — the unnamed cards included' : 'left unnamed'} {chips(bluff)}{claimedSomething ? '!' : ''})</span></>}
            {mine && (since.length > 0 || passedCal.length > 0) && (
              <div style={{ marginTop: 2 }}>
                ↪ Since this deal, {civById.get(partner)?.name} has {since.length > 0
                  ? <>also traded with <b>{since.map((id) => civById.get(id)?.name ?? id).join(', ')}</b>{passedCal.length > 0 ? ` — the ${passedCal.map(cName).join(', ')} you passed may have moved on (the cards in a trade stay secret)` : ''}.</>
                  : <>not traded with anyone else{passedCal.length > 0 ? ` — the ${passedCal.map(cName).join(', ')} you passed hasn't gone on to anyone else` : ''}.</>}
              </div>
            )}
          </div>
        );
      })}

      {/* Your standing offer, with responses to accept. */}
      {myOffer ? (
        <div style={{ border: '2px solid #ffd23f', borderRadius: 4, padding: 6 }}>
          <div className="civ-lbl">Your offer — you give {chips(myOffer.give.actual)}; others see {describe(myOffer.give)}; wants {myOffer.wants.map(cName).join(' and/or ')}.</div>
          {myOffer.responses.length === 0 ? <div className="civ-lbl">Waiting for responses…</div> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 3 }}>
              <span className="civ-lbl">Responses — value is your hand-value gain <i>if their claims are true</i> (named cards are guaranteed):</span>
              {myOffer.responses.map((r) => {
                // If their claims are true: receive their named + claimed cards,
                // give away your offered cards.
                const rf = bundleFace(r.give);
                const after = { ...me.hand };
                for (const [c, k] of Object.entries(myOffer.give.actual)) { after[c] = (after[c] ?? 0) - k; if (after[c]! <= 0) delete after[c]; }
                for (const m of [rf.guaranteed, rf.claimed]) for (const [c, k] of Object.entries(m)) after[c] = (after[c] ?? 0) + k;
                const gain = handValue(after) - handValue(me.hand);
                return (
                  <div key={r.from} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                    <span style={{ flex: 1 }}><b style={panelName(r.from)}>{civById.get(r.from)?.name}</b> offers {describe(r.give)}</span>
                    <b style={{ color: gain >= 0 ? '#2e6b3a' : '#8a3b12', minWidth: 44, textAlign: 'right', fontSize: 17 }}>{gain >= 0 ? '+' : ''}{gain}</b>
                    <button className="civ-btn" onClick={() => onApply({ type: 'acceptResponse', offerId: myOffer.id, responder: r.from })}>Accept</button>
                  </div>
                );
              })}
            </div>
          )}
          <button className="civ-btn" style={{ marginTop: 4 }} onClick={() => onApply({ type: 'withdrawOffer' })}>{myOffer.responses.length ? 'Reject all & withdraw' : 'Withdraw offer'}</button>
        </div>
      ) : (
        <div>
          <span className="civ-lbl">Post your offer:</span>
          <OfferBuilder me={me} wantPicker submitLabel="Post offer to the board" onSubmit={(give, wants) => onApply({ type: 'postOffer', give, wants })} />
        </div>
      )}

      {/* The board: everyone else's open offers. */}
      <div>
        <span className="civ-lbl">Offers on the board:</span>
        {otherOffers.length === 0 && <div className="civ-lbl">(none yet)</div>}
        {otherOffers.map((o) => (
          <div key={o.id} style={{ border: '1px solid #7a4a18', borderRadius: 4, padding: 6, marginTop: 3 }}>
            <div style={{ fontSize: 12 }}><b style={panelName(o.from)}>{civById.get(o.from)?.name}</b> gives {describe(o.give)} · wants <b>{o.wants.map(cName).join(' and/or ')}</b></div>
            {/* A response can be sweetened or replaced until the deal is struck,
                as at the table (report 015ed31d) — a new one replaces the old. */}
            {respondTo === o.id
              ? <OfferBuilder me={me} wantPicker={false} receive={o.give} submitLabel={`${o.responses.some((r) => r.from === actor) ? 'Replace my response to' : 'Respond to'} ${civById.get(o.from)?.name}`} onSubmit={(give) => { onApply({ type: 'respondOffer', offerId: o.id, give }); setRespondTo(null); }} />
              : o.responses.some((r) => r.from === actor)
                ? <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}><span className="civ-lbl">You've responded.</span><button className="civ-btn" onClick={() => setRespondTo(o.id)}>Change my response</button></div>
                : <button className="civ-btn" style={{ marginTop: 3 }} onClick={() => setRespondTo(o.id)}>Respond to this offer</button>}
          </div>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
        <button className="civ-btn" onClick={() => onApply({ type: 'tradeWait' })}>Wait — see what others offer</button>
        <button className="civ-btn" onClick={() => onApply({ type: 'pass' })}>Done trading (pass)</button>
      </div>
      <div className="civ-lbl">Waiting keeps you in: your turn comes round again after the others have had theirs, so you can answer new offers and see who's dealing. Trading ends when everyone is done, or a full round goes by with nothing new.</div>
    </div>
  );
}

/** Centered problem-report modal (matches the sibling projects): a severity
 *  picker, a description box, Send/Download, and the player's past reports with
 *  any replies. Opened by a button; `onSend` returns the new report id. */
export function ReportModal({ mine, onSend, onDownload, onClose }: { mine: MyReport[]; onSend: (message: string, severity: string) => Promise<string>; onDownload?: () => void; onClose: () => void }) {
  const [message, setMessage] = useState('');
  const [severity, setSeverity] = useState<'bug' | 'rules-question' | 'feedback'>('bug');
  const [status, setStatus] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const submit = async () => {
    setSending(true); setStatus('Sending…');
    try { const id = await onSend(message, severity); setStatus(`Thanks! Report ${id.slice(0, 8)} received — we read every one, please keep them coming.`); setMessage(''); }
    catch (e) { setStatus(`Couldn't send: ${(e as Error).message}${onDownload ? ' — use Download report and email it.' : ''}`); }
    finally { setSending(false); }
  };
  return (
    // Closed by its Close button only — a stray click beside the box would drop a
    // half-typed report or a reply being read (report de35396a).
    <div style={{ position: 'fixed', inset: 0, background: 'var(--civ-backdrop)', display: 'grid', placeItems: 'center', zIndex: 150 }}>
      <div style={{ background: 'var(--civ-dialog)', color: 'var(--civ-ink)', padding: 22, borderRadius: 12, border: '2px solid #c79a3a', width: 500, maxWidth: '92vw', maxHeight: '88vh', overflowY: 'auto', boxShadow: '0 8px 40px #000' }}>
        <div style={{ fontSize: 12, color: 'var(--civ-gold)', fontWeight: 800, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.5 }}>Report a problem</div>
        <div className="civ-lbl" style={{ color: 'var(--civ-ink2)', marginBottom: 8 }}>Spotted a bug, a rules mistake, or have feedback? Tell us — it really helps.</div>
        <select value={severity} onChange={(e) => setSeverity(e.target.value as typeof severity)} style={{ fontSize: 13, marginBottom: 8 }}>
          <option value="bug">Bug</option><option value="rules-question">Rules question</option><option value="feedback">Feedback</option>
        </select>
        <textarea value={message} onChange={(e) => setMessage(e.target.value)} placeholder="What happened? What did you expect?" rows={4} style={{ fontSize: 13, width: '100%', boxSizing: 'border-box', marginBottom: 8 }} />
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <button className="civ-btn" disabled={!message.trim() || sending} onClick={submit} style={{ fontWeight: 700 }}>Send</button>
          {onDownload && <button className="civ-btn" onClick={onDownload}>Download report</button>}
          <button className="civ-btn" onClick={onClose}>Close</button>
        </div>
        {status && <div className="civ-lbl" style={{ color: 'var(--civ-amber)', marginTop: 8 }}>{status}</div>}
        {mine.length > 0 && (
          <div style={{ marginTop: 16, borderTop: '1px solid #7a4a18', paddingTop: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--civ-gold)', fontWeight: 800, marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.5 }}>Your reports</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: '32vh', overflowY: 'auto' }}>
              {mine.map((r, i) => (
                <div key={i} style={{ fontSize: 12, borderBottom: '1px solid #7a4a1855', paddingBottom: 5 }}>
                  <div style={{ color: 'var(--civ-ink2)' }}><b style={{ textTransform: 'capitalize' }}>{r.severity}</b>: {r.message}</div>
                  {resolutionNote(r.resolution)
                    ? <div style={{ color: 'var(--civ-good)', marginTop: 2 }}>✓ {resolutionNote(r.resolution)}</div>
                    : <div className="civ-lbl" style={{ color: 'var(--civ-ink3)' }}>⏳ awaiting a reply</div>}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Bug-report button + log download for hotseat play. Opens the ReportModal;
 *  posts to the standalone /api/report endpoint, falls back to a download. */
function HotseatReport({ state, focus }: { state: GameState; focus: PlayerId }) {
  const [open, setOpen] = useState(false);
  const [mine, setMine] = useState<MyReport[]>([]);
  const refreshMine = useCallback(() => { fetchMyReports('').then(setMine).catch(() => {}); }, []);
  useEffect(() => { refreshMine(); }, [refreshMine]);
  const answered = mine.filter((r) => resolutionNote(r.resolution));
  const download = () => {
    const text = `Advanced Civilization — hotseat, turn ${state.turn}\n\n${state.log.map(logMsg).join('\n')}\n\n--- state ---\n${JSON.stringify(state)}`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a'); a.href = url; a.download = `civ-hotseat-turn${state.turn}.txt`; a.click();
    URL.revokeObjectURL(url);
  };
  const send = async (message: string, severity: string) => {
    const { reportId } = await submitStandaloneReport('', {
      message, severity, category: REPORT_CATEGORY,
      serverSnapshot: JSON.stringify(state), reporterSide: focus, turnNumber: state.turn,
      clientLog: state.log.map((m, i) => ({ turn: state.turn, kind: 'log', payload: logMsg(m), ts: i })),
      clientBuild: 'web-ui-hotseat', userAgent: navigator.userAgent,
    });
    setTimeout(refreshMine, 500);
    return reportId;
  };
  return (
    <>
      <button className="civ-btn" onClick={() => { refreshMine(); setOpen(true); }}>Report a problem{answered.length ? ` (${answered.length} ✓)` : ''}</button>
      {open && <ReportModal mine={mine} onSend={send} onDownload={download} onClose={() => setOpen(false)} />}
    </>
  );
}

const nationName = (id: string) => id === '__barbarian__' ? 'Barbarians' : id === '__pirate__' ? 'Pirates' : civById.get(id)?.name ?? id;
const nationColor = (id: string) => id === '__barbarian__' ? '#b08' : id === '__pirate__' ? '#000' : civById.get(id)?.color ?? '#ccc';
/** A nation's name on the tan panels: panel-brown text underlined in the nation's
 *  colour — Egypt's gold or Thrace's orange vanish as text there (report 94c787dc). */
export const panelName = (id: string): CSSProperties => ({ color: '#3a2207', fontWeight: 700, borderBottom: `3px solid ${nationColor(id)}` });
/** The same idea for the dark recap overlays: light text beside a swatch of the
 *  nation's colour — Babylon's and other deep colours were unreadable as text
 *  on the dark background (report 7966cd0a). */
const darkText = 'var(--civ-ink)';
const Swatch = ({ id }: { id: string }) => (
  <span style={{ display: 'inline-block', width: 10, height: 10, background: nationColor(id), border: '1px solid #d8cfb8', borderRadius: 2, marginRight: 6 }} />
);

/** How long "Show on the map" keeps a report out of the way (report fb36aaf7). */
const SHOW_AREA_MS = 10_000;

/** Generic step-through overlay: pages through `pages` one at a time, each behind
 *  an Acknowledge button; the final page's Continue dismisses it (tracked by
 *  `token` so a fresh batch of events re-opens it). */
function StepModal({ token, pages, accent, areas, onShowArea }: {
  token: string; pages: ReactNode[]; accent: string;
  /** The area each page is about, in page order, for its "Show on the map" button. */
  areas?: string[]; onShowArea?: (area: string) => void;
}) {
  const [seen, setSeen] = useState('');
  const [i, setI] = useState(0);
  const { spot, setSpot } = useContext(PeekCtx);
  useEffect(() => { setI(0); setSpot(null); }, [token, setSpot]);
  // The report steps aside while its area is lit up, then comes back by itself.
  useEffect(() => {
    if (!spot) return;
    const t = setTimeout(() => setSpot(null), SHOW_AREA_MS);
    return () => clearTimeout(t);
  }, [spot, setSpot]);
  if (!pages.length || seen === token) return null;
  const idx = Math.min(i, pages.length - 1);
  const last = idx >= pages.length - 1;
  const area = areas?.[idx];
  if (area && spot === area) return (
    <div style={{ position: 'fixed', top: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 120, display: 'flex', alignItems: 'center', gap: 12, background: 'var(--civ-dialog)', color: 'var(--civ-ink)', padding: '8px 14px', borderRadius: 10, border: '2px solid #ff5cf1', boxShadow: '0 4px 18px #000c' }}>
      <span><b>{areaById.get(area)?.name ?? area}</b> is outlined in pink</span>
      <button className="civ-btn" onClick={() => setSpot(null)}>Back to the report</button>
    </div>
  );
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'var(--civ-backdrop)', display: 'grid', placeItems: 'center', zIndex: 120 }}>
      <div style={{ background: 'var(--civ-dialog)', color: 'var(--civ-ink)', padding: 22, borderRadius: 12, border: `2px solid ${accent}`, width: 500, maxWidth: '92vw', maxHeight: '88vh', overflowY: 'auto', boxShadow: '0 8px 40px #000' }}>
        {pages[idx]}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 16 }}>
          <span className="civ-lbl" style={{ color: 'var(--civ-ink3)' }}>{idx + 1} / {pages.length}</span>
          <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {area && onShowArea && <button className="civ-btn" title="Hide this report for 10 seconds and outline the area on the map" onClick={() => { setSpot(area); onShowArea(area); }}>Show on the map</button>}
            {/* The full story stays in the log; no need to click through every page (report 102e774c). */}
            {!last && <button className="civ-btn" onClick={() => setSeen(token)}>Skip the rest</button>}
            <button className="civ-btn" onClick={() => (last ? setSeen(token) : setI((x) => x + 1))}>{last ? 'Continue' : 'Acknowledge →'}</button>
          </span>
        </div>
      </div>
    </div>
  );
}

const stepHead = (kicker: string, title: string, titleColor: string, sub?: ReactNode) => (
  <>
    <div style={{ fontSize: 12, color: 'var(--civ-amber)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5 }}>{kicker}</div>
    <h2 style={{ margin: '4px 0 6px', color: titleColor }}>{title}</h2>
    {sub}
  </>
);

/** Step-through of the latest calamities: for each — what it is + description,
 *  the effect on the victim, secondary victims (who & what), then a before/after
 *  overview, each behind an Acknowledge (§29). */
export function CalamityModal({ events, you }: { events: CalamityEvent[]; you?: PlayerId }) {
  const pages: ReactNode[] = [];
  // Calamities resolve mildest-first (§29.6). Your OWN interactive ones you
  // already walked through inline as you chose, so they don't get replayed in
  // full — but they still take their place in the sequence (report b1703708),
  // as a single "you handled this one" card, so the order stays legible.
  const replayed = events.filter((e) => !(e.holder === you && e.interactive));
  const shown = replayed.length ? events : [];
  shown.forEach((e, idx) => {
    const mine = e.holder === you;
    const nm = nationName(e.holder);
    const seq = `Calamity ${idx + 1} of ${shown.length} (mildest first, §29.6)`;
    const head = (kicker: string) => stepHead(`${seq} · ${kicker}`, `⚠ ${e.calamity}`, mine ? 'var(--civ-alert)' : 'var(--civ-ink)',
      <div style={{ marginBottom: 10 }}>strikes <Swatch id={e.holder} /><b style={{ color: darkText }}>{nm}</b>{mine ? ' — that’s you!' : ''}</div>);
    if (mine && e.interactive) {
      pages.push(<div key={`${e.calamityId}-own`}>{head('you handled this one')}
        <p style={{ fontSize: 13, color: 'var(--civ-ink2)', lineHeight: 1.5 }}>You made these choices yourself a moment ago — shown here only to keep the order straight.</p>
        <div style={{ fontSize: 13, lineHeight: 1.6 }}><b style={{ color: 'var(--civ-ink3)' }}>Start:</b> {e.overviewBefore}</div>
        <div style={{ fontSize: 13, lineHeight: 1.6, marginTop: 4 }}><b style={{ color: 'var(--civ-ink3)' }}>End:</b> {e.overviewAfter}</div></div>);
      return;
    }
    const primary = e.steps.filter((st) => !st.secondary);
    const secondary = e.steps.filter((st) => st.secondary);
    const list = (steps: typeof e.steps) => (
      <ul style={{ margin: '0 0 4px', paddingLeft: 18, fontSize: 14, lineHeight: 1.6 }}>
        {steps.map((st, k) => <li key={k} style={{ color: darkText }}>{st.player && <Swatch id={st.player} />}{st.text}</li>)}
      </ul>
    );
    pages.push(<div key={`${e.calamityId}-i`}>{head('what happens')}<p style={{ fontSize: 13, color: 'var(--civ-ink2)', lineHeight: 1.5 }}>{e.description}</p></div>);
    pages.push(<div key={`${e.calamityId}-p`}>{head(`effect on ${nm}`)}{primary.length ? list(primary) : <div style={{ fontSize: 13, color: 'var(--civ-good)' }}>No effect — nothing for it to take.</div>}</div>);
    if (secondary.length) pages.push(<div key={`${e.calamityId}-s`}>{head('secondary victims')}<div style={{ fontSize: 12, color: 'var(--civ-bad)', marginBottom: 6 }}>{nm} directs these losses onto other nations:</div>{list(secondary)}</div>);
    pages.push(<div key={`${e.calamityId}-o`}>{head('before & after')}
      <div style={{ fontSize: 13, lineHeight: 1.6 }}><b style={{ color: 'var(--civ-ink3)' }}>Start:</b> {e.overviewBefore}</div>
      <div style={{ fontSize: 13, lineHeight: 1.6, marginTop: 4 }}><b style={{ color: 'var(--civ-ink3)' }}>End:</b> {e.overviewAfter}</div></div>);
  });
  return <StepModal token={`cal:${JSON.stringify(events)}`} pages={pages} accent="#c0392b" />;
}

/** Step-through of the latest conflict phase: each territory's combat in turn —
 *  the forces at the start, the modifiers that shape it (Metalworking removal
 *  order, Engineering thresholds), and the losses / outcome (§24). */
export function CombatModal({ events, onShowArea }: { events: CombatEvent[]; you?: PlayerId; onShowArea?: (area: string) => void }) {
  const pages: ReactNode[] = events.map((e, n) => {
    const name = areaById.get(e.area)?.name ?? e.area;
    const afterById = new Map(e.after.map((f) => [f.id, f]));
    const forceRow = (f: CombatEvent['before'][number]) => (
      <li key={f.id} style={{ color: darkText }}><Swatch id={f.id} />{nationName(f.id)}: {f.tokens} token{f.tokens === 1 ? '' : 's'}{f.city ? ' + city' : ''}</li>
    );
    const losses = e.before.map((f) => {
      const a = afterById.get(f.id);
      const lost = f.tokens - (a?.tokens ?? 0);
      const lostCity = f.city && !(a?.city);
      return { id: f.id, lost, lostCity };
    }).filter((l) => l.lost > 0 || l.lostCity);
    return (
      <div key={e.area}>
        {stepHead(`Conflict · territory ${n + 1} of ${events.length}`, `⚔ ${name}`, 'var(--civ-gold2)')}
        <div style={{ fontSize: 12, color: 'var(--civ-ink3)', marginTop: 4 }}>At the start:</div>
        <ul style={{ margin: '2px 0 8px', paddingLeft: 18, fontSize: 14 }}>{e.before.map(forceRow)}</ul>
        {e.modifiers.length > 0 && <>
          <div style={{ fontSize: 12, color: 'var(--civ-ink3)' }}>Modifiers:</div>
          <ul style={{ margin: '2px 0 8px', paddingLeft: 18, fontSize: 13, color: 'var(--civ-amber)' }}>{e.modifiers.map((m, k) => <li key={k}>{m}</li>)}</ul>
        </>}
        <div style={{ fontSize: 12, color: 'var(--civ-ink3)' }}>Losses:</div>
        {losses.length ? (
          <ul style={{ margin: '2px 0 8px', paddingLeft: 18, fontSize: 14 }}>
            {losses.map((l) => <li key={l.id} style={{ color: darkText }}><Swatch id={l.id} />{nationName(l.id)}: −{l.lost} token{l.lost === 1 ? '' : 's'}{l.lostCity ? ', lost the city' : ''}</li>)}
          </ul>
        ) : <div style={{ fontSize: 13, color: 'var(--civ-good)', margin: '2px 0 8px' }}>No losses (coexistence).</div>}
        {e.note && <div style={{ fontSize: 12, color: 'var(--civ-ink2)', fontStyle: 'italic' }}>{e.note}</div>}
      </div>
    );
  });
  return <StepModal token={`cmb:${JSON.stringify(events)}`} pages={pages} accent="#8a4b2a" areas={events.map((e) => e.area)} onShowArea={onShowArea} />;
}

export function prettyPhase(p: string): string {
  return p.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
}

/** The phase as shown to players — before turn 1 that's start-area placement
 *  (§16.3), even though the state already sits at turn 1's taxation. */
export function phaseLabel(s: GameState): string {
  if (s.pendingStart) return 'Choosing Start Areas';
  if (s.ninthStack?.awaiting) return 'Buying Gold/Ivory';
  return prettyPhase(s.phase);
}
