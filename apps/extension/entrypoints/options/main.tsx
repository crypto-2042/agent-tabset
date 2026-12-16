import { watchAppearance } from '../../ui/i18n.js';
import { SettingsPage } from '../../ui/settings-page.js';
import { render } from 'preact';
import '../../ui/style.css';

const root = document.getElementById('app');
if (root) watchAppearance(() => render(<SettingsPage />, root));
