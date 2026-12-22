import { useCallback, useEffect, useRef, useState } from 'react';

// The shared workspace as one state object, kept current by live updates.
//
// `client` hides where we are: a browser on the workspace's own page, or the desktop app going
// through its main process.
//   call(method, path, body)  -> data, or throws an Error with .status
//   live(onMessage, onState)  -> stop(); onState gets true or false for connected
export function useTeam(client, onSignedOut) {
  const [team, setTeam] = useState(null);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(true);
  const [text, setText] = useState({}); // run id -> { step, text, note }, while a run is going
  const out = useRef(onSignedOut);
  out.current = onSignedOut;

  const call = useCallback(
    async (method, path, body) => {
      try {
        return await client.call(method, path, body);
      } catch (e) {
        if (e.status === 401) out.current();
        throw e;
      }
    },
    [client],
  );

  const load = useCallback(async () => {
    try {
      setTeam(await call('GET', '/api/state'));
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, [call]);

  useEffect(() => {
    load();
    return client.live(
      ({ type, data }) => {
        if (type === 'signedOut') return out.current();
        if (type === 'run.text' || type === 'run.note') {
          return setText((t) => ({ ...t, [data.id]: type === 'run.text' ? { step: data.step, text: data.text } : { ...t[data.id], note: data.text } }));
        }
        if (type === 'run' && data.finished_at) {
          setText((t) => {
            const { [data.id]: _gone, ...rest } = t;
            return rest;
          });
        }
        return setTeam((s) => s && merge(s, type, data));
      },
      (on) => {
        setConnected(on);
        if (on) load(); // catch up on what happened while away
      },
    );
  }, [client, load]);

  const older = useCallback(async () => {
    const runs = team.runs.length ? await call('GET', `/api/runs?before=${team.runs[team.runs.length - 1].created_at}`) : [];
    const acts = team.activity.length ? await call('GET', `/api/activity?before=${team.activity[team.activity.length - 1].seq}`) : [];
    setTeam((s) => ({ ...s, runs: [...s.runs, ...runs.filter((r) => !s.runs.some((x) => x.id === r.id))], activity: [...s.activity, ...acts.filter((a) => !s.activity.some((x) => x.seq === a.seq))] }));
    return runs.length + acts.length;
  }, [team, call]);

  return { team, error, connected, text, call, reload: load, older, update: setTeam };
}

function merge(s, type, data) {
  switch (type) {
    case 'run': {
      const runs = s.runs.some((r) => r.id === data.id) ? s.runs.map((r) => (r.id === data.id ? data : r)) : [data, ...s.runs].sort((a, b) => b.created_at - a.created_at);
      return { ...s, runs };
    }
    case 'activity':
      return s.activity.some((a) => a.seq === data.seq) ? s : { ...s, activity: [data, ...s.activity] };
    case 'members':
      return { ...s, ...data };
    case 'workflows':
      return { ...s, workflows: data };
    case 'online':
      return { ...s, online: data };
    case 'filter':
      return { ...s, filter: data };
    default:
      return s;
  }
}
