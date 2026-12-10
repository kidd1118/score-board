import { useEffect, useState } from 'react';
import { readJson } from './readJson';
import { Price, money } from './FantasyDashboard';

// Daily Fantasy facts on a player's page: this season's fantasy points per game
// and today's price. Hidden for players who haven't played this season.

const shortDate = (date) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/** One bar per game, tallest = best game; dashed line at the season average. */
function GamesChart({ games, average }) {
  const top = Math.max(...games.map((g) => g.points), 1);
  const label = `本季每場積分，共 ${games.length} 場，平均 ${average}`;
  return (
    <figure className="fantasy-games" aria-label={label}>
      <p className="fantasy-legend">
        <span className="fantasy-key above" aria-hidden="true" /> 高於平均
        <span className="fantasy-key" aria-hidden="true" /> 低於平均
        <span className="fantasy-key line" aria-hidden="true" /> 本季平均 {average}
      </p>
      <div className="fantasy-bars" role="img" aria-label={label}>
        <span className="fantasy-avg" style={{ bottom: `${(average / top) * 100}%` }} />
        {games.map((g) => (
          <span
            key={g.date}
            className={`fantasy-bar${g.points >= average ? ' above' : ''}`}
            style={{ height: `${Math.max((g.points / top) * 100, 1)}%` }}
            title={`${shortDate(g.date)}：${g.points} 分`}
          />
        ))}
      </div>
      <figcaption className="fantasy-axis">
        <span>{shortDate(games[0].date)}</span>
        <span>{shortDate(games[games.length - 1].date)}</span>
      </figcaption>
    </figure>
  );
}

export default function PlayerFantasy({ playerId }) {
  const [card, setCard] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setCard(null);
    fetch(`/player/${playerId}/fantasy`)
      .then(readJson)
      .then((body) => !cancelled && setCard(body))
      .catch(() => !cancelled && setCard(false)); // not played this season, or NBA down: hide
    return () => {
      cancelled = true;
    };
  }, [playerId]);

  if (!card) return null;
  const s = card.salary;
  const last = card.games.slice(-5).reverse();
  return (
    <section className="player-fantasy">
      <h3>Daily Fantasy · {card.season} 球季</h3>
      <div className="summary career">
        {[
          ['本季平均積分', card.average],
          [`近 ${card.recent.games} 場平均`, card.recent.average],
          [`最高單場（${shortDate(card.best.date)}）`, card.best.points],
          ['出賽', card.gp],
        ].map(([label, value]) => (
          <div className="stat" key={label}>
            <span className="stat-value">{value}</span>
            <span className="stat-label">{label}</span>
          </div>
        ))}
      </div>
      {s && (
        <p className="fantasy-price">
          今天（{shortDate(s.date)}）的遊戲價格{' '}
          <strong>
            {s.adjustment > 0 ? <Price salary={s.price} baseSalary={s.base} listed={s.listed} /> : money(s.price)}
          </strong>
          {s.adjustment > 0 && <>，共 {money(s.price)}</>}
          {s.expected != null && <>，預期積分 {s.expected}</>}
          {s.pricing === 'provisional' && <span className="fantasy-note">（暫定，今天的比賽開打前固定）</span>}
          {' · '}
          <a href="#/fantasy">到 Daily Fantasy 選人</a>
        </p>
      )}
      <GamesChart games={card.games} average={card.average} />
      <p className="meta">
        最近 5 場：{last.map((g) => `${shortDate(g.date)} ${g.points} 分`).join('、')}。積分規則和 Daily Fantasy 相同，只算例行賽。
      </p>
    </section>
  );
}
