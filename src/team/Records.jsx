import React, { useEffect, useState } from 'react';
import { Download, FileText } from '../icons.js';
import { stamp } from '../components/FilterChip.jsx';
import { When } from './common.jsx';

// ------------------------------------------------------------------ shared files
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export function Files({ team, call, client, toast }) {
  const [list, setList] = useState(null);
  const changes = team.runs.reduce((n, r) => n + r.files.length, 0);
  useEffect(() => {
    call('GET', '/api/files')
      .then(setList)
      .catch((e) => toast(e.message, true));
  }, [call, changes]);
  return (
    <>
      <div className="tm-title">
        <h2>Shared files</h2>
      </div>
      <p className="desc">Runs read and change the files in this one folder on the workspace&apos;s computer, and nothing outside it.</p>
      {list && !list.length && <p className="tm-empty">No files yet. Runs that may change shared files put them here.</p>}
      {(list || []).map((f) => (
        <div className="tm-row file" key={f.path}>
          <FileText size={14} trigger="none" />
          <span className="mono">{f.path}</span>
          <span className="tiny">{size(f.size)}</span>
          <When at={f.modified} />
          <button className="icon-btn sm" title={`Download ${f.path}`} onClick={() => Promise.resolve(client.download(f.path)).catch((e) => toast(e.message, true))}>
            <Download size={14} />
          </button>
        </div>
      ))}
    </>
  );
}

// ------------------------------------------------------------------ audit trail
const RESULT = { ok: 'OK', failed: 'Failed', cancelled: 'Stopped', denied: 'Refused', warning: 'Warning' };

export function History({ team, who, call, toast }) {
  const [older, setOlder] = useState([]);
  const [end, setEnd] = useState(false);
  const seen = new Set();
  const rows = [...team.activity, ...older].filter((a) => !seen.has(a.seq) && seen.add(a.seq));
  const more = async () => {
    try {
      const next = await call('GET', `/api/activity?before=${rows[rows.length - 1].seq}`);
      setOlder((o) => [...o, ...next]);
      if (!next.length) setEnd(true);
    } catch (e) {
      toast(e.message, true);
    }
  };
  return (
    <>
      <div className="tm-title">
        <h2>History</h2>
      </div>
      <p className="desc">Who started each action, who it ran for, and how it ended. Entries cannot be edited or deleted.</p>
      <div className="tm-table-wrap">
        <table className="tm-table">
          <thead>
            <tr>
              <th>When</th>
              <th>What</th>
              <th>Requested by</th>
              <th>Executed as</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.seq}>
                <td className="nowrap">{stamp(a.at)}</td>
                <td>
                  {a.summary} <span className="tiny mono">{a.action}</span>
                </td>
                <td className="nowrap">{who.name(a.requested_by)}</td>
                <td className={`nowrap ${a.requested_by && a.requested_by !== a.executed_as ? 'other' : ''}`}>{a.executed_as ? who.name(a.executed_as) : 'No one'}</td>
                <td className={`res ${a.result}`}>{RESULT[a.result] || a.result}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!end && rows.length >= 60 && (
        <button className="btn small ghost tm-more" onClick={more}>
          Show older
        </button>
      )}
    </>
  );
}
