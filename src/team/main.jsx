// The page the shared workspace server hosts (npm run server).
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import 'highlight.js/styles/github-dark.css';
import '../styles.css';
import './team.css';
import { Wordmark } from '../components/Logo.jsx';
import { browserClient } from './browser-client.js';
import Team from './Team.jsx';
import Door from './Door.jsx';

// The code travels after the #, which browsers do not send to servers or keep in their logs.
const invite = (/^#invite=([\w-]+)$/.exec(window.location.hash) || [])[1] || '';

function Page() {
  const [user, setUser] = useState(undefined);
  const [note, setNote] = useState('');
  useEffect(() => {
    browserClient
      .call('GET', '/api/session')
      .then((r) => setUser(r.user))
      .catch((e) => {
        setNote(e.message);
        setUser(null);
      });
  }, []);
  if (user === undefined) return null;
  if (user) {
    return (
      <Team
        client={browserClient}
        brand={<Wordmark />}
        onSignedOut={(why) => {
          setNote(typeof why === 'string' ? why : '');
          setUser(null);
        }}
      />
    );
  }
  return (
    <Door
      invite={invite}
      note={note}
      onSubmit={async (kind, body) => {
        const r = await browserClient.call('POST', `/api/${kind}`, body);
        window.history.replaceState(null, '', '/');
        setUser(r.user);
      }}
    />
  );
}

createRoot(document.getElementById('root')).render(<Page />);
