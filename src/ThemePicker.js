import { useState } from 'react';

// The site's three dark looks. public/index.html applies the saved one before
// the first paint; this picker changes it and remembers it in localStorage.
export const LOOKS = [
  { id: 'a', name: '球場燈光', bg: '#0a1020', accent: '#ff8a3d' },
  { id: 'b', name: '轉播字卡', bg: '#070708', accent: '#d71a32' },
  { id: 'c', name: '木地板夜', bg: '#140f0b', accent: '#e8a64f' },
];
export const DEFAULT_LOOK = 'a';
const KEY = 'nba-look';

export function savedLook() {
  try {
    const look = localStorage.getItem(KEY);
    return LOOKS.some((l) => l.id === look) ? look : DEFAULT_LOOK;
  } catch {
    return DEFAULT_LOOK;
  }
}

export function applyLook(id) {
  const look = LOOKS.find((l) => l.id === id) || LOOKS[0];
  document.documentElement.dataset.look = look.id;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', look.bg);
}

export default function ThemePicker() {
  const [look, setLook] = useState(() => {
    const id = savedLook();
    applyLook(id);
    return id;
  });

  const choose = (id) => {
    setLook(id);
    applyLook(id);
    try {
      localStorage.setItem(KEY, id);
    } catch {
      // private mode: the look still changes for this visit
    }
  };

  return (
    <fieldset className="look-picker">
      <legend>主題</legend>
      {LOOKS.map((l) => (
        <button
          key={l.id}
          type="button"
          aria-pressed={look === l.id}
          aria-label={`主題：${l.name}`}
          title={l.name}
          style={{ '--swatch-bg': l.bg, '--swatch-accent': l.accent }}
          onClick={() => choose(l.id)}
        />
      ))}
    </fieldset>
  );
}
