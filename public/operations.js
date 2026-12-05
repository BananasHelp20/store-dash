'use strict';

const byId = (id) => document.getElementById(id);
function set(id, value) {
  const field = byId(id);
  field.classList.remove('checking');
  field.textContent = value;
}
const messages = byId('operations-feedback');
const overview = document.querySelector('.operations-overview');
const metrics = Array.from(overview.querySelectorAll('dd'));
const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
let busy = false;
let refreshTimer;
let lastHealthCheck = '';

function feedback(message, error = false, checking = false) {
  if (messages.textContent !== message) messages.textContent = message;
  messages.classList.toggle('error', error);
  messages.classList.toggle('checking', checking);
}

function row(title) {
  const item = document.createElement('li');
  const label = document.createElement('strong');
  label.textContent = title;
  item.append(label);
  return item;
}

function detail(item, text, className = '') {
  const label = document.createElement('span');
  if (className) label.className = className;
  label.textContent = text;
  item.append(label);
}

async function request(path, method = 'GET') {
  const response = await fetch(path, {
    method,
    headers: method === 'POST' ? { 'X-Dashboard-Request': '1' } : {},
    signal: AbortSignal.timeout(25000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || 'The dashboard could not complete the request.');
  return result;
}

function renderBackupProgress(active, progress) {
  const bar = byId('backup-progress-bar');
  const count = byId('backup-progress-count');
  byId('backup-progress').hidden = !active;
  if (!active) return;
  if (!progress?.total) {
    bar.removeAttribute('value');
    count.textContent = 'Waiting for progress';
    return;
  }
  const { processed, total, guest, guest_percent: guestPercent } = progress;
  bar.max = total;
  bar.value = processed + Math.min(.99, (guestPercent ?? 0) / 100);
  const current = guest === null ? '' : ' · Guest ' + guest + (guestPercent === null ? '' : ' (' + guestPercent + '%)');
  count.textContent = processed + ' of ' + total + ' guests processed' + current;
}

function renderBackup(backup) {
  const { target, state, last_run, guests, progress } = backup;
  byId('backup-start').disabled = state === 'running' || state === 'offline';
  renderBackupProgress(state === 'running', progress);
  set('destination', target.mounted ? decimal.format(target.free_bytes / 1e12) + ' TB free' : 'Not mounted');
  set('sync-state', { running: 'In progress', ready: 'Idle', offline: 'Waiting for HDD' }[state]);
  set('offsite', backup.offsite === 'not_configured' ? 'Not configured' : 'Unknown');
  const failures = new Map((last_run.failures ?? []).map(({ id, reason }) => [id, reason]));
  byId('guest-list').replaceChildren(...guests.map((guest) => {
    const item = row(guest.id + ' · ' + guest.name);
    if (failures.has(guest.id)) detail(item, failures.get(guest.id), 'backup-error');
    else detail(item, guest.last_recorded ? 'Last recorded success · ' + guest.last_recorded : 'No successful HDD backup in latest log');
    return item;
  }));
  if (state !== 'running' && last_run.finished && last_run.result !== 'success') {
    feedback('Last dashboard run failed · ' + last_run.finished, true);
  } else {
    feedback('');
  }
}

const reachableStates = new Set(['reachable', 'protected']);
const serviceStates = {
  reachable: 'Reachable', protected: 'Protected', error: 'HTTP error',
  no_dns: 'No DNS record', unreachable: 'Unreachable',
};

function renderServices(services) {
  const list = byId('service-list');
  const existing = new Map(Array.from(list.children, (entry) => [entry.dataset.hostname, entry]));
  for (const [index, service] of services.entries()) {
    const { hostname } = service;
    const entry = existing.get(hostname) ?? byId('service-entry').content.firstElementChild.cloneNode(true);
    existing.delete(hostname);
    entry.dataset.hostname = hostname;
    const [containerId, containerName] = service.container ?? [];
    const indicator = serviceStates[service.state] ?? 'Unknown';
    const latency = (milliseconds) => milliseconds == null ? '—' : decimal.format(milliseconds) + ' ms';
    const fields = {
      hostname,
      state: indicator,
      container: containerId == null ? 'Not identified' : 'CT ' + containerId + ' · ' + containerName,
      ping: { reply: 'Reply received', no_reply: 'No reply', unavailable: 'Unavailable' }[service.ping] ?? 'Unavailable',
      pingLatency: latency(service.ping_ms),
      https: indicator,
      httpStatus: service.https ?? '—',
      httpsLatency: latency(service.latency_ms),
    };
    for (const field of entry.querySelectorAll('[data-field]')) field.textContent = fields[field.dataset.field];
    entry.querySelector('.service-state').classList.toggle('service-problem', !reachableStates.has(service.state));
    const link = entry.querySelector('.service-link');
    link.href = 'https://' + hostname;
    link.setAttribute('aria-label', 'Open ' + hostname);
    if (list.children[index] !== entry) list.insertBefore(entry, list.children[index] ?? null);
  }
  for (const entry of existing.values()) entry.remove();
}

function renderHealth(report) {
  set('host-count', report.services.length);
  set('ping-count', report.services.filter((entry) => entry.ping === 'reply').length);
  set('https-count', report.services.filter((entry) => reachableStates.has(entry.state)).length);
  renderServices(report.services);
  lastHealthCheck = 'Last checked ' + new Date(report.checked_at * 1000).toLocaleTimeString();
  feedback(lastHealthCheck);
}

const isBackup = document.body.dataset.page === 'backup';
const interval = isBackup ? 8000 : 30000;
const refreshButton = byId(isBackup ? 'backup-start' : 'health-refresh');
const backupConfirmation = byId('backup-confirm');
let backupStartRequested = false;

async function refresh(start = false, manual = false) {
  if (busy || (!start && backupConfirmation?.open)) return;
  clearTimeout(refreshTimer);
  busy = true;
  if (!isBackup) refreshButton.setAttribute('aria-disabled', 'true');
  const previous = metrics.map((field) => field.classList.contains('checking') ? 'Unavailable' : field.textContent);
  overview.setAttribute('aria-busy', 'true');
  if (manual) feedback('Checking services', false, true);
  let nextInterval = interval;
  try {
    if (start) {
      feedback('');
      await request('/api/backup/start', 'POST');
      renderBackupProgress(true);
    }
    const report = await request(isBackup ? '/api/backup' : manual ? '/api/health?refresh=1' : '/api/health');
    if (isBackup) renderBackup(report);
    else renderHealth(report);
    if (isBackup && report.state === 'running') nextInterval = 3000;
    if (start && report.state === 'ready' && !report.last_run.finished) {
      renderBackupProgress(true);
      nextInterval = 3000;
    }
  } catch (error) {
    const explanation = error.message || 'Status is unavailable.';
    const stale = previous.some((value) => value !== 'Unavailable');
    const message = stale ? 'Showing stale results. ' + explanation : explanation;
    feedback(lastHealthCheck ? message + ' · ' + lastHealthCheck : message, true);
    metrics.forEach((field, index) => set(field.id, previous[index]));
    if (isBackup) set('sync-state', 'Unavailable');
  } finally {
    busy = false;
    overview.setAttribute('aria-busy', 'false');
    if (start) backupStartRequested = false;
    if (!isBackup) refreshButton.removeAttribute('aria-disabled');
    if (backupStartRequested) refresh(true);
    else if (!document.hidden) refreshTimer = setTimeout(refresh, nextInterval);
  }
}

if (isBackup) {
  refreshButton.addEventListener('click', () => {
    if (backupStartRequested) return;
    backupConfirmation.returnValue = '';
    backupConfirmation.showModal();
  });
  backupConfirmation.addEventListener('close', () => {
    if (backupConfirmation.returnValue === 'run') {
      backupStartRequested = true;
      refresh(true);
    } else {
      refreshButton.focus({ preventScroll: true });
      clearTimeout(refreshTimer);
      if (!document.hidden) refreshTimer = setTimeout(refresh, interval);
    }
  });
} else {
  refreshButton.addEventListener('click', () => refresh(false, true));
  byId('service-list').addEventListener('click', (event) => {
    const summary = event.target.closest('.service-details > summary');
    if (!summary) return;
    const details = summary.parentElement;
    const panel = details.querySelector('.service-content-shell');
    const expanded = !details.open || details.hasAttribute('data-closing');
    event.preventDefault();
    summary.setAttribute('aria-expanded', String(expanded));
    details.toggleAttribute('data-closing', !expanded);
    animateDashboardDisclosure(panel, expanded, (visible) => {
      details.open = visible;
      if (!visible) details.removeAttribute('data-closing');
    });
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(refreshTimer);
  else refresh();
});
refresh();
