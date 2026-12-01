import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import './filters.css';   // the side filters and their sheet (1 Dec 2026)
import './account.css';   // the account page (1 Dec 2026)

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
