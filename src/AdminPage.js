import { useCallback, useEffect, useState } from 'react';
import { jsonBody, loginLink, profileHref } from './account';
import { readJson } from './readJson';
import SourcesPanel from './SourcesPanel';

// Kept for this tab only, so closing the browser signs the admin out.
const PASSWORD_KEY = 'admin-password';

function readPassword() {
  try {
    return sessionStorage.getItem(PASSWORD_KEY);
  } catch {
    return null;
  }
}

function writePassword(password) {
  try {
    if (password) sessionStorage.setItem(PASSWORD_KEY, password);
    else sessionStorage.removeItem(PASSWORD_KEY);
  } catch {
    // storage blocked: ask again after a reload
  }
}

const userPath = (name) => `/admin/users/${encodeURIComponent(name)}`;

function bytes(n) {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

const localTime = (seconds) => new Date(seconds * 1000).toLocaleString('zh-TW', { hour12: false });

function PasswordForm({ onSubmit, error }) {
  const [value, setValue] = useState('');
  return (
    <section className="join">
      <h3>管理頁</h3>
      <p className="meta">輸入伺服器設定的管理密碼（ADMIN_PASSWORD）。</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value) onSubmit(value);
        }}
      >
        <input
          type="password"
          aria-label="管理密碼"
          placeholder="管理密碼"
          autoComplete="current-password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="submit" disabled={!value}>
          進入
        </button>
      </form>
      {error && <div className="error">{error}</div>}
    </section>
  );
}

function StatusPanel({ overview }) {
  const p = overview.prefetch;
  const failing = Object.entries(p.failing || {});
  const healthy = p.enabled && !p.lastError && failing.length === 0;
  return (
    <section className="standings">
      <h3>伺服器狀態</h3>
      <p className={`alert ${healthy ? 'alert-good' : 'alert-warning'}`}>
        <span className="alert-icon" aria-hidden="true">
          {healthy ? '✓' : '!'}
        </span>
        {!p.enabled
          ? 'NBA 預先抓取已關閉（NBA_PREFETCH=0）'
          : healthy
            ? 'NBA 預先抓取正常'
            : 'NBA 資料有抓取失敗，頁面可能顯示舊資料'}
      </p>
      <dl className="admin-facts">
        <dt>最後一輪</dt>
        <dd>{p.lastRound ? p.lastRound.replace('T', ' ').slice(0, 19) : '尚未執行'}</dd>
        <dt>進行中比賽</dt>
        <dd>{p.liveGames}</dd>
        <dt>上一輪抓的 box score</dt>
        <dd>{p.boxScores}</dd>
        <dt>累計輪數</dt>
        <dd>{p.rounds}</dd>
        {p.lastError && (
          <>
            <dt>上一輪錯誤</dt>
            <dd>{p.lastError}</dd>
          </>
        )}
      </dl>
      {failing.length > 0 && (
        <ul className="admin-failing">
          {failing.map(([key, message]) => (
            <li key={key}>
              <code>{key}</code>：{message}
            </li>
          ))}
        </ul>
      )}
      <p className="meta">
        資料庫 {overview.database.file}（{bytes(overview.database.size)}）· {overview.counts.users} 位玩家 ·{' '}
        {overview.counts.lineups} 份陣容 · {overview.counts.days} 個比賽日
      </p>
    </section>
  );
}

function BackupPanel({ backups, onBackup, onDownload, busy }) {
  return (
    <section className="standings">
      <h3>備份</h3>
      <div className="admin-actions">
        <button onClick={onBackup} disabled={busy}>
          立即備份
        </button>
        <button className="ghost" onClick={onDownload} disabled={busy}>
          下載資料庫
        </button>
      </div>
      {backups.length === 0 ? (
        <div className="empty">還沒有自動備份</div>
      ) : (
        <ul className="admin-backups">
          {backups.map((b) => (
            <li key={b.name}>
              {b.name} <span className="meta">{localTime(b.time)} · {bytes(b.size)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="meta">伺服器每天自動備份一次，保留最近 14 份；GitHub Actions 每天另存一份加密備份（異地備份）</p>
    </section>
  );
}

function ResettlePanel({ onResettle, busy, result }) {
  const [date, setDate] = useState('');
  return (
    <section className="standings">
      <h3>重新結算</h3>
      <p className="meta">NBA 事後修正數據，或改過積分規則時使用：清掉這天的結算結果，依最新 box score 重算。</p>
      <form
        className="admin-actions"
        onSubmit={(e) => {
          e.preventDefault();
          if (date) onResettle(date);
        }}
      >
        <input type="date" aria-label="要重新結算的日期" value={date} onChange={(e) => setDate(e.target.value)} />
        <button type="submit" disabled={busy || !date}>
          重新結算
        </button>
      </form>
      {result && (
        <div className="notice">
          {result.date} 重算了 {result.lineups} 份陣容：
          {result.entries.map((e) => `${e.rank}. ${e.player} ${e.total}${e.final ? '' : '（未結束）'}`).join('、') ||
            '這天沒有陣容'}
        </div>
      )}
    </section>
  );
}

const points = (total) => (total == null ? '未結算' : `${total} 分`);

// Moves one player's lineups into a main account, then deletes the player.
function MergePanel({ user, others, call, onChanged, onClose }) {
  const [into, setInto] = useState('');
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);

  const send = (dryRun) =>
    call(`${userPath(user.name)}/merge`, { method: 'POST', ...jsonBody({ into, dryRun }) });

  const preview = async (e) => {
    e.preventDefault();
    setBusy(true);
    setPlan(await send(true));
    setBusy(false);
  };

  const merge = async () => {
    if (!window.confirm(`把「${plan.source}」合併到「${plan.target}」並刪除「${plan.source}」？這無法復原（合併前會自動備份）。`))
      return;
    setBusy(true);
    const body = await send(false);
    setBusy(false);
    if (body) {
      onClose();
      onChanged(`已把「${body.source}」合併到「${body.target}」：搬了 ${body.moved.length} 天，捨棄 ${body.conflicts.length} 天重複的陣容。合併前的備份：${body.backup}`);
    }
  };

  return (
    <div className="admin-merge">
      <form className="admin-actions" onSubmit={preview}>
        <label>
          把「{user.name}」合併到主帳號{' '}
          <select
            aria-label={`${user.name} 要合併到的主帳號`}
            value={into}
            onChange={(e) => {
              setInto(e.target.value);
              setPlan(null);
            }}
          >
            <option value="">選擇主帳號…</option>
            {others.map((o) => (
              <option key={o.name} value={o.name}>
                {o.name}（{o.days} 天）
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={!into || busy}>
          預覽
        </button>
        <button type="button" className="link-button" onClick={onClose}>
          取消
        </button>
      </form>
      {plan && (
        <div className="notice">
          <p>
            {plan.moved.length > 0
              ? `${plan.moved.length} 天的陣容會搬到「${plan.target}」：${plan.moved.join('、')}`
              : `沒有可以搬過去的陣容。`}
          </p>
          {plan.conflicts.length > 0 && (
            <>
              <p>這些日子兩邊都有陣容，保留「{plan.target}」的，捨棄「{plan.source}」的：</p>
              <ul>
                {plan.conflicts.map((c) => (
                  <li key={c.date}>
                    {c.date}：保留 {points(c.keep)}，捨棄 {points(c.drop)}
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="meta">
            合併後「{plan.source}」會被刪除，它的金鑰、登入連結和 PIN 碼都會失效；「{plan.target}」的暱稱和登入方式不變。
          </p>
          <button className="danger-button" onClick={merge} disabled={busy}>
            確認合併
          </button>
        </div>
      )}
    </div>
  );
}

function UserRow({ user, others, call, onChanged }) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(user.name);
  const [link, setLink] = useState(null);
  const [merging, setMerging] = useState(false);

  const rename = async (e) => {
    e.preventDefault();
    if (!name.trim() || name.trim() === user.name) return setRenaming(false);
    if (await call(userPath(user.name), { method: 'PATCH', ...jsonBody({ name: name.trim() }) })) {
      setRenaming(false);
      onChanged(`已把「${user.name}」改名為「${name.trim()}」`);
    }
  };

  const remove = async () => {
    const what = user.days ? `和他的 ${user.days} 天陣容` : '';
    if (!window.confirm(`刪除玩家「${user.name}」${what}？這無法復原。`)) return;
    if (await call(userPath(user.name), { method: 'DELETE' })) onChanged(`已刪除「${user.name}」`);
  };

  const showLink = async () => {
    const body = await call(`${userPath(user.name)}/login`, { method: 'POST' });
    if (body) setLink(loginLink(body.token));
  };

  const clearPin = async () => {
    if (!window.confirm(`移除「${user.name}」的 PIN 碼？`)) return;
    if (await call(`${userPath(user.name)}/pin`, { method: 'DELETE' })) onChanged(`已移除「${user.name}」的 PIN 碼`);
  };

  return (
    <tr>
      <td>
        {renaming ? (
          <form className="rename admin-rename" onSubmit={rename}>
            <input aria-label={`${user.name} 的新暱稱`} maxLength={20} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            <button type="submit">儲存</button>
            <button type="button" className="link-button" onClick={() => setRenaming(false)}>
              取消
            </button>
          </form>
        ) : (
          <a href={profileHref(user.name)}>{user.name}</a>
        )}
        {link && (
          <div className="admin-link">
            <input readOnly aria-label={`${user.name} 的登入連結`} value={link} onFocus={(e) => e.target.select()} />
            <span className="meta">傳給玩家，在新裝置打開就能登入</span>
          </div>
        )}
        {merging && (
          <MergePanel user={user} others={others} call={call} onChanged={onChanged} onClose={() => setMerging(false)} />
        )}
      </td>
      <td>{user.days}</td>
      <td>{user.lastDate || '–'}</td>
      <td>{user.hasPin ? '有' : '–'}</td>
      <td className="admin-row-actions">
        <button className="link-button" onClick={() => setRenaming(true)}>
          改名
        </button>
        <button className="link-button" onClick={showLink}>
          登入連結
        </button>
        {user.hasPin && (
          <button className="link-button" onClick={clearPin}>
            移除 PIN
          </button>
        )}
        {others.length > 0 && (
          <button className="link-button" onClick={() => setMerging(true)}>
            合併到…
          </button>
        )}
        <button className="link-button danger" onClick={remove}>
          刪除
        </button>
      </td>
    </tr>
  );
}

/** The site owner's page (#/admin). Every request carries the admin password. */
export default function AdminPage() {
  const [password, setPassword] = useState(readPassword);
  const [overview, setOverview] = useState(null);
  const [users, setUsers] = useState(null);
  const [error, setError] = useState(null);
  const [loginError, setLoginError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [resettled, setResettled] = useState(null);

  const signOut = useCallback((message) => {
    writePassword(null);
    setPassword(null);
    setOverview(null);
    setUsers(null);
    setLoginError(message);
  }, []);

  // Returns the response body, or null after showing the error.
  const call = useCallback(
    async (url, { headers, ...options } = {}) => {
      try {
        const res = await fetch(url, { ...options, headers: { ...headers, 'X-Admin-Password': password } });
        return await readJson(res);
      } catch (e) {
        if (e.status === 401 || e.status === 429 || e.status === 503) signOut(e.message);
        else setError(e.message);
        return null;
      }
    },
    [password, signOut],
  );

  const load = useCallback(async () => {
    if (!password) return;
    const [o, u] = await Promise.all([call('/admin/overview'), call('/admin/users')]);
    if (o) setOverview(o);
    if (u) setUsers(u.users);
  }, [password, call]);

  useEffect(() => {
    load();
  }, [load]);

  const signIn = (value) => {
    writePassword(value);
    setLoginError(null);
    setError(null);
    setPassword(value);
  };

  const changed = (message) => {
    setNotice(message);
    setError(null);
    load();
  };

  const backup = async () => {
    setBusy(true);
    const body = await call('/admin/backup', { method: 'POST' });
    setBusy(false);
    if (body) changed(`已備份為 ${body.name}`);
  };

  const download = async () => {
    setBusy(true);
    try {
      const res = await fetch('/admin/backup/download', { headers: { 'X-Admin-Password': password } });
      if (!res.ok) await readJson(res); // throws with the server's message
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'fantasy.db';
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const resettle = async (date) => {
    setBusy(true);
    setResettled(null);
    const body = await call(`/admin/resettle/${date}`, { method: 'POST' });
    setBusy(false);
    if (body) {
      setResettled(body);
      load();
    }
  };

  if (!password) {
    return (
      <div className="dashboard admin">
        <PasswordForm onSubmit={signIn} error={loginError} />
      </div>
    );
  }

  return (
    <div className="dashboard admin">
      <header className="top-bar">
        <h1>管理頁</h1>
        <div className="admin-actions">
          <button className="ghost" onClick={load}>
            重新整理
          </button>
          <button className="link-button" onClick={() => signOut(null)}>
            登出
          </button>
        </div>
      </header>

      {error && <div className="error">{error}</div>}
      {notice && <p className="notice">{notice}</p>}
      {!overview && !error && <div className="empty">載入中…</div>}

      {overview && (
        <SourcesPanel
          call={call}
          onNotice={(message) => {
            setNotice(message);
            setError(null);
          }}
        />
      )}

      {overview && (
        <div className="admin-grid">
          <StatusPanel overview={overview} />
          <BackupPanel backups={overview.backups} onBackup={backup} onDownload={download} busy={busy} />
          <ResettlePanel onResettle={resettle} busy={busy} result={resettled} />
        </div>
      )}

      {users && (
        <section className="standings admin-users">
          <h3>玩家（{users.length}）</h3>
          <div className="table-wrap">
            <table className="data-table games-table">
              <thead>
                <tr>
                  <th>暱稱</th>
                  <th>天數</th>
                  <th>最後一天</th>
                  <th>PIN</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <UserRow key={u.name} user={u} others={users.filter((o) => o.name !== u.name)} call={call} onChanged={changed} />
                ))}
              </tbody>
            </table>
          </div>
          <p className="meta">「登入連結」用來幫忘記登入方式的玩家找回帳號；「合併到…」把重複帳號的陣容搬到主帳號後刪掉它；刪除會一起刪掉他所有的陣容。</p>
        </section>
      )}
    </div>
  );
}
