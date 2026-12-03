const $ = id => document.getElementById(id);
const form = $('configuration-form');
const names = { alldebrid: 'AllDebrid', realdebrid: 'Real-Debrid', debridlink: 'Debrid-Link', premiumize: 'Premiumize' };
let managementToken = new URLSearchParams(location.hash.slice(1)).get('manage') || '';
let savedProvider = null;
let managementUrl = managementToken ? `${location.origin}/configure#manage=${encodeURIComponent(managementToken)}` : '';
let busy = false;
const selectedProvider = () => form.elements.debridProvider.value;

function status(message, kind = '') {
  $('status').textContent = message;
  $('status').dataset.kind = kind;
}
function setBusy(value) {
  busy = value;
  $('save-button').disabled = value;
  $('delete-button').disabled = value;
  form.setAttribute('aria-busy', String(value));
}
function updateKeyFields() {
  $('debrid-key-label').textContent = `${names[selectedProvider()]} API key`;
  const canKeep = Boolean(managementToken && savedProvider === selectedProvider());
  $('debrid-key').required = !canKeep;
  $('debrid-key').placeholder = canKeep ? 'Saved securely · leave blank to keep' : 'Paste your API key';
  $('elysium-key').required = !savedProvider;
  $('elysium-key').placeholder = savedProvider ? 'Saved securely · leave blank to keep' : 'els_…';
}
async function api(path, method, data) {
  const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), cache: 'no-store', credentials: 'omit' });
  let result;
  try { result = await response.json(); } catch { throw new Error('The server could not complete this request. Try again shortly.'); }
  if (!response.ok) throw new Error(result.error?.message || 'The request could not be completed.');
  return result;
}
function showResult(result, edited = false) {
  document.querySelectorAll('.copy-fallback').forEach(element => element.remove());
  $('before-install').hidden = true;
  $('install-result').hidden = false;
  $('management-actions').hidden = false;
  $('manifest-url').value = result.manifestUrl;
  $('install-stremio').href = result.installUrl;
  if (result.managementUrl) {
    managementUrl = result.managementUrl;
    managementToken = new URLSearchParams(new URL(managementUrl).hash.slice(1)).get('manage');
    history.replaceState(null, '', `/configure#manage=${encodeURIComponent(managementToken)}`);
  }
  savedProvider = result.settings.debridProvider;
  form.elements.debridProvider.value = savedProvider;
  $('language').value = result.settings.language;
  $('max-streams').value = result.settings.maxStreams;
  $('elysium-key').value = '';
  $('debrid-key').value = '';
  $('form-title').textContent = 'Manage your setup';
  $('mode-badge').textContent = 'Saved configuration';
  $('save-button').textContent = 'Save and renew install link';
  if (edited) $('reinstall-note').textContent = 'Your old install link has been revoked. Reinstall this new link in your player. Your management link stays the same.';
  updateKeyFields();
}
for (const input of form.elements.debridProvider) input.addEventListener('change', () => { $('debrid-key').value = ''; updateKeyFields(); });
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true);
  status('Checking your accounts and saving your configuration…');
  const editing = Boolean(managementToken);
  try {
    const data = { elysiumKey: $('elysium-key').value, debridKey: $('debrid-key').value, debridProvider: selectedProvider(),
      language: $('language').value, maxStreams: Number($('max-streams').value), ...(editing ? { managementToken } : {}) };
    const result = await api('/api/profiles', editing ? 'PATCH' : 'POST', data);
    showResult(result, editing);
    status(editing ? 'Changes saved. Install the renewed link in your player.' : 'Your private install link is ready. Save your management link too.', 'success');
    $('install-result').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'nearest' });
  } catch (error) { status(error.message || 'Could not reach this server. Please try again.', 'error'); }
  finally { setBusy(false); }
});

async function copy(value, button) {
  try {
    await navigator.clipboard.writeText(value);
    const original = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = original; }, 1800);
  } catch {
    // Copy remains possible on browsers without Clipboard API permission.
    const input = document.createElement('textarea');
    button.parentElement.querySelectorAll('.copy-fallback').forEach(element => element.remove());
    input.className = 'copy-fallback';
    input.value = value; input.readOnly = true; input.setAttribute('aria-label', 'Select and copy this private link');
    button.after(input); input.focus(); input.select();
    status('Select and copy the link shown below the button.', '');
  }
}
$('copy-manifest').addEventListener('click', event => copy($('manifest-url').value, event.currentTarget));
$('copy-management').addEventListener('click', event => copy(managementUrl, event.currentTarget));
$('delete-button').addEventListener('click', async () => {
  if (busy || !confirm('Delete this configuration and revoke its installation links? You can create a new setup later.')) return;
  setBusy(true);
  try {
    await api('/api/profiles', 'DELETE', { managementToken });
    managementToken = ''; managementUrl = ''; savedProvider = null;
    document.querySelectorAll('.copy-fallback').forEach(element => element.remove());
    history.replaceState(null, '', '/configure');
    form.reset(); $('elysium-key').value = ''; $('debrid-key').value = '';
    $('install-result').hidden = true; $('management-actions').hidden = true; $('before-install').hidden = false;
    $('manifest-url').value = ''; $('install-stremio').href = '#';
    $('reinstall-note').textContent = 'Keep both links private. Your installation link grants streaming access through your accounts.';
    $('form-title').textContent = 'Make it yours'; $('mode-badge').textContent = 'Personal setup'; $('save-button').textContent = 'Create my install link';
    updateKeyFields();
    status('Configuration deleted. Its installation and management links are now revoked.', 'success');
  } catch (error) { status(error.message || 'Could not delete the configuration.', 'error'); }
  finally { setBusy(false); }
});

async function start() {
  if (!managementToken) return;
  setBusy(true);
  status('Loading your saved configuration…');
  try {
    showResult(await api('/api/profiles/read', 'POST', { managementToken }));
    status('Your API keys stay hidden. Leave a key blank to keep it. Saving changes renews your install link.');
  } catch (error) {
    managementToken = ''; managementUrl = '';
    history.replaceState(null, '', '/configure');
    status(`${error.message} You can create a new configuration below.`, 'error');
  } finally { setBusy(false); }
}
start();
