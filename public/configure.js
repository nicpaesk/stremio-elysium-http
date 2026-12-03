const $ = id => document.getElementById(id);
const form = $('configuration-form');
const names = { none: 'Elysium direct', alldebrid: 'AllDebrid', realdebrid: 'Real-Debrid', debridlink: 'Debrid-Link', premiumize: 'Premiumize', onefichier: '1Fichier Premium' };
const cacheDefaults = Object.freeze({ metadata: 3600, titles: 21600, releases: 300, hoster: 1800, playback: 60 });
const initialHash = new URLSearchParams(location.hash.slice(1));
let managementToken = initialHash.get('manage') || '';
let requestedUuid = initialHash.get('profile') || '';
const legacyAccess = initialHash.get('legacy') === '1';
let profile = null;
let busy = false;
let conflicted = false;
let action = '';
let pendingEmailConfirmation = false;
let accountInputRevision = 0;
const selectedProvider = () => form.elements.debridProvider.value;
const buttons = ['save-button', 'login-button', 'claim-button', 'logout-button', 'rotate-button', 'password-button', 'delete-button', 'reload-button', 'confirm-action', 'cancel-action', 'new-setup-button', 'show-login-button', 'reset-cache-defaults', 'clear-search-cache', 'clear-playback-cache'];
const accessButtons = ['save-button', 'rotate-button', 'password-button', 'delete-button', 'reset-cache-defaults', 'clear-search-cache', 'clear-playback-cache'];

function status(message, kind = '') {
  $('status').textContent = message;
  $('status').dataset.kind = kind;
}
function setPendingEmailConfirmation(value) {
  pendingEmailConfirmation = value;
  $('alldebrid-confirmation').hidden = !value;
  $('save-button').textContent = value ? "I've confirmed the email — continue"
    : profile && !profile.legacy ? 'Save changes' : 'Create my install link';
  if (value) $('save-button').setAttribute('aria-describedby', 'alldebrid-confirmation');
  else $('save-button').removeAttribute('aria-describedby');
}
function accountInputsChanged() {
  accountInputRevision++;
  setPendingEmailConfirmation(false);
}
function setBusy(value) {
  busy = value;
  for (const id of buttons) $(id).disabled = value || (conflicted && accessButtons.includes(id));
  for (const id of ['configuration-form', 'login-form', 'claim-form', 'action-form']) $(id).setAttribute('aria-busy', String(value));
}
function clearPasswords(container = document) {
  container.querySelectorAll('input[type="password"]').forEach(input => {
    if (!['elysium-key', 'debrid-key'].includes(input.id)) { input.value = ''; input.setCustomValidity(''); }
  });
}
function clearCopyFallbacks() { document.querySelectorAll('.copy-fallback').forEach(element => element.remove()); }
function updateKeyFields() {
  const noProvider = selectedProvider() === 'none';
  $('provider-key-fields').hidden = noProvider;
  $('debrid-key').disabled = noProvider;
  if (noProvider) $('debrid-key').value = '';
  else $('optional-providers').open = true;
  $('debrid-key-label').textContent = `${names[selectedProvider()]} API key`;
  const direct = selectedProvider() === 'onefichier';
  $('onefichier-key-help').hidden = !direct;
  $('onefichier-warning').hidden = !direct;
  $('debrid-help').textContent = (direct
    ? 'Use your 1Fichier Premium API key, not your account password.'
    : 'Use an API key from your provider account, not your password. Your plan must support 1Fichier.')
    + ' Links already resolved by Elysium stream directly without using this provider.';
  $('debrid-key').setAttribute('aria-describedby', direct ? 'debrid-help onefichier-key-help onefichier-warning' : 'debrid-help');
  const editing = profile && !profile.legacy;
  const canKeep = editing && profile.settings.hasDebridKey === true && profile.settings.debridProvider === selectedProvider();
  $('debrid-key').required = !noProvider && !canKeep;
  $('debrid-key').placeholder = canKeep ? 'Saved securely · leave blank to keep' : 'Paste your API key';
  $('elysium-key').required = !editing;
  $('elysium-key').placeholder = editing ? 'Saved securely · leave blank to keep' : 'els_…';
}
function updateMetadataField() {
  const saved = Boolean(profile && !profile.legacy && profile.settings.hasAiometadataUrl);
  $('clear-aiometadata-label').hidden = !saved;
  if (!saved) $('clear-aiometadata').checked = false;
  const removing = saved && $('clear-aiometadata').checked;
  $('aiometadata-url').disabled = removing;
  $('aiometadata-url').placeholder = saved ? 'Saved securely · leave blank to keep' : 'https://…/manifest.json';
  $('aiometadata-state').textContent = removing
    ? 'Saving will remove the saved URL and restore Cinemeta.'
    : saved ? 'AIOMetadata is configured. Leave the URL blank to keep it, or enter a new URL to replace it.'
      : 'Leave empty to use Cinemeta.';
}
function updatePlaybackCacheMode() {
  $('cache-playback-scope').textContent = form.elements.playbackCacheMode.value === 'ttl'
    ? 'Applies to Elysium links and optional providers.'
    : 'Applies to optional providers; Elysium links use reuse mode.';
}
function view(mode) {
  accountInputsChanged();
  $('configuration-form').hidden = !['create', 'edit'].includes(mode);
  $('login-form').hidden = mode !== 'login';
  $('claim-form').hidden = mode !== 'claim';
  $('account-nav').hidden = ['edit', 'claim'].includes(mode);
  $('signed-in-bar').hidden = mode !== 'edit';
  $('management-actions').hidden = mode !== 'edit';
  $('cache-actions').hidden = mode !== 'edit';
  $('create-password-fields').hidden = mode !== 'create';
  $('create-password-fields').disabled = mode !== 'create';
  $('new-setup-button').classList.toggle('active', mode === 'create');
  $('show-login-button').classList.toggle('active', mode === 'login');
  $('new-setup-button').setAttribute('aria-pressed', String(mode === 'create'));
  $('show-login-button').setAttribute('aria-pressed', String(mode === 'login'));
  $('save-button').textContent = mode === 'edit' ? 'Save changes' : 'Create my install link';
  updateKeyFields();
  updateMetadataField();
  updatePlaybackCacheMode();
}
function clearProfile() {
  profile = null;
  accountInputsChanged();
  conflicted = false;
  $('reload-button').hidden = true;
  $('install-result').hidden = true;
  $('cache-actions').hidden = true;
  $('before-install').hidden = false;
  $('manifest-url').value = '';
  $('profile-uuid').value = '';
  $('install-stremio').href = '#';
  form.reset();
  $('optional-providers').open = false;
  $('cache-settings').open = false;
  $('metadata-settings').open = false;
  $('aiometadata-url').value = '';
  $('aiometadata-url').disabled = false;
  $('clear-aiometadata').checked = false;
  $('elysium-key').value = ''; $('debrid-key').value = '';
  clearPasswords(); clearCopyFallbacks();
  if ($('access-dialog').open) $('access-dialog').close();
}
function showProfile(result) {
  profile = result;
  accountInputsChanged();
  requestedUuid = result.uuid;
  conflicted = false;
  $('reload-button').hidden = true;
  clearCopyFallbacks(); clearPasswords();
  form.elements.debridProvider.value = result.settings.debridProvider || 'none';
  $('optional-providers').open = selectedProvider() !== 'none';
  $('language').value = result.settings.language;
  $('max-streams').value = result.settings.maxStreams;
  for (const [key, fallback] of Object.entries(cacheDefaults)) $(`cache-${key}`).value = result.settings.cacheTtl?.[key] ?? fallback;
  form.elements.playbackCacheMode.value = result.settings.playbackCacheMode
    ?? (Number($('cache-playback').value) === cacheDefaults.playback ? 'reuse' : 'ttl');
  $('elysium-key').value = ''; $('debrid-key').value = '';
  $('aiometadata-url').value = '';
  $('clear-aiometadata').checked = false;
  $('login-uuid').value = result.uuid;
  $('legacy-access-note').hidden = true;
  if (result.legacy) {
    $('claim-uuid').value = result.uuid;
    view('claim');
    return;
  }
  managementToken = '';
  history.replaceState(null, '', `/configure#profile=${encodeURIComponent(result.uuid)}`);
  $('manifest-url').value = result.manifestUrl;
  $('profile-uuid').value = result.uuid;
  $('install-stremio').href = result.installUrl;
  $('before-install').hidden = true;
  $('install-result').hidden = false;
  $('reinstall-note').textContent = 'Keep your installation link private: it grants streaming access through your accounts. Saving preferences keeps this link.';
  view('edit');
}
async function api(path, method, data) {
  let response;
  try {
    response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), cache: 'no-store', credentials: 'same-origin' });
  } catch { throw new Error('Could not reach this server. Please try again.'); }
  let result;
  try { result = response.status === 204 ? {} : await response.json(); }
  catch { throw new Error('The server could not complete this request. Try again shortly.'); }
  if (!response.ok) {
    const error = new Error(result.error?.message || 'The request could not be completed.');
    error.status = response.status;
    error.code = result.error?.code;
    throw error;
  }
  return result;
}
function handleError(error, inDialog = false) {
  setPendingEmailConfirmation(false);
  if (error.status === 409 && profile && !profile.legacy) {
    conflicted = true;
    if ($('access-dialog').open) $('access-dialog').close();
    $('reload-button').hidden = false;
    status('This configuration changed in another request. Reload the saved configuration, review it, and try again. Your changes have not been resubmitted.', 'error');
    return;
  }
  if (error.status === 401 && ['AUTH_REQUIRED', 'UNAUTHORIZED'].includes(error.code) && profile && !profile.legacy && (!inDialog || error.code === 'AUTH_REQUIRED')) {
    const uuid = profile.uuid;
    clearProfile();
    $('login-uuid').value = uuid;
    view('login');
    status('Please sign in again to edit this configuration.', 'error');
    return;
  }
  if (inDialog) {
    $('action-status').textContent = error.message;
    $('action-status').dataset.kind = 'error';
  } else status(error.message, 'error');
}
function matchingPasswords(passwordId, confirmId) {
  const input = $(confirmId);
  input.setCustomValidity($(passwordId).value === input.value ? '' : 'Passwords do not match.');
  const valid = input.reportValidity();
  return valid;
}
for (const [passwordId, confirmId] of [['create-password', 'create-confirm'], ['claim-password', 'claim-confirm'], ['new-password', 'new-confirm']]) {
  for (const id of [passwordId, confirmId]) $(id).addEventListener('input', () => $(confirmId).setCustomValidity(''));
}
$('aiometadata-url').addEventListener('invalid', () => { $('metadata-settings').open = true; });
$('debrid-key').addEventListener('invalid', () => { $('optional-providers').open = true; });
$('clear-aiometadata').addEventListener('change', () => {
  if ($('clear-aiometadata').checked) $('aiometadata-url').value = '';
  updateMetadataField();
});
for (const key of Object.keys(cacheDefaults)) {
  $(`cache-${key}`).addEventListener('invalid', () => { $('cache-settings').open = true; });
}
$('playback-cache-mode').addEventListener('change', updatePlaybackCacheMode);
$('reset-cache-defaults').addEventListener('click', () => {
  if (busy || conflicted) return;
  for (const [key, value] of Object.entries(cacheDefaults)) $(`cache-${key}`).value = value;
  form.elements.playbackCacheMode.value = 'reuse';
  updatePlaybackCacheMode();
  status('Cache defaults restored in the form. Save the configuration to apply them.');
});
async function clearCache(cache) {
  if (busy || conflicted || !profile || profile.legacy) return;
  const currentProfile = profile;
  setBusy(true);
  status(cache === 'search' ? 'Clearing search cache…' : 'Clearing playback links…');
  try {
    const result = await api('/api/profiles/cache', 'POST', { uuid: currentProfile.uuid, revision: currentProfile.revision, cache });
    if (profile !== currentProfile || result.uuid !== currentProfile.uuid || !Number.isSafeInteger(result.revision)
      || result.revision <= currentProfile.revision) throw new Error('The cache response could not be verified. Reload your saved configuration before trying again.');
    // This operation changes no settings. Do not repopulate the form: the user
    // may have unsaved preferences or replacement credentials in its fields.
    profile.revision = result.revision;
    status(`${cache === 'search' ? 'Search cache' : 'Playback links'} cleared for your saved configuration. Unsaved form edits are preserved.`, 'success');
  } catch (error) { handleError(error); }
  finally { setBusy(false); }
}
$('clear-search-cache').addEventListener('click', () => clearCache('search'));
$('clear-playback-cache').addEventListener('click', () => clearCache('playback'));
for (const id of ['elysium-key', 'debrid-key']) {
  for (const event of ['input', 'change']) $(id).addEventListener(event, accountInputsChanged);
}
for (const input of form.elements.debridProvider) input.addEventListener('change', () => {
  accountInputsChanged();
  $('debrid-key').value = '';
  updateKeyFields();
});
$('new-setup-button').addEventListener('click', () => {
  if (busy) return;
  managementToken = ''; requestedUuid = '';
  clearProfile(); history.replaceState(null, '', '/configure');
  $('legacy-access-note').hidden = true;
  view('create'); status('');
});
$('show-login-button').addEventListener('click', () => {
  if (busy) return;
  clearPasswords(); view('login'); status(''); $('login-uuid').focus();
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || conflicted) return;
  const editing = Boolean(profile && !profile.legacy);
  if (!editing && !matchingPasswords('create-password', 'create-confirm')) return;
  const submittedAccountRevision = accountInputRevision;
  let preservePasswords = false;
  setBusy(true); status(selectedProvider() === 'none' ? 'Checking your Elysium account and saving your configuration…' : 'Checking your accounts and saving your configuration…');
  try {
    const data = { elysiumKey: $('elysium-key').value, debridKey: selectedProvider() === 'none' ? '' : $('debrid-key').value, debridProvider: selectedProvider(),
      language: $('language').value, maxStreams: Number($('max-streams').value),
      aiometadataUrl: $('aiometadata-url').value.trim(),
      ...($('clear-aiometadata').checked ? { clearAiometadataUrl: true } : {}),
      cacheTtl: Object.fromEntries(Object.keys(cacheDefaults).map(key => [key, Number($(`cache-${key}`).value)])),
      playbackCacheMode: form.elements.playbackCacheMode.value,
      ...(editing ? { uuid: profile.uuid, revision: profile.revision } : { password: $('create-password').value, remember: $('create-remember').checked }) };
    const result = await api('/api/profiles', editing ? 'PATCH' : 'POST', data);
    showProfile(result);
    status(editing ? 'Changes saved. Your installation link is unchanged; refresh the stream list in your player.' : 'Your private install link is ready. Save your UUID and password in your password manager.', 'success');
    if (!editing) $('install-result').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'nearest' });
  } catch (error) {
    if (error.code === 'ALLDEBRID_AUTH_BLOCKED' && selectedProvider() === 'alldebrid' && submittedAccountRevision === accountInputRevision) {
      preservePasswords = true;
      setPendingEmailConfirmation(true);
      status('');
    } else if (error.code === 'ALLDEBRID_AUTH_BLOCKED') {
      setPendingEmailConfirmation(false);
      status('Account details changed during verification. Submit the updated details to continue.');
    } else handleError(error);
  } finally {
    if (!preservePasswords || !pendingEmailConfirmation) clearPasswords(form);
    setBusy(false);
  }
});
$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  setBusy(true); status('Signing in…');
  try {
    showProfile(await api('/api/login', 'POST', { uuid: $('login-uuid').value.trim(), password: $('login-password').value, remember: $('login-remember').checked }));
    status('Signed in. Leave saved API keys and the metadata URL blank to keep them.', 'success');
  } catch (error) { handleError(error); }
  finally { clearPasswords($('login-form')); setBusy(false); }
});
$('claim-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !matchingPasswords('claim-password', 'claim-confirm')) return;
  setBusy(true); status('Setting your editing password…');
  try {
    showProfile(await api('/api/profiles/claim', 'POST', { managementToken, password: $('claim-password').value, remember: $('claim-remember').checked }));
    status('Password set. Your installation link is unchanged, and the old management link is disabled. Save your UUID and password.', 'success');
  } catch (error) { handleError(error); }
  finally { clearPasswords($('claim-form')); setBusy(false); }
});
$('logout-button').addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  try {
    await api('/api/logout', 'POST', {});
    const uuid = profile?.uuid || requestedUuid;
    clearProfile(); $('login-uuid').value = uuid; view('login');
    status('Signed out. Your installed add-on continues to work.', 'success');
  } catch (error) { handleError(error); }
  finally { setBusy(false); }
});
$('reload-button').addEventListener('click', async () => {
  if (busy || !profile) return;
  setBusy(true);
  try {
    showProfile(await api('/api/session', 'POST', { uuid: profile.uuid }));
    status('Latest saved settings loaded. Review them before making further changes.', 'success');
  } catch (error) { handleError(error); }
  finally { setBusy(false); }
});

async function copy(value, button) {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    const original = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = original; }, 1800);
  } catch {
    const input = document.createElement('textarea');
    button.parentElement.querySelectorAll('.copy-fallback').forEach(element => element.remove());
    input.className = 'copy-fallback'; input.value = value; input.readOnly = true;
    input.setAttribute('aria-label', 'Select and copy this value');
    button.after(input); input.focus(); input.select();
    status('Select and copy the value shown below the button.');
  }
}
$('copy-manifest').addEventListener('click', event => copy($('manifest-url').value, event.currentTarget));
$('copy-uuid').addEventListener('click', event => copy($('profile-uuid').value, event.currentTarget));

const actions = {
  rotate: ['Regenerate installation link', 'This revokes your old installation link. Reinstall the new link in every player. Your UUID, password and settings stay the same.', 'Regenerate link'],
  password: ['Change your password', 'Other editing sessions will be signed out. Your existing installation link will keep working.', 'Change password'],
  delete: ['Delete this configuration', 'This permanently deletes the saved setup and revokes its installation link. Already-issued provider media URLs may work until they expire.', 'Delete configuration'],
};
function openAction(type) {
  if (busy || conflicted || !profile || profile.legacy) return;
  action = type;
  $('action-form').reset(); clearPasswords($('action-form'));
  $('action-title').textContent = actions[type][0];
  $('action-description').textContent = actions[type][1];
  $('confirm-action').textContent = actions[type][2];
  $('confirm-action').classList.toggle('destructive', type === 'delete');
  $('action-uuid').value = profile.uuid;
  $('new-password-fields').hidden = type !== 'password';
  $('new-password').disabled = type !== 'password'; $('new-confirm').disabled = type !== 'password';
  $('action-status').textContent = '';
  $('new-confirm').setCustomValidity('');
  $('access-dialog').showModal(); $('action-password').focus();
}
$('rotate-button').addEventListener('click', () => openAction('rotate'));
$('password-button').addEventListener('click', () => openAction('password'));
$('delete-button').addEventListener('click', () => openAction('delete'));
$('cancel-action').addEventListener('click', () => { if (!busy) $('access-dialog').close(); });
$('access-dialog').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
$('access-dialog').addEventListener('close', () => clearPasswords($('action-form')));
$('action-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !profile || conflicted) return;
  if (action === 'password' && !matchingPasswords('new-password', 'new-confirm')) return;
  setBusy(true); $('action-status').textContent = 'Saving…'; $('action-status').dataset.kind = '';
  const data = { uuid: profile.uuid, revision: profile.revision, currentPassword: $('action-password').value };
  try {
    if (action === 'delete') {
      await api('/api/profiles', 'DELETE', data);
      managementToken = ''; requestedUuid = '';
      clearProfile(); $('login-uuid').value = ''; history.replaceState(null, '', '/configure'); view('create');
      status('Configuration deleted. Its installation link and editing sessions are revoked.', 'success');
    } else {
      const result = action === 'password'
        ? await api('/api/profiles/password', 'POST', { ...data, newPassword: $('new-password').value, remember: $('action-remember').checked })
        : await api('/api/profiles/rotate', 'POST', data);
      $('access-dialog').close(); showProfile(result);
      if (action === 'rotate') {
        $('reinstall-note').textContent = 'Your old installation link is revoked. Install this new link in every player. Your UUID and password are unchanged.';
        status('New installation link created. Reinstall it in your players.', 'success');
      } else status('Password changed. Update your password manager. Your installation link is unchanged.', 'success');
    }
  } catch (error) { handleError(error, true); }
  finally { clearPasswords($('action-form')); setBusy(false); }
});

async function start() {
  view(requestedUuid ? 'login' : 'create');
  $('login-uuid').value = requestedUuid;
  $('legacy-access-note').hidden = !legacyAccess;
  setBusy(true);
  try {
    if (managementToken) {
      status('Loading your existing configuration…');
      showProfile(await api('/api/profiles/read', 'POST', { managementToken }));
      status('Choose an editing password once. Your existing installation will keep working.');
    } else {
      const result = await api('/api/session', 'POST', requestedUuid ? { uuid: requestedUuid } : {});
      showProfile(result);
      status('Signed in. Leave saved API keys and the metadata URL blank to keep them.');
    }
  } catch (error) {
    if (managementToken) {
      managementToken = ''; clearProfile(); view('login');
      history.replaceState(null, '', '/configure');
      status(`${error.message} If you already set a password, sign in with your UUID instead.`, 'error');
    } else if (error.status !== 401) handleError(error);
  } finally { setBusy(false); }
}
// Back/forward navigation to a different profile must not reuse the visible editor.
$('login-uuid').addEventListener('input', () => { $('legacy-access-note').hidden = !legacyAccess || $('login-uuid').value.trim() !== requestedUuid; });
window.addEventListener('hashchange', () => location.reload());
start();
