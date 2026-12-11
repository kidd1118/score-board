import { useCallback, useEffect, useState } from 'react';

// Tells people when the site changed: a new deploy while the page is open, and
// what's new (public/changelog.json, newest entry first). The id of the newest
// entry someone has seen is kept in this browser.
const SEEN_KEY = 'nba-seen-update';
// The deployed bundle someone chose not to reload for yet; that deploy isn't announced again.
const SKIPPED_KEY = 'nba-skipped-build';
const CHECK_EVERY = 5 * 60 * 1000;
// Someone who has never seen a note gets only the newest one, and only while it's recent.
const NEW_VISITOR_DAYS = 14;
const MAIN_SCRIPT = /\/static\/js\/main\.\w+\.js/;
const base = process.env.PUBLIC_URL || '';

function read(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage blocked: the note shows again next time
  }
}

export function unseenEntries(entries, seen, today = new Date()) {
  if (!Array.isArray(entries)) return [];
  const valid = entries.filter((e) => e && e.id && Array.isArray(e.items));
  const index = seen ? valid.findIndex((e) => e.id === seen) : -1;
  if (index >= 0) return valid.slice(0, index);
  const newest = valid[0];
  if (!newest) return [];
  const age = (today - new Date(`${newest.date}T00:00:00`)) / 86_400_000;
  return age <= NEW_VISITOR_DAYS ? [newest] : [];
}

// The main bundle this page runs, e.g. "/static/js/main.1a2b3c.js"; null in development.
function loadedScript() {
  const src = document.querySelector('script[src*="/static/js/main."]')?.getAttribute('src') || '';
  return src.match(MAIN_SCRIPT)?.[0] || null;
}

async function deployedScript() {
  const res = await fetch(`${base}/`, { cache: 'no-store' });
  if (!res.ok) return null;
  return (await res.text()).match(MAIN_SCRIPT)?.[0] || null;
}

export default function UpdateNotice() {
  const [notes, setNotes] = useState([]);
  const [stale, setStale] = useState(false);

  const loadNotes = useCallback(async () => {
    try {
      const res = await fetch(`${base}/changelog.json`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      setNotes(unseenEntries(data?.entries, read(SEEN_KEY)));
    } catch {
      // no notes this time
    }
  }, []);

  useEffect(() => {
    loadNotes();
  }, [loadNotes]);

  useEffect(() => {
    const current = loadedScript();
    if (!current || stale) return undefined;
    const check = async () => {
      try {
        const deployed = await deployedScript();
        if (deployed && deployed !== current && deployed !== read(SKIPPED_KEY)) {
          setStale(deployed);
          loadNotes();
        }
      } catch {
        // offline or the server is restarting: try again later
      }
    };
    const onVisible = () => document.visibilityState === 'visible' && check();
    const timer = setInterval(check, CHECK_EVERY);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [stale, loadNotes]);

  if (!stale && notes.length === 0) return null;

  const markSeen = () => notes[0] && write(SEEN_KEY, notes[0].id);
  const dismiss = () => {
    markSeen();
    if (stale) write(SKIPPED_KEY, stale);
    setNotes([]);
    setStale(false);
  };
  const reload = () => {
    markSeen();
    window.location.reload();
  };

  return (
    <section className="update-notice" role="status" aria-label="網站更新">
      <div className="update-notice-body">
        <strong>{stale ? '網站已更新，重新整理即可使用新版' : '網站更新'}</strong>
        {notes.map((entry) => (
          <div key={entry.id} className="update-entry">
            <div className="update-entry-title">
              {entry.title} <span className="meta">{entry.date}</span>
            </div>
            <ul>
              {entry.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="update-notice-actions">
        {stale && (
          <button type="button" className="primary-button" onClick={reload}>
            重新整理
          </button>
        )}
        <button type="button" onClick={dismiss}>
          {stale ? '稍後' : '知道了'}
        </button>
      </div>
    </section>
  );
}
