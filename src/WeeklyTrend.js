import { useCallback, useEffect, useMemo, useState } from 'react';
import { jsonBody, readToken, request } from './account';
import { Badges, InjuryBadge, PlayerLink } from './FantasyDashboard';

const REFRESH_MS = 60000;
const MAX_ROWS = 80;

const shortDate = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

function shiftDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const shiftWeek = (week, weeks) => shiftDays(week, weeks * 7);

/** +5.7 / −2.5 / 0.0, colored by sign. */
function Change({ value }) {
  if (value == null) return <span className="meta">–</span>;
  const sign = value > 0 ? 'up' : value < 0 ? 'down' : 'flat';
  return <span className={`trend-change trend-${sign}`}>{signed(value)}</span>;
}

const signed = (v) => (v > 0 ? `+${v.toFixed(1)}` : v < 0 ? `−${Math.abs(v).toFixed(1)}` : '0.0');

/**
 * Diverging bars: each of the last games' points minus the season average,
 * above the line when better (blue), below when worse (orange). Hover a bar for its numbers.
 */
export function FormChart({ games }) {
  if (!games?.length) return null;
  const W = 112;
  const H = 40;
  const mid = H / 2;
  const slot = W / 5;
  const bar = 12;
  const r = 3;
  const max = Math.max(15, ...games.map((g) => Math.abs(g.diff)));
  const scale = (mid - 2) / max;
  const label = games.map((g) => `${shortDate(g.date)} ${signed(g.diff)}`).join('、');
  return (
    <span className="form-chart">
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`近 ${games.length} 場與本季平均的差：${label}`}>
        <line x1="0" x2={W} y1={mid} y2={mid} className="form-zero" />
        {games.map((g, i) => {
          const x = i * slot + (slot - bar) / 2;
          const h = Math.max(1.5, Math.abs(g.diff) * scale);
          const up = g.diff >= 0;
          const rr = Math.min(r, h);
          // Rounded only at the data end; flat on the zero line.
          const d = up
            ? `M${x},${mid} V${mid - h + rr} Q${x},${mid - h} ${x + rr},${mid - h} H${x + bar - rr} Q${x + bar},${mid - h} ${x + bar},${mid - h + rr} V${mid} Z`
            : `M${x},${mid} V${mid + h - rr} Q${x},${mid + h} ${x + rr},${mid + h} H${x + bar - rr} Q${x + bar},${mid + h} ${x + bar},${mid + h - rr} V${mid} Z`;
          return (
            <g key={g.date} className="form-bar">
              <title>{`${shortDate(g.date)}：${g.points} 分（比本季平均 ${signed(g.diff)}）`}</title>
              <rect x={i * slot} y="0" width={slot} height={H} className="form-hit" />
              <path d={d} className={up ? 'form-up' : 'form-down'} />
            </g>
          );
        })}
      </svg>
      <span className="meta form-caption">近 {games.length} 場 vs 本季平均</span>
    </span>
  );
}

/** "12/8 @LAL · 12/10 vs BOS": the week's opponents, @ for away games. */
function Matchups({ games }) {
  if (!games?.length) return null;
  return (
    <span className="meta trend-matchups">
      {games.map((g, i) => (
        <span key={`${g.date}-${i}`} title={g.home ? '主場' : '客場'}>
          {i > 0 && ' · '}
          {shortDate(g.date)} {g.home ? 'vs ' : '@'}
          {g.opponent || '?'}
        </span>
      ))}
    </span>
  );
}

function formatTip(utc) {
  if (!utc) return '';
  return new Date(utc).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

function untilLabel(utc, now) {
  if (!utc) return '';
  const minutes = Math.round((new Date(utc).getTime() - now) / 60000);
  if (minutes <= 0) return '';
  if (minutes < 60) return `（還有 ${minutes} 分鐘）`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `（還有 ${hours} 小時）` : `（還有 ${Math.floor(hours / 24)} 天）`;
}

function PickCard({ pick }) {
  return (
    <article className="trend-pick">
      <header>
        <strong>{pick.name}</strong> <span className="meta">{pick.team}</span>
        <Change value={pick.change} />
      </header>
      <div className="meta">
        本季平均 {pick.baseline ?? '計算中'}
        {pick.baselineGames != null && `（${pick.baselineGames} 場）`}
        {' · '}本週平均 {pick.average ?? '–'}
      </div>
      <FormChart games={pick.recent} />
      {pick.games.length > 0 ? (
        <ul className="trend-games">
          {pick.games.map((g) => (
            <li key={g.gameId}>
              {shortDate(g.date)}{' '}
              {g.played ? <strong>{g.points}</strong> : <span className="meta">未上場（不計）</span>}
              {g.live && <span className="trend-live">進行中</span>}
            </li>
          ))}
        </ul>
      ) : (
        <div className="meta">本週還沒有打完的比賽</div>
      )}
    </article>
  );
}

function PickEditor({ week, pool, saved, token, onSaved }) {
  const [draft, setDraft] = useState(saved);
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);
  useEffect(() => setDraft(saved), [saved]);

  const byId = useMemo(() => new Map((pool?.players || []).map((p) => [p.id, p])), [pool]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (pool?.players || []).filter((p) => !q || p.name.toLowerCase().includes(q) || p.team?.toLowerCase() === q);
  }, [pool, query]);
  const changed = draft.join() !== saved.join();
  const full = draft.length >= (pool?.picks || 3);

  const toggle = (id) => setDraft((d) => (d.includes(id) ? d.filter((x) => x !== id) : full ? d : [...d, id]));
  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const body = await request(`/fantasy/trend/${week}/picks`, { method: 'PUT', token, ...jsonBody({ ids: draft }) });
      setMessage('已儲存');
      onSaved(body);
    } catch (e) {
      setMessage(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (!pool) return <div className="empty">載入球員名單…</div>;
  return (
    <section className="trend-editor">
      <h3>選 3 位球員</h3>
      <ol className="trend-draft">
        {[0, 1, 2].map((i) => {
          const p = byId.get(draft[i]);
          return (
            <li key={i}>
              {p ? (
                <>
                  <strong>{p.name}</strong> <span className="meta">{p.team} · 本季平均 {p.baseline} · 本週 {p.gamesThisWeek} 場</span>{' '}
                  <button className="ghost" onClick={() => toggle(p.id)}>
                    移除
                  </button>
                </>
              ) : (
                <span className="meta">尚未選擇</span>
              )}
            </li>
          );
        })}
      </ol>
      <div className="trend-save">
        <button onClick={save} disabled={!changed || saving}>
          {saving ? '儲存中…' : '儲存選擇'}
        </button>
        {message && <span className="meta">{message}</span>}
      </div>
      {!pool.injuryData && <p className="notice">傷兵資料暫時抓不到，暫停選人，請稍後再試</p>}
      <input
        type="search"
        placeholder="搜尋球員姓名或球隊縮寫（例如 BOS）…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <p className="meta">
        依本季平均排序 · {rows.length} 位球員{rows.length > MAX_ROWS && `，顯示前 ${MAX_ROWS} 位`}
      </p>
      <ul className="trend-pool">
        {rows.slice(0, MAX_ROWS).map((p) => {
          const picked = draft.includes(p.id);
          return (
            <li key={p.id}>
              <button disabled={!p.eligible || (!picked && full)} aria-pressed={picked} onClick={() => toggle(p.id)}>
                <span>
                  <strong>{p.name}</strong> <InjuryBadge injury={p.injury} />
                  <span className="meta">
                    {' '}
                    {p.team} · {p.position} · 本週 {p.gamesThisWeek} 場
                  </span>
                  <Matchups games={p.matchups} />
                  {p.reason && <span className="meta trend-reason">{p.reason}</span>}
                  <FormChart games={p.recent} />
                </span>
                <span className="pick-side">
                  <span>
                    本季平均 <strong>{p.baseline}</strong>
                  </span>
                  <span className="meta">{p.baselineGames} 場</span>
                  {picked && <span>已選</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function WeekBoard({ data, me }) {
  if (data.entries.length === 0) return <div className="empty">這週還沒有人選球員</div>;
  if (!data.locked) {
    return (
      <p className="meta">
        已有 {data.entries.length} 位玩家選好球員；選擇在這週第一場比賽開打後公開
      </p>
    );
  }
  return (
    <div className="table-wrap">
      <table className="data-table games-table">
        <thead>
          <tr>
            <th>名次</th>
            <th>玩家</th>
            <th>球員</th>
            <th>總分</th>
          </tr>
        </thead>
        <tbody>
          {data.entries.map((e) => (
            <tr key={e.player}>
              <td>{e.rank}</td>
              <td>
                <PlayerLink name={e.player} />
                {me && e.player.toLowerCase() === me.toLowerCase() && <span className="meta">（你）</span>}
              </td>
              <td className="trend-summary">
                {(e.picks || []).map((p) => (
                  <span key={p.id}>
                    {p.name} <Change value={p.change} />
                  </span>
                ))}
              </td>
              <td>
                <Change value={e.total} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AllTimeBoard({ board }) {
  if (!board) return <div className="empty">載入中…</div>;
  if (board.entries.length === 0) return <div className="empty">還沒有結算的週</div>;
  return (
    <div className="table-wrap">
      <table className="data-table games-table">
        <thead>
          <tr>
            <th>名次</th>
            <th>玩家</th>
            <th>週數</th>
            <th>週冠軍</th>
            <th>最佳</th>
            <th>總分</th>
          </tr>
        </thead>
        <tbody>
          {board.entries.map((e) => (
            <tr key={e.player}>
              <td>{e.rank}</td>
              <td>
                <PlayerLink name={e.player} />
                <Badges ids={e.badges} defs={board.badges} />
              </td>
              <td>{e.weeks}</td>
              <td>{e.wins}</td>
              <td>
                <Change value={e.best} />
              </td>
              <td>
                <Change value={e.total} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function WeeklyTrend({ week, onWeekChange }) {
  const token = readToken();
  const [current, setCurrent] = useState(null);
  const [data, setData] = useState(null);
  const [pool, setPool] = useState(null);
  const [board, setBoard] = useState(null);
  const [me, setMe] = useState(null);
  const [error, setError] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  // Once this week is locked, #/trend opens next week instead, unless the
  // viewer has picks this week (they want to follow them). Only one step.
  const [skipped, setSkipped] = useState(false);
  const shown = week || current;

  useEffect(() => {
    request('/fantasy/trend/current')
      .then((body) => setCurrent(body.week))
      .catch((e) => setError(e.message));
    request('/fantasy/trend/leaderboard')
      .then(setBoard)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!token) return;
    request('/fantasy/me', { token })
      .then((body) => setMe(body.name))
      .catch(() => {});
  }, [token]);

  const load = useCallback(() => {
    if (!shown) return;
    request(`/fantasy/trend/${shown}`, { token })
      .then((body) => {
        if (body.week !== shown) return;
        if (!week && !skipped && body.locked && !body.mine) {
          setSkipped(true);
          setCurrent(shiftWeek(body.week, 1));
          return;
        }
        setData(body);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, [shown, token, week, skipped]);

  useEffect(() => {
    setData(null);
    setPool(null);
    load();
  }, [load]);

  useEffect(() => {
    if (!data || data.locked || !data.open) return;
    request(`/fantasy/trend/${data.week}/pool`)
      .then((body) => body.week === data.week && setPool({ ...body, picks: data.picks }))
      .catch((e) => setError(e.message));
  }, [data]);

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
      if (data?.locked && !data.settled) load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [data, load]);

  const saved = useMemo(() => (data?.mine?.picks || []).map((p) => p.id), [data]);

  return (
    <main className="dashboard trend">
      <header className="top-bar">
        <h1>Weekly Trends</h1>
        {shown && (
          <div className="date-nav">
            <button onClick={() => onWeekChange(shiftWeek(shown, -1))}>‹ 上一週</button>
            <span className="trend-range">
              {shortDate(shown)} – {shortDate(shiftDays(shown, 6))}
            </span>
            <button onClick={() => onWeekChange(shiftWeek(shown, 1))}>下一週 ›</button>
            <button className="today" onClick={() => onWeekChange(null)} disabled={!week || week === current}>
              {skipped ? '下週' : '本週'}
            </button>
          </div>
        )}
      </header>

      <section className="rules">
        <span className="meta">玩法：</span>
        <span className="rule">每週（美國時間週一到週日）第一場開打前選 3 位球員</span>
        <span className="rule">
          狀況變化 = <strong>本週有上場場次的平均積分 − 本季平均</strong>
        </span>
        <span className="rule">沒上場的場次不計，整週沒上場算 0</span>
        <span className="rule">三人相加就是你的分數，可正可負</span>
        <span className="rule">本季至少 5 場、不是 Out 才能選</span>
      </section>

      {error && <p className="notice">{error}</p>}
      {!data ? (
        <div className="empty">載入中…</div>
      ) : (
        <>
          <p className="meta trend-status">
            {!data.enabled
              ? 'Weekly Trends 暫停中'
              : !data.open
                ? '這週沒有例行賽，不開放 Weekly Trends'
                : !data.locked
                  ? `鎖定時間：${formatTip(data.firstTip) || data.firstDay}${untilLabel(data.firstTip, now)}，之前可以隨時更改`
                  : data.settled
                    ? '已結算'
                    : `已鎖定，比賽進行中（分數為暫定，每打完一場更新）${data.baselinesFixed ? '' : '；本季平均計算中'}`}
          </p>

          {data.open && !data.locked && (
            token ? (
              <PickEditor week={data.week} pool={pool} saved={saved} token={token} onSaved={setData} />
            ) : (
              <p className="notice">
                先到 <a href="#/fantasy">Daily Fantasy</a> 加入遊戲，就能用同一個暱稱玩 Weekly Trends
              </p>
            )
          )}

          {data.mine && data.locked && (
            <section>
              <h3>
                我的球員 <Change value={data.mine.total} />
              </h3>
              <div className="trend-picks">
                {data.mine.picks.map((p) => (
                  <PickCard key={p.id} pick={p} />
                ))}
              </div>
            </section>
          )}

          <section className="standings board">
            <h3>本週排行</h3>
            <WeekBoard data={data} me={me} />
            {data.locked && data.owners.length > 0 && (
              <p className="meta">
                被選次數：{data.owners.map((o) => `${o.name} ×${o.count}`).join('、')}
              </p>
            )}
          </section>
        </>
      )}

      <section className="standings board">
        <h3>Weekly Trends 總排行</h3>
        <AllTimeBoard board={board} />
        <p className="meta">只計已結算的週。徽章：🏆 週冠軍（當週至少兩人）、📈 連續 3 週正分、🚀 單週 +30 以上</p>
      </section>
    </main>
  );
}
