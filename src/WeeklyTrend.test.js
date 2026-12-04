import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';

const WEEK = '2026-12-07';
const TOKEN = 'secret-token';
const base = {
  week: WEEK, days: [WEEK, '2026-12-13'], open: true, firstDay: WEEK, firstTip: '2026-12-08T00:00:00Z',
  enabled: true, baselinesFixed: false, settled: false, picks: 3, owners: [],
};
const pool = {
  week: WEEK, open: true, locked: false, injuryData: true,
  players: [
    { id: 1, name: 'Hot Guy', team: 'BOS', position: 'G', baseline: 40, baselineGames: 20, gamesThisWeek: 3, injury: null, eligible: true, reason: null,
      recent: [{ date: '2026-12-04', points: 50, diff: 10 }, { date: '2026-12-06', points: 32, diff: -8 }],
      matchups: [{ date: '2026-12-07', opponent: 'NYK', home: true }, { date: '2026-12-09', opponent: 'LAL', home: false }] },
    { id: 2, name: 'Cold Guy', team: 'BOS', position: 'F', baseline: 30, baselineGames: 20, gamesThisWeek: 3, injury: null, eligible: true, reason: null },
    { id: 3, name: 'Rookie', team: 'NYK', position: 'C', baseline: 50, baselineGames: 3, gamesThisWeek: 2, injury: null, eligible: false, reason: '本季只打了 3 場（至少要 5 場）' },
  ],
};
const lockedWeek = {
  ...base,
  locked: true,
  baselinesFixed: true,
  entries: [
    {
      player: 'Amy', total: 3.2, rank: 1, final: false, count: 2,
      picks: [
        { id: 1, name: 'Hot Guy', team: 'BOS', baseline: 40, baselineGames: 20, average: 45.7, change: 5.7,
          games: [{ date: '2026-12-07', gameId: 'g1', points: 52, played: true, live: false },
                  { date: '2026-12-09', gameId: 'g2', points: 0, played: false, live: false }] },
        { id: 2, name: 'Cold Guy', team: 'BOS', baseline: 30, baselineGames: 20, average: 27.5, change: -2.5, games: [] },
      ],
    },
  ],
  owners: [{ name: 'Hot Guy', team: 'BOS', count: 1 }],
};
lockedWeek.mine = lockedWeek.entries[0];

let week;

beforeEach(() => {
  week = { ...base, locked: false, entries: [], mine: null };
  localStorage.setItem('fantasy-token', TOKEN);
  window.location.hash = `#/trend/${WEEK}`;
  global.fetch = jest.fn((url, options = {}) => {
    let body = {};
    if (url === '/fantasy/trend/current') body = { week: WEEK };
    else if (url === '/fantasy/trend/leaderboard') body = { entries: [], badges: [] };
    else if (url === '/fantasy/me') body = { name: 'Amy' };
    else if (url.endsWith('/pool')) body = pool;
    else if (options.method === 'PUT') body = { ...week, mine: { player: 'Amy', total: 0, picks: [] } };
    else if (url === `/fantasy/trend/${WEEK}`) body = week;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  });
});

afterEach(() => {
  localStorage.clear();
  window.location.hash = '';
});

test('before the lock, players pick up to 3 eligible players and save', async () => {
  render(<App />);
  const hot = await screen.findByText('Hot Guy');
  expect(screen.getByText('本季只打了 3 場（至少要 5 場）').closest('button')).toBeDisabled();
  expect(screen.getByRole('img', { name: '近 2 場與本季平均的差：12/4 +10.0、12/6 −8.0' })).toBeInTheDocument();
  expect(screen.getByTitle('主場')).toHaveTextContent('12/7 vs NYK');
  expect(screen.getByTitle('客場')).toHaveTextContent('12/9 @LAL');
  fireEvent.click(hot.closest('button'));
  fireEvent.click(screen.getByText('Cold Guy').closest('button'));
  fireEvent.click(screen.getByRole('button', { name: '儲存選擇' }));
  await waitFor(() => expect(global.fetch.mock.calls.some(([, o]) => o?.method === 'PUT')).toBe(true));
  const put = global.fetch.mock.calls.find(([, o]) => o?.method === 'PUT');
  expect(put[0]).toBe(`/fantasy/trend/${WEEK}/picks`);
  expect(JSON.parse(put[1].body)).toEqual({ ids: [1, 2] });
});

test('after the lock, picks show their games and signed form change', async () => {
  week = lockedWeek;
  render(<App />);
  expect(await screen.findByText('我的球員')).toBeInTheDocument();
  expect(screen.getAllByText('+5.7').length).toBeGreaterThan(0);
  expect(screen.getAllByText('−2.5').length).toBeGreaterThan(0);
  expect(screen.getByText('未上場（不計）')).toBeInTheDocument();
  expect(screen.getByText('被選次數：Hot Guy ×1')).toBeInTheDocument();
});

test('#/trend opens next week once this week is locked and the viewer has no picks', async () => {
  const NEXT = '2026-12-14';
  window.location.hash = '#/trend';
  const fetch = global.fetch;
  global.fetch = jest.fn((url, options) => {
    if (url === `/fantasy/trend/${WEEK}`) return fetch(url, options).then(() => (
      { ok: true, status: 200, json: () => Promise.resolve({ ...base, locked: true, entries: [], mine: null }) }));
    if (url === `/fantasy/trend/${NEXT}`) return Promise.resolve(
      { ok: true, status: 200, json: () => Promise.resolve({ ...base, week: NEXT, locked: false, entries: [], mine: null }) });
    if (url === `/fantasy/trend/${NEXT}/pool`) return Promise.resolve(
      { ok: true, status: 200, json: () => Promise.resolve({ ...pool, week: NEXT }) });
    return fetch(url, options);
  });
  render(<App />);
  expect(await screen.findByText('Hot Guy')).toBeInTheDocument();
  expect(global.fetch.mock.calls.some(([u]) => u === `/fantasy/trend/${NEXT}/pool`)).toBe(true);
  expect(screen.getByRole('button', { name: '下週' })).toBeInTheDocument();
});

test('this week stays shown after the lock when the viewer has picks', async () => {
  week = lockedWeek;
  window.location.hash = '#/trend';
  render(<App />);
  expect(await screen.findByText('我的球員')).toBeInTheDocument();
  expect(global.fetch.mock.calls.some(([u]) => u === '/fantasy/trend/2026-12-14')).toBe(false);
});
