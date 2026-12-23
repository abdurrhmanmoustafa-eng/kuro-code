import React from 'react';
import { CircleCheck, CircleStop, Clock, LoaderCircle, TriangleAlert } from '../icons.js';
import { FILTER, stamp } from '../components/FilterChip.jsx';

export function ago(ts) {
  const d = Date.now() - ts;
  if (d < 45000) return 'just now';
  if (d < 3600000) return `${Math.max(1, Math.round(d / 60000))} min ago`;
  if (d < 86400000) return `${Math.round(d / 3600000)} h ago`;
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export const When = ({ at }) => (
  <time className="tm-when" title={stamp(at)}>
    {ago(at)}
  </time>
);

// Two people, two fixed tints, so "who" can be read without reading.
export function people(team) {
  const m = new Map(team.members.map((p, i) => [p.id, { ...p, tint: i % 2 }]));
  return {
    get: (id) => m.get(id),
    name: (id) => (id === team.me.id ? 'You' : m.has(id) ? m.get(id).name : 'The model filter'),
    active: [...m.values()].filter((p) => !p.removed),
  };
}

export function Avatar({ person, size = 22 }) {
  if (!person) return null;
  return (
    <span className={`tm-avatar t${person.tint}`} style={{ width: size, height: size, fontSize: size * 0.45 }} aria-hidden="true">
      {person.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

// The two names on everything: who asked for it, and who it ran as.
export function Who({ who, by, as }) {
  return (
    <span className="tm-who">
      <span>
        <i>Requested by</i> <Avatar person={who.get(by)} size={16} /> {who.name(by)}
      </span>
      <span className={by !== as ? 'other' : ''}>
        <i>Executed as</i> <Avatar person={who.get(as)} size={16} /> {who.name(as)}
      </span>
    </span>
  );
}

export const STATUS = {
  queued: { label: 'Waiting', icon: Clock, cls: 'off' },
  running: { label: 'Running', icon: LoaderCircle, cls: 'run' },
  done: { label: 'Done', icon: CircleCheck, cls: 'ok' },
  failed: { label: 'Failed', icon: TriangleAlert, cls: 'err' },
  cancelled: { label: 'Stopped', icon: CircleStop, cls: 'off' },
  skipped: { label: 'Skipped', icon: Clock, cls: 'off' },
};

export function StatusIcon({ status, size = 16 }) {
  const s = STATUS[status] || STATUS.queued;
  const I = s.icon;
  return <I size={size} className={`tm-st ${s.cls} ${status === 'running' ? 'spin' : ''}`} trigger="none" aria-label={s.label} />;
}

export function FilterBadge({ status }) {
  const f = FILTER[status] || FILTER.unknown;
  return (
    <span className={`tm-filter ${f.cls}`} title="What the model filter saw while this ran">
      <span className={`fdot ${f.cls}`} /> Filter: {f.label.toLowerCase()}
    </span>
  );
}

export const KEY_LABEL = { individual: 'own key', shared: 'shared key', app: 'their own Kuro Code' };
