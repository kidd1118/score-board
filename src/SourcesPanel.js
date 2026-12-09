import { useEffect, useState } from 'react';
import { jsonBody } from './account';

// Admin: each data source's state, with switches, pauses and refresh timing.
// `call(url, options)` is the admin page's fetch (adds the password, shows errors).

export const STATE_LABELS = {
  ok: '正常',
  blocked: '被擋，自動暫停中',
  paused: '後台暫停中',
  disabled: '已停用',
};

function ago(seconds, now) {
  if (!seconds) return '—';
  const diff = Math.max(0, Math.round(now / 1000 - seconds));
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分鐘前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小時前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

const minutes = (seconds) => `${Math.ceil(seconds / 60)} 分鐘`;

function SourceCard({ source, now, busy, onAction }) {
  const [pauseFor, setPauseFor] = useState(30);
  const { name, state } = source;
  const paused = state === 'blocked' || state === 'paused';
  return (
    <article className={`source-card source-${state}`} aria-label={source.label}>
      <header>
        <h4>{source.label}</h4>
        <span className="source-state">
          {STATE_LABELS[state]}
          {paused && `，${minutes(source.blockedForSeconds)}後恢復`}
        </span>
      </header>
      <p className="source-uses">{source.uses}</p>
      <dl className="admin-facts">
        <dt>過去一小時請求</dt>
        <dd>{source.requestsLastHour} 次</dd>
        <dt>最後成功</dt>
        <dd>{ago(source.lastOk, now)}</dd>
        <dt>最後錯誤</dt>
        <dd>{source.lastError ? `${source.lastError.message}（${ago(source.lastError.time, now)}）` : '—'}</dd>
        {source.pauseSeconds > 0 && (
          <>
            <dt>這次自動暫停</dt>
            <dd>{minutes(source.pauseSeconds)}（再被擋會加倍，最長 2 小時）</dd>
          </>
        )}
      </dl>
      <div className="source-actions">
        <label className="source-switch">
          <input
            type="checkbox"
            checked={source.enabled}
            disabled={busy}
            onChange={(e) => onAction('enabled', name, e.target.checked)}
          />
          啟用
        </label>
        {paused ? (
          <button disabled={busy} onClick={() => onAction('resume', name)}>
            立即恢復
          </button>
        ) : (
          <span className="source-pause">
            <input
              type="number"
              min="1"
              max="1440"
              value={pauseFor}
              aria-label={`${source.label} 暫停分鐘數`}
              onChange={(e) => setPauseFor(e.target.value)}
              disabled={busy || !source.enabled}
            />
            分鐘
            <button disabled={busy || !source.enabled} onClick={() => onAction('pause', name, Number(pauseFor))}>
              暫停
            </button>
          </span>
        )}
      </div>
    </article>
  );
}

function IntervalForm({ intervals, values, busy, onSave }) {
  const [draft, setDraft] = useState(values);
  // Reset only when the saved values change, not on every 15-second poll,
  // so a half-typed change isn't wiped out.
  const saved = JSON.stringify(values);
  useEffect(() => setDraft(JSON.parse(saved)), [saved]);
  const changed = intervals.some((i) => Number(draft[i.key]) !== values[i.key]);
  const defaults = Object.fromEntries(intervals.map((i) => [i.key, i.default]));
  return (
    <form
      className="source-intervals"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(Object.fromEntries(intervals.map((i) => [i.key, Number(draft[i.key])])));
      }}
    >
      <h4>刷新時間</h4>
      {intervals.map((i) => (
        <label key={i.key} className="source-interval">
          <span>{i.label}</span>
          <span className="source-interval-input">
            <input
              type="number"
              min={i.min}
              max={i.max}
              required
              aria-label={i.label}
              value={draft[i.key] ?? ''}
              onChange={(e) => setDraft({ ...draft, [i.key]: e.target.value })}
            />
            秒
          </span>
          <small>
            {i.min}–{i.max} 秒，預設 {i.default}
          </small>
        </label>
      ))}
      <div className="source-actions">
        <button type="submit" disabled={busy || !changed}>
          儲存
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => onSave(defaults)}>
          全部恢復預設
        </button>
      </div>
      <p className="meta">刷新越快，被 NBA、ESPN 擋的機會越大。2026-12-07 cdn.nba.com 在一小時約 150 次請求時擋了這台伺服器。</p>
    </form>
  );
}

export default function SourcesPanel({ call, onNotice }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let alive = true;
    const load = () =>
      call('/admin/sources').then((body) => {
        if (alive && body?.sources) setData(body);
        if (alive) setNow(Date.now());
      });
    load();
    const timer = setInterval(load, 15000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [call]);

  const act = async (url, options, message) => {
    setBusy(true);
    const body = await call(url, options);
    setBusy(false);
    if (body?.sources) {
      setData(body);
      setNow(Date.now());
      onNotice(message);
    }
  };

  const onAction = (action, name, value) => {
    const label = data.sources.find((s) => s.name === name)?.label || name;
    const path = `/admin/sources/${encodeURIComponent(name)}`;
    if (action === 'enabled') {
      act('/admin/sources/settings', { method: 'PUT', ...jsonBody({ enabled: { [name]: value } }) },
        `${label} 已${value ? '啟用' : '停用'}`);
    } else if (action === 'pause') {
      act(`${path}/pause`, { method: 'POST', ...jsonBody({ minutes: value }) }, `${label} 暫停 ${value} 分鐘`);
    } else {
      act(`${path}/resume`, { method: 'POST' }, `${label} 已恢復`);
    }
  };

  if (!data) return null;
  const p = data.prefetch || {};
  return (
    <section className="standings admin-sources">
      <div className="source-head">
        <h3>資料來源</h3>
        <button disabled={busy || !p.enabled} onClick={() => act('/admin/sources/refresh', { method: 'POST' }, '已開始抓下一輪')}>
          立即抓一輪
        </button>
      </div>
      <p className="meta">
        {p.enabled ? `背景抓取最後一輪：${p.lastRound ? p.lastRound.replace('T', ' ').slice(0, 19) : '尚未執行'}` : '背景抓取已關閉（NBA_PREFETCH=0）'}
        {' · '}每 15 秒自動更新。停用和刷新時間會儲存；暫停在伺服器重新啟動後會清掉。
      </p>
      <div className="source-grid">
        {data.sources.map((s) => (
          <SourceCard key={s.name} source={s} now={now} busy={busy} onAction={onAction} />
        ))}
      </div>
      <IntervalForm
        intervals={data.intervals}
        values={data.settings.intervals}
        busy={busy}
        onSave={(intervals) => act('/admin/sources/settings', { method: 'PUT', ...jsonBody({ intervals }) }, '刷新時間已儲存')}
      />
    </section>
  );
}
