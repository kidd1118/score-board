import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { jsonBody, loginLink, profileHref, readToken, request, tokenFromText, writeToken } from './account';
import DateStrip from './DateStrip';

const SLOT_LABELS = { PG: '控球後衛', SG: '得分後衛', SF: '小前鋒', PF: '大前鋒', C: '中鋒', '6TH': '第六人' };
const RULES = [
  ['兩分球', '×2'],
  ['三分球', '×3'],
  ['罰球', '×1'],
  ['防守籃板', '×2'],
  ['進攻籃板', '×3'],
  ['助攻', '×3'],
  ['抄截', '×4'],
  ['火鍋', '×4'],
  ['失誤', '×−2'],
  ['犯規', '×−2'],
  ['未命中', '×−1'],
];
const STAT_LABELS = [
  ['pts', '分'],
  ['fg3m', '三分'],
  ['reb', '板'],
  ['ast', '助'],
  ['stl', '抄'],
  ['blk', '鍋'],
  ['tov', '失誤'],
  ['pf', '犯規'],
  ['miss', '未中'],
];
const MAX_POOL_ROWS = 80;
const REFRESH_MS = 30000;
const SCHEDULED = 1;

/** Tipped off: the NBA says so, or its scheduled start time has passed. Picks lock
 * then, even before the NBA's data catches up (the server checks the same way). */
export function hasStarted(game, now = Date.now()) {
  if (!game) return false;
  if (game.status !== SCHEDULED) return true;
  return !!game.startTimeUTC && Date.parse(game.startTimeUTC) <= now;
}

/** The server's lineup or pool, with anything that has tipped off since marked locked. */
function lockStarted(data, key, now) {
  if (!data) return data;
  let changed = false;
  const items = data[key].map((item) => {
    if (item.locked || !hasStarted(item.game, now)) return item;
    changed = true;
    return { ...item, locked: true };
  });
  return changed ? { ...data, [key]: items } : data;
}
const LIVE = 2;

const recentAvg = (p) => p.recent?.avg ?? -1;

const SORTS = {
  points: { label: '平均積分', compare: (a, b) => b.avgPoints - a.avgPoints },
  recent: { label: '近 5 場積分', compare: (a, b) => recentAvg(b) - recentAvg(a) },
  value: { label: '性價比（每百萬積分）', compare: (a, b) => valueOf(b) - valueOf(a) },
  salaryDesc: { label: '薪資高→低', compare: (a, b) => b.salary - a.salary },
  salaryAsc: { label: '薪資低→高', compare: (a, b) => a.salary - b.salary },
};

function valueOf(p) {
  return p.salary ? p.avgPoints / (p.salary / 1e6) : 0;
}

/** $62,587,158 -> "$62.59M" */
export function money(amount) {
  const sign = amount < 0 ? '−' : '';
  return `${sign}$${(Math.abs(amount) / 1e6).toFixed(2)}M`;
}

const fullMoney = (amount) => `$${amount.toLocaleString('en-US')}`;

/** A game price: the real salary, plus the raise when the player's play is worth more. */
export function Price({ salary, baseSalary, listed = true }) {
  const raise = baseSalary != null ? salary - baseSalary : 0;
  const unlisted = listed ? '' : '（未列入合約名單，以新秀底薪計）';
  if (raise <= 0) {
    return (
      <span title={`${fullMoney(salary)}${unlisted}`}>
        {money(salary)}
        {!listed && '*'}
      </span>
    );
  }
  return (
    <span
      className="price"
      title={`真實薪水 ${fullMoney(baseSalary)}${unlisted} + 身價調整 ${fullMoney(raise)} = ${fullMoney(salary)}`}
    >
      {money(baseSalary)}
      {!listed && '*'} <span className="price-raise">▲{money(raise)}</span>
    </span>
  );
}

/** Messages from the server for this player, e.g. a pick swapped after a price change. */
function Notices({ token }) {
  const [notices, setNotices] = useState([]);
  useEffect(() => {
    if (!token) {
      setNotices([]);
      return;
    }
    request('/fantasy/me/notices', { token })
      .then((body) => setNotices(Array.isArray(body?.notices) ? body.notices : []))
      .catch(() => {});
  }, [token]);
  if (notices.length === 0) return null;
  const dismiss = () => {
    const ids = notices.map((n) => n.id);
    setNotices([]);
    request('/fantasy/me/notices/seen', { method: 'POST', token, ...jsonBody({ ids }) }).catch(() => {});
  };
  return (
    <section className="player-notices" role="status" aria-label="給你的通知">
      <ul>
        {notices.map((n) => (
          <li key={n.id}>{n.message}</li>
        ))}
      </ul>
      <button onClick={dismiss}>知道了</button>
    </section>
  );
}

// Severity drives the badge color; the label always says the status in words.
const INJURY_SEVERITY = {
  OFS: 'critical',
  OUT: 'critical',
  DOUBTFUL: 'serious',
  GTD: 'warning',
  QUESTIONABLE: 'warning',
  PROBABLE: 'good',
};
const UNAVAILABLE = new Set(['OUT', 'OFS']);
// Statuses worth a warning before tip-off.
const ALERT_STATUSES = new Set(['OUT', 'OFS', 'DOUBTFUL', 'QUESTIONABLE', 'GTD']);
// Recent form this much above/below the season average counts as hot/cold.
const FORM_SWING = 0.15;

const PERIODS = [
  { key: 'all', label: '全部' },
  { key: 'month', label: '本月' },
  { key: 'week', label: '本週' },
];

export function InjuryBadge({ injury }) {
  if (!injury) return null;
  const source = injury.source === 'NBA' ? 'NBA 官方傷兵報告' : 'ESPN';
  return (
    <span
      className={`injury injury-${INJURY_SEVERITY[injury.status] || 'warning'}`}
      title={`${injury.label}${injury.reason ? `：${injury.reason}` : ''}（${source}）`}
    >
      {injury.label}
    </span>
  );
}

const B2B_TEXT = {
  second: '背靠背第二場：前一天也有比賽，可能輪休或減少上場時間',
  first: '背靠背第一場：隔天還有比賽，可能控制上場時間',
};

/** Marks a game that is one night of a back-to-back. */
function B2BBadge({ game }) {
  if (!game?.b2b) return null;
  return (
    <span className={`b2b b2b-${game.b2b}`} title={B2B_TEXT[game.b2b]}>
      {game.b2b === 'second' ? 'B2B 第2天' : 'B2B 第1天'}
    </span>
  );
}

function formatReportTime(iso) {
  // The report's timestamp is Eastern Time without an offset; show it as published.
  const [date, time] = iso.split('T');
  const [, month, day] = date.split('-');
  const [hour, minute] = time.split(':').map(Number);
  const h12 = hour % 12 || 12;
  return `${Number(month)}/${Number(day)} ${h12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'} ET`;
}

const sameName = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const lineupUrl = (day, name) => `/fantasy/${day}/lineup/${encodeURIComponent(name)}`;

function formatStart(utc) {
  if (!utc) return '';
  return new Date(utc).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function gameLabel(game) {
  if (!game) return '';
  const vs = `${game.home ? 'vs' : '@'} ${game.opponent}`;
  const when = game.status === SCHEDULED ? formatStart(game.startTimeUTC) || game.statusText : game.statusText;
  return `${vs} · ${when}`;
}

function statLine(stats) {
  return STAT_LABELS.map(([k, label]) => `${stats[k] ?? 0}${label}`).join(' ');
}

function avgLine(avg) {
  return STAT_LABELS.map(([k, label]) => `${Number(avg[k] ?? 0).toFixed(1)}${label}`).join(' ');
}

/** Tiny bar chart of the last few games, oldest first. */
function Sparkline({ games }) {
  const max = Math.max(...games, 1);
  const w = 6;
  const gap = 2;
  const h = 18;
  return (
    <svg className="sparkline" width={games.length * (w + gap) - gap} height={h} aria-hidden="true">
      {games.map((g, i) => {
        const bh = Math.max(2, (g / max) * h);
        return <rect key={i} x={i * (w + gap)} y={h - bh} width={w} height={bh} rx="1" />;
      })}
    </svg>
  );
}

function RecentForm({ player }) {
  const { recent, avgPoints } = player;
  if (!recent) return <span className="meta">近 5 場：無資料</span>;
  const trend =
    recent.avg >= avgPoints * (1 + FORM_SWING) ? 'hot' : recent.avg <= avgPoints * (1 - FORM_SWING) ? 'cold' : null;
  return (
    <span className="meta recent-form" title={`近 ${recent.games.length} 場積分：${recent.games.join('、')}（舊→新）`}>
      近 {recent.games.length} 場 <strong>{recent.avg}</strong> 分 <Sparkline games={recent.games} />
      {trend === 'hot' && <span className="form form-hot">▲ 手感火燙</span>}
      {trend === 'cold' && <span className="form form-cold">▼ 手感低迷</span>}
    </span>
  );
}

function SlotCard({ slot, active, editable, onPick, onRemove }) {
  const { player, game, stats, points, locked } = slot;
  return (
    <article className={`slot-card ${active ? 'active' : ''} ${game?.status === LIVE ? 'live' : ''}`}>
      <header>
        <span className="slot-name">{slot.slot}</span>
        <span className="slot-label">{SLOT_LABELS[slot.slot]}</span>
        {player && <span className="slot-points">{stats ? points : '–'}</span>}
      </header>
      {player ? (
        <>
          <div className="slot-player">
            {player.name} <InjuryBadge injury={slot.injury} />
          </div>
          {slot.injury?.reason && <div className="meta injury-reason">{slot.injury.reason}</div>}
          <div className="meta">
            {player.team} · {player.position} · <Price salary={player.salary} baseSalary={player.baseSalary} /> ·{' '}
            {gameLabel(game)} <B2BBadge game={game} />
          </div>
          {slot.auto && <div className="meta auto-swap">系統因身價調整自動換人</div>}
          {stats &&
            (stats.played ? (
              <div className="slot-stats">{statLine(stats)}</div>
            ) : (
              <div className="slot-stats muted">{game?.status === 3 ? '未上場（0 分）' : '尚未上場'}</div>
            ))}
        </>
      ) : slot.hidden ? (
        <div className="slot-empty">已選擇，開賽後公開</div>
      ) : (
        <div className="slot-empty">尚未選擇</div>
      )}
      <div className="slot-actions">
        {locked ? (
          <span className="lock">{game?.status === SCHEDULED ? '已到開賽時間，已鎖定' : '比賽已開始，已鎖定'}</span>
        ) : (
          editable && (
            <>
              <button onClick={onPick}>{player ? '更換' : '選擇球員'}</button>
              {player && (
                <button className="ghost" onClick={onRemove}>
                  移除
                </button>
              )}
            </>
          )
        )}
      </div>
    </article>
  );
}

/** `budget` is the most this slot's player may earn: cap room plus the salary of whoever it replaces. */
function PlayerPicker({ slot, pool, pickedIds, budget, saving, onChoose, onClose }) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState('points');
  const [affordableOnly, setAffordableOnly] = useState(false);
  const [hideOut, setHideOut] = useState(false);
  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return pool.players
      .filter(
        (p) =>
          p.slots.includes(slot) &&
          (!affordableOnly || p.salary <= budget) &&
          (!hideOut || !UNAVAILABLE.has(p.injury?.status)) &&
          (!q || p.name.toLowerCase().includes(q) || p.team?.toLowerCase() === q)
      )
      .sort(SORTS[sort].compare);
  }, [pool, slot, query, sort, affordableOnly, hideOut, budget]);

  return (
    <section className="picker">
      <header>
        <h3>
          選擇 {slot}（{SLOT_LABELS[slot]}）
        </h3>
        <button className="ghost" onClick={onClose}>
          關閉
        </button>
      </header>
      <input
        type="search"
        placeholder="搜尋球員姓名或球隊縮寫（例如 BOS）…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoFocus
      />
      <div className="picker-tools">
        <select aria-label="排序" value={sort} onChange={(e) => setSort(e.target.value)}>
          {Object.entries(SORTS).map(([key, s]) => (
            <option key={key} value={key}>
              依{s.label}
            </option>
          ))}
        </select>
        <label>
          <input type="checkbox" checked={affordableOnly} onChange={(e) => setAffordableOnly(e.target.checked)} />
          只顯示薪資內
        </label>
        <label>
          <input type="checkbox" checked={hideOut} onChange={(e) => setHideOut(e.target.checked)} />
          隱藏 Out 球員
        </label>
      </div>
      {pool.pricing === 'provisional' && (
        <p className="meta pricing-note">
          這天的價格是<strong>暫定</strong>的：前一天比賽全部結束後才會固定。固定後如果有球員漲價，讓總薪資超過上限，系統會把漲價的球員換成薪資內預期積分最高的人，並通知你
        </p>
      )}
      <p className="meta">
        這個位置最多可用 <strong title={fullMoney(budget)}>{money(budget)}</strong> · {candidates.length} 位球員
        {candidates.length > MAX_POOL_ROWS && `，顯示前 ${MAX_POOL_ROWS} 位`}
      </p>
      <ul>
        {candidates.slice(0, MAX_POOL_ROWS).map((p) => {
          const picked = pickedIds.has(p.id);
          const tooExpensive = p.salary > budget;
          return (
            <li key={p.id}>
              <button disabled={p.locked || picked || tooExpensive || saving} onClick={() => onChoose(p.id)}>
                <span className="pick-main">
                  <span className="pick-name">
                    <strong>{p.name}</strong> <InjuryBadge injury={p.injury} />
                  </span>
                  {p.injury?.reason && <span className="meta injury-reason">{p.injury.reason}</span>}
                  <span className="meta">
                    {p.team} · {p.position} · {gameLabel(p.game)} <B2BBadge game={p.game} />
                  </span>
                  <span className="meta">
                    平均 {avgLine(p.avg)} · {p.gp} 場
                  </span>
                  <RecentForm player={p} />
                </span>
                <span className="pick-side">
                  <Price salary={p.salary} baseSalary={p.baseSalary} listed={p.salaryListed} />
                  <span>
                    {p.locked ? '已開賽' : picked ? '已在陣容' : tooExpensive ? '超出薪資' : <strong>{p.avgPoints} 分</strong>}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="meta injury-source">
        {pool.injuryReport?.official
          ? `傷兵狀態：NBA 官方傷兵報告（${formatReportTime(pool.injuryReport.official.published)} 更新）${
              pool.injuryReport.espn ? '，尚未列入報告的球隊以 ESPN 補充' : ''
            }`
          : pool.injuryReport?.espn
            ? '傷兵狀態：ESPN（無法取得 NBA 官方傷兵報告）'
            : '目前無法取得傷兵狀態'}
      </p>
    </section>
  );
}

function minutesUntil(utc, now) {
  return Math.round((new Date(utc).getTime() - now) / 60000);
}

function untilLabel(minutes) {
  if (minutes < 1) return '即將開賽';
  if (minutes < 60) return `${minutes} 分鐘後開賽`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h} 小時${m ? ` ${m} 分` : ''}後開賽`;
}

/** Warnings about my own lineup before its games tip off. `gamesLeft` is how many of the day's games haven't started. */
function LineupAlerts({ lineup, gamesLeft, now }) {
  const open = lineup.slots.filter((s) => s.player && !s.locked);
  const injured = open.filter((s) => ALERT_STATUSES.has(s.injury?.status));
  const empty = gamesLeft > 0 ? lineup.slots.filter((s) => !s.player && !s.hidden && !s.locked) : [];
  const next = open
    .filter((s) => s.game?.startTimeUTC)
    .sort((a, b) => a.game.startTimeUTC.localeCompare(b.game.startTimeUTC))[0];
  if (!injured.length && !empty.length && !next) return null;
  return (
    <section className="alerts" aria-label="開賽前提醒">
      {injured.map((s) => (
        <p key={s.slot} className={`alert alert-${INJURY_SEVERITY[s.injury.status] || 'warning'}`}>
          <span className="alert-icon" aria-hidden="true">
            ⚠
          </span>
          {s.slot} <strong>{s.player.name}</strong> 被列為 <strong>{s.injury.label}</strong>
          {s.injury.reason && `（${s.injury.reason}）`}，開賽前記得確認或換人
        </p>
      ))}
      {empty.length > 0 && (
        <p className="alert alert-warning">
          <span className="alert-icon" aria-hidden="true">
            ⚠
          </span>
          還有 <strong>{empty.length}</strong> 個位置沒選（{empty.map((s) => s.slot).join('、')}），沒選的位置記 0 分
        </p>
      )}
      {next && (
        <p className="alert alert-info">
          <span className="alert-icon" aria-hidden="true">
            ⏱
          </span>
          下一位鎖定：{next.slot} <strong>{next.player.name}</strong>，
          {untilLabel(minutesUntil(next.game.startTimeUTC, now))}（{formatStart(next.game.startTimeUTC)}）
        </p>
      )}
    </section>
  );
}

const JOIN_MODES = {
  new: { title: '加入遊戲', button: '加入', hint: '取一個暱稱就能組自己的陣容，和其他玩家比積分。' },
  pin: { title: '用暱稱和 PIN 碼登入', button: '登入', hint: '在原本的裝置設定過 PIN 碼的話，輸入暱稱和 PIN 碼就能繼續使用同一個暱稱。' },
  key: { title: '用登入連結或金鑰登入', button: '登入', hint: '貼上原本裝置的登入連結或金鑰。直接在這台裝置打開登入連結也可以。' },
};

function JoinForm({ onJoined }) {
  const [mode, setMode] = useState('new');
  const [value, setValue] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const switchTo = (next) => {
    setMode(next);
    setValue('');
    setPin('');
    setError(null);
  };

  const submit = async (e) => {
    e.preventDefault();
    const v = value.trim();
    if (!v || (mode === 'pin' && !pin)) return;
    setBusy(true);
    setError(null);
    try {
      let account;
      if (mode === 'new') {
        account = await request('/fantasy/users', { method: 'POST', ...jsonBody({ name: v }) });
      } else if (mode === 'pin') {
        account = await request('/fantasy/login', { method: 'POST', ...jsonBody({ name: v, pin }) });
      } else {
        const token = tokenFromText(v);
        account = { ...(await request('/fantasy/me', { token })), token };
      }
      onJoined(account);
    } catch (err) {
      setError(mode === 'key' && err.status === 401 ? '登入連結或金鑰不正確，可能已經重設過' : err.message);
      setBusy(false);
    }
  };

  const m = JOIN_MODES[mode];
  return (
    <section className="join">
      <h3>{m.title}</h3>
      <p className="meta">{m.hint}</p>
      <form onSubmit={submit}>
        <input
          aria-label={mode === 'key' ? '登入連結或金鑰' : '暱稱'}
          placeholder={mode === 'key' ? '登入連結或金鑰' : '暱稱（最多 20 字）'}
          maxLength={mode === 'key' ? undefined : 20}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        {mode === 'pin' && (
          <input
            aria-label="PIN 碼"
            placeholder="PIN 碼"
            type="password"
            autoComplete="current-password"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
        )}
        <button type="submit" disabled={busy || !value.trim() || (mode === 'pin' && !pin)}>
          {m.button}
        </button>
      </form>
      {error && <div className="error">{error}</div>}
      <div className="join-modes">
        {mode !== 'new' && (
          <button type="button" className="link-button" onClick={() => switchTo('new')}>
            建立新暱稱
          </button>
        )}
        {mode !== 'pin' && (
          <button type="button" className="link-button" onClick={() => switchTo('pin')}>
            {mode === 'new' ? '已經有暱稱？' : ''}用暱稱和 PIN 碼登入
          </button>
        )}
        {mode !== 'key' && (
          <button type="button" className="link-button" onClick={() => switchTo('key')}>
            用登入連結或金鑰登入
          </button>
        )}
      </div>
    </section>
  );
}

function RenameForm({ me, token, onRenamed, onCancel }) {
  const [value, setValue] = useState(me);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const unchanged = value.trim() === me;

  const submit = async (e) => {
    e.preventDefault();
    if (!value.trim() || unchanged) return;
    setBusy(true);
    setError(null);
    try {
      const body = await request('/fantasy/me', {
        method: 'PATCH',
        token,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: value.trim() }),
      });
      onRenamed(body.name);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <form className="rename" onSubmit={submit}>
      <input
        aria-label="新暱稱"
        maxLength={20}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onCancel()}
        autoFocus
      />
      <button type="submit" disabled={busy || !value.trim() || unchanged}>
        儲存
      </button>
      <button type="button" className="link-button" onClick={onCancel}>
        取消
      </button>
      {error && <div className="error">{error}</div>}
      <p className="meta">所有陣容與紀錄都會跟著新暱稱，金鑰不變；舊暱稱之後可以被別人使用。</p>
    </form>
  );
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** How to sign in as this player somewhere else: login link, PIN, and resetting the key. */
function DevicePanel({ token, hasPin, onPinChanged, onTokenReset }) {
  const [copied, setCopied] = useState(null);
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const link = loginLink(token);

  const copy = async (text, what) => setCopied((await copyText(text)) ? what : null);

  const run = async (action, done) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      done(await action());
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const savePin = (e) => {
    e.preventDefault();
    run(
      () => request('/fantasy/me/pin', { method: 'PUT', token, ...jsonBody({ pin }) }),
      (body) => {
        setPin('');
        onPinChanged(body.hasPin);
        setMessage('PIN 碼已設定，在其他裝置用「暱稱和 PIN 碼登入」即可');
      },
    );
  };

  const removePin = () =>
    run(
      () => request('/fantasy/me/pin', { method: 'PUT', token, ...jsonBody({ pin: '' }) }),
      () => {
        onPinChanged(false);
        setMessage('已移除 PIN 碼');
      },
    );

  const resetKey = () => {
    if (!window.confirm('重設後，舊的金鑰和登入連結都會失效，其他已登入的裝置也會被登出（PIN 碼不受影響）。確定重設？')) return;
    run(
      () => request('/fantasy/me/token', { method: 'POST', token }),
      (body) => {
        setCopied(null);
        onTokenReset(body.token);
        setMessage('已重設金鑰，舊的登入連結已失效');
      },
    );
  };

  return (
    <div className="device-panel">
      <div className="device-option">
        <h4>登入連結</h4>
        <p className="meta">在手機或其他電腦打開這個連結，就會登入成你。連結等同密碼，請勿公開分享。</p>
        <div className="copy-row">
          <input readOnly aria-label="登入連結" value={link} onFocus={(e) => e.target.select()} />
          <button type="button" onClick={() => copy(link, 'link')}>
            {copied === 'link' ? '已複製' : '複製'}
          </button>
        </div>
        <p className="meta key">
          金鑰 <code>{token}</code>{' '}
          <button type="button" className="link-button" onClick={() => copy(token, 'key')}>
            {copied === 'key' ? '已複製' : '複製金鑰'}
          </button>
        </p>
      </div>

      <form className="device-option" onSubmit={savePin}>
        <h4>PIN 碼 {hasPin && <span className="pin-set">已設定</span>}</h4>
        <p className="meta">設定後，清掉瀏覽器資料或換裝置時，用暱稱和 PIN 碼就能登入。至少 6 個字元，連錯 5 次會鎖 15 分鐘。</p>
        <div className="copy-row">
          <input
            type="password"
            aria-label={hasPin ? '新的 PIN 碼' : 'PIN 碼'}
            placeholder={hasPin ? '新的 PIN 碼' : 'PIN 碼（6 個字元以上）'}
            autoComplete="new-password"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
          <button type="submit" disabled={busy || pin.length < 6}>
            {hasPin ? '更改' : '設定'}
          </button>
        </div>
        {hasPin && (
          <button type="button" className="link-button" onClick={removePin} disabled={busy}>
            移除 PIN 碼
          </button>
        )}
      </form>

      <div className="device-option">
        <h4>重設金鑰</h4>
        <p className="meta">登入連結外流，或在別人的電腦登入過時使用：舊的連結和其他裝置都會失效。</p>
        <button type="button" className="ghost" onClick={resetKey} disabled={busy}>
          重設金鑰
        </button>
      </div>

      {message && <p className="notice">{message}</p>}
      {error && <div className="error">{error}</div>}
    </div>
  );
}

function AccountBar({ me, token, hasPin, onLogout, onRenamed, onPinChanged, onTokenReset }) {
  const [showDevices, setShowDevices] = useState(false);
  const [renaming, setRenaming] = useState(false);
  if (renaming) {
    return (
      <section className="account">
        <RenameForm
          me={me}
          token={token}
          onCancel={() => setRenaming(false)}
          onRenamed={(name) => {
            setRenaming(false);
            onRenamed(name);
          }}
        />
      </section>
    );
  }
  return (
    <section className="account">
      <span>
        玩家：<strong>{me}</strong>
      </span>
      <a className="link-button" href={profileHref(me)}>
        我的個人頁
      </a>
      <button className="link-button" onClick={() => setRenaming(true)}>
        更改暱稱
      </button>
      <button className="link-button" aria-expanded={showDevices} onClick={() => setShowDevices(!showDevices)}>
        {showDevices ? '收起換裝置登入' : '換裝置登入'}
        {!hasPin && !showDevices && <span className="meta">（尚未設定 PIN 碼）</span>}
      </button>
      <button className="link-button" onClick={onLogout}>
        登出
      </button>
      {showDevices && (
        <DevicePanel token={token} hasPin={hasPin} onPinChanged={onPinChanged} onTokenReset={onTokenReset} />
      )}
    </section>
  );
}

// Inside a clickable row: following the link must not also select the row.
export function PlayerLink({ name }) {
  return (
    <a className="player-link" href={profileHref(name)} onClick={(e) => e.stopPropagation()}>
      {name}
    </a>
  );
}

function DailyBoard({ board, me, viewing, onView }) {
  return (
    <section className="standings board">
      <h3>當日排行榜</h3>
      {!board ? (
        <div className="empty">載入中…</div>
      ) : board.entries.length === 0 ? (
        <div className="empty">這天還沒有人組陣容</div>
      ) : (
        <table className="data-table games-table">
          <thead>
            <tr>
              <th>名次</th>
              <th>玩家</th>
              <th>球員</th>
              <th>狀態</th>
              <th>積分</th>
            </tr>
          </thead>
          <tbody>
            {board.entries.map((e) => (
              <tr key={e.player} className={sameName(e.player, viewing) ? 'current' : ''} onClick={() => onView(e.player)}>
                <td>{e.rank}</td>
                <td>
                  <PlayerLink name={e.player} />
                  {sameName(e.player, me) && <span className="meta">（你）</span>}
                </td>
                <td>{e.players} / 6</td>
                <td>{e.final ? '已結算' : '進行中'}</td>
                <td>{e.total}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="meta">點名字看玩家個人頁，點其他地方看這天的陣容；尚未開賽的球員，開賽後才公開</p>
    </section>
  );
}

const shortDate = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;

export function Badges({ ids, defs }) {
  if (!ids?.length || !defs) return null;
  return (
    <span className="badges">
      {ids.map((id) => {
        const badge = defs.find((b) => b.id === id);
        return (
          badge && (
            <span key={id} className="badge-icon" title={`${badge.name}：${badge.description}`} aria-label={badge.name} role="img">
              {badge.icon}
            </span>
          )
        );
      })}
    </span>
  );
}

function OverallBoard({ board, period, onPeriod, me, viewing, onView }) {
  const title = PERIODS.find((p) => p.key === period)?.label;
  return (
    <section className="standings board overall">
      <div className="board-head">
        <h3>{period === 'all' ? '總排行榜' : `${title}排行榜`}</h3>
        <div className="segmented" role="group" aria-label="排行範圍">
          {PERIODS.map((p) => (
            <button key={p.key} className={period === p.key ? 'active' : ''} aria-pressed={period === p.key} onClick={() => onPeriod(p.key)}>
              {p.label}
            </button>
          ))}
        </div>
      </div>
      {board?.from && (
        <p className="meta range">
          {shortDate(board.from)} – {shortDate(board.to)}
          {period === 'week' && '（週一到週日）'}，以所選日期為準
        </p>
      )}
      {!board ? (
        <div className="empty">載入中…</div>
      ) : board.entries.length === 0 ? (
        <div className="empty">{period === 'all' ? '還沒有結算的日子' : '這段期間還沒有結算的日子'}</div>
      ) : (
        <div className="table-wrap">
          <table className="data-table games-table">
            <thead>
              <tr>
                <th>名次</th>
                <th>玩家</th>
                <th>天數</th>
                <th>單日冠軍</th>
                <th>最佳</th>
                <th>平均</th>
                <th>總積分</th>
              </tr>
            </thead>
            <tbody>
              {board.entries.map((e) => (
                <tr key={e.player} className={sameName(e.player, viewing) ? 'current' : ''} onClick={() => onView(e.player)}>
                  <td>{e.rank}</td>
                  <td>
                    <PlayerLink name={e.player} />
                    {sameName(e.player, me) && <span className="meta">（你）</span>}
                    <Badges ids={e.badges} defs={board.badges} />
                  </td>
                  <td>{e.days}</td>
                  <td>{e.wins}</td>
                  <td>{e.best}</td>
                  <td>{e.average.toFixed(1)}</td>
                  <td>{e.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="meta">只計入已結算的日子，依總積分排名；單日冠軍需當天至少兩人參加 · 點名字看個人頁，點其他地方看該玩家這天的陣容</p>
      {board?.badges && (
        <ul className="badge-legend" aria-label="成就徽章">
          {board.badges.map((b) => (
            <li key={b.id}>
              <span aria-hidden="true">{b.icon}</span> <strong>{b.name}</strong> {b.description}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TopPlayers({ top, me }) {
  let body;
  if (!top) body = <div className="empty">載入中…</div>;
  else if (top.games === 0) body = <div className="empty">這天沒有比賽</div>;
  else if (top.players.length === 0) body = <div className="empty">比賽開始後才會有球員積分</div>;
  else
    body = (
      <div className="table-wrap">
        <table className="data-table games-table">
          <thead>
            <tr>
              <th>名次</th>
              <th>球員</th>
              <th>被選</th>
              <th>積分</th>
            </tr>
          </thead>
          <tbody>
            {top.players.map((p) => {
              const mine = p.pickedBy.some((name) => sameName(name, me));
              return (
                <tr key={p.id} className={mine ? 'current' : ''}>
                  <td>{p.rank}</td>
                  <td>
                    <div>
                      {p.name}
                      {mine && <span className="mine-tag">你的球員</span>}
                    </div>
                    <div className="meta">
                      {p.team} · <a href={`#/game/${top.date}/${p.game.id}`}>{gameLabel(p.game)}</a>
                    </div>
                    <div className="meta">{statLine(p.stats)}</div>
                  </td>
                  <td title={p.pickedBy.join('、') || undefined}>{p.pickedBy.length ? `${p.pickedBy.length} 人` : '–'}</td>
                  <td>
                    <strong>{p.points}</strong>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  return (
    <section className="standings top-players">
      <h3>當日球員積分榜 · 前 10 名</h3>
      {body}
      <p className="meta">
        所有出賽球員依積分規則排名，不限有被選入陣容的球員；同分同名次
        {top?.live && `；比賽進行中，每 ${REFRESH_MS / 1000} 秒更新`}
        {top && top.started < top.games && `；${top.games - top.started} 場還沒開賽`}
      </p>
    </section>
  );
}

function History({ history, current, onSelect }) {
  if (!history?.length) return null;
  return (
    <section className="standings history">
      <h3>我的紀錄</h3>
      <table className="data-table games-table">
        <thead>
          <tr>
            <th>日期</th>
            <th>球員數</th>
            <th>狀態</th>
            <th>名次</th>
            <th>積分</th>
          </tr>
        </thead>
        <tbody>
          {history.map((h) => (
            <tr key={h.date} className={h.date === current ? 'current' : ''} onClick={() => onSelect(h.date)}>
              <td>{h.date}</td>
              <td>{h.players} / 6</td>
              <td>{h.final ? '已結算' : '未結算'}</td>
              <td>
                {h.rank} / {h.entrants}
              </td>
              <td>{h.total}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** `date` (YYYY-MM-DD, US date) comes from the URL; null means the live board's date. */
export default function FantasyDashboard({ date = null, onDateChange }) {
  const [liveDate, setLiveDate] = useState(null);
  const [token, setToken] = useState(readToken);
  const [me, setMe] = useState(null);
  const [hasPin, setHasPin] = useState(false);
  // Another player's lineup being looked at; null shows your own.
  const [viewing, setViewing] = useState(null);
  const [lineupData, setLineup] = useState(null);
  const [poolData, setPool] = useState(null);
  const [daily, setDaily] = useState(null);
  const [overall, setOverall] = useState(null);
  const [top, setTop] = useState(null);
  const [history, setHistory] = useState(null);
  const [activeSlot, setActiveSlot] = useState(null);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [salaryRules, setSalaryRules] = useState(null);
  const [period, setPeriod] = useState('all');
  const [notice, setNotice] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const lineup = useMemo(() => lockStarted(lineupData, 'slots', now), [lineupData, now]);
  const pool = useMemo(() => lockStarted(poolData, 'players', now), [poolData, now]);
  const lineupRequest = useRef(0);

  useEffect(() => {
    request('/fantasy/salary')
      .then(setSalaryRules)
      .catch(() => {});
  }, []);

  useEffect(() => {
    request('/games/')
      .then((body) => setLiveDate(body.date))
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    if (!token) {
      setMe(null);
      return;
    }
    request('/fantasy/me', { token })
      .then((body) => {
        setMe(body.name);
        setHasPin(!!body.hasPin);
      })
      .catch((e) => {
        if (e.status === 401) {
          writeToken(null);
          setToken(null);
        } else setError(e.message);
      });
  }, [token]);

  const day = date || liveDate;
  const target = viewing || me;
  const mine = !!me && sameName(target, me);

  const loadLineup = useCallback(() => {
    const id = ++lineupRequest.current;
    if (!day || !target) return;
    request(lineupUrl(day, target), { token })
      .then((body) => {
        if (id !== lineupRequest.current) return;
        setLineup(body);
        setError(null);
      })
      .catch((e) => id === lineupRequest.current && setError(e.message));
  }, [day, target, token]);

  const loadDaily = useCallback(() => {
    if (!day) return;
    request(`/fantasy/${day}/leaderboard`)
      .then((body) => body.date === day && setDaily(body))
      .catch(() => {});
  }, [day]);

  const loadTop = useCallback(() => {
    if (!day) return;
    request(`/fantasy/${day}/top`)
      .then((body) => body.date === day && setTop(body))
      .catch(() => {});
  }, [day]);

  const loadOverall = useCallback(() => {
    if (period !== 'all' && !day) return;
    const url = period === 'all' ? '/fantasy/leaderboard' : `/fantasy/leaderboard?period=${period}&date=${day}`;
    request(url)
      .then(setOverall)
      .catch(() => {});
  }, [period, day]);

  const loadHistory = useCallback(() => {
    if (!me) {
      setHistory(null);
      return;
    }
    request(`/fantasy/history/${encodeURIComponent(me)}`)
      .then((body) => setHistory(body.history))
      .catch(() => {});
  }, [me]);

  useEffect(() => {
    setLineup(null);
    setActiveSlot(null);
    setNotice(null);
    loadLineup();
  }, [loadLineup]);

  useEffect(() => {
    setPool(null);
    setDaily(null);
    loadDaily();
  }, [loadDaily]);

  useEffect(() => {
    setTop(null);
    loadTop();
  }, [loadTop]);

  // Every game of the day counts here, not only the ones in the lineup shown.
  useEffect(() => {
    if (!top?.live) return undefined;
    const id = setInterval(loadTop, REFRESH_MS);
    return () => clearInterval(id);
  }, [top?.live, loadTop]);

  useEffect(() => {
    setOverall(null);
    loadOverall();
  }, [loadOverall]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  // A lineup settling can change the overall standings.
  useEffect(() => {
    if (lineup?.final) loadOverall();
  }, [lineup?.final, loadOverall]);

  // Fetch the player pool the first time a slot is opened for this day.
  useEffect(() => {
    if (!activeSlot || pool || !day) return;
    request(`/fantasy/${day}/pool`)
      .then((body) => body.date === day && setPool(body))
      .catch((e) => setError(e.message));
  }, [activeSlot, pool, day]);

  // Keeps the tip-off countdown current, and locks players the moment their game
  // is due to start, while the lineup has open picks or the picker is open.
  const waiting = (mine && lineup?.slots.some((s) => s.player && !s.locked)) || !!activeSlot;
  useEffect(() => {
    if (!waiting) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(id);
  }, [waiting]);

  const anyLive = lineup?.slots.some((s) => s.game?.status === LIVE);
  useEffect(() => {
    if (!anyLive) return undefined;
    const id = setInterval(() => {
      loadLineup();
      loadDaily();
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, [anyLive, loadLineup, loadDaily]);

  const save = async (slot, playerId) => {
    const slots = Object.fromEntries(lineup.slots.map((s) => [s.slot, s.player?.id ?? null]));
    slots[slot] = playerId;
    setSaving(true);
    try {
      const body = await request(`/fantasy/${day}/lineup`, {
        method: 'PUT',
        token,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slots }),
      });
      lineupRequest.current += 1; // drop any older load still in flight
      setLineup(body);
      setActiveSlot(null);
      setError(null);
      loadDaily();
      loadHistory();
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const autoFill = async () => {
    const replacing = lineup.slots.filter((s) => s.player && !s.locked).length;
    if (
      replacing &&
      !window.confirm(`會重新安排還沒開賽的 ${replacing} 位球員（已開賽的不變），依本季平均積分在薪資上限內排出最佳陣容。確定？`)
    )
      return;
    setSaving(true);
    try {
      const body = await request(`/fantasy/${day}/lineup/auto`, { method: 'POST', token });
      lineupRequest.current += 1;
      setLineup(body);
      setActiveSlot(null);
      setError(null);
      setNotice(`已排出最佳陣容：依本季平均，預估 ${body.projected} 分`);
      loadDaily();
      loadHistory();
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const join = (account) => {
    writeToken(account.token);
    setToken(account.token);
    setMe(account.name);
    setViewing(null);
  };

  // The lineup and history reload on their own because they depend on `me`.
  const renamed = (name) => {
    setMe(name);
    setViewing(null);
    loadDaily();
    loadOverall();
  };

  const logout = () => {
    const how = hasPin ? '登入連結、金鑰或 PIN 碼' : '登入連結或金鑰（建議先在「換裝置登入」設定 PIN 碼）';
    if (!window.confirm(`登出後，這台裝置需要${how}才能再編輯「${me}」的陣容。確定登出？`)) return;
    writeToken(null);
    setToken(null);
    setMe(null);
    setViewing(null);
  };

  const tokenReset = (newToken) => {
    writeToken(newToken);
    setToken(newToken);
  };

  const view = (name) => setViewing(sameName(name, me) ? null : name);
  const selectDate = (iso) => onDateChange(iso && iso === liveDate ? null : iso);
  const pickedIds = new Set((lineup?.slots || []).filter((s) => s.player).map((s) => s.player.id));
  const filled = (lineup?.slots || []).filter((s) => s.player || s.hidden).length;
  const started = (lineup?.slots || []).filter((s) => s.locked).length;
  const editable = mine && lineup && !lineup.final;
  const canAutoFill = editable && lineup.slots.some((s) => !s.locked);
  const signingIn = token && !me;

  return (
    <div className="dashboard">
      <header className="top-bar">
        <h1>Daily Fantasy</h1>
        <div className="date-nav">
          <input type="date" aria-label="跳到日期" value={day || ''} onChange={(e) => selectDate(e.target.value || null)} />
          <button className="today" onClick={() => onDateChange(null)} disabled={date === null}>
            今天
          </button>
        </div>
      </header>

      {day && <DateStrip selected={day} today={liveDate} onSelect={selectDate} />}

      <section className="rules">
        <span className="meta">積分規則：</span>
        {RULES.map(([label, weight]) => (
          <span key={label} className="rule">
            {label} <strong>{weight}</strong>
          </span>
        ))}
        {salaryRules && (
          <span className="rule">
            6 人薪資上限 <strong>{fullMoney(salaryRules.cap)}</strong>
          </span>
        )}
      </section>

      {me && (
        <AccountBar
          me={me}
          token={token}
          hasPin={hasPin}
          onLogout={logout}
          onRenamed={renamed}
          onPinChanged={setHasPin}
          onTokenReset={tokenReset}
        />
      )}
      {!token && <JoinForm onJoined={join} />}

      {error && <div className="error">{error}</div>}

      {target && (
        <section className="lineup-section">
          <div className="lineup-head">
            <h2>{mine ? '我的陣容' : `${target} 的陣容`}</h2>
            {!mine && (
              <button className="link-button" onClick={() => setViewing(null)}>
                {me ? '‹ 回到我的陣容' : '關閉'}
              </button>
            )}
          </div>

          {!lineup && !error && <div className="empty">載入中…</div>}

          {lineup && (
            <>
              <section className="summary fantasy-summary">
                <div className="stat">
                  <span className="stat-value">{lineup.total}</span>
                  <span className="stat-label">{lineup.final ? '本日總積分（已結算）' : '本日總積分'}</span>
                </div>
                <div className="stat">
                  <span className="stat-value">{filled} / 6</span>
                  <span className="stat-label">已選球員</span>
                </div>
                <div className="stat">
                  <span className="stat-value" title={fullMoney(lineup.salary.left)}>
                    {money(lineup.salary.left)}
                  </span>
                  <span className="stat-label">
                    {lineup.salary.left < 0 ? '超出薪資上限' : '剩餘薪資'}（已用 {money(lineup.salary.used)}）
                  </span>
                </div>
                <div className="stat">
                  <span className="stat-value">{started}</span>
                  <span className="stat-label">已鎖定（比賽已開始）</span>
                </div>
              </section>
              <p className="meta">
                球員的比賽一開始就鎖定，不能再換下或選入
                {anyLive && ` · 比賽進行中，每 ${REFRESH_MS / 1000} 秒更新積分`}
              </p>

              {canAutoFill && (
                <div className="auto-fill">
                  <button onClick={autoFill} disabled={saving}>
                    {saving ? '處理中…' : '⚡ 一鍵最佳陣容'}
                  </button>
                  <span className="meta">依本季平均積分，在薪資上限內挑出總分最高的組合；已開賽的球員不變，Out 球員不列入</span>
                </div>
              )}
              {notice && <p className="notice">{notice}</p>}
              {mine && <Notices token={token} />}
              {mine && !lineup.final && (
                <LineupAlerts lineup={lineup} gamesLeft={top ? top.games - top.started : 0} now={now} />
              )}

              <div className="fantasy-layout">
                <div className="slots-grid">
                  {lineup.slots.map((s) => (
                    <SlotCard
                      key={s.slot}
                      slot={s}
                      active={activeSlot === s.slot}
                      editable={editable && !saving}
                      onPick={() => setActiveSlot(s.slot)}
                      onRemove={() => save(s.slot, null)}
                    />
                  ))}
                </div>

                {activeSlot && (
                  // Only shown on phones, where the picker floats over the page.
                  <div className="picker-backdrop" aria-hidden="true" onClick={() => setActiveSlot(null)} />
                )}
                {activeSlot &&
                  (pool ? (
                    <PlayerPicker
                      slot={activeSlot}
                      pool={pool}
                      pickedIds={pickedIds}
                      budget={
                        lineup.salary.left +
                        (lineup.slots.find((s) => s.slot === activeSlot)?.player?.salary ?? 0)
                      }
                      saving={saving}
                      onChoose={(id) => save(activeSlot, id)}
                      onClose={() => setActiveSlot(null)}
                    />
                  ) : (
                    <section className="picker">
                      <div className="empty">載入球員名單…</div>
                    </section>
                  ))}
              </div>
            </>
          )}
        </section>
      )}
      {signingIn && !error && <div className="empty">登入中…</div>}

      <div className="boards">
        <DailyBoard board={daily} me={me} viewing={target} onView={view} />
        <TopPlayers top={top} me={me} />
        <OverallBoard board={overall} period={period} onPeriod={setPeriod} me={me} viewing={target} onView={view} />
      </div>

      <History history={history} current={day} onSelect={selectDate} />
    </div>
  );
}
