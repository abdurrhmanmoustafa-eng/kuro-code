import React, { useEffect, useState } from 'react';
import { Bot, Check, ChevronDown, Sparkles, Users } from '../icons.js';
import { api } from '../api.js';
import { usePopover } from './Pickers.jsx';

export const SUBAGENTS_DEFAULT = { on: true, agents: [], skills: [] };

// One pickable row: a kind of sub agent, or a skill.
function Row({ icon: Icon, item, on, onClick }) {
  return (
    <button className={`pop-item ${on ? 'active' : ''}`} onClick={onClick} role="checkbox" aria-checked={on} title={item.description}>
      <Icon size={14} />
      <span className="pi-main">
        <span className="ellip">{item.name}</span>
        {item.description && <span className="pi-desc clip">{item.description}</span>}
      </span>
      <span className={`pick-box ${on ? 'on' : ''}`}>{on && <Check size={11} strokeWidth={2.6} />}</span>
    </button>
  );
}

function Group({ title, all, picked, onPick, icon, empty }) {
  // Picked ones that are not available in this project stay out of the count.
  const here = all.filter((x) => picked.includes(x.name)).length;
  return (
    <>
      <div className="pop-group">
        <span>{title}</span>
        {here ? (
          <button onClick={() => onPick([])} title="Let Kuro Code choose">
            {here} picked · Clear
          </button>
        ) : (
          <span>Automatic</span>
        )}
      </div>
      {all.map((x) => (
        <Row key={x.name} icon={icon} item={x} on={picked.includes(x.name)} onClick={() => onPick(picked.includes(x.name) ? picked.filter((n) => n !== x.name) : [...picked, x.name])} />
      ))}
      {!all.length && <div className="tiny sub-empty">{empty}</div>}
    </>
  );
}

/** The Sub agents switch next to the message box, with a menu for which ones and which skills. */
export default function SubagentPicker({ value, onChange, projectDir, onOpenSettings }) {
  const p = usePopover();
  const [agents, setAgents] = useState([]);
  const [skills, setSkills] = useState([]);
  const [q, setQ] = useState('');
  useEffect(() => {
    if (!p.open) return setQ('');
    api.invoke('agents:list', projectDir).then(setAgents).catch(() => {});
    api.invoke('skills:list', projectDir).then(setSkills).catch(() => {});
  }, [p.open, projectDir]);
  const v = { ...SUBAGENTS_DEFAULT, ...value };
  const set = (patch) => onChange({ ...v, ...patch });
  const ql = q.trim().toLowerCase();
  const match = (x) => !ql || x.name.toLowerCase().includes(ql) || (x.description || '').toLowerCase().includes(ql);
  // Picked ones first, so a long list never hides them.
  const order = (list, picked) => [...list].filter(match).sort((a, b) => picked.includes(b.name) - picked.includes(a.name));
  const picks = v.agents.length + v.skills.length;
  const go = (tab) => {
    p.setOpen(false);
    onOpenSettings(tab);
  };
  return (
    <div ref={p.ref} className={`sub-pick ${v.on ? 'on' : ''}`}>
      <button
        className="pill-btn sub-switch"
        role="switch"
        aria-checked={v.on}
        onClick={() => set({ on: !v.on })}
        title={v.on ? 'Sub agents are on: tasks are split between them when that is faster. Click to turn off.' : 'Sub agents are off: one agent does everything. Click to turn on.'}
      >
        <Users size={14} />
        <span>Sub agents</span>
        <span className="mini-toggle" />
      </button>
      <button className={`pill-btn sub-more ${p.open ? 'open' : ''}`} onClick={() => p.setOpen(!p.open)} title="Choose sub agents and skills" aria-label="Choose sub agents and skills">
        {v.on && picks > 0 && <span className="sub-count">{picks}</span>}
        <ChevronDown size={13} />
      </button>
      {p.open && (
        <div className="popover sub-pop">
          <div className="sub-head">
            <div>
              <div className="eo-title">Sub agents</div>
              <div className="eo-desc">{v.on ? 'Tasks are split between sub agents that work at the same time, when that is faster. They use extra tokens.' : 'One agent does everything itself.'}</div>
            </div>
            <button className={`toggle ${v.on ? 'on' : ''}`} onClick={() => set({ on: !v.on })} aria-pressed={v.on} aria-label="Use sub agents" />
          </div>
          {v.on && (
            <>
              {agents.length + skills.length > 8 && <input className="pop-search" placeholder="Search sub agents and skills" value={q} onChange={(e) => setQ(e.target.value)} />}
              <div className="pop-list">
                <Group title="Sub agents to use" icon={Bot} all={order(agents, v.agents)} picked={v.agents} onPick={(x) => set({ agents: x })} empty="No match" />
                <Group title="Skills they work with" icon={Sparkles} all={order(skills, v.skills)} picked={v.skills} onPick={(x) => set({ skills: x })} empty={ql ? 'No match' : 'No skills yet'} />
              </div>
              <div className="sub-foot">
                <button onClick={() => go('agents')}>New sub agent</button>
                <button onClick={() => go('skills')}>New skill</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
