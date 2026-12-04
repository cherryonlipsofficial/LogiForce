import { useMemo, useState } from 'react';
import Toggle from './Toggle';

/**
 * The permission grid: one row per permission, grouped by module, with a
 * module-wide switch. Used for the platform role templates and for one
 * company's own versions of them. `mutedModules`: modules shown with a note
 * (e.g. switched off for the company), still editable.
 */
export default function PermissionGrid({ byModule, selected, onChange, readOnly, filter, mutedModules = [] }) {
  const [collapsed, setCollapsed] = useState({});
  const q = (filter || '').toLowerCase();

  const modules = useMemo(() => Object.entries(byModule || {}).map(([mod, perms]) => ({
    mod,
    all: perms,
    shown: q
      ? perms.filter((p) => [p.key, p.label, p.description, mod].some((s) => (s || '').toLowerCase().includes(q)))
      : perms,
  })).filter((m) => m.shown.length > 0), [byModule, q]);

  const setMany = (keys, on) => {
    const next = new Set(selected);
    for (const k of keys) (on ? next.add(k) : next.delete(k));
    onChange([...next]);
  };

  return (
    <div>
      {modules.map(({ mod, all, shown }) => {
        const granted = all.filter((p) => selected.includes(p.key)).length;
        const allOn = granted === all.length;
        const someOn = granted > 0 && !allOn;
        const isCollapsed = !q && collapsed[mod]; // filtering shows every match
        return (
          <div key={mod} style={{ marginBottom: 2 }}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px',
              background: 'var(--surface2)', borderRadius: 8, userSelect: 'none',
            }}>
              <button
                type="button"
                onClick={() => setCollapsed((c) => ({ ...c, [mod]: !c[mod] }))}
                style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10, flex: 1, color: 'inherit', textAlign: 'left' }}
              >
                <span style={{ fontSize: 10, color: 'var(--text3)', transform: isCollapsed ? 'rotate(-90deg)' : 'none', transition: 'transform .15s' }}>▼</span>
                <span style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text2)' }}>{mod}</span>
                {mutedModules.includes(mod) && <span style={{ fontSize: 10, color: 'var(--text3)' }}>module off: not given yet</span>}
              </button>
              <button
                type="button"
                disabled={readOnly}
                title={allOn ? `Turn off all ${mod} permissions` : `Turn on all ${mod} permissions`}
                onClick={() => setMany(all.map((p) => p.key), !allOn)}
                style={{
                  width: 16, height: 16, borderRadius: 4, boxSizing: 'border-box', padding: 0,
                  border: `2px solid ${allOn || someOn ? '#4f8ef7' : 'var(--text3)'}`,
                  background: allOn ? '#4f8ef7' : 'transparent', color: '#fff', fontSize: 10, lineHeight: 1,
                  cursor: readOnly ? 'default' : 'pointer',
                }}
              >
                {allOn ? '✓' : someOn ? '—' : ''}
              </button>
              <span style={{ fontSize: 11, color: 'var(--text3)', minWidth: 44, textAlign: 'right' }}>{granted} / {all.length}</span>
            </div>
            {!isCollapsed && shown.map((p) => {
              const on = selected.includes(p.key);
              return (
                <div key={p.key} style={{
                  display: 'flex', alignItems: 'center', gap: 12, padding: '8px 12px 8px 38px',
                  borderBottom: '1px solid var(--border)', opacity: on ? 1 : 0.6,
                }}>
                  <Toggle on={on} disabled={readOnly} label={p.label} onChange={(v) => setMany([p.key], v)} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13 }}>{p.label}</div>
                    {p.description && <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 1 }}>{p.description}</div>}
                  </div>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', flexShrink: 0 }}>{p.key}</span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
