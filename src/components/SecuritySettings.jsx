import React, { useEffect, useState } from 'react';
import { ShieldCheck, ShieldAlert, Trash, Webhook, History, FolderOpen } from '../icons.js';
import { api, errMsg } from '../api.js';

const KINDS = [
  { id: 'deny', label: 'Deny', desc: 'Never allowed, in any mode. Nothing can override these.' },
  { id: 'ask', label: 'Ask', desc: 'Always asks first, even in Full auto.' },
  { id: 'allow', label: 'Allow', desc: 'Runs without asking.' },
];

const RULE_HELP = `Bash(npm run test:*)   commands starting with "npm run test"
Bash(git push:*)       any git push
Read(./secrets/**)     reading anything in <project>/secrets
Edit(src/**)           editing files under <project>/src
Read(~/.aws/**)        files in your home folder
WebFetch(domain:github.com)
mcp__github            every tool of one MCP server
Task(explore)          one subagent type`;

const when = (t) => {
  const d = new Date(t);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
};

const short = (f) => String(f || '').replace(/\\/g, '/').replace(/^.*\/(\.k3labs|\.claude)\//, '$1/');

function RuleList({ kind, rules, onChange }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const r = draft.trim();
    if (!r) return;
    onChange([...rules, r]);
    setDraft('');
  };
  return (
    <div className="card">
      <div className="card-title">
        {kind.label} <span className="tiny">{kind.desc}</span>
      </div>
      <div className="rule-list">
        {rules.length === 0 && <div className="tiny">No rules.</div>}
        {rules.map((r) => (
          <div className="rule-row" key={r}>
            <span className="mono">{r}</span>
            <button className="icon-btn" title="Remove rule" onClick={() => onChange(rules.filter((x) => x !== r))}>
              <Trash size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="row" style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        <input className="input mono" placeholder="Bash(npm run test:*)" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
        <button className="btn small" onClick={add} disabled={!draft.trim()}>
          Add
        </button>
      </div>
    </div>
  );
}

export function Permissions({ projectDir, toast }) {
  const [info, setInfo] = useState(null);
  const [history, setHistory] = useState([]);
  const [pass, setPass] = useState('');
  const [testTool, setTestTool] = useState('Bash');
  const [testInput, setTestInput] = useState('git push --force origin main');
  const [testResult, setTestResult] = useState(null);
  const load = async () => {
    const i = await api.invoke('permissions:get', projectDir);
    setInfo(i);
    setPass((i.passthrough || []).join(', '));
    setHistory(await api.invoke('permissions:history'));
  };
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), true));
  }, [projectDir]);
  if (!info) return <h2>Permissions</h2>;
  const save = async (patch) => {
    try {
      setInfo(await api.invoke('permissions:set', { ...patch, cwd: projectDir }));
      toast('Permission rules saved');
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  const runTest = async () => {
    const key = testTool === 'Bash' ? 'command' : /^(WebFetch|Browser)$/.test(testTool) ? 'url' : 'file_path';
    try {
      setTestResult(await api.invoke('permissions:check', projectDir, testTool, { [key]: testInput }));
    } catch (e) {
      setTestResult({ error: errMsg(e) });
    }
  };
  const projectFiles = info.files.filter((f) => f.scope === 'project' && f.exists);
  return (
    <>
      <h2>Permissions</h2>
      <p className="desc">
        Rules decide what the agent may do before the permission mode is asked. They use the Claude Code rule format, so rules in <span className="mono">.claude/settings.json</span> work too. Deny rules,
        credentials files (.env, SSH keys, cloud logins), Kuro Code's own data folder and high-risk commands (force pushes, deleting a drive, piping downloads into a shell) are checked in every mode, Full auto
        included.
      </p>

      {KINDS.map((k) => (
        <RuleList key={k.id} kind={k} rules={info.user[k.id] || []} onChange={(list) => save({ [k.id]: list })} />
      ))}
      <details className="tiny" style={{ marginBottom: 14 }}>
        <summary style={{ cursor: 'pointer' }}>Rule examples</summary>
        <pre className="tool-pre" style={{ marginTop: 6 }}>
          {RULE_HELP}
        </pre>
      </details>

      {projectDir && (
        <>
          <h3 className="sub-h">This project</h3>
          <div className="card">
            <div className="card-head">
              <FolderOpen size={16} />
              <div className="grow">
                <div className="card-title mono">{projectDir}</div>
                <div className="card-sub">
                  {projectFiles.length ? `Settings files: ${projectFiles.map((f) => short(f.file)).join(', ')}.` : 'No project settings files.'}{' '}
                  {info.trusted ? "Its allow rules and hooks are on." : info.untrustedAllow ? `${info.untrustedAllow} allow rule${info.untrustedAllow === 1 ? '' : 's'} and any hooks stay off until you trust it (they come from the repository).` : 'Its deny and ask rules always apply.'}
                </div>
              </div>
              <button className="btn small" onClick={() => api.invoke('project:trust', projectDir, !info.trusted).then(setInfo)}>
                {info.trusted ? 'Stop trusting' : 'Trust project'}
              </button>
            </div>
            {info.saved.allow && info.saved.allow.length > 0 && (
              <div className="rule-list" style={{ marginTop: 10 }}>
                <div className="tiny">Saved with "Always allow in this project":</div>
                {info.saved.allow.map((r) => (
                  <div className="rule-row" key={r}>
                    <span className="mono">{r}</span>
                    <button className="icon-btn" title="Remove" onClick={() => api.invoke('permissions:removeSaved', projectDir, r).then(setInfo)}>
                      <Trash size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      <h3 className="sub-h">Rules in effect</h3>
      <div className="card">
        {['deny', 'ask', 'allow'].map((k) => (
          <div key={k} style={{ marginBottom: 6 }}>
            <span className="badge">{k}</span>{' '}
            {info.effective[k].length === 0 ? (
              <span className="tiny">none</span>
            ) : (
              info.effective[k].map((r, i) => (
                <span key={i} className="tag mono" title={r.source}>
                  {r.rule}
                </span>
              ))
            )}
          </div>
        ))}
        <div className="row" style={{ display: 'flex', gap: 6, marginTop: 10, alignItems: 'center' }}>
          <select className="select" value={testTool} onChange={(e) => setTestTool(e.target.value)} style={{ width: 120 }}>
            {['Bash', 'Read', 'Edit', 'Write', 'WebFetch'].map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <input className="input mono" value={testInput} onChange={(e) => setTestInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && runTest()} />
          <button className="btn small" onClick={runTest}>
            Check
          </button>
        </div>
        {testResult && (
          <div className="tiny perm-test" style={{ marginTop: 6 }}>
            {testResult.error ||
              `${testResult.decision ? testResult.decision.toUpperCase() : 'Decided by the permission mode'}${testResult.reason ? ` - ${testResult.reason}` : ''}${testResult.risk && testResult.risk.level !== 'low' ? ` (risk: ${testResult.risk.level})` : ''}`}
          </div>
        )}
      </div>

      <h3 className="sub-h">Secrets in commands</h3>
      <div className="card">
        <div className="card-sub">
          Environment variables that look like secrets (API keys, tokens, passwords) are removed before the agent runs a command. List any it should still see, for example NPM_TOKEN for a publish script.
        </div>
        <div className="row" style={{ display: 'flex', gap: 6, marginTop: 8 }}>
          <input className="input mono" placeholder="NPM_TOKEN, GH_TOKEN" value={pass} onChange={(e) => setPass(e.target.value)} />
          <button className="btn small" onClick={() => save({ passthrough: pass.split(/[\s,]+/).filter(Boolean) })}>
            Save
          </button>
        </div>
      </div>

      <h3 className="sub-h">
        <History size={15} /> Recent decisions
      </h3>
      <div className="card perm-history">
        {history.length === 0 && <div className="tiny">Nothing yet. Prompts you answer and rules that apply show up here.</div>}
        {history.slice(0, 80).map((h, i) => (
          <div key={i} className="perm-row">
            <span className={`badge perm-${h.decision === 'deny' ? 'deny' : 'allow'}`}>{h.decision === 'always' || h.decision === 'alwaysProject' ? 'always' : h.decision}</span>
            <span className="mono perm-what" title={h.summary}>
              {h.tool} {h.summary}
            </span>
            <span className="tiny perm-why" title={h.reason}>
              {h.source === 'user' ? 'you' : h.source}
              {h.rule ? ` · ${h.rule}` : ''}
              {h.risk && h.risk.level !== 'low' ? ` · ${h.risk.level} risk` : ''}
            </span>
            <span className="tiny">{when(h.time)}</span>
          </div>
        ))}
      </div>
    </>
  );
}

const HOOK_EXAMPLE = `{
  "PreToolUse": [
    { "matcher": "Bash", "hooks": [{ "type": "command", "command": "node ~/.k3labs/hooks/check-command.js" }] }
  ],
  "PostToolUse": [
    { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "npx prettier --write \\"$(node -e \\"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).tool_input.file_path))\\")\\"" }] }
  ]
}`;

export function Hooks({ projectDir, toast }) {
  const [st, setSt] = useState(null);
  const [json, setJson] = useState('');
  const [err, setErr] = useState('');
  const [runs, setRuns] = useState([]);
  const load = async () => {
    const s = await api.invoke('hooks:list', projectDir);
    setSt(s);
    setRuns(await api.invoke('hooks:history'));
    return s;
  };
  useEffect(() => {
    load()
      .then((s) => setJson(Object.keys(s.user || {}).length ? JSON.stringify(s.user, null, 2) : ''))
      .catch((e) => toast(errMsg(e), true));
  }, [projectDir]);
  const save = async () => {
    try {
      const obj = json.trim() ? JSON.parse(json) : {};
      setErr('');
      await api.invoke('hooks:setUser', obj.hooks || obj);
      toast('Hooks saved. They apply from the next message.');
      load();
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  return (
    <>
      <h2>Hooks</h2>
      <p className="desc">
        Commands that run at points in the agent's work, in the same format as Claude Code hooks. They get the event as JSON on stdin. Exit code 2 blocks the step and tells the agent why; JSON on stdout can
        approve, deny or add context. Events: PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, SessionEnd, Stop, SubagentStop, PreCompact, Notification, PermissionRequest. Hooks run commands on this
        computer, so a project's own hooks only run once you trust the project (Settings → Permissions).
      </p>
      {st && (
        <div className="card">
          {st.hooks.length === 0 && <div className="tiny">No hooks yet.</div>}
          {st.hooks.map((h, i) => (
            <div key={i} className="hook-row">
              <Webhook size={14} />
              <span className="badge">{h.event}</span>
              {h.matcher ? <span className="badge mono">{h.matcher}</span> : null}
              <span className="mono hook-cmd" title={h.command}>
                {h.command}
              </span>
              <span className="tiny" title={h.source}>
                {short(h.source)}
              </span>
              {h.inactive && <span className="badge warn-badge">off: {h.inactive}</span>}
            </div>
          ))}
          {st.hooks.some((h) => h.inactive) && projectDir && (
            <button className="btn small" style={{ marginTop: 8 }} onClick={() => api.invoke('project:trust', projectDir, true).then(load)}>
              <ShieldCheck size={14} /> Trust this project and turn its hooks on
            </button>
          )}
        </div>
      )}
      <div className="field">
        <label>Your hooks (JSON)</label>
        <textarea className="textarea mono" style={{ minHeight: 200 }} placeholder={HOOK_EXAMPLE} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} />
        {err && <span className="err-text tiny">{err}</span>}
      </div>
      <button className="btn primary" onClick={save}>
        Save hooks
      </button>
      <h3 className="sub-h" style={{ marginTop: 18 }}>
        <History size={15} /> Recent runs
      </h3>
      <div className="card perm-history">
        {runs.length === 0 && <div className="tiny">No hook has run since Kuro Code started.</div>}
        {runs.slice(0, 60).map((r, i) => (
          <details key={i} className="hook-run">
            <summary>
              {r.code === 0 ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />} <span className="badge">{r.event}</span> <span className="mono hook-cmd">{r.command}</span>{' '}
              <span className="tiny">
                exit {r.code}
                {r.timedOut ? ' (timed out)' : ''} · {r.ms}ms · {when(r.time)}
              </span>
            </summary>
            {(r.stdout || r.stderr) && <pre className="tool-pre">{[r.stdout && `stdout:\n${r.stdout}`, r.stderr && `stderr:\n${r.stderr}`].filter(Boolean).join('\n\n')}</pre>}
          </details>
        ))}
      </div>
    </>
  );
}
