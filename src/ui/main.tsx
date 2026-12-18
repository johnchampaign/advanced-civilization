import { Component, StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { UpdateBanner, SplashScreen } from 'digital-boardgame-framework/client';
import App from './App.js';
import { Lobby, OnlineGame } from './online.js';
import DevApp from './dev/DevApp.js';
import { fetchUnseenResponses, markResponseSeen, resolutionNote, submitStandaloneReport, type MyReport } from '../client/api.js';
import { REPORT_CATEGORY } from '../report-meta.js';

/** Catches render/runtime crashes so the app shows a recoverable message (with a
 *  one-click report) instead of a blank screen. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; sent: boolean }> {
  state = { error: null as Error | null, sent: false };
  static getDerivedStateFromError(error: Error) { return { error, sent: false }; }
  componentDidCatch(error: Error) {
    // Auto-file a report with the stack so crashes surface in the queue — but
    // dedupe: a single incident (e.g. an auto-translate DOM corruption that
    // re-crashes on every reload) must not flood the queue with dozens of
    // identical rows. Skip if the same crash was already filed this session.
    let alreadySent = false;
    try {
      const key = `advciv-crash:${error.message}`;
      alreadySent = sessionStorage.getItem(key) === '1';
      sessionStorage.setItem(key, '1');
    } catch { /* storage unavailable — fall through and file once */ }
    if (alreadySent) { this.setState({ sent: true }); return; }
    submitStandaloneReport('', { message: `App crashed: ${error.message}\n${(error.stack ?? '').slice(0, 1500)}`, severity: 'bug', category: REPORT_CATEGORY, clientBuild: 'web-ui', userAgent: navigator.userAgent })
      .then(() => this.setState({ sent: true })).catch(() => {});
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, color: 'var(--civ-ink)', padding: 24, textAlign: 'center' }}>
        <h2 style={{ margin: 0, color: 'var(--civ-gold)' }}>Something went wrong</h2>
        <p style={{ maxWidth: 520, color: 'var(--civ-ink2)' }}>The game hit an error and stopped. {this.state.sent ? 'A report was sent automatically — thank you.' : ''} You can reload to continue; recent online moves are saved.</p>
        <code style={{ fontSize: 12, color: 'var(--civ-bad)', maxWidth: 600, overflow: 'auto' }}>{this.state.error.message}</code>
        <button className="civ-btn" style={{ fontSize: 16, padding: '10px 18px' }} onClick={() => location.reload()}>Reload</button>
      </div>
    );
  }
}

/** The player's own report text, without the hidden reporter tag. */
function reportText(message: string): string {
  return message.replace(/<!--\s*reporter:[^>]*-->/g, '').trim();
}
/** " on 8 Nov" style suffix for when the report was filed ('' if unknown). */
function reportDate(createdAt: string): string {
  const d = new Date(createdAt);
  return isNaN(d.getTime()) ? '' : ` on ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

/** "Reply to your problem report" — pops on game open when a report this device
 *  filed has been resolved with a note (one pop per reply, tracked in storage). */
function ReportResponseModal({ r, onDismiss }: { r: MyReport; onDismiss: () => void }) {
  // Answer this reply right here, before the next one pops (report 525be7fc).
  // It files as a new report that quotes what it answers, so it lands in the
  // same queue and its own reply comes back the usual way.
  const [answer, setAnswer] = useState<string | null>(null);
  const [sending, setSending] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const send = () => {
    const text = (answer ?? '').trim();
    if (!text) return;
    setSending('sending');
    const quote = (t: string) => t.slice(0, 600).split('\n').map((l) => `> ${l}`).join('\n');
    submitStandaloneReport('', {
      message: `${text}\n\n(Answering our reply to report ${r.reportId.slice(0, 8)})\nThey wrote:\n${quote(reportText(r.message))}\nWe replied:\n${quote(resolutionNote(r.resolution))}`,
      severity: 'feedback', category: REPORT_CATEGORY, clientBuild: 'web-ui-reply', userAgent: navigator.userAgent,
    }).then(() => { setSending('sent'); setAnswer(null); }).catch(() => setSending('failed'));
  };
  return (
    // Only the button closes it: a stray click beside the box used to dismiss a
    // reply mid-read, and a dismissed reply never pops again (report de35396a).
    <div style={{ position: 'fixed', inset: 0, background: 'var(--civ-backdrop)', display: 'grid', placeItems: 'center', zIndex: 200 }}>
      <div style={{ background: 'var(--civ-dialog)', color: 'var(--civ-ink)', padding: 22, borderRadius: 12, border: '2px solid #ffd23f', width: 460, maxWidth: '92vw', maxHeight: '88vh', overflowY: 'auto', boxShadow: '0 8px 40px #000' }}>
        <div style={{ fontSize: 12, color: 'var(--civ-gold)', fontWeight: 800, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.5 }}>Reply to your problem report</div>
        {/* Quote the report being answered — with several open, a bare reply
            didn't say which one it was for (report 2801a936). */}
        <div style={{ fontSize: 12, color: 'var(--civ-ink3)', marginBottom: 4 }}>You wrote{reportDate(r.createdAt)}:</div>
        <div style={{ fontSize: 13, color: 'var(--civ-ink2)', fontStyle: 'italic', lineHeight: 1.45, whiteSpace: 'pre-wrap', borderLeft: '3px solid #7a4a18', paddingLeft: 10, marginBottom: 12, maxHeight: '22vh', overflowY: 'auto' }}>{reportText(r.message)}</div>
        <div style={{ fontSize: 12, color: 'var(--civ-ink3)', marginBottom: 4 }}>Our reply:</div>
        <div style={{ fontSize: 14, color: 'var(--civ-ink2)', lineHeight: 1.55, whiteSpace: 'pre-wrap', marginBottom: 16 }}>{resolutionNote(r.resolution)}</div>
        {answer !== null && (
          <div style={{ marginBottom: 12 }}>
            <textarea autoFocus value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} placeholder="Your answer…"
              style={{ width: '100%', boxSizing: 'border-box', background: 'var(--civ-input)', color: 'var(--civ-ink)', border: '1px solid #7a4a18', borderRadius: 6, padding: 8, fontSize: 14, fontFamily: 'inherit' }} />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              <button className="civ-btn" onClick={() => setAnswer(null)}>Cancel</button>
              <button className="civ-btn" disabled={!answer.trim() || sending === 'sending'} onClick={send} style={{ fontWeight: 700 }}>{sending === 'sending' ? 'Sending…' : 'Send answer'}</button>
            </div>
          </div>
        )}
        {sending === 'sent' && <div style={{ fontSize: 13, color: 'var(--civ-good)', marginBottom: 10 }}>Sent — thank you! Your answer is in our queue.</div>}
        {sending === 'failed' && <div style={{ fontSize: 13, color: 'var(--civ-bad)', marginBottom: 10 }}>Couldn't send that — check your connection and try again.</div>}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 12, color: 'var(--civ-ink3)' }}>Every reply stays listed under "Report a problem" in the game.</span>
          <div style={{ display: 'flex', gap: 8 }}>
            {answer === null && sending !== 'sent' && <button className="civ-btn" onClick={() => { setAnswer(''); setSending('idle'); }} style={{ padding: '8px 14px' }}>Write back</button>}
            <button className="civ-btn" onClick={onDismiss} style={{ padding: '8px 18px', fontWeight: 700 }}>Thanks</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Root() {
  const params = new URLSearchParams(location.search);
  const game = params.get('game');
  const token = params.get('token');

  // Dev authoring tools (territory polygons, categories, adjacency). Local only.
  if (params.has('dev')) return <DevApp />;

  // On open, surface any responses to this device's reports (one pop each).
  const [replies, setReplies] = useState<MyReport[]>([]);
  useEffect(() => { fetchUnseenResponses('').then(setReplies).catch(() => {}); }, []);
  const reply = replies[0];
  const modal = reply ? <ReportResponseModal key={reply.reportId} r={reply} onDismiss={() => { markResponseSeen(reply.reportId); setReplies((rs) => rs.slice(1)); }} /> : null;

  const [mode, setMode] = useState<'menu' | 'hotseat' | 'online'>('menu');
  let body: React.ReactNode;
  if (game && token) body = <OnlineGame gameId={game} token={token} />; // joining a seat via invite
  else if (mode === 'hotseat') body = <App />;
  else if (mode === 'online') body = <Lobby />;
  else body = (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, color: 'var(--civ-ink)' }}>
      <h1 style={{ margin: 0 }}>Advanced Civilization</h1>
      <div style={{ display: 'flex', gap: 12 }}>
        <button className="civ-btn" style={{ fontSize: 16, padding: '10px 18px' }} onClick={() => setMode('hotseat')}>Local hotseat + AI</button>
        <button className="civ-btn" style={{ fontSize: 16, padding: '10px 18px' }} onClick={() => setMode('online')}>Online multiplayer</button>
      </div>
      <p className="civ-lbl" style={{ color: 'var(--civ-ink3)', maxWidth: 560, textAlign: 'center' }}>
        Hotseat runs entirely in your browser and auto-saves on this device — an interrupted game can be resumed from its setup screen.
        Online multiplayer creates a shareable game with a link per seat; online games (including vs AI) live on the server, so you can
        close the tab and pick them up any time, from any device — and signed-in results count on the leaderboard.
      </p>
    </div>
  );
  return <>{modal}{body}</>;
}

// The dev authoring tools (?dev) keep the update banner (a thin top strip, so you
// still get "reload" when a new build ships) but drop the full-screen splash modal
// that would cover the editor.
const isDev = new URLSearchParams(location.search).has('dev');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* Shows a "A new version is available — Reload" banner when a newer build
        is deployed while this tab is open (polls /version.json). */}
    <UpdateBanner currentBuild={__DBF_BUILD_ID__} />
    {!isDev && <SplashScreen title="Advanced Civilization" appId="advanced-civilization" />}
    <ErrorBoundary><Root /></ErrorBoundary>
  </StrictMode>,
);
