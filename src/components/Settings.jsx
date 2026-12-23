import React, { useEffect, useState } from 'react';
import { Smartphone, Coins, KeyRound, Sliders as SlidersHorizontal, Mic, Sparkles, Puzzle, Plug, Bot, Info, X, ExternalLink, FolderOpen, Plus, RotateCw as RefreshCw, Trash as Trash2, GitBranch, Play, Shield, Webhook, CalendarClock, ShieldCheck, Palette, Check, History } from '../icons.js';
import { api, errMsg } from '../api.js';
import Logo from './Logo.jsx';
import { PhoneSettings } from './Remote.jsx';
import { Permissions, Hooks } from './SecuritySettings.jsx';
import Schedules from './Schedules.jsx';
import ClaudeImport from './ClaudeImport.jsx';
import FilterSettings from './FilterSettings.jsx';
import { FunAsrInstall } from './VoiceSetup.jsx';
import { THEMES, applyTheme } from '../theme.js';

const TABS = [
  { id: 'providers', label: 'Providers & keys', icon: KeyRound },
  { id: 'general', label: 'General', icon: SlidersHorizontal },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'filter', label: 'Model filter', icon: ShieldCheck },
  { id: 'usage', label: 'Usage & limits', icon: Coins },
  { id: 'permissions', label: 'Permissions', icon: Shield },
  { id: 'hooks', label: 'Hooks', icon: Webhook },
  { id: 'schedules', label: 'Scheduled tasks', icon: CalendarClock },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'skills', label: 'Skills', icon: Sparkles },
  { id: 'plugins', label: 'Plugins', icon: Puzzle },
  { id: 'mcp', label: 'MCP servers', icon: Plug },
  { id: 'agents', label: 'Subagents', icon: Bot },
  { id: 'claude', label: 'Claude Code', icon: History },
  { id: 'phone', label: 'Phone', icon: Smartphone, desktopOnly: true },
  { id: 'about', label: 'About', icon: Info },
];

function Toggle({ on, onChange }) {
  return <button className={`toggle ${on ? 'on' : ''}`} onClick={() => onChange(!on)} aria-pressed={on} />;
}

export default function Settings({ tab, setTab, onClose, settings, saveSettings, providers, reloadProviders, info, projectDir, model, toast, onOpenSession }) {
  useEffect(() => {
    const k = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal fade-in">
        <nav className="modal-nav">
          <h3>Settings</h3>
          {TABS.filter((t) => !(t.desktopOnly && api.remote)).map((t) => {
            const I = t.icon;
            return (
              <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
                <I size={15} /> {t.label}
              </button>
            );
          })}
        </nav>
        <div className="modal-body">
          <button className="icon-btn modal-close" onClick={onClose} title="Close (Esc)">
            <X size={16} />
          </button>
          {tab === 'providers' && <Providers providers={providers} reload={reloadProviders} settings={settings} saveSettings={saveSettings} toast={toast} model={model} info={info} />}
          {tab === 'general' && <General settings={settings} save={saveSettings} info={info} providers={providers} />}
          {tab === 'appearance' && <Appearance settings={settings} save={saveSettings} />}
          {tab === 'filter' && <FilterSettings toast={toast} />}
          {tab === 'usage' && <Usage settings={settings} save={saveSettings} providers={providers} />}
          {tab === 'permissions' && <Permissions projectDir={projectDir} toast={toast} />}
          {tab === 'hooks' && <Hooks projectDir={projectDir} toast={toast} />}
          {tab === 'schedules' && <Schedules projectDir={projectDir} toast={toast} onOpenSession={onOpenSession} />}
          {tab === 'voice' && <Voice settings={settings} save={saveSettings} providers={providers} />}
          {tab === 'skills' && <Skills projectDir={projectDir} toast={toast} info={info} />}
          {tab === 'plugins' && <Plugins toast={toast} info={info} />}
          {tab === 'mcp' && <Mcp projectDir={projectDir} toast={toast} />}
          {tab === 'agents' && <Agents projectDir={projectDir} info={info} />}
          {tab === 'claude' && <ClaudeImport settings={settings} save={saveSettings} toast={toast} />}
          {tab === 'phone' && <PhoneSettings settings={settings} toast={toast} />}
          {tab === 'about' && <About info={info} />}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ providers
function Providers({ providers, reload, settings, saveSettings, toast, info }) {
  return (
    <>
      <h2>Providers &amp; API keys</h2>
      <p className="desc">
        Bring your own key for any provider. Keys are stored on this computer {info && info.encrypted ? 'encrypted with your Windows account (DPAPI)' : 'in the app data folder'} and only ever sent to that provider. OpenRouter alone gives you 300+ models with one key; Ollama and LM Studio run models locally for free.
      </p>
      {providers.filter((p) => !p.shared).map((p) => (
        <ProviderCard key={p.id} p={p} reload={reload} settings={settings} saveSettings={saveSettings} toast={toast} current={p.id === settings.provider} />
      ))}
    </>
  );
}

function ProviderCard({ p, reload, settings, saveSettings, toast, current }) {
  const [key, setKey] = useState('');
  const [baseURL, setBaseURL] = useState(p.baseURL || '');
  const [api_, setApi] = useState(p.api);
  const [testModel, setTestModel] = useState(p.defaultModel || p.models[0] || '');
  const [test, setTest] = useState(null);
  const [extra, setExtra] = useState(((settings.providers[p.id] || {}).customModels || []).join(', '));
  const [open, setOpen] = useState(current || p.custom);

  const saveKey = async () => {
    await api.invoke('keys:set', p.id, key);
    setKey('');
    await reload();
    toast(key ? `${p.name} key saved` : `${p.name} key removed`);
  };
  const saveConn = async () => {
    const customModels = extra.split(',').map((s) => s.trim()).filter(Boolean);
    await saveSettings({ providers: { [p.id]: { baseURL: baseURL.trim() === p.defaultBaseURL ? '' : baseURL.trim(), customModels, ...(p.custom ? { api: api_ } : {}) } } });
    await reload();
    toast('Saved');
  };
  // Custom endpoint: save the connection, then load every model it offers into the model menu.
  const [conn, setConn] = useState(null);
  const connect = async () => {
    setConn({ state: 'wait' });
    try {
      if (key) await api.invoke('keys:set', p.id, key);
      setKey('');
      await saveSettings({ providers: { [p.id]: { baseURL: baseURL.trim(), api: api_ } } });
      const ids = await api.invoke('models:list', p.id);
      await reload();
      setConn(ids.length ? { state: 'ok', ids } : { state: 'err', text: 'Connected, but the endpoint listed no models. Type a model id in the model menu instead.' });
    } catch (e) {
      await reload();
      setConn({ state: 'err', text: `${errMsg(e)}. If your endpoint has no model list, type a model id in the model menu instead.` });
    }
  };
  const runTest = async () => {
    setTest({ state: 'wait' });
    try {
      const r = await api.invoke('provider:test', p.id, testModel);
      const tools = { yes: 'calls tools', partial: 'calls tools, but not exactly as asked', no: 'did not call tools', unsupported: 'tool calling failed' }[r.tools] || '';
      setTest({ state: r.tools === 'yes' || !r.tools ? 'ok' : 'warn', text: `Connected in ${r.ms}ms - ${r.model} replied "${r.text}"${tools ? `; ${tools}` : ''}${r.toolsNote ? ` (${r.toolsNote})` : ''}. Context window ${Math.round((r.contextWindow || 0) / 1000)}K.` });
    } catch (e) {
      setTest({ state: 'err', text: errMsg(e) });
    }
  };

  return (
    <div className={`card provider-card ${open ? 'open' : ''}`}>
      <div className="card-head" style={{ cursor: 'pointer' }} onClick={() => setOpen(!open)}>
        <span className={`status-dot ${p.hasKey || p.noKey ? 'ok' : 'off'}`} />
        <div className="grow">
          <div className="card-title">
            {p.name} <span className="badge">{p.api === 'anthropic' ? 'Anthropic API' : 'OpenAI-compatible'}</span> {current && <span className="badge" style={{ color: 'var(--text)' }}>in use</span>}
          </div>
          <div className="card-sub">{p.noKey ? 'Runs locally - no key needed' : p.hasKey ? `Key saved ${p.keyPreview}` : p.custom ? (p.baseURL ? `${p.baseURL} · ${p.models.length} models` : 'Any OpenAI- or Anthropic-compatible server') : 'No key yet - click to add one'}</div>
        </div>
        {p.keyUrl && (
          <button
            className="btn small ghost"
            onClick={(e) => {
              e.stopPropagation();
              api.invoke('shell:openExternal', p.keyUrl);
            }}
          >
            Get a key <ExternalLink size={13} />
          </button>
        )}
      </div>
      {open && (
        <div style={{ marginTop: 12 }}>
          {!p.noKey && (
            <div className="field">
              <label>API key</label>
              <div className="key-row" style={{ marginTop: 0 }}>
                <input className="input" type="password" placeholder={p.hasKey ? 'Enter a new key to replace the saved one' : p.keyHint} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && key && saveKey()} />
                <button className="btn primary" disabled={!key} onClick={saveKey}>
                  Save key
                </button>
                {p.hasKey && (
                  <button className="btn danger" onClick={() => api.invoke('keys:set', p.id, '').then(reload)}>
                    Remove
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="row2">
            <div className="field">
              <label>Base URL</label>
              <input className="input mono" value={baseURL} placeholder="https://..." onChange={(e) => setBaseURL(e.target.value)} />
            </div>
            {p.custom ? (
              <div className="field">
                <label>Protocol</label>
                <select className="select" value={api_} onChange={(e) => setApi(e.target.value)}>
                  <option value="openai">OpenAI-compatible (chat/completions)</option>
                  <option value="anthropic">Anthropic Messages API</option>
                </select>
              </div>
            ) : (
              <div className="field">
                <label>Extra model ids (comma separated)</label>
                <input className="input mono" value={extra} placeholder="any-model-id, another-one" onChange={(e) => setExtra(e.target.value)} />
              </div>
            )}
          </div>
          {p.custom && (
            <>
              <div className="row" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button className="btn primary" onClick={connect} disabled={!baseURL.trim() || (conn && conn.state === 'wait')}>
                  {conn && conn.state === 'wait' ? 'Connecting…' : p.models.length ? 'Reconnect and refresh models' : 'Connect'}
                </button>
                <span className="tiny">Loads every model this endpoint offers. Switch between them any time from the model menu, even mid-task.</span>
              </div>
              {conn && conn.state === 'err' && (
                <div className="tiny err-text" style={{ marginTop: 8 }}>
                  {conn.text}
                </div>
              )}
              {p.models.length > 0 && (
                <div className="model-chips">
                  <div className="tiny">{conn && conn.state === 'ok' ? `Connected. ${p.models.length} models found:` : `${p.models.length} models available:`}</div>
                  <div className="chips">
                    {p.models.map((m) => (
                      <span key={m} className="tag mono">
                        {m}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
          {(!p.custom || p.models.length > 0) && (
          <div className="row" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: p.custom ? 10 : 0 }}>
            {!p.custom && (
              <button className="btn" onClick={saveConn}>
                Save connection
              </button>
            )}
            <span className="tiny">Test with</span>
            <input className="input mono" style={{ width: 240 }} value={testModel} onChange={(e) => setTestModel(e.target.value)} />
            <button className="btn" onClick={runTest} disabled={!testModel}>
              <Play size={13} /> Test
            </button>
          </div>
          )}
          {test && (
            <div className={`tiny ${test.state === 'ok' ? 'ok-text' : test.state === 'err' ? 'err-text' : test.state === 'warn' ? 'warn-text' : ''}`} style={{ marginTop: 8 }}>
              {test.state === 'wait' ? 'Testing…' : test.text}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ general
function General({ settings, save, info, providers }) {
  const num = (k) => (e) => save({ [k]: Number(e.target.value) || 0 });
  return (
    <>
      <h2>General</h2>
      <p className="desc">How the agent runs on this computer.</p>
      <div className="row2">
        <div className="field">
          <label>Shell for commands</label>
          <select className="select" value={settings.shell} onChange={(e) => save({ shell: e.target.value })}>
            <option value="auto">Automatic (Git Bash if installed, else PowerShell)</option>
            <option value="powershell">Windows PowerShell</option>
            <option value="cmd">cmd.exe</option>
          </select>
          <span className="help">Currently: {info && info.shell}</span>
        </div>
        <div className="field">
          <label>Default permission mode</label>
          <select className="select" value={settings.permissionMode} onChange={(e) => save({ permissionMode: e.target.value })}>
            <option value="ask">Ask before changes</option>
            <option value="acceptEdits">Auto-accept edits</option>
            <option value="auto">Full auto</option>
            <option value="plan">Plan only</option>
          </select>
        </div>
      </div>
      <div className="row2">
        <div className="field">
          <label>Compact context at (tokens)</label>
          <input className="input" type="number" value={settings.compactAtTokens} onChange={num('compactAtTokens')} />
          <span className="help">When a conversation grows past this, Kuro Code summarizes older turns so long tasks can keep going. Never above 80% of the model's window.</span>
        </div>
        <div className="field">
          <label>Context window for unknown models</label>
          <input className="input" type="number" value={settings.contextWindow} onChange={num('contextWindow')} />
          <span className="help">Claude, Gemini and GPT models are detected automatically.</span>
        </div>
      </div>
      <div className="row2">
        <div className="field">
          <label>Ultracode time limit (hours)</label>
          <input className="input" type="number" min="1" max="72" value={settings.ultracodeHours} onChange={num('ultracodeHours')} />
          <span className="help">Ultracode keeps working autonomously until the task is verified done or this limit is reached. Your PC is kept awake while it runs.</span>
        </div>
        <div className="field">
          <label>Subagent nesting depth</label>
          <select className="select" value={settings.maxAgentDepth} onChange={num('maxAgentDepth')}>
            <option value={1}>1 - subagents cannot spawn more</option>
            <option value={2}>2 - subagents can spawn their own</option>
          </select>
        </div>
      </div>
      <BackupModel settings={settings} save={save} providers={providers || []} />
      <ToggleRow label="Anthropic web search" help="Lets Claude models search the web (server-side tool, billed per search by Anthropic)." on={settings.webSearch} onChange={(v) => save({ webSearch: v })} />
      <ToggleRow label="Refusal fallback for Claude" help="If a newer Claude model declines a request, the API retries it on a fallback model automatically." on={settings.refusalFallback} onChange={(v) => save({ refusalFallback: v })} />
      <ToggleRow label="Load Claude Code skills, commands, agents and plugins" help="Also read ~/.claude and <project>/.claude folders, so your existing Claude Code setup works in Kuro Code." on={settings.claudeCompat} onChange={(v) => save({ claudeCompat: v })} />
      <CodeIntelligence settings={settings} save={save} />
      <TelemetryCard settings={settings} save={save} />
    </>
  );
}

function Appearance({ settings, save }) {
  return (
    <>
      <h2>Appearance</h2>
      <p className="desc">A theme changes the whole app, and your phone if you paired one.</p>
      <div className="themes" role="radiogroup" aria-label="Theme">
        {Object.entries(THEMES).map(([id, t]) => {
          const on = settings.theme === id;
          return (
            <button
              key={id}
              className={`theme ${on ? 'on' : ''}`}
              role="radio"
              aria-checked={on}
              onClick={() => {
                applyTheme(id);
                save({ theme: id });
              }}
            >
              <span className="theme-swatch">
                {t.colors.map((c) => (
                  <span key={c} style={{ background: c }} />
                ))}
              </span>
              <span className="theme-name">
                {t.name} {id === 'slate' && <span className="tiny">Default</span>} {on && <Check size={14} trigger="none" />}
              </span>
              <span className="theme-about">{t.about}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}

function BackupModel({ settings, save, providers }) {
  const b = settings.backup || {};
  const set = (patch) => save({ backup: { ...b, ...patch } });
  const p = providers.find((x) => x.id === b.provider);
  return (
    <div className="card">
      <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
        <div style={{ flex: 1 }}>
          <div className="card-title">Backup model</div>
          <div className="card-sub">When your model keeps failing (busy, overloaded or down), Kuro Code switches to this one and carries on, then tries your main model again later.</div>
        </div>
        <Toggle on={!!b.enabled} onChange={(v) => set({ enabled: v })} />
      </div>
      {b.enabled && (
        <>
          <div className="row2" style={{ marginTop: 12 }}>
            <div className="field">
              <label>Provider</label>
              <select className="select" value={b.provider || ''} onChange={(e) => set({ provider: e.target.value, model: '' })}>
                <option value="">Choose…</option>
                {providers.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                    {!x.hasKey && !x.noKey && !x.custom ? ' (no key)' : ''}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Model</label>
              <input className="input" list="backup-models" value={b.model || ''} placeholder="Model id" onChange={(e) => set({ model: e.target.value.trim() })} />
              <datalist id="backup-models">{(p ? p.models : []).map((m) => <option key={m} value={m} />)}</datalist>
            </div>
          </div>
          <div className="row2">
            <div className="field">
              <label>Switch after this many failed retries</label>
              <input className="input" type="number" min="1" max="50" value={b.afterRetries || 3} onChange={(e) => set({ afterRetries: Math.max(1, Number(e.target.value) || 3) })} />
            </div>
            <div className="field">
              <label>Try the main model again after (minutes)</label>
              <input className="input" type="number" min="1" max="240" value={b.retryPrimaryMin || 10} onChange={(e) => set({ retryPrimaryMin: Math.max(1, Number(e.target.value) || 10) })} />
            </div>
          </div>
          {p && !p.hasKey && !p.noKey && !p.custom && <span className="help">Add an API key for {p.name} in Providers & keys, or the backup can't be used.</span>}
        </>
      )}
    </div>
  );
}

const money = (n) => (n < 0.01 && n > 0 ? '<$0.01' : `$${(n || 0).toFixed(2)}`);

function Usage({ settings, save, providers }) {
  const [u, setU] = useState(null);
  const [row, setRow] = useState({ model: '', input: '', output: '' });
  useEffect(() => {
    api.invoke('usage:summary').then(setU).catch(() => {});
  }, []);
  const prices = settings.prices || {};
  const known = [...new Set(providers.flatMap((p) => p.models || []))].filter((m) => !/claude/i.test(m));
  const addPrice = () => {
    if (!row.model.trim()) return;
    save({ prices: { ...prices, [row.model.trim()]: { input: Number(row.input) || 0, output: Number(row.output) || 0 } } });
    setRow({ model: '', input: '', output: '' });
  };
  const removePrice = (m) => {
    const next = { ...prices };
    delete next[m];
    save({ prices: next });
  };
  return (
    <>
      <h2>Usage & limits</h2>
      <p className="desc">What Kuro Code has spent on model calls, worked out from token counts and the prices below. Your provider's bill is the final word.</p>
      <div className="row2">
        <div className="card">
          <div className="card-sub">Today</div>
          <div className="card-title" style={{ fontSize: 22 }}>{u ? money(u.today.cost) : '…'}</div>
          {u && u.today.unpriced > 0 && <div className="card-sub">Plus {u.today.unpriced} call(s) to models without a price.</div>}
        </div>
        <div className="card">
          <div className="card-sub">This month</div>
          <div className="card-title" style={{ fontSize: 22 }}>{u ? money(u.monthCost) : '…'}</div>
        </div>
      </div>
      <div className="row2">
        <div className="field">
          <label>Daily spending limit (US dollars)</label>
          <input className="input" type="number" min="0" step="0.5" value={settings.dailyLimit || 0} onChange={(e) => save({ dailyLimit: Math.max(0, Number(e.target.value) || 0) })} />
          <span className="help">0 means no limit. You get a warning at 80%.</span>
        </div>
      </div>
      <ToggleRow label="Stop the agent at the limit" help="When today's spending reaches the limit, the running agent stops and new runs wait until tomorrow or until you raise the limit." on={settings.stopAtLimit !== false} onChange={(v) => save({ stopAtLimit: v })} />

      <h3 style={{ marginTop: 22 }}>Last 14 days</h3>
      {u && u.days.length ? (
        <table className="usage-table">
          <thead>
            <tr>
              <th>Day</th>
              <th className="num">Tokens in</th>
              <th className="num">Tokens out</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {u.days.map((d) => (
              <tr key={d.day}>
                <td>{d.day}</td>
                <td className="num">{(d.input || 0).toLocaleString()}</td>
                <td className="num">{(d.output || 0).toLocaleString()}</td>
                <td className="num">{money(d.cost)}{d.unpriced ? '*' : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="desc">Nothing yet.</p>
      )}

      <h3 style={{ marginTop: 22 }}>Prices</h3>
      <p className="desc">Claude models use Anthropic's published prices. For any other model, including your custom endpoint, add its price per million tokens here, or its calls are counted without a cost.</p>
      <table className="usage-table">
        <thead>
          <tr>
            <th>Model</th>
            <th className="num">Input $/1M</th>
            <th className="num">Output $/1M</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {Object.entries(prices).map(([m, p]) => (
            <tr key={m}>
              <td>{m}</td>
              <td className="num">{p.input}</td>
              <td className="num">{p.output}</td>
              <td className="num">
                <button className="icon-btn sm" title="Remove" onClick={() => removePrice(m)}>
                  <Trash2 size={13} />
                </button>
              </td>
            </tr>
          ))}
          <tr>
            <td>
              <input className="input" list="price-models" placeholder="Model id" value={row.model} onChange={(e) => setRow({ ...row, model: e.target.value })} />
              <datalist id="price-models">{known.map((m) => <option key={m} value={m} />)}</datalist>
            </td>
            <td className="num">
              <input className="input" type="number" min="0" step="0.01" value={row.input} onChange={(e) => setRow({ ...row, input: e.target.value })} />
            </td>
            <td className="num">
              <input className="input" type="number" min="0" step="0.01" value={row.output} onChange={(e) => setRow({ ...row, output: e.target.value })} />
            </td>
            <td className="num">
              <button className="btn small" onClick={addPrice}>
                Add
              </button>
            </td>
          </tr>
          {u &&
            u.builtin.map((b) => (
              <tr key={b.name} className="p-dim">
                <td>{b.name}</td>
                <td className="num">{b.input}</td>
                <td className="num">{b.output}</td>
                <td className="num">built in</td>
              </tr>
            ))}
        </tbody>
      </table>
    </>
  );
}

function ToggleRow({ label, help, on, onChange }) {
  return (
    <div className="card" style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
      <div style={{ flex: 1 }}>
        <div className="card-title">{label}</div>
        <div className="card-sub">{help}</div>
      </div>
      <Toggle on={!!on} onChange={onChange} />
    </div>
  );
}

// Language servers: what the agent's LSP tool and after-edit checks can use in this project.
function CodeIntelligence({ settings, save }) {
  const [st, setSt] = useState(null);
  const load = () => api.invoke('lsp:status', settings.lastProject).then(setSt).catch(() => setSt(null));
  useEffect(() => {
    load();
  }, [settings.lsp, settings.lastProject]);
  const on = settings.lsp !== false;
  return (
    <div className="card lsp-card">
      <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
        <div style={{ flex: 1 }}>
          <div className="card-title">Code intelligence</div>
          <div className="card-sub">
            Language servers let the agent jump to definitions, find references and see type errors right after it edits a file. Kuro Code uses the ones you have installed. Add others under <span className="mono">lspServers</span> in settings or with a plugin's <span className="mono">.lsp.json</span>.
          </div>
        </div>
        <Toggle on={on} onChange={(v) => save({ lsp: v })} />
      </div>
      {on && st && (
        <>
          <div className="lsp-list">
            {st.servers.map((s) => (
              <div key={s.name} className={`lsp-row ${s.installed ? '' : 'off'}`} title={s.command}>
                <span className={`dot ${s.state === 'running' ? 'ok' : s.state === 'dead' ? 'bad' : ''}`} />
                <span className="lsp-name">{s.name}</span>
                <span className="p-dim">{s.extensions.slice(0, 5).join(' ')}</span>
                <span className="grow" />
                <span className="p-dim">{s.state === 'running' ? 'running' : s.state === 'dead' ? `stopped${s.error ? `: ${s.error}` : ''}` : s.installed ? (s.source === 'built-in' ? 'installed' : s.source) : 'not installed'}</span>
              </div>
            ))}
          </div>
          <div className="lsp-foot">
            <label className="check">
              <input type="checkbox" checked={settings.lspDiagnostics !== false} onChange={(e) => save({ lspDiagnostics: e.target.checked })} /> Show the agent new errors after each edit
            </label>
            <button className="btn small" onClick={() => api.invoke('lsp:stopAll').then(load)}>
              Restart servers
            </button>
          </div>
          {!st.trusted && <div className="card-sub lsp-note">Servers installed inside this project (node_modules) are used once you trust the project in Settings → Permissions.</div>}
        </>
      )}
    </div>
  );
}

// OpenTelemetry export: off unless turned on, to a collector the user names.
function TelemetryCard({ settings, save }) {
  const t = settings.telemetry || {};
  const [endpoint, setEndpoint] = useState(t.endpoint || 'http://localhost:4318');
  const [headers, setHeaders] = useState(t.headers || '');
  const [st, setSt] = useState(null);
  const [test, setTest] = useState(null);
  const put = (patch) => save({ telemetry: { ...t, ...patch } });
  useEffect(() => {
    const load = () => api.invoke('telemetry:status').then(setSt).catch(() => {});
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [t.enabled]);
  const runTest = async () => {
    setTest({ busy: true });
    put({ endpoint: endpoint.trim(), headers: headers.trim() });
    setTest(await api.invoke('telemetry:test'));
  };
  return (
    <div className="card otel-card">
      <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
        <div style={{ flex: 1 }}>
          <div className="card-title">OpenTelemetry export</div>
          <div className="card-sub">
            Send usage metrics and events (sessions, tokens, cost, tool calls, API errors, permission decisions) to your own OpenTelemetry collector over OTLP/HTTP. Nothing is sent anywhere unless this is on. Prompt text is left out unless you include it below; tool inputs and file contents never leave.
          </div>
        </div>
        <Toggle on={!!t.enabled} onChange={(v) => put({ enabled: v, endpoint: endpoint.trim(), headers: headers.trim() })} />
      </div>
      {t.enabled && (
        <div className="otel-fields">
          <div className="field">
            <label>Collector address</label>
            <input className="input mono" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} onBlur={() => put({ endpoint: endpoint.trim() })} placeholder="http://localhost:4318" />
          </div>
          <div className="field">
            <label>Headers</label>
            <input className="input mono" value={headers} onChange={(e) => setHeaders(e.target.value)} onBlur={() => put({ headers: headers.trim() })} placeholder="Authorization=Bearer%20token,x-team=web" />
            <span className="help">Comma-separated name=value pairs, URL-encoded, as in OTEL_EXPORTER_OTLP_HEADERS.</span>
          </div>
          <div className="lsp-foot">
            <label className="check">
              <input type="checkbox" checked={!!t.logPrompts} onChange={(e) => put({ logPrompts: e.target.checked })} /> Include prompt text in events
            </label>
            <button className="btn small" onClick={runTest} disabled={test && test.busy}>
              Send a test event
            </button>
          </div>
          {test && !test.busy && <div className={`tiny ${test.ok ? 'ok-text' : 'err-text'}`}>{test.ok ? `The collector accepted it (${test.ms} ms).` : test.error}</div>}
          {st && st.last && st.last.at && (
            <div className="tiny">
              Last export {new Date(st.last.at).toLocaleTimeString()}: {st.last.ok ? `ok, ${st.last.sent} events so far` : st.last.error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ voice
function Voice({ settings, save, providers }) {
  const v = settings.voice || {};
  const [voices, setVoices] = useState([]);
  const [engine, setEngine] = useState(null);
  const local = v.sttProvider === 'funasr';
  useEffect(() => {
    api.invoke('voice:engine').then(setEngine).catch(() => {});
    return api.on('voice:engine', setEngine);
  }, []);
  useEffect(() => {
    const load = () => setVoices(window.speechSynthesis ? window.speechSynthesis.getVoices() : []);
    load();
    if (window.speechSynthesis) window.speechSynthesis.onvoiceschanged = load;
  }, []);
  const set = (patch) => save({ voice: patch });
  const stt = providers.filter((p) => p.transcription || p.custom || p.noKey);
  const tts = providers.filter((p) => p.tts || p.custom);
  const sttP = providers.find((p) => p.id === v.sttProvider);
  return (
    <>
      <h2>Voice</h2>
      <p className="desc">Talk to Kuro Code. Use the microphone button to dictate, or press Ctrl+Shift+V for a hands-free conversation: it listens, sends when you pause, and reads the answer aloud.</p>
      <div className="row2">
        <div className="field">
          <label>Speech-to-text provider</label>
          <select className="select" value={v.sttProvider} onChange={(e) => set({ sttProvider: e.target.value, sttModel: '' })}>
            <option value="funasr">FunASR (on this PC, free)</option>
            {stt.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} {p.hasKey || p.noKey ? '' : '(no key yet)'}
              </option>
            ))}
          </select>
          <span className="help">{local ? 'Runs on your PC. No key, and your recordings stay here.' : "Uses the provider's /audio/transcriptions endpoint with your key."}</span>
        </div>
        {!local && (
          <div className="field">
            <label>Transcription model</label>
            <input className="input mono" value={v.sttModel} placeholder={(sttP && sttP.transcription && sttP.transcription.model) || 'whisper-1'} onChange={(e) => set({ sttModel: e.target.value })} />
          </div>
        )}
      </div>
      {local && engine && (
        <div className="card">
          <div className="card-title">FunASR {engine.installed && <span className="tiny">Installed</span>}</div>
          <div className="card-sub" style={{ marginBottom: 12 }}>
            Speech recognition by <a href="https://github.com/modelscope/FunASR" target="_blank" rel="noreferrer">modelscope/FunASR</a> with its SenseVoice model: English, Chinese, Japanese, Korean and Cantonese.
          </div>
          {engine.installed ? (
            <button className="btn small" onClick={() => api.invoke('voice:uninstall').then(setEngine)}>
              Remove ({Math.round(engine.size / 1e6)} MB)
            </button>
          ) : (
            <FunAsrInstall engine={engine} onInstall={() => api.invoke('voice:install').then(setEngine)} onCancel={() => api.invoke('voice:cancel')} />
          )}
        </div>
      )}
      <div className="row2">
        <div className="field">
          <label>Read replies aloud with</label>
          <select className="select" value={v.ttsEngine} onChange={(e) => set({ ttsEngine: e.target.value })}>
            <option value="system">Windows voices (free, offline)</option>
            <option value="cloud">Cloud voice (OpenAI-compatible TTS)</option>
          </select>
        </div>
        {v.ttsEngine === 'cloud' ? (
          <div className="field">
            <label>Cloud TTS provider</label>
            <select className="select" value={v.ttsProvider} onChange={(e) => set({ ttsProvider: e.target.value })}>
              {tts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div className="field">
            <label>System voice</label>
            <select className="select" value={v.ttsVoice} onChange={(e) => set({ ttsVoice: e.target.value })}>
              <option value="">Default</option>
              {voices.map((x) => (
                <option key={x.name} value={x.name}>
                  {x.name} ({x.lang})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {v.ttsEngine === 'cloud' && (
        <div className="row2">
          <div className="field">
            <label>TTS model</label>
            <input className="input mono" value={v.ttsModel} placeholder="gpt-4o-mini-tts" onChange={(e) => set({ ttsModel: e.target.value })} />
          </div>
          <div className="field">
            <label>Voice</label>
            <input className="input mono" value={v.ttsVoice} placeholder="alloy" onChange={(e) => set({ ttsVoice: e.target.value })} />
          </div>
        </div>
      )}
      <div className="field">
        <label>Spoken language (optional ISO code, e.g. en, es, ar)</label>
        <input className="input" style={{ maxWidth: 200 }} value={v.language} onChange={(e) => set({ language: e.target.value })} />
      </div>
      <ToggleRow label="Speak replies in voice mode" help="Read the final answer aloud, then listen again." on={v.autoSpeak !== false} onChange={(x) => set({ autoSpeak: x })} />
      <button
        className="btn"
        onClick={() => {
          const u = new SpeechSynthesisUtterance('Hi, I am Kuro Code. Ready when you are.');
          const vv = voices.find((x) => x.name === v.ttsVoice);
          if (vv) u.voice = vv;
          window.speechSynthesis.speak(u);
        }}
      >
        <Play size={13} /> Preview system voice
      </button>
    </>
  );
}

// ------------------------------------------------------------------ skills
function Skills({ projectDir, toast, info }) {
  const [skills, setSkills] = useState([]);
  const [form, setForm] = useState(null);
  const load = () => api.invoke('skills:list', projectDir).then(setSkills);
  useEffect(() => {
    load();
  }, [projectDir]);
  const create = async () => {
    try {
      const dir = await api.invoke('skills:create', { ...form, cwd: projectDir });
      toast(`Skill created in ${dir}`);
      setForm(null);
      load();
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  return (
    <>
      <h2>Skills</h2>
      <p className="desc">
        Skills are folders with a <span className="mono">SKILL.md</span> (name + description frontmatter, then instructions). The agent sees each skill's description and loads the full instructions when a task matches - or run one yourself with <span className="mono">/skill-name</span>. Same format as Claude Code skills.
      </p>
      <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
        <button className="btn primary" onClick={() => setForm({ name: '', description: '', body: '', scope: 'user' })}>
          <Plus size={14} /> New skill
        </button>
        <button className="btn" onClick={() => api.invoke('shell:openPath', `${info.home}\\skills`)}>
          <FolderOpen size={14} /> Open skills folder
        </button>
      </div>
      {form && (
        <div className="card">
          <div className="row2">
            <div className="field">
              <label>Name</label>
              <input className="input" value={form.name} placeholder="deploy-checklist" onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </div>
            <div className="field">
              <label>Save to</label>
              <select className="select" value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>
                <option value="user">My skills (all projects)</option>
                <option value="project" disabled={!projectDir}>
                  This project (.k3labs/skills)
                </option>
              </select>
            </div>
          </div>
          <div className="field">
            <label>Description - when should the agent use it?</label>
            <input className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </div>
          <div className="field">
            <label>Instructions (Markdown)</label>
            <textarea className="textarea" value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn primary" disabled={!form.name} onClick={create}>
              Create skill
            </button>
            <button className="btn" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {skills.map((s) => (
        <div className="card" key={s.file}>
          <div className="card-head">
            <Sparkles size={16} />
            <div className="grow">
              <div className="card-title">
                {s.name} <span className="badge">{s.source}</span>
              </div>
              <div className="card-sub">{s.description}</div>
            </div>
            <button className="btn small ghost" onClick={() => api.invoke('shell:showItem', s.file)}>
              Show
            </button>
          </div>
        </div>
      ))}
      {!skills.length && <div className="tiny">No skills found.</div>}
    </>
  );
}

// ------------------------------------------------------------------ plugins
function Plugins({ toast, info }) {
  const [plugins, setPlugins] = useState([]);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api.invoke('plugins:list').then(setPlugins);
  useEffect(() => {
    load();
  }, []);
  const wrap = (fn) => async () => {
    setBusy(true);
    try {
      const r = await fn();
      if (r) toast(typeof r === 'string' ? `Installed ${r}` : 'Done');
      await load();
    } catch (e) {
      toast(errMsg(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h2>Plugins</h2>
      <p className="desc">
        A plugin bundles skills, slash commands, subagents and MCP servers in one folder (<span className="mono">plugin.json</span> plus <span className="mono">skills/</span>, <span className="mono">commands/</span>, <span className="mono">agents/</span>, <span className="mono">.mcp.json</span>). Claude Code plugins work as-is.
      </p>
      <div className="card">
        <div className="field" style={{ marginBottom: 8 }}>
          <label>Install from a git repository</label>
          <div className="key-row" style={{ marginTop: 0 }}>
            <input className="input mono" placeholder="https://github.com/owner/plugin-repo" value={url} onChange={(e) => setUrl(e.target.value)} />
            <button className="btn primary" disabled={!url || busy} onClick={wrap(() => api.invoke('plugins:installGit', url))}>
              <GitBranch size={14} /> Install
            </button>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" disabled={busy} onClick={wrap(() => api.invoke('plugins:installFolder'))}>
            <FolderOpen size={14} /> Install from folder…
          </button>
          <button
            className="btn"
            disabled={busy}
            onClick={wrap(async () => {
              const name = prompt('Plugin name', 'my-plugin');
              if (!name) return null;
              const dir = await api.invoke('plugins:create', name, '');
              api.invoke('shell:openPath', dir);
              return name;
            })}
          >
            <Plus size={14} /> Create a plugin
          </button>
          <button className="btn ghost" onClick={() => api.invoke('shell:openPath', `${info.home}\\plugins`)}>
            Open plugins folder
          </button>
        </div>
      </div>
      {plugins.map((p) => (
        <div className="card" key={p.dir}>
          <div className="card-head">
            <Puzzle size={16} style={{ color: p.enabled ? 'var(--text-2)' : 'var(--faint)' }} />
            <div className="grow">
              <div className="card-title">
                {p.name} {p.version && <span className="badge">v{p.version}</span>} {p.builtin && <span className="badge">built-in</span>}
              </div>
              <div className="card-sub">{p.description}</div>
              <div className="tag-list">
                {['skills', 'commands', 'agents', 'mcpServers'].map((k) => (p.counts[k] ? <span key={k} className="tag">{`${p.counts[k]} ${k === 'mcpServers' ? 'MCP servers' : k}`}</span> : null))}
              </div>
            </div>
            <Toggle on={p.enabled} onChange={(v) => api.invoke('plugins:toggle', p.name, v).then(load)} />
            {!p.builtin && (
              <button className="icon-btn" title="Remove (moves to Recycle Bin)" onClick={wrap(() => api.invoke('plugins:remove', p.name).then(() => null))}>
                <Trash2 size={15} />
              </button>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

// ------------------------------------------------------------------ MCP
const MCP_EXAMPLE = `{
  "filesystem": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/Users/me/Documents"]
  },
  "my-http-server": {
    "type": "http",
    "url": "https://example.com/mcp",
    "headers": { "Authorization": "Bearer ..." }
  }
}`;

function Mcp({ projectDir, toast }) {
  const [st, setSt] = useState({ servers: [], config: {}, projectServers: [] });
  const [json, setJson] = useState('');
  const [err, setErr] = useState('');
  const load = async () => {
    const s = await api.invoke('mcp:status', projectDir);
    setSt(s);
    return s;
  };
  useEffect(() => {
    load().then((s) => setJson(Object.keys(s.config).length ? JSON.stringify(s.config, null, 2) : ''));
    return api.on('mcp:changed', () => load());
  }, [projectDir]);
  const save = async () => {
    try {
      const obj = json.trim() ? JSON.parse(json) : {};
      const servers = obj.mcpServers || obj;
      setErr('');
      await api.invoke('mcp:setServers', servers);
      toast('MCP servers saved - connecting…');
      load();
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  return (
    <>
      <h2>MCP servers</h2>
      <p className="desc">Connect tools and data through the Model Context Protocol. Same JSON format as Claude Code's mcpServers (stdio command, or http/sse url). Their tools appear to the agent as mcp__server__tool.</p>
      {st.servers.map((s) => (
        <div className="card" key={s.name}>
          <div className="card-head">
            <span className={`status-dot ${s.status === 'connected' ? 'ok' : s.status === 'connecting' ? 'wait' : 'err'}`} />
            <div className="grow">
              <div className="card-title">
                {s.name} <span className="badge">{s.type}</span> {s.plugin && <span className="badge">plugin {s.plugin}</span>}
              </div>
              <div className="card-sub">{s.status === 'connected' ? [`${s.tools.length} tools`, s.resources ? `${s.resources} resources` : '', s.prompts && s.prompts.length ? `prompts: ${s.prompts.map((p) => `/mcp__${s.name}__${p}`).join(', ')}` : ''].filter(Boolean).join(' · ') : s.status === 'connecting' ? 'Connecting…' : s.error}</div>
              {s.tools.length > 0 && (
                <div className="tag-list">
                  {s.tools.slice(0, 30).map((t) => (
                    <span key={t.name} className="tag" title={t.description}>
                      {t.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <button className="icon-btn" title="Reconnect" onClick={() => api.invoke('mcp:reconnect', s.name).then(load)}>
              <RefreshCw size={15} />
            </button>
          </div>
        </div>
      ))}
      {projectDir && st.projectServers.length > 0 && (
        <div className="callout" style={{ marginBottom: 14 }}>
          <Plug size={18} />
          <div className="grow">
            This project's <span className="mono">.mcp.json</span> defines {st.projectServers.join(', ')}. {st.projectTrusted ? 'They are enabled.' : 'Project servers run commands from the repository, so they stay off until you trust them.'}
          </div>
          <button className="btn small" onClick={() => api.invoke('mcp:trustProject', projectDir, !st.projectTrusted).then(load)}>
            {st.projectTrusted ? 'Disable' : 'Trust & enable'}
          </button>
        </div>
      )}
      <div className="field">
        <label>Your servers (JSON)</label>
        <textarea className="textarea" style={{ minHeight: 220 }} placeholder={MCP_EXAMPLE} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
        {err && <span className="err-text tiny">{err}</span>}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn primary" onClick={save}>
          Save &amp; connect
        </button>
        <button className="btn ghost" onClick={() => setJson(MCP_EXAMPLE)}>
          Insert example
        </button>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ agents
const AGENT_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'Edit', 'Write', 'Bash', 'WebFetch', 'Browser', 'TodoWrite', 'Task', 'Skill'];
const EMPTY_AGENT = { name: '', description: '', tools: [], model: '', effort: '', permissionMode: '', maxTurns: '', prompt: '', scope: 'user' };

function AgentForm({ initial, projectDir, onDone, onCancel }) {
  const [a, setA] = useState(initial);
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setA({ ...a, [k]: e.target.value });
  const toggleTool = (t) => setA({ ...a, tools: a.tools.includes(t) ? a.tools.filter((x) => x !== t) : [...a.tools, t] });
  const save = () =>
    api
      .invoke('agents:save', { ...a, overwrite: !!initial.file }, projectDir)
      .then(onDone)
      .catch((e) => setErr(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
  return (
    <div className="card agent-form">
      <div className="field">
        <label>Name</label>
        <input className="input mono" value={a.name} onChange={set('name')} placeholder="test-runner" disabled={!!initial.file} />
      </div>
      <div className="field">
        <label>When to use it</label>
        <input className="input" value={a.description} onChange={set('description')} placeholder="Runs the test suite and reports failures with file and line" />
      </div>
      <div className="field">
        <label>Tools</label>
        <div className="tag-list">
          {AGENT_TOOLS.map((t) => (
            <button key={t} type="button" className={`tag tag-toggle ${a.tools.includes(t) ? 'on' : ''}`} onClick={() => toggleTool(t)}>
              {t}
            </button>
          ))}
        </div>
        <div className="p-dim small">{a.tools.length ? 'Only the ones picked (plus the todo list).' : 'None picked: every tool, MCP tools included.'}</div>
      </div>
      <div className="agent-form-row">
        <div className="field">
          <label>Model</label>
          <input className="input mono" value={a.model} onChange={set('model')} placeholder="inherit" />
        </div>
        <div className="field">
          <label>Effort</label>
          <select className="select" value={a.effort} onChange={set('effort')}>
            <option value="">Default (medium)</option>
            <option value="light">Light</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="max">Max</option>
          </select>
        </div>
        <div className="field">
          <label>Permissions</label>
          <select className="select" value={a.permissionMode} onChange={set('permissionMode')}>
            <option value="">Same as the session</option>
            <option value="plan">Read only (plan)</option>
            <option value="ask">Ask before changes</option>
            <option value="acceptEdits">Accept edits</option>
          </select>
        </div>
        <div className="field">
          <label>Turn limit</label>
          <input className="input" type="number" min="1" value={a.maxTurns} onChange={set('maxTurns')} placeholder="default" />
        </div>
      </div>
      <div className="field">
        <label>Instructions</label>
        <textarea className="textarea" rows={7} value={a.prompt} onChange={set('prompt')} placeholder="You run the project's tests. Find the test command, run it, and report each failure with the file, line and error. Do not change any files." />
      </div>
      <div className="agent-form-row end">
        {!initial.file && projectDir && (
          <select className="select" value={a.scope} onChange={set('scope')} style={{ width: 'auto' }}>
            <option value="user">For all projects</option>
            <option value="project">For this project (.k3labs/agents)</option>
          </select>
        )}
        <span className="grow" />
        <button className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn primary" onClick={save}>
          {initial.file ? 'Save changes' : 'Create subagent'}
        </button>
      </div>
      {err && <div className="callout err">{err}</div>}
      <div className="p-dim small">A model id or a short name such as sonnet, opus or haiku; one your provider does not offer falls back to the session's model. A subagent never gets more permissions than the session it runs in.</div>
    </div>
  );
}

function Agents({ projectDir, info }) {
  const [agents, setAgents] = useState([]);
  const [editing, setEditing] = useState(null);
  const load = () => api.invoke('agents:list', projectDir).then(setAgents);
  useEffect(() => {
    load();
  }, [projectDir]);
  const remove = (a) => {
    if (!window.confirm(`Move the subagent "${a.name}" to the Recycle Bin?`)) return;
    api.invoke('agents:remove', a.file, projectDir).then(load);
  };
  const MODE = { plan: 'read only', ask: 'asks first', acceptEdits: 'accepts edits', auto: 'full auto' };
  return (
    <>
      <h2>Subagents</h2>
      <p className="desc">
        Kuro Code can hand work to subagents with the Task tool. Each one gets a fresh context, its own tools and model, runs in parallel with others (or in the background while the agent carries on) and reports back. They are Markdown files in <span className="mono">{info && info.home}\agents</span>, <span className="mono">.k3labs/agents</span> or the Claude Code folders.
      </p>
      {editing ? (
        <AgentForm
          initial={editing}
          projectDir={projectDir}
          onCancel={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            load();
          }}
        />
      ) : (
        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <button className="btn primary" onClick={() => setEditing({ ...EMPTY_AGENT })}>
            <Plus size={14} /> New subagent
          </button>
          <button className="btn" onClick={() => api.invoke('shell:openPath', `${info.home}\\agents`)}>
            <FolderOpen size={14} /> Open agents folder
          </button>
        </div>
      )}
      {agents.map((a) => (
        <div className="card" key={a.name}>
          <div className="card-head">
            <Bot size={16} />
            <div className="grow">
              <div className="card-title">
                {a.name} <span className="badge">{a.source}</span>
              </div>
              <div className="card-sub">{a.description}</div>
              <div className="tag-list">
                {a.model && <span className="tag">model {a.model}</span>}
                {a.effort && <span className="tag">{a.effort} effort</span>}
                {a.permissionMode && <span className="tag">{MODE[a.permissionMode] || a.permissionMode}</span>}
                {a.maxTurns && <span className="tag">{a.maxTurns} turns max</span>}
                {(a.tools || []).map((t) => (
                  <span key={t} className="tag mono">
                    {t}
                  </span>
                ))}
                {(a.disallowedTools || []).map((t) => (
                  <span key={t} className="tag mono strike">
                    {t}
                  </span>
                ))}
              </div>
            </div>
            {a.editable && a.file && !editing && (
              <div style={{ display: 'flex', gap: 4 }}>
                <button className="btn small ghost" onClick={() => setEditing({ ...EMPTY_AGENT, ...a, tools: a.tools || [], model: a.model || '', effort: a.effort || '', permissionMode: a.permissionMode || '', maxTurns: a.maxTurns || '', scope: a.scope })}>
                  Edit
                </button>
                <button className="icon-btn sm" title="Move to the Recycle Bin" onClick={() => remove(a)}>
                  <Trash2 size={13} />
                </button>
              </div>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

function UpdateRow() {
  const [u, setU] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.invoke('update:status').then(setU);
    return api.on('update:status', setU);
  }, []);
  if (!u) return null;
  const text =
    u.state === 'disabled' ? `Updates are off in this ${u.reason}.`
    : u.state === 'checking' ? 'Checking for updates…'
    : u.state === 'downloading' ? `Downloading version ${u.version}… ${u.percent || 0}%`
    : u.state === 'ready' ? `Version ${u.version} is downloaded and ready to install.`
    : u.state === 'latest' ? "You're on the latest version."
    : u.state === 'error' ? `Couldn't check for updates: ${u.message}`
    : 'Updates download automatically in the background.';
  return (
    <div className="card" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="card-title">Updates</div>
        <div className="card-sub">{text}</div>
      </div>
      {u.state === 'ready' ? (
        <button className="btn primary" onClick={() => api.invoke('update:install')}>
          Restart to update
        </button>
      ) : (
        <button
          className="btn"
          disabled={busy || u.state === 'disabled' || u.state === 'checking' || u.state === 'downloading'}
          onClick={async () => {
            setBusy(true);
            setU(await api.invoke('update:check'));
            setBusy(false);
          }}
        >
          <RefreshCw size={13} /> Check for updates
        </button>
      )}
    </div>
  );
}

function About({ info }) {
  return (
    <>
      <div className="about-head">
        <div className="tile">
          <Logo size={28} />
        </div>
        <div>
          <h2 style={{ margin: 0 }}>Kuro Code {info && info.version}</h2>
          <div className="tiny" style={{ fontSize: 12.5, color: 'var(--muted)' }}>
            An AI coding agent for your desktop. Bring your own key, use any model.
          </div>
        </div>
      </div>
      <UpdateRow />
      <div className="card">
        <div className="kv">
          <span className="k">Config folder</span>
          <span className="v mono">{info && info.home}</span>
          <span className="k">App data</span>
          <span className="v mono">{info && info.userData}</span>
          <span className="k">Key storage</span>
          <span className="v">{info && info.encrypted ? 'Encrypted with Windows DPAPI' : 'Base64 (OS encryption unavailable)'}</span>
          <span className="k">Icons</span>
          <span className="v">Kubai Icons (MIT)</span>
        </div>
      </div>
      <div className="card">
        <div className="card-title" style={{ marginBottom: 8 }}>
          Keyboard shortcuts
        </div>
        <div className="kv">
          <span className="k">New session</span>
          <span className="v"><kbd>Ctrl</kbd> <kbd>N</kbd></span>
          <span className="k">Open folder</span>
          <span className="v"><kbd>Ctrl</kbd> <kbd>O</kbd></span>
          <span className="k">Settings</span>
          <span className="v"><kbd>Ctrl</kbd> <kbd>,</kbd></span>
          <span className="k">Voice mode</span>
          <span className="v"><kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>V</kbd></span>
          <span className="k">Toggle sidebar</span>
          <span className="v"><kbd>Ctrl</kbd> <kbd>B</kbd></span>
          <span className="k">Stop the agent</span>
          <span className="v"><kbd>Esc</kbd></span>
        </div>
      </div>
    </>
  );
}
