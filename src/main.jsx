import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import 'highlight.js/styles/github-dark.css';
import './styles.css';
import './team/team.css';
import App from './App.jsx';
import { applyTheme, savedTheme } from './theme.js';

applyTheme(savedTheme());

createRoot(document.getElementById('root')).render(<App />);
