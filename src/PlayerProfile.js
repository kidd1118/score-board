import { useEffect, useState } from 'react';
import { request } from './account';

function Stat({ value, label }) {
  return (
    <div className="stat">
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}

function PickList({ picks }) {
  return (
    <ul className="pick-list">
      {picks.map((p) => (
        <li key={p.slot}>
          <span className="meta">{p.slot}</span> {p.name} <strong>{p.points}</strong>
        </li>
      ))}
    </ul>
  );
}

/** A fantasy player's page: standing, badges, favourite NBA players and every day played. */
export default function PlayerProfile({ name }) {
  const [profile, setProfile] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let current = true;
    setProfile(null);
    setError(null);
    request(`/fantasy/players/${encodeURIComponent(name)}/profile`)
      .then((body) => current && setProfile(body))
      .catch((e) => current && setError(e.status === 404 ? '找不到這位玩家' : e.message));
    return () => {
      current = false;
    };
  }, [name]);

  const s = profile?.standing;
  const earned = profile ? profile.badgeDefs.filter((b) => profile.badges.includes(b.id)) : [];

  return (
    <div className="dashboard profile">
      <header className="top-bar">
        <div>
          <a className="link-button back-link" href="#/fantasy">
            ‹ 回到 Daily Fantasy
          </a>
          <h1>{profile?.player || name}</h1>
        </div>
      </header>

      {error && <div className="error">{error}</div>}
      {!profile && !error && <div className="empty">載入中…</div>}

      {profile && (
        <>
          <section className="summary fantasy-summary">
            <Stat value={s ? `${s.rank} / ${profile.entrants}` : '–'} label="總排行名次" />
            <Stat value={s ? s.total : 0} label="總積分（已結算）" />
            <Stat value={s ? s.average.toFixed(1) : '–'} label="每日平均" />
            <Stat value={s?.best ?? '–'} label="單日最佳" />
            <Stat value={s ? s.wins : 0} label="單日冠軍" />
            <Stat value={profile.history.length} label="參加天數" />
          </section>

          <div className="profile-grid">
            <section className="standings">
              <h3>成就徽章</h3>
              {earned.length === 0 ? (
                <div className="empty">還沒有拿到徽章</div>
              ) : (
                <ul className="badge-legend earned">
                  {earned.map((b) => (
                    <li key={b.id}>
                      <span aria-hidden="true">{b.icon}</span> <strong>{b.name}</strong> {b.description}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="standings">
              <h3>最常選的球員</h3>
              {profile.favorites.length === 0 ? (
                <div className="empty">還沒有結算的陣容</div>
              ) : (
                <table className="data-table games-table">
                  <thead>
                    <tr>
                      <th>球員</th>
                      <th>選了</th>
                      <th>平均積分</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.favorites.map((f) => (
                      <tr key={f.id}>
                        <td>
                          {f.name} <span className="meta">{f.team}</span>
                        </td>
                        <td>{f.count} 次</td>
                        <td>{f.average}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="meta">只計入已結算的日子</p>
            </section>
          </div>

          <section className="standings profile-history">
            <h3>歷史陣容</h3>
            {profile.history.length === 0 ? (
              <div className="empty">還沒有組過陣容</div>
            ) : (
              <div className="table-wrap">
                <table className="data-table games-table">
                  <thead>
                    <tr>
                      <th>日期</th>
                      <th>名次</th>
                      <th>積分</th>
                      <th>陣容</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profile.history.map((h) => (
                      <tr key={h.date}>
                        <td>
                          <a href={`#/fantasy/${h.date}`}>{h.date}</a>
                        </td>
                        <td>
                          {h.rank} / {h.entrants}
                        </td>
                        <td>
                          <strong>{h.total}</strong>
                          {!h.final && <div className="meta">進行中</div>}
                        </td>
                        <td>
                          {h.picks ? (
                            <PickList picks={h.picks} />
                          ) : (
                            <span className="meta">結算後公開（{h.players} / 6 位球員）</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
