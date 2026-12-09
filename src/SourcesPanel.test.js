import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SourcesPanel from './SourcesPanel';

const source = (name, label, extra = {}) => ({
  name, label, enabled: true, state: 'ok', requestsLastHour: 12, blockedForSeconds: 0, pauseSeconds: 0,
  lastOk: Date.now() / 1000 - 30, lastError: null, uses: `${label} 的用途`, ...extra,
});
const view = (over = {}) => ({
  sources: [
    source('espn', 'ESPN', { state: 'blocked', blockedForSeconds: 600, pauseSeconds: 900,
      lastError: { time: Date.now() / 1000 - 120, message: '拒絕連線（HTTP 403）' } }),
    source('cdn.nba.com', 'NBA cdn.nba.com'),
    source('stats.nba.com', 'NBA stats.nba.com'),
  ],
  settings: { enabled: { espn: true, 'cdn.nba.com': true, 'stats.nba.com': true },
    intervals: { liveInterval: 60, idleInterval: 60, liveBoxInterval: 60, espnLiveTtl: 30 } },
  intervals: [
    { key: 'liveInterval', default: 60, min: 30, max: 600, label: '有比賽進行時，比分看板多久刷新一次' },
    { key: 'idleInterval', default: 60, min: 30, max: 1800, label: '沒有比賽進行時，背景多久檢查一次' },
    { key: 'liveBoxInterval', default: 60, min: 30, max: 1800, label: '進行中比賽的 box score，每場多久抓一次' },
    { key: 'espnLiveTtl', default: 30, min: 15, max: 600, label: 'ESPN 比分多久重抓一次' },
  ],
  prefetch: { enabled: true, lastRound: '2026-12-09T01:00:00+0000' },
  ...over,
});

test('shows each source and sends switches, pauses, resumes and timing', async () => {
  const call = jest.fn(() => Promise.resolve(view()));
  const onNotice = jest.fn();
  render(<SourcesPanel call={call} onNotice={onNotice} />);

  expect(await screen.findByText('被擋，自動暫停中，10 分鐘後恢復')).toBeInTheDocument();
  expect(screen.getByText('拒絕連線（HTTP 403）（2 分鐘前）')).toBeInTheDocument();
  expect(screen.getAllByText('正常')).toHaveLength(2);

  fireEvent.click(screen.getByRole('button', { name: '立即恢復' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('/admin/sources/espn/resume', { method: 'POST' }));

  fireEvent.change(screen.getByLabelText('NBA cdn.nba.com 暫停分鐘數'), { target: { value: '45' } });
  fireEvent.click(screen.getAllByRole('button', { name: '暫停' })[0]);
  await waitFor(() => expect(call).toHaveBeenCalledWith('/admin/sources/cdn.nba.com/pause', expect.objectContaining({ method: 'POST', body: '{"minutes":45}' })));

  fireEvent.click(screen.getAllByLabelText('啟用')[2]);
  await waitFor(() => expect(call).toHaveBeenCalledWith('/admin/sources/settings',
    expect.objectContaining({ method: 'PUT', body: '{"enabled":{"stats.nba.com":false}}' })));
  await waitFor(() => expect(onNotice).toHaveBeenCalledWith('NBA stats.nba.com 已停用'));

  fireEvent.change(screen.getByLabelText('ESPN 比分多久重抓一次'), { target: { value: '45' } });
  fireEvent.click(screen.getByRole('button', { name: '儲存' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('/admin/sources/settings', expect.objectContaining({
    body: '{"intervals":{"liveInterval":60,"idleInterval":60,"liveBoxInterval":60,"espnLiveTtl":45}}' })));
  expect(onNotice).toHaveBeenCalledWith('刷新時間已儲存');
});
