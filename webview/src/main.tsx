import { render } from 'preact';
import { App } from './App';
import { CompareTabView } from './components/Compare';
import { send } from './store';
import './styles.css';

window.addEventListener('error', (e) => send({ type: 'log', level: 'error', message: `${e.message} (${e.filename}:${e.lineno})` }));
window.addEventListener('unhandledrejection', (e) => send({ type: 'log', level: 'error', message: `Unhandled rejection: ${String(e.reason)}` }));

const root = document.getElementById('root')!;
// The side-by-side tab of a comparison loads this bundle too, with its own view.
render(root.dataset.view === 'compare' ? <CompareTabView /> : <App />, root);
send({ type: 'ready' });
