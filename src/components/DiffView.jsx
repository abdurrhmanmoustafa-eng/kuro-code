import React, { useMemo } from 'react';
import { diffLines } from 'diff';

// Unified diff with a few lines of context around each change.
export default function DiffView({ file, oldText = '', newText = '', maxLines = 400 }) {
  const { rows, adds, dels } = useMemo(() => {
    const parts = diffLines(oldText || '', newText || '');
    const lines = [];
    let o = 1;
    let n = 1;
    let adds = 0;
    let dels = 0;
    for (const p of parts) {
      const ls = p.value.replace(/\n$/, '').split('\n');
      for (const l of ls) {
        if (p.added) {
          lines.push({ t: 'add', ln: n++, text: l });
          adds++;
        } else if (p.removed) {
          lines.push({ t: 'del', ln: o++, text: l });
          dels++;
        } else {
          lines.push({ t: 'ctx', ln: n, text: l });
          o++;
          n++;
        }
      }
    }
    const keep = new Set();
    lines.forEach((l, i) => {
      if (l.t !== 'ctx') for (let k = Math.max(0, i - 3); k <= Math.min(lines.length - 1, i + 3); k++) keep.add(k);
    });
    const rows = [];
    let gap = false;
    lines.forEach((l, i) => {
      if (keep.has(i)) {
        rows.push(l);
        gap = false;
      } else if (!gap) {
        rows.push({ t: 'gap' });
        gap = true;
      }
    });
    return { rows: rows.slice(0, maxLines), adds, dels };
  }, [oldText, newText, maxLines]);

  return (
    <div className="diff">
      {file && (
        <div className="diff-file">
          <span>{file}</span>
          <span className="add">+{adds}</span>
          <span className="del">-{dels}</span>
        </div>
      )}
      {rows.map((r, i) =>
        r.t === 'gap' ? (
          <div key={i} className="diff-line gap">⋯</div>
        ) : (
          <div key={i} className={`diff-line ${r.t}`}>
            <span className="ln">{r.ln}</span>
            <span className="tx">{r.t === 'add' ? '+ ' : r.t === 'del' ? '- ' : '  '}{r.text}</span>
          </div>
        ),
      )}
    </div>
  );
}
