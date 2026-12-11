import { act, fireEvent, render, screen } from '@testing-library/react';
import UpdateNotice, { unseenEntries } from './UpdateNotice';

const entries = [
  { id: 'b', date: '2026-12-01', title: '積分規則調整', items: ['助攻 ×3'] },
  { id: 'a', date: '2026-11-20', title: '舊公告', items: ['舊的'] },
];

function mockFetch(html = '') {
  global.fetch = jest.fn((url) => {
    if (url.endsWith('/changelog.json')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ entries }) });
    }
    return Promise.resolve({ ok: true, text: () => Promise.resolve(html) });
  });
}

afterEach(() => {
  localStorage.clear();
  document.querySelectorAll('script[data-test]').forEach((s) => s.remove());
  jest.useRealTimers();
});

test('picks the entries newer than the last one seen', () => {
  const today = new Date('2026-12-02T12:00:00');
  expect(unseenEntries(entries, 'a', today).map((e) => e.id)).toEqual(['b']);
  expect(unseenEntries(entries, 'b', today)).toEqual([]);
  // a first visit sees only the newest, and only while it's recent
  expect(unseenEntries(entries, null, today).map((e) => e.id)).toEqual(['b']);
  expect(unseenEntries(entries, null, new Date('2027-01-30T00:00:00'))).toEqual([]);
  expect(unseenEntries(undefined, null, today)).toEqual([]);
});

test('shows unseen notes until dismissed', async () => {
  localStorage.setItem('nba-seen-update', 'a');
  mockFetch();
  render(<UpdateNotice />);
  expect(await screen.findByText('助攻 ×3')).toBeInTheDocument();
  expect(screen.queryByText('舊的')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('知道了'));
  expect(screen.queryByText('助攻 ×3')).not.toBeInTheDocument();
  expect(localStorage.getItem('nba-seen-update')).toBe('b');
});

test('asks to reload when a new build is deployed', async () => {
  jest.useFakeTimers();
  localStorage.setItem('nba-seen-update', 'b');
  const script = document.createElement('script');
  script.setAttribute('src', '/static/js/main.aaa111.js');
  script.dataset.test = '1';
  document.head.appendChild(script);
  mockFetch('<script defer src="/static/js/main.bbb222.js"></script>');
  render(<UpdateNotice />);
  await act(async () => {
    jest.advanceTimersByTime(5 * 60 * 1000);
  });
  expect(await screen.findByText('網站已更新，重新整理即可使用新版')).toBeInTheDocument();
  expect(screen.getByText('重新整理')).toBeInTheDocument();
});

test('a deploy put off with 稍後 is not announced again', async () => {
  jest.useFakeTimers();
  localStorage.setItem('nba-seen-update', 'b');
  const script = document.createElement('script');
  script.setAttribute('src', '/static/js/main.aaa111.js');
  script.dataset.test = '1';
  document.head.appendChild(script);
  mockFetch('<script defer src="/static/js/main.bbb222.js"></script>');
  render(<UpdateNotice />);
  await act(async () => {
    jest.advanceTimersByTime(5 * 60 * 1000);
  });
  fireEvent.click(await screen.findByText('稍後'));
  expect(screen.queryByText('網站已更新，重新整理即可使用新版')).not.toBeInTheDocument();
  expect(localStorage.getItem('nba-skipped-build')).toBe('/static/js/main.bbb222.js');
  await act(async () => {
    jest.advanceTimersByTime(10 * 60 * 1000);
  });
  expect(screen.queryByText('網站已更新，重新整理即可使用新版')).not.toBeInTheDocument();
});
