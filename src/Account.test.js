import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';

const TOKEN = 'amy-token';
const NEW_TOKEN = 'amy-new-token';

const profile = {
  player: 'Amy',
  standing: { rank: 1, total: 540, days: 3, average: 180, best: 220, wins: 2 },
  entrants: 4,
  badges: ['champion'],
  badgeDefs: [
    { id: 'champion', icon: '👑', name: '單日冠軍', description: '拿過單日第一' },
    { id: 'club300', icon: '💯', name: '300 分俱樂部', description: '單日 300 分' },
  ],
  favorites: [{ id: 1, name: 'Luka Doncic', team: 'LAL', count: 3, average: 72.5 }],
  history: [
    { date: '2026-11-24', total: 150, final: false, rank: 2, entrants: 4, players: 6, picks: null },
    {
      date: '2026-11-23',
      total: 220,
      final: true,
      rank: 1,
      entrants: 4,
      players: 6,
      picks: [{ slot: 'PG', id: 1, name: 'Luka Doncic', team: 'LAL', points: 88 }],
    },
  ],
};

const overview = {
  counts: { users: 2, lineups: 5, days: 3 },
  database: { file: 'fantasy.db', size: 49152 },
  backups: [{ name: 'fantasy-20261129-173854.db', size: 49152, time: 1795000000 }],
  prefetch: { enabled: true, lastRound: '2026-11-30T10:35:06+0800', lastError: null, liveGames: 2, boxScores: 2, rounds: 10, failing: {} },
};

let users;

function respond(url, options = {}) {
  const token = options.headers?.['X-Fantasy-Token'];
  const admin = options.headers?.['X-Admin-Password'];
  const body = options.body ? JSON.parse(options.body) : null;
  if (url === '/games/') return { date: '2026-11-23', source: 'live', games: [] };
  if (url === '/fantasy/login') {
    return body.name === 'Amy' && body.pin === '246810'
      ? { name: 'Amy', token: TOKEN }
      : [401, { detail: 'PIN 碼不正確（還可以再試 4 次）' }];
  }
  if (url === '/fantasy/me/pin') return { hasPin: !!body.pin };
  if (url === '/fantasy/me/token') return { token: NEW_TOKEN };
  if (url === '/fantasy/me') {
    if (token === TOKEN || token === NEW_TOKEN) return { name: 'Amy', hasPin: false };
    return [401, { detail: 'bad token' }];
  }
  if (url === '/fantasy/players/Amy/profile') return profile;
  if (url.startsWith('/admin/')) {
    if (admin !== 'secret') return [401, { detail: '管理密碼不正確' }];
    if (url === '/admin/overview') return overview;
    if (url === '/admin/users') return { users };
    if (url === '/admin/users/test123/merge') {
      const plan = {
        source: 'test123',
        target: body.into,
        moved: ['2026-11-21'],
        conflicts: [{ date: '2026-11-22', keep: 120, drop: 200 }],
      };
      if (body.dryRun) return { ...plan, dryRun: true };
      users = users.filter((u) => u.name !== 'test123');
      return { ...plan, dryRun: false, backup: 'fantasy-20261201-093558.db' };
    }
    if (options.method === 'DELETE') {
      users = users.filter((u) => `/admin/users/${encodeURIComponent(u.name)}` !== url);
      return { deleted: true };
    }
  }
  if (url === '/fantasy/salary') return { cap: 1, season: '2026-27', unlisted: 1 };
  if (url.startsWith('/fantasy/leaderboard')) return { period: null, entries: [], badges: [] };
  if (url.startsWith('/fantasy/history/')) return { history: [] };
  if (url.endsWith('/leaderboard')) return { date: '2026-11-23', entries: [] };
  if (url.endsWith('/top')) return { date: '2026-11-23', games: 0, started: 0, live: false, players: [] };
  return { date: '2026-11-23', player: 'Amy', slots: [], total: 0, final: false, salary: { used: 0, cap: 1, left: 1 } };
}

beforeEach(() => {
  users = [
    { name: 'Amy', days: 3, lastDate: '2026-11-24', claimed: true, hasPin: true },
    { name: 'test123', days: 0, lastDate: null, claimed: true, hasPin: false },
  ];
  global.fetch = jest.fn((url, options) => {
    const result = respond(url, options);
    const [status, body] = Array.isArray(result) ? result : [200, result];
    return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
  });
});

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.location.hash = '';
  jest.restoreAllMocks();
});

const meCalls = () => global.fetch.mock.calls.filter(([url]) => url === '/fantasy/me');

test('opening a login link signs this device in and drops the token from the URL', async () => {
  window.location.hash = `#/login/${TOKEN}`;
  render(<App />);
  expect(await screen.findByText('Amy', { selector: 'strong' })).toBeInTheDocument();
  expect(localStorage.getItem('fantasy-token')).toBe(TOKEN);
  expect(window.location.hash).toBe('#/fantasy');
  expect(meCalls()[0][1].headers['X-Fantasy-Token']).toBe(TOKEN);
});

test('a player signs in with nickname and PIN', async () => {
  window.location.hash = '#/fantasy';
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: /用暱稱和 PIN 碼登入/ }));
  fireEvent.change(screen.getByLabelText('暱稱'), { target: { value: 'Amy' } });
  fireEvent.change(screen.getByLabelText('PIN 碼'), { target: { value: '000000' } });
  fireEvent.click(screen.getByRole('button', { name: '登入' }));
  expect(await screen.findByText('PIN 碼不正確（還可以再試 4 次）')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('PIN 碼'), { target: { value: '246810' } });
  fireEvent.click(screen.getByRole('button', { name: '登入' }));
  expect(await screen.findByText('Amy', { selector: 'strong' })).toBeInTheDocument();
  expect(localStorage.getItem('fantasy-token')).toBe(TOKEN);
});

test('a pasted login link works in the sign-in form', async () => {
  window.location.hash = '#/fantasy';
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: '用登入連結或金鑰登入' }));
  fireEvent.change(screen.getByLabelText('登入連結或金鑰'), {
    target: { value: `https://example.ts.net/#/login/${TOKEN}` },
  });
  fireEvent.click(screen.getByRole('button', { name: '登入' }));
  expect(await screen.findByText('Amy', { selector: 'strong' })).toBeInTheDocument();
  expect(localStorage.getItem('fantasy-token')).toBe(TOKEN);
});

test('the account bar offers a login link, a PIN and resetting the key', async () => {
  localStorage.setItem('fantasy-token', TOKEN);
  window.location.hash = '#/fantasy';
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: /換裝置登入/ }));
  expect(screen.getByLabelText('登入連結').value).toMatch(new RegExp(`#/login/${TOKEN}$`));

  fireEvent.change(screen.getByLabelText('PIN 碼'), { target: { value: '246810' } });
  fireEvent.click(screen.getByRole('button', { name: '設定' }));
  expect(await screen.findByText(/PIN 碼已設定/)).toBeInTheDocument();
  expect(screen.getByText('已設定')).toBeInTheDocument();
  const pinCall = global.fetch.mock.calls.find(([url]) => url === '/fantasy/me/pin');
  expect(JSON.parse(pinCall[1].body)).toEqual({ pin: '246810' });

  jest.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: '重設金鑰' }));
  await waitFor(() => expect(localStorage.getItem('fantasy-token')).toBe(NEW_TOKEN));
  expect(await screen.findByText(/已重設金鑰/)).toBeInTheDocument();
  expect(screen.getByLabelText('登入連結').value).toMatch(/#\/login\/amy-new-token$/);
});

test('a player profile shows standing, badges, favourites and settled lineups only', async () => {
  window.location.hash = '#/profile/Amy';
  render(<App />);
  expect(await screen.findByRole('heading', { name: 'Amy' })).toBeInTheDocument();
  expect(await screen.findByText('總排行名次')).toBeInTheDocument();
  expect(screen.getByText('總排行名次').previousSibling).toHaveTextContent('1 / 4');
  expect(screen.getByText('180.0')).toBeInTheDocument();
  expect(screen.getByText('單日冠軍', { selector: 'strong' })).toBeInTheDocument();
  expect(screen.queryByText('300 分俱樂部')).not.toBeInTheDocument();
  expect(screen.getByText('3 次')).toBeInTheDocument();

  const history = screen.getByRole('heading', { name: '歷史陣容' }).closest('section');
  expect(within(history).getByText('結算後公開（6 / 6 位球員）')).toBeInTheDocument();
  expect(within(history).getByText('88')).toBeInTheDocument();
  expect(within(history).getByRole('link', { name: '2026-11-23' })).toHaveAttribute('href', '#/fantasy/2026-11-23');
  expect(screen.getByRole('link', { name: 'Daily Fantasy' })).toHaveClass('active');
});

test('the admin page asks for the password, then manages players', async () => {
  window.location.hash = '#/admin';
  render(<App />);
  fireEvent.change(screen.getByLabelText('管理密碼'), { target: { value: 'wrong' } });
  fireEvent.click(screen.getByRole('button', { name: '進入' }));
  expect(await screen.findByText('管理密碼不正確')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('管理密碼'), { target: { value: 'secret' } });
  fireEvent.click(screen.getByRole('button', { name: '進入' }));
  expect(await screen.findByText('NBA 預先抓取正常')).toBeInTheDocument();
  expect(screen.getByText('玩家（2）')).toBeInTheDocument();
  expect(screen.getByText('fantasy-20261129-173854.db')).toBeInTheDocument();

  jest.spyOn(window, 'confirm').mockReturnValue(true);
  const row = screen.getByRole('link', { name: 'test123' }).closest('tr');
  fireEvent.click(within(row).getByRole('button', { name: '刪除' }));
  expect(await screen.findByText('已刪除「test123」')).toBeInTheDocument();
  expect(await screen.findByText('玩家（1）')).toBeInTheDocument();
});

test('the admin page previews and merges a duplicate account into a main one', async () => {
  sessionStorage.setItem('admin-password', 'secret');
  window.location.hash = '#/admin';
  render(<App />);
  const row = (await screen.findByRole('link', { name: 'test123' })).closest('tr');
  fireEvent.click(within(row).getByRole('button', { name: '合併到…' }));
  fireEvent.change(within(row).getByLabelText('test123 要合併到的主帳號'), { target: { value: 'Amy' } });
  fireEvent.click(within(row).getByRole('button', { name: '預覽' }));

  expect(await within(row).findByText('1 天的陣容會搬到「Amy」：2026-11-21')).toBeInTheDocument();
  expect(within(row).getByText('2026-11-22：保留 120 分，捨棄 200 分')).toBeInTheDocument();
  const preview = global.fetch.mock.calls.find(([url]) => url === '/admin/users/test123/merge');
  expect(JSON.parse(preview[1].body)).toEqual({ into: 'Amy', dryRun: true });

  jest.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(within(row).getByRole('button', { name: '確認合併' }));
  expect(await screen.findByText(/已把「test123」合併到「Amy」：搬了 1 天，捨棄 1 天重複的陣容/)).toBeInTheDocument();
  expect(await screen.findByText('玩家（1）')).toBeInTheDocument();
});
