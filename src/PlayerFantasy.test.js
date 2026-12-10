import { render, screen } from '@testing-library/react';
import PlayerFantasy from './PlayerFantasy';

const card = {
  season: '2026-27', gp: 3, average: 40, recent: { games: 3, average: 40 }, best: { date: '2026-12-05', points: 52 },
  games: [{ date: '2026-12-01', points: 30 }, { date: '2026-12-03', points: 38 }, { date: '2026-12-05', points: 52 }],
  salary: { date: '2026-12-10', base: 7520000, listed: true, price: 27000000, adjustment: 19480000, expected: 45, pricing: 'fixed' },
};

afterEach(() => jest.restoreAllMocks());

test('shows fantasy averages, today\'s price and each game', async () => {
  global.fetch = jest.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(card) }));
  render(<PlayerFantasy playerId={1} />);
  expect(await screen.findByText('Daily Fantasy · 2026-27 球季')).toBeInTheDocument();
  expect(global.fetch).toHaveBeenCalledWith('/player/1/fantasy');
  expect(screen.getByText('最高單場（12/5）')).toBeInTheDocument();
  expect(screen.getByText(/預期積分 45/)).toBeInTheDocument();
  expect(screen.getByText('▲$19.48M')).toBeInTheDocument();
  expect(screen.getByTitle('12/3：38 分')).toBeInTheDocument();
  expect(screen.getByText(/最近 5 場：12\/5 52 分、12\/3 38 分、12\/1 30 分/)).toBeInTheDocument();
});

test('hidden for a player without games this season', async () => {
  global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ detail: '這位球員本季還沒出賽' }) }));
  const { container } = render(<PlayerFantasy playerId={2} />);
  await new Promise((r) => setTimeout(r, 0));
  expect(container).toBeEmptyDOMElement();
});
