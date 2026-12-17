import { render } from 'preact';
import { App } from './App';
import { CompareTabView } from './components/Compare';
import { PlanDocument } from './components/Plan';
import { send } from './store';
import './styles.css';

window.addEventListener('error', (e) => send({ type: 'log', level: 'error', message: `${e.message} (${e.filename}:${e.lineno})` }));
window.addEventListener('unhandledrejection', (e) => send({ type: 'log', level: 'error', message: `Unhandled rejection: ${String(e.reason)}` }));

const root = document.getElementById('root')!;
// The same bundle draws the chat, the side-by-side tab of a comparison, or (in the plan's own editor tab) only the plan.
render(root.dataset.view === 'compare' ? <CompareTabView /> : root.dataset.surface === 'plan' ? <PlanDocument /> : <App />, root);
send({ type: 'ready' });
