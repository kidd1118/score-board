import { fireEvent, render, screen } from '@testing-library/react';
import ThemePicker from './ThemePicker';

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.look;
});

test('defaults to 球場燈光 and remembers another choice', () => {
  render(<ThemePicker />);
  expect(document.documentElement.dataset.look).toBe('a');
  expect(screen.getByRole('button', { name: '主題：球場燈光' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: '主題：木地板夜' }));
  expect(document.documentElement.dataset.look).toBe('c');
  expect(localStorage.getItem('nba-look')).toBe('c');
  expect(screen.getByRole('button', { name: '主題：木地板夜' })).toHaveAttribute('aria-pressed', 'true');
});

test('ignores an unknown saved look', () => {
  localStorage.setItem('nba-look', 'zzz');
  render(<ThemePicker />);
  expect(document.documentElement.dataset.look).toBe('a');
});
