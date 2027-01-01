import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useGame, useIdentity, SignInBar } from 'digital-boardgame-framework/client';
import type { GameClientApi } from 'digital-boardgame-framework/client';
import type { LogEntry } from 'digital-boardgame-framework';
import { adapter } from '../engine/index.js';
import type { Action, GameState, PlayerId } from '../engine/index.js';
import { civilizations, civById } from '../data/index.js';
import { availableNations, seatOnBoard, unavailableReason } from '../engine/boards.js';
import { claimSeat, createCivClient, createNetworkGame, fetchMyReports, realtimeSubscribe, resolutionNote, tokenFromInvite, type MyReport } from '../client/api.js';
import { REPORT_CATEGORY } from '../report-meta.js';
import { ActionList, AreaPeekProvider, Board, BoardPicker, CalamityModal, CombatModal, InfoView, MovementControls, ReportModal, StatusPanel, TextSizeToggle, ThemeToggle, UpcomingCalamities, effectiveBoardPreset, legalAreas, nationFocusArea, panelName, phaseLabel, scrollBoardTo, useMovementPlanner, type View } from './App.js';

const API = ''; // same-origin; Vite proxies /api -> the GameServer host
// Placeholder so the movement-planner hook can run before the game view loads.
const EMPTY_STATE = { areas: {}, players: {}, phase: '', turn: 0 } as unknown as GameState;

// ---- Lobby ----------------------------------------------------------------

export function Lobby() {
  // Default two-player picks are §16.8-legal (the rules-default board for two).
  const [picked, setPicked] = useState<PlayerId[]>(['italy', 'africa']);
  const [presetId, setPresetId] = useState<string | null>(null); // null = rules default for the count
  const [created, setCreated] = useState<{ gameId: string; invites: Record<string, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = (id: PlayerId) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const preset = effectiveBoardPreset(picked.length, presetId);
  // §16.6-16.8/§16.12: only these nations may be seated on the chosen board.
  const avail = new Set(availableNations(preset.config));
  // Italy/Iberia follow the board: the pick swaps to whichever the board fields.
  useEffect(() => {
    setPicked((p) => { const n = [...new Set(p.map((x) => seatOnBoard(preset.config, x)))]; return n.length === p.length && n.every((x, i) => x === p[i]) ? p : n; });
  }, [preset]);
  const invalid = picked.filter((id) => !avail.has(id));
  const ok = picked.length >= 2 && picked.length <= 6 && invalid.length === 0;

  async function create() {
    setError(null);
    try {
      const seed = Math.floor(Math.random() * 0xffff);
      setCreated(await createNetworkGame(API, { players: picked, seed, maxTurns: 60, boardPreset: preset.id, chooseStartAreas: true, autoSkip: true }));
    } catch (e) { setError((e as Error).message); }
  }

  // Human = first picked nation; the rest become server-driven, rated AI seats.
  async function createVsAi() {
    setError(null);
    try {
      const seed = Math.floor(Math.random() * 0xffff);
      const ai = Object.fromEntries(picked.slice(1).map((n) => [n, 'standard']));
      const g = await createNetworkGame(API, { players: picked, seed, maxTurns: 60, ai, boardPreset: preset.id, chooseStartAreas: true, autoSkip: true });
      const myUrl = g.invites[picked[0]!] ?? '';
      location.search = `?game=${encodeURIComponent(g.gameId)}&token=${encodeURIComponent(tokenFromInvite(myUrl))}`;
    } catch (e) { setError((e as Error).message); }
  }

  return (
    <div style={{ padding: 24, color: 'var(--civ-ink)', maxWidth: 760, margin: '0 auto' }}>
      <h1 style={{ marginTop: 0 }}>Advanced Civilization — Online</h1>
      {!created ? (
        <>
          <p className="civ-lbl" style={{ color: 'var(--civ-ink2)' }}>Pick 2–6 nations, then create a game and share each seat's link.</p>
          <div style={{ marginBottom: 12 }}>
            <BoardPicker numPlayers={picked.length} presetId={presetId} onPick={setPresetId} />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
            {civilizations.map((c) => (
              <button key={c.id} className={`civ-btn ${picked.includes(c.id) ? 'on' : ''}`} onClick={() => toggle(c.id)}
                disabled={!avail.has(c.id) && !picked.includes(c.id)}
                title={unavailableReason(preset.config, c.id)}
                style={{ opacity: avail.has(c.id) ? 1 : 0.35, ...(picked.includes(c.id) && !avail.has(c.id) ? { outline: '2px solid #e05555' } : {}) }}>
                <span style={{ display: 'inline-block', width: 10, height: 10, background: c.color, marginRight: 5, borderRadius: 2 }} />{c.name}
              </button>
            ))}
          </div>
          <button className="civ-btn" disabled={!ok} onClick={create}>Create game ({picked.length} players)</button>
          <button className="civ-btn" style={{ marginLeft: 8 }} disabled={!ok} onClick={createVsAi}>vs AI (you = {civById.get(picked[0]!)?.name ?? picked[0]}, rest AI)</button>
          <p className="civ-lbl" style={{ color: 'var(--civ-ink3)', fontSize: 12 }}>Sign in first so your result vs the AI counts. Fewer AI seats = snappier turns.</p>
          {invalid.length > 0 && <p style={{ color: 'var(--civ-bad)' }}>{invalid.map((id) => civById.get(id)?.name ?? id).join(', ')} {invalid.length === 1 ? 'is' : 'are'} not available on this board (rules {preset.rule}) — unselect {invalid.length === 1 ? 'it' : 'them'}, or pick another board.</p>}
          {error && <p style={{ color: 'var(--civ-bad)' }}>{error}</p>}
        </>
      ) : (
        <>
          <p>Game <code>{created.gameId}</code> created. Send each player their link; open one yourself to start.</p>
          <p className="civ-lbl" style={{ color: 'var(--civ-ink2)' }}>Every nation is played from its own link, and the game waits for whoever is on the clock — starting with choosing start areas. If a player hasn't opened their link yet, the game simply waits for them.</p>
          <table style={{ width: '100%', fontSize: 13 }}><tbody>
            {Object.entries(created.invites).map(([seat, url]) => (
              <tr key={seat}>
                <td style={{ fontWeight: 800, color: civById.get(seat)?.color, padding: '4px 8px' }}>{civById.get(seat)?.name ?? seat}</td>
                <td><input readOnly value={url} style={{ width: '100%' }} onFocus={(e) => e.currentTarget.select()} /></td>
                <td><button className="civ-btn" onClick={() => navigator.clipboard?.writeText(url)}>Copy</button></td>
                <td><button className="civ-btn" onClick={() => { location.search = `?game=${encodeURIComponent(created.gameId)}&token=${encodeURIComponent(tokenFromInvite(url))}`; }}>Open as {civById.get(seat)?.name ?? seat}</button></td>
              </tr>
            ))}
          </tbody></table>
        </>
      )}
    </div>
  );
}

// ---- Online game (driven by useGame) --------------------------------------

export function OnlineGame({ gameId, token }: { gameId: string; token: string }) {
  // Ranked play: the player's hub identity, read fresh on each move via a ref so
  // the memoized client never goes stale when they sign in mid-game.
  const { identity } = useIdentity();
  const identityTokenRef = useRef<string | undefined>(undefined);
  identityTokenRef.current = identity?.token;
  const client: GameClientApi<GameState, Action> = useMemo(
    () => createCivClient({ baseUrl: API, gameId, token, getIdentityToken: () => identityTokenRef.current }),
    [gameId, token],
  );
  // Attach this seat's identity on join (and whenever the player signs in).
  useEffect(() => {
    if (identity?.token) void claimSeat(API, gameId, token, identity.token);
  }, [identity?.token, gameId, token]);
  const subscribe = useMemo(() => realtimeSubscribe(gameId, import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_ANON_KEY), [gameId]);
  const game = useGame<GameState, Action>(client, { pollMs: 2500, ...(subscribe ? { subscribe } : {}) });
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>('map');

  // Hooks must run unconditionally (before the loading/error early-returns below).
  const submitAction = useCallback((a: Action) => { void game.submit(a); setSelected(null); }, [game]);
  const moveActor = game.view && game.yourTurn && game.view.phase === 'movement' ? ((game.you ?? null) as PlayerId | null) : null;
  const planner = useMovementPlanner(game.view ?? EMPTY_STATE, moveActor, game.legalActions, submitAction);

  const boardRef = useRef<HTMLDivElement>(null);
  const recenterKey = useRef('');
  useEffect(() => {
    if (!game.view || view !== 'map') return;
    const me = (game.you ?? game.view.seating[0]!) as PlayerId;
    const inMove = !!game.yourTurn && game.view.phase === 'movement';
    // Finishing a move clears the origin; keep the view where it is rather than
    // snapping back to the homeland (report df6826ad).
    const key = `${game.view.phase}|${game.yourTurn}|${game.you}|${view}`;
    if (inMove && !planner.origin && recenterKey.current === key) return;
    recenterKey.current = key;
    const target = inMove && planner.origin ? planner.origin : nationFocusArea(game.view, me);
    const t = setTimeout(() => scrollBoardTo(boardRef.current, target), 60);
    return () => clearTimeout(t);
  }, [game.view?.phase, game.yourTurn, game.you, planner.origin, view]);

  // Combat report → "Show on the map"; the delay lets the recentring above go first.
  const showArea = useCallback((area: string) => { setView('map'); setTimeout(() => scrollBoardTo(boardRef.current, area), 150); }, []);

  if (game.error) return <Centered>Connection error: {game.error.message}</Centered>;
  if (!game.view) return <Centered>Connecting to game {gameId}…</Centered>;
  const s = game.view;
  const you = (game.you ?? s.seating[0]!) as PlayerId;
  const onClock = adapter.currentActor(s); // safe on a redacted view (no hidden info used)
  const inMovement = !!game.yourTurn && s.phase === 'movement';
  // Population-expansion placement by clicking the map.
  const inPlacement = !!game.yourTurn && s.phase === 'populationExpansion';
  const placeCaps = (inPlacement ? s.expansion?.caps[you] : undefined) ?? {};
  const placeHighlight = new Set(Object.entries(placeCaps).filter(([, c]) => c > 0).map(([a]) => a));
  const onPlaceClick = (area: string | null) => { if (area && (placeCaps[area] ?? 0) > 0) submitAction({ type: 'placeTokens', placements: { [area]: 1 } }); };

  return (
    <AreaPeekProvider>
      <div ref={boardRef} style={{ flex: 1, position: 'relative', overflow: 'auto', background: view === 'map' ? '#0d3a4a' : 'var(--civ-view)' }}>
        <CombatModal events={s.lastCombats ?? []} you={you} onShowArea={showArea} />
        <CalamityModal events={s.phase === 'calamity' ? [] : (s.lastCalamities ?? [])} you={you} />
        {view === 'map'
          ? <Board
              state={inMovement ? planner.previewState : s}
              selected={inMovement ? planner.origin : selected}
              onSelect={inMovement ? planner.onBoardClick : inPlacement ? onPlaceClick : setSelected}
              highlight={inMovement ? planner.highlight : inPlacement ? placeHighlight : legalAreas(game.legalActions, s.phase)}
              origin={inMovement ? planner.origin : null}
              moved={inMovement ? planner.moved : undefined}
              zoomTo={inMovement ? planner.origin : null}
            />
          : <InfoView view={view} state={s} focus={you} />}
      </div>
      <div className="civ-bar" style={{ display: 'flex', gap: 6, padding: 6, minHeight: 170, maxHeight: 'var(--civ-bar-max, 42vh)' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, width: 78 }}>
          {(['map', 'ast', 'census', 'tools', 'goods'] as View[]).map((v) => (
            <button key={v} className={`civ-nav ${view === v ? 'on' : ''}`} onClick={() => setView(v)}>{v.toUpperCase()}</button>
          ))}
        </div>
        <StatusPanel state={s} id={you} />
        <div className="civ-panel civ-grow" style={{ flex: 1, padding: 8, display: 'flex', flexDirection: 'column', gap: 6, overflow: 'auto' }}>
          {game.gameOver ? (
            <div className="civ-msg" style={{ padding: 10 }}>
              <div>Game over.</div>
              {game.ranked && (
                <p style={{ margin: '8px 0 0', fontSize: 13, color: game.ranked.recorded ? '#6c6' : '#caa' }}>
                  {game.ranked.recorded
                    ? '✓ Recorded to the leaderboard.'
                    : game.ranked.reason === 'one-player'
                      ? 'Not ranked — both seats were the same player (you need different people/identities).'
                      : game.ranked.reason === 'no-identities'
                        ? 'Not ranked — no identities were attached to the seats.'
                        : "Not ranked — couldn't reach the leaderboard."}
                </p>
              )}
            </div>
          ) : game.yourTurn ? (
            <>
              <div className="civ-msg" style={{ padding: '6px 10px', textAlign: 'center' }}>Your turn — {phaseLabel(s)}</div>
              <UpcomingCalamities state={s} />
              {inMovement
                ? <MovementControls planner={planner} />
                : <ActionList legal={game.legalActions} selectedArea={selected} phase={s.phase} onApply={submitAction} state={s} actor={you} />}
            </>
          ) : (
            <>
              <UpcomingCalamities state={s} />
              <div className="civ-lbl" style={{ textAlign: 'center', padding: 8 }}>
                Waiting for <b style={onClock ? panelName(onClock) : undefined}>{onClock ? civById.get(onClock)?.name : '…'}</b> ({phaseLabel(s)})
              </div>
              {/* Computer seats choose at once, so a wait here is a person who
                  may not have opened their invite link yet (report 7cac02a7). */}
              {s.pendingStart && onClock && (
                <div className="civ-lbl" style={{ textAlign: 'center', fontSize: 12, color: '#5a3410' }}>
                  {civById.get(onClock)?.name} plays from its own invite link — the game continues as soon as that player opens it and picks a start area.
                </div>
              )}
            </>
          )}
        </div>
        <div className="civ-panel" style={{ width: 210, padding: 6, display: 'flex', flexDirection: 'column', gap: 6, overflowY: 'auto', minHeight: 0 }}>
          <div style={{ textAlign: 'center', fontWeight: 800, letterSpacing: 1 }}>{phaseLabel(s).toUpperCase()}</div>
          <div className="civ-lbl">Turn {s.turn} · you are <b style={{ color: civById.get(you)?.color }}>{civById.get(you)?.name}</b></div>
          <SignInBar leaderboardHref="https://games-hub-5vo.pages.dev/leaderboard?game=advanced-civilization" />
          <button className="civ-btn" onClick={() => downloadLog(s, gameId)}>Download game log</button>
          <TextSizeToggle />
          <ThemeToggle />
          <BugReport client={client} view={s} />
        </div>
      </div>
    </AreaPeekProvider>
  );
}

// ---- Bug reporting + log upload -------------------------------------------

function BugReport({ client, view }: { client: GameClientApi<GameState, Action>; view: GameState }) {
  const [open, setOpen] = useState(false);
  const [mine, setMine] = useState<MyReport[]>([]);
  const refreshMine = useCallback(() => { fetchMyReports(API).then(setMine).catch(() => {}); }, []);
  useEffect(() => { refreshMine(); }, [refreshMine]);
  const answered = mine.filter((r) => resolutionNote(r.resolution));
  const send = async (message: string, severity: string) => {
    // Attach the game's move log; the server stores the full snapshot too.
    const clientLog: LogEntry[] = view.log.map((m, i) => ({ turn: view.turn, kind: 'log', payload: typeof m === 'string' ? m : m.msg ?? m.kind, ts: i }));
    const { reportId } = await client.report({ message, severity, category: REPORT_CATEGORY, clientLog, clientBuild: 'web-ui', userAgent: navigator.userAgent } as never);
    setTimeout(refreshMine, 500);
    return reportId as string;
  };
  return (
    <>
      <button className="civ-btn" onClick={() => { refreshMine(); setOpen(true); }}>Report a problem{answered.length ? ` (${answered.length} ✓)` : ''}</button>
      {open && <ReportModal mine={mine} onSend={send} onClose={() => setOpen(false)} />}
    </>
  );
}

function downloadLog(s: GameState, gameId: string) {
  const text = `Advanced Civilization — game ${gameId}, turn ${s.turn}\n\n${s.log.map((l) => typeof l === 'string' ? l : l.msg ?? l.kind).join('\n')}`;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = `civ-${gameId}-log.txt`; a.click();
  URL.revokeObjectURL(url);
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--civ-ink)', fontSize: 18 }}>{children}</div>;
}
