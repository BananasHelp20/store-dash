'use strict';

const byId = (id) => document.getElementById(id);
const tree = byId('tree');
const tray = byId('tray');
const detailsTitle = byId('details-title');
const detailsPanel = tray.closest('.tray');
const editor = byId('editor');
const confirmDialog = byId('confirm');
const moveDialog = byId('move');
const editForm = byId('edit-form');
const confirmForm = byId('confirm-form');
const moveForm = byId('move-form');
const moveDestination = moveForm.elements.namedItem('destination');
const movePosition = moveForm.elements.namedItem('position');
const addDevice = byId('add-device');
const dialogTriggers = new WeakMap();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const driveTypes = ['HDD', 'SSD'];
const componentSections = { cpu: 'Processors', ram: 'RAM modules', gpu: 'Graphics cards', monitor: 'Monitors' };
const movableSelector = '[data-drive-id], [data-monitor-id]';
const healthLabels = { good: 'Good', caution: 'Caution', bad: 'Bad' };
const openDevices = new Set();
const capacityNumber = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
let devices = [];
let selection = null;
let edit = null;
let removal = null;
let moveSelection = null;
let moving = false;
let dragged = null;
let dropMark = null;
let suppressedClick = null;

const masthead = document.querySelector('.masthead');
function syncHeaderHeight() {
  document.documentElement.style.setProperty('--device-map-header-height', masthead.offsetHeight + 'px');
}
syncHeaderHeight();
new ResizeObserver(syncHeaderHeight).observe(masthead);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className) {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function feedback(message, error = false) {
  byId('feedback').textContent = message;
  byId('feedback').classList.toggle('error', error);
}

function capacityFields(mb) {
  return mb >= 1_000_000
    ? { capacity: mb / 1_000_000, unit: 'TB' }
    : { capacity: mb / 1_000, unit: 'GB' };
}

function formatCapacity(mb) {
  const { capacity, unit } = capacityFields(mb);
  return capacityNumber.format(capacity) + ' ' + unit;
}

function usableDrives(parts) {
  return parts.filter((part) => part.health !== 'bad');
}

function revealDetails(focusTarget) {
  detailsPanel.scrollTop = 0;
  focusTarget.focus({ preventScroll: true });
  const panel = detailsPanel.getBoundingClientRect();
  const headerBottom = masthead.getBoundingClientRect().bottom;
  if (panel.top < headerBottom || panel.bottom > window.innerHeight) {
    window.scrollBy({ top: panel.top - headerBottom, behavior: 'instant' });
  }
}

function markDrop(node, position) {
  if (dropMark && dropMark !== node) delete dropMark.dataset.dropPosition;
  dropMark = node;
  if (node) node.dataset.dropPosition = position;
}

function treePositions() {
  const positions = new Map();
  for (const node of tree.querySelectorAll('.device-item, ' + movableSelector)) {
    const box = node.getBoundingClientRect();
    if (!box.height) continue;
    const key = movableKey(node) ?? node.id;
    positions.set(key, { node, x: box.left + scrollX, y: box.top + scrollY });
  }
  return positions;
}

function movableKey(node) {
  if (node.dataset.monitorId) return 'monitor-' + node.dataset.monitorId;
  return node.dataset.driveId;
}

function partKey(part) {
  return part.kind ? part.kind + '-' + part.id : String(part.id);
}

function partsOf(device, kind) {
  return kind ? (device.components ?? []).filter((item) => item.kind === kind) : device.parts;
}

function animateDriveMove(previous, movedKey) {
  for (const [key, next] of treePositions()) {
    const before = previous.get(key);
    const moved = key === movedKey;
    const x = before ? before.x - next.x : 0;
    const y = before ? before.y - next.y : 10;
    if (!moved && (!before || Math.abs(x) + Math.abs(y) < 1)) continue;
    // Keep a cross-device move local to its landing point when the source is far away.
    const limit = moved ? 92 : 72;
    const offset = (value) => Math.max(-limit, Math.min(limit, value));
    const origin = 'translate(' + offset(x) + 'px, ' + offset(y) + 'px)';
    next.node.animate(
      [{ transform: moved ? origin + ' scale(.98)' : origin }, { transform: 'translate(0, 0) scale(1)' }],
      { duration: moved ? 420 : 290, easing: 'cubic-bezier(.2,.8,.2,1)' },
    );
    if (moved) next.node.classList.add('drive-arrived');
  }
}

function hitDropTarget(drag) {
  const node = document.elementFromPoint(drag.x, drag.y)?.closest('.part-item, .device-header');
  if (!node || !tree.contains(node) || node === drag.node) return null;
  const anchorId = drag.part.kind ? node.dataset.monitorId : node.dataset.driveId;
  if (node.matches('.part-item') && !anchorId) return null;
  const device = Number(node.closest('.device-row').dataset.deviceId);
  const anchor = anchorId ? Number(anchorId) : null;
  const bounds = node.getBoundingClientRect();
  const after = anchor !== null && drag.y > bounds.top + bounds.height / 2;
  return { node, device, anchor, after, position: anchor === null ? 'device' : after ? 'after' : 'before' };
}

function drawDrag(drag) {
  drag.preview.style.transform = 'translate3d(' + (drag.x - drag.grabX) + 'px, ' + (drag.y - drag.grabY) + 'px, 0)';
  const target = hitDropTarget(drag);
  markDrop(target?.node ?? null, target?.position);
  return target;
}

function scrollWhileDragging(drag) {
  if (dragged !== drag) return;
  const edge = 56;
  const top = masthead.offsetHeight;
  let distance = 0;
  if (drag.y >= top && drag.y < top + edge) distance = drag.y - top - edge;
  else if (drag.y <= innerHeight && drag.y > innerHeight - edge) distance = drag.y - innerHeight + edge;
  if (distance) {
    window.scrollBy({ top: distance / 4, behavior: 'instant' });
    drawDrag(drag);
  }
  drag.scrollFrame = requestAnimationFrame(() => scrollWhileDragging(drag));
}

function clearDrag(drag) {
  drag.preview?.remove();
  drag.node.classList.remove('dragging');
  tree.classList.remove('is-dragging');
  markDrop(null);
}

function releaseDrag(drag) {
  dragged = null;
  cancelAnimationFrame(drag.scrollFrame);
  if (tree.hasPointerCapture(drag.pointerId)) tree.releasePointerCapture(drag.pointerId);
  if (!drag.preview) return;
  suppressedClick = drag.node;
  setTimeout(() => { if (suppressedClick === drag.node) suppressedClick = null; }, 0);
}

tree.addEventListener('pointerdown', (event) => {
  if (moving || event.button !== 0 || !event.isPrimary || event.pointerType !== 'mouse') return;
  const node = event.target.closest(movableSelector);
  if (!node) return;
  const device = devices.find((item) => item.id === Number(node.closest('.device-row').dataset.deviceId));
  const part = partsOf(device, node.dataset.monitorId ? 'monitor' : undefined)
    .find((item) => item.id === Number(node.dataset.monitorId ?? node.dataset.driveId));
  const bounds = node.getBoundingClientRect();
  dragged = {
    node, part, source: device.id, pointerId: event.pointerId,
    startX: event.clientX, startY: event.clientY,
    grabX: event.clientX - bounds.left, grabY: event.clientY - bounds.top,
    width: bounds.width, height: bounds.height,
  };
});

document.addEventListener('pointermove', (event) => {
  const drag = dragged;
  if (!drag || drag.pointerId !== event.pointerId) return;
  if (!drag.preview) {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
    const preview = drag.node.cloneNode(true);
    preview.removeAttribute('id');
    for (const element of preview.querySelectorAll('[id]')) element.removeAttribute('id');
    preview.classList.remove('drive-arrived');
    preview.classList.add('drive-drag-preview');
    preview.inert = true;
    preview.style.width = drag.width + 'px';
    preview.style.height = drag.height + 'px';
    drag.preview = preview;
    document.body.append(preview);
    tree.setPointerCapture(event.pointerId);
    drag.node.classList.add('dragging');
    tree.classList.add('is-dragging');
    drag.scrollFrame = requestAnimationFrame(() => scrollWhileDragging(drag));
  }
  event.preventDefault();
  drag.x = event.clientX;
  drag.y = event.clientY;
  drawDrag(drag);
});

document.addEventListener('pointerup', async (event) => {
  const drag = dragged;
  if (!drag || drag.pointerId !== event.pointerId) return;
  releaseDrag(drag);
  if (!drag.preview) return;
  event.preventDefault();
  drag.x = event.clientX;
  drag.y = event.clientY;
  const target = drawDrag(drag);
  if (!target) {
    clearDrag(drag);
    return;
  }
  target.node.classList.add('drop-pending');
  try {
    const landing = { x: drag.x - drag.grabX + scrollX, y: drag.y - drag.grabY + scrollY };
    await movePart(drag.source, drag.part, target.device, target.anchor, target.after, landing);
    revealDetails(byId('select-' + target.device + '-' + partKey(drag.part)));
  } catch (error) {
    feedback(error.message, true);
  } finally {
    target.node.classList.remove('drop-pending');
    clearDrag(drag);
  }
});

function cancelDrag() {
  if (!dragged) return;
  const drag = dragged;
  releaseDrag(drag);
  clearDrag(drag);
}

document.addEventListener('pointercancel', (event) => {
  if (dragged?.pointerId === event.pointerId) cancelDrag();
});
window.addEventListener('blur', cancelDrag);
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !dragged?.preview) return;
  event.preventDefault();
  event.stopPropagation();
  cancelDrag();
}, true);

function formatReading(reading) {
  const scale = reading.capacity_bytes >= 1e12 ? 1e12 : 1e9;
  const unit = scale === 1e12 ? 'TB' : 'GB';
  const used = capacityNumber.format(reading.used_bytes / scale);
  const capacity = capacityNumber.format(reading.capacity_bytes / scale);
  return used + ' / ' + capacity + ' ' + unit + ' used';
}

function lastDriveCheck(reading) {
  const timestamp = reading?.status === 'missing' ? reading.detected_at : reading?.checked_at;
  return timestamp ? new Date(timestamp).toLocaleString() : '';
}

function formatPowerOnHours(reading) {
  return reading?.power_on_hours == null ? 'Not available' : reading.power_on_hours.toLocaleString() + ' h';
}

function showReading(node, part, showAmount = false) {
  const { reading } = part;
  node.replaceChildren();
  node.title = '';
  node.classList.toggle('reading-muted', reading?.status !== 'ok');
  if (!reading) return;

  const measured = reading.used_bytes != null && reading.capacity_bytes > 0;
  const stale = reading.status === 'missing' || reading.status === 'unreadable';
  const unavailable = part.contains_apfs
    ? 'Usage unavailable, contains APFS partition'
    : 'Usage unavailable';
  let status = '';
  if (stale) {
    if (!measured) status = reading.status === 'missing' && !reading.detected_at ? 'Drive not detected' : unavailable;
  } else if (reading.status === 'partial') {
    status = 'Partial reading';
  }
  if (status) node.append(element('span', status, 'drive-reading-status'));

  const lastChecked = lastDriveCheck(reading);
  const checked = lastChecked ? 'Checked ' + lastChecked : '';
  if (!measured) {
    node.title = checked;
    return;
  }

  const meter = element('meter', undefined, 'drive-usage-meter');
  const usage = formatReading(reading);
  meter.min = 0;
  meter.max = reading.capacity_bytes;
  meter.value = reading.used_bytes;
  meter.setAttribute('aria-label', stale ? 'Last measured storage usage' : 'Storage usage');
  meter.setAttribute('aria-valuetext', usage);
  node.append(meter);
  if (showAmount) {
    const amount = capacityNumber.format(reading.used_bytes / 1e9) + ' GB used';
    node.append(element('small', stale ? amount + ' (last measured)' : amount));
  }

  const measuredAt = stale && reading.measured_at
    ? 'Last measured ' + new Date(reading.measured_at).toLocaleString() + '. '
    : '';
  node.title = measuredAt + usage + '. Yellow: used. Cyan: free. ' + checked;
}

function updateReadings({ devices: scanned }) {
  const reported = new Map(scanned.flatMap((device) =>
    device.parts.map((part) => [part.id, part])));
  for (const device of devices) {
    for (const part of device.parts) {
      const current = reported.get(part.id);
      if (!current || current.serial !== part.serial) continue;
      part.reading = current.reading;
      const row = byId('reading-' + part.id);
      if (row) showReading(row, part);
      if (selection?.part === part.id && byId('selected-reading')) {
        showReading(byId('selected-reading'), part, true);
        byId('selected-reading').parentElement.hidden = !part.reading;
        const checked = byId('selected-checked');
        checked.textContent = lastDriveCheck(part.reading);
        checked.parentElement.hidden = !checked.textContent;
        byId('selected-power-on-hours').textContent = formatPowerOnHours(part.reading);
      }
    }
  }
  if (!editor.open && !confirmDialog.open && !moveDialog.open && !dragged && !moving) {
    const reported = new Map(scanned.map((device) => [device.id, device]));
    const componentsChanged = devices.some((device) =>
      reported.has(device.id) && JSON.stringify(device.components ?? []) !== JSON.stringify(reported.get(device.id).components ?? []));
    const known = new Set(devices.flatMap((device) => device.parts.map((part) => part.id)));
    const additions = devices.flatMap((device) => (reported.get(device.id)?.parts ?? [])
      .filter((part) => part.detected_once && !known.has(part.id)).map((part) => [device, part]));
    if (componentsChanged || additions.length) {
      const focused = document.activeElement?.id;
      for (const [device, part] of additions) device.parts.push(part);
      for (const device of devices) {
        if (reported.has(device.id)) device.components = reported.get(device.id).components ?? [];
      }
      if (selection?.kind) {
        const owner = devices.find((device) => partsOf(device, selection.kind).some((item) => item.id === selection.part));
        if (owner) selection.device = owner.id;
      }
      render();
      if (focused) byId(focused)?.focus({ preventScroll: true });
      return;
    }
  }
  renderStorageOverview(usableDrives(devices.flatMap((device) => device.parts)));
  if (!selection) renderTray();
}

function selectionButton(device, part = null, toggleHardware) {
  const id = 'select-' + device.id + (part ? '-' + partKey(part) : '');
  const node = button(undefined, () => {
    if (node === suppressedClick) return;
    selection = { device: device.id, part: part?.id, kind: part?.kind };
    tree.querySelector('[aria-current="true"]')?.removeAttribute('aria-current');
    node.setAttribute('aria-current', 'true');
    renderTray();
    if (toggleHardware) {
      toggleHardware();
    } else {
      const narrow = window.matchMedia('(max-width: 48rem)').matches;
      revealDetails(narrow ? detailsTitle : node);
    }
  }, part ? 'item part-item' + (part.kind && part.kind !== 'monitor' ? ' fixed-component' : '') : 'item device-item');
  node.id = id;
  const item = part || device;
  const label = element('span');
  label.append(element('strong', item.name));
  if (item.model && item.model !== item.name) label.append(element('small', item.model));
  if (part?.kind && part.detail) label.append(element('small', part.detail));
  if (part && !part.kind) {
    const reading = element('small', undefined, 'drive-reading');
    reading.id = 'reading-' + part.id;
    showReading(reading, part);
    label.append(reading);
  }
  node.append(label);
  if (part) {
    node.tabIndex = -1;
    if (part.kind === 'monitor') node.dataset.monitorId = part.id;
    if (!part.kind) {
      node.dataset.driveId = part.id;
      node.append(element('span', formatCapacity(part.capacity_mb), 'capacity'));
    }
  } else {
    const total = usableDrives(device.parts).reduce((sum, drive) => sum + drive.capacity_mb, 0);
    const capacity = element('span', undefined, 'capacity');
    capacity.append(element('span', 'Total storage ', 'visually-hidden'), formatCapacity(total));
    node.append(capacity);
  }
  if (selection?.device === device.id && selection.part === part?.id && selection.kind === part?.kind) {
    node.setAttribute('aria-current', 'true');
  }
  return node;
}

function appendHardwareGroup(branch, device, title, parts, id, heading = 'h4') {
  const group = element('ul');
  const label = element(heading, title);
  label.id = branch.id + '-' + id;
  group.setAttribute('aria-labelledby', label.id);
  for (const part of parts) {
    const line = element('li');
    line.append(selectionButton(device, part));
    group.append(line);
  }
  branch.append(label, group);
}

function renderTree() {
  if (!devices.length) {
    tree.replaceChildren(element('p', 'Add your first device to start the Storage Monitor.', 'empty'));
    return;
  }
  const list = element('ul');
  const disclosures = [];
  for (const [index, device] of devices.entries()) {
    const row = element('li', undefined, device.is_tray ? 'device-row hardware-tray' : 'device-row');
    row.dataset.deviceId = device.id;
    const header = element('div', undefined, 'device-header');
    const branch = element('div', undefined, 'branches');
    branch.id = 'parts-' + device.id;
    const toggleHardware = () => setExpanded(!openDevices.has(device.id));
    const deviceButton = selectionButton(device, null, toggleHardware);
    const toggle = button(undefined, toggleHardware, 'disclosure');
    disclosures.push(toggle);
    toggle.tabIndex = -1;
    toggle.setAttribute('aria-label', 'Hardware for ' + device.name);
    toggle.setAttribute('aria-controls', branch.id);
    deviceButton.setAttribute('aria-controls', branch.id);
    toggle.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown ArrowLeft ArrowRight Enter');
    deviceButton.setAttribute('aria-keyshortcuts', 'ArrowDown ArrowLeft ArrowUp');

    function setExpanded(expanded, animate = true) {
      if (animate && expanded === openDevices.has(device.id)) return;
      if (animate) animateDashboardDisclosure(branch, expanded, (visible) => { branch.hidden = !visible; });
      else branch.hidden = !expanded;
      toggle.setAttribute('aria-expanded', String(expanded));
      deviceButton.setAttribute('aria-expanded', String(expanded));
      if (expanded) openDevices.add(device.id);
      else openDevices.delete(device.id);
    }

    setExpanded(openDevices.has(device.id), false);
    row.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const { key, target } = event;
      if (key === 'Escape' && openDevices.has(device.id)) {
        event.preventDefault();
        if (branch.contains(target)) deviceButton.focus();
        setExpanded(false);
        return;
      }
      if (target === toggle) {
        if (key === 'ArrowUp' || key === 'ArrowDown') {
          event.preventDefault();
          disclosures[index + (key === 'ArrowDown' ? 1 : -1)]?.focus();
        } else if (key === 'ArrowRight') {
          event.preventDefault();
          deviceButton.focus();
        } else if (key === 'ArrowLeft') {
          event.preventDefault();
          setExpanded(false);
        }
        return;
      }
      if (key === 'ArrowLeft') {
        event.preventDefault();
        toggle.focus();
        return;
      }
      if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
      event.preventDefault();
      if (!openDevices.has(device.id)) {
        if (key === 'ArrowDown') setExpanded(true);
        return;
      }
      const entries = [deviceButton, ...branch.querySelectorAll('.part-item')];
      const step = key === 'ArrowDown' ? 1 : -1;
      const next = (entries.indexOf(target) + step + entries.length) % entries.length;
      entries[next].focus();
    });
    const arrow = element('span');
    arrow.setAttribute('aria-hidden', 'true');
    toggle.append(arrow);
    header.append(toggle, deviceButton);
    row.append(header, branch);
    const storage = element('section', undefined, 'hardware-section');
    storage.id = branch.id + '-storage';
    storage.append(element('h4', 'Storage'));
    if (!device.parts.length) storage.append(element('p', 'No drives listed.', 'empty'));
    const groups = [];
    const detected = device.is_tray ? device.parts.filter((part) => part.detected_once) : [];
    for (const part of device.parts) {
      if (device.is_tray && part.detected_once) continue;
      const name = part.operating_system || '';
      const key = name.toLowerCase();
      if (groups.at(-1)?.key !== key) groups.push({ key, name, parts: [] });
      groups.at(-1).parts.push(part);
    }
    for (const [index, group] of groups.entries()) {
      appendHardwareGroup(storage, device, group.name || (device.is_tray ? 'Unassigned' : 'OS not recorded'), group.parts, 'os-' + index, 'h5');
    }
    if (device.is_tray) {
      appendHardwareGroup(storage, device, 'Detected once', detected, 'detected-once', 'h5');
      if (!detected.length) storage.append(element('p', 'No automatically detected drives.', 'empty'));
    }
    branch.append(storage);
    for (const [kind, label] of Object.entries(componentSections)) {
      const components = partsOf(device, kind);
      if (!components.length) continue;
      const section = element('section', undefined, 'hardware-section');
      section.id = branch.id + '-' + kind;
      appendHardwareGroup(section, device, label, components, 'heading');
      branch.append(section);
    }
    list.append(row);
  }
  tree.replaceChildren(list);
}

function renderTray() {
  const device = devices.find((item) => item.id === selection?.device);
  if (!device) {
    const drives = usableDrives(devices.flatMap((item) => item.parts));
    const { used, unused, undetected } = storageCapacity(drives);
    const info = element('dl');
    for (const [label, value] of [
      ['Devices', devices.filter((item) => !item.is_tray).length],
      ['Hard drives', drives.filter((part) => part.type === 'HDD').length],
      ['Solid-state drives', drives.filter((part) => part.type === 'SSD').length],
      ['Total storage', formatCapacity(used + unused + undetected)],
      ['Used', formatCapacity(used)],
      ['Unused', formatCapacity(unused)],
      ['Undetected', formatCapacity(undetected)],
    ]) {
      const row = element('div');
      row.append(element('dt', label), element('dd', value));
      info.append(row);
    }
    tray.replaceChildren(element('h4', 'Inventory overview'), info);
    return;
  }
  const part = partsOf(device, selection.kind).find((item) => item.id === selection.part);
  const component = part?.kind;
  const isDrive = part && !component;
  const isMonitor = component === 'monitor';
  const item = part || device;
  const info = element('dl');
  const fields = component
    ? [['Assigned to', device.name], ['Model', part.model || 'Not recorded'], ['Serial number', part.serial || 'Not reported']]
    : isDrive
    ? [[device.is_tray ? 'Location' : 'Device', device.name], ['Model', part.model], ['Serial number', part.serial], ['Capacity', formatCapacity(part.capacity_mb)]]
    : device.is_tray
      ? [['Drives', String(device.parts.length)]]
      : [['Model', device.model], ['Drives', String(device.parts.length)]];
  if (!part && !device.is_tray) {
    const hardware = [...(device.hardware ?? [])];
    for (const [kind, label] of [['cpu', 'Processor'], ['ram', 'Memory modules'], ['gpu', 'Graphics'], ['monitor', 'Monitors']]) {
      if (hardware.some(([name]) => name === label || (kind === 'ram' && name === 'Memory module'))) continue;
      const entries = new Map();
      for (const item of partsOf(device, kind)) {
        if (item.present === 0) continue;
        const detail = kind === 'ram' && item.detail
          ? item.detail.split(', ').filter((value) => !item.name.endsWith(value)).join(', ')
          : item.detail;
        const spec = [item.name, kind === 'ram' && item.model !== item.name ? item.model : '', detail]
          .filter(Boolean).join(' · ');
        entries.set(spec, (entries.get(spec) ?? 0) + 1);
      }
      if (entries.size) {
        hardware.push([label, [...entries].map(([spec, count]) => count > 1 ? count + ' × ' + spec : spec).join(' / ')]);
      }
    }
    fields.push(...(hardware.length ? hardware : [['Hardware overview', 'Not recorded']]));
  }
  if (component) {
    if (part.detail) fields.push(['Details', part.detail]);
    if (part.detected_on) fields.push(['Detected on', part.detected_on]);
    if (part.present === 0) fields.push(['Status', 'Absent in the latest scan']);
  }
  if (isDrive) {
    fields.splice(1, 0, ['Manufacturer', part.manufacturer || 'Not recorded']);
    fields.push(
      ['Operating system', part.operating_system || 'Not recorded'],
      ['Interface', part.interface || 'Not recorded'],
      ['Usage', part.usage || 'Not recorded'],
    );
  }
  for (const [label, value] of fields) {
    const row = element('div');
    row.append(element('dt', label), element('dd', value));
    info.append(row);
  }
  if (isDrive) {
    const row = element('div');
    const value = element('dd');
    const label = healthLabels[part.health];
    value.append(label ? element('span', label, 'drive-health ' + part.health) : 'Not recorded');
    row.append(element('dt', 'Health'), value);
    info.append(row);
  }
  if (isDrive) {
    const hours = element('div');
    const counter = element('dd', formatPowerOnHours(part.reading));
    counter.id = 'selected-power-on-hours';
    hours.append(element('dt', 'Power-on hours'), counter);
    const usage = element('div');
    usage.hidden = !part.reading;
    const value = element('dd');
    value.id = 'selected-reading';
    showReading(value, part, true);
    usage.append(element('dt', 'Storage usage'), value);
    const checked = element('div');
    const time = element('dd', lastDriveCheck(part.reading));
    checked.hidden = !time.textContent;
    time.id = 'selected-checked';
    checked.append(element('dt', 'Last checked'), time);
    info.append(hours, usage, checked);
  }
  const footer = element('div', undefined, 'details-actions');
  const controls = element('div', undefined, 'details-action-grid');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', 'Details actions');
  if (!part) {
    controls.append(button('Add drive', (event) => openEditor(event.currentTarget, device, null, true), 'primary'),
      button('Add monitor', (event) => openEditor(event.currentTarget, device, null, 'monitor')));
  }
  const lastDevice = !part && !device.is_tray && devices.filter((node) => !node.is_tray).length === 1;
  if (isDrive || isMonitor || (!part && !device.is_tray)) {
    const type = isMonitor ? 'monitor' : isDrive ? 'drive' : 'device';
    controls.append(button('Edit ' + type, (event) => openEditor(event.currentTarget, device, part), part ? 'primary' : undefined));
    if (part) controls.append(button('Move ' + type, (event) => openMove(event.currentTarget, device, part)));
    const remove = button('Delete ' + type, (event) => openConfirmation(event.currentTarget, device, part), 'danger');
    remove.disabled = lastDevice;
    const destructive = element('div', undefined, 'details-delete');
    if (lastDevice) destructive.append(element('p', 'Keep at least one device in the Storage Monitor.', 'last-device'));
    destructive.append(remove);
    footer.append(destructive);
  }
  if (controls.childElementCount) footer.prepend(controls);
  if (device.is_tray && !part) {
    tray.replaceChildren(element('h4', item.name), info);
  } else {
    const type = part?.interface === 'SD' ? 'SD card' : componentSections[component] || part?.type || 'Device';
    tray.replaceChildren(element('p', type, 'tray-kind'), element('h4', item.name), info);
  }
  if (footer.childElementCount) tray.append(footer);
}

function storageCapacity(drives) {
  const capacity = { used: 0, unused: 0, undetected: 0 };
  for (const drive of drives) {
    const reading = drive.reading;
    const total = drive.capacity_mb;
    if (reading?.used_bytes == null || !reading.capacity_bytes) {
      capacity.undetected += total;
      continue;
    }
    const used = Math.min(total, reading.used_bytes / 1e6);
    capacity.used += used;
    if (reading.measured_status !== 'partial') capacity.unused += total - used;
    else capacity.undetected += total - used;
  }
  return capacity;
}

function renderStorageOverview(drives) {
  const capacity = storageCapacity(drives);
  const total = capacity.used + capacity.unused + capacity.undetected;
  byId('storage-total').textContent = formatCapacity(total);
  byId('storage-overview-bar').toggleAttribute('data-empty', !total);
  for (const [kind, size] of Object.entries(capacity)) {
    const label = formatCapacity(size);
    const segment = byId('storage-segment-' + kind);
    segment.style.flexGrow = String(total ? 100 * size / total : 0);
    segment.title = label + ' ' + kind;
    byId('storage-' + kind).textContent = label;
  }
}

function render() {
  const installedDevices = devices.filter((device) => !device.is_tray);
  byId('device-count').textContent = installedDevices.length;
  const allParts = usableDrives(devices.flatMap((device) => device.parts));
  for (const type of driveTypes) {
    byId(type.toLowerCase() + '-count').textContent = allParts.filter((part) => part.type === type).length;
  }
  renderStorageOverview(allParts);
  renderTree();
  renderTray();
}

async function request(path, method = 'GET', fields) {
  const response = await fetch(path, {
    method,
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Dashboard-Request': '1' },
    body: fields ? JSON.stringify(fields) : undefined,
  });
  if (response.status === 401) throw new Error('Reload the dashboard and sign in again.');
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'The dashboard could not reach the inventory.');
  return data;
}

function openDialog(dialog, trigger) {
  dialogTriggers.set(dialog, trigger);
  dialog.showModal();
}

async function movePart(source, part, destination, anchor = null, after = false, landing = null) {
  if (moving) throw new Error('Wait for the current move to finish.');
  moving = true;
  try {
    const collection = part.kind === 'monitor' ? 'monitors' : 'parts';
    const result = await request('/api/devices/' + source + '/' + collection + '/' + part.id + '/move', 'POST', {
      device_id: destination, anchor_id: anchor, after,
    });
    const positions = reducedMotion.matches ? null : treePositions();
    if (landing) positions?.set(partKey(part), landing);
    devices = result.devices;
    selection = { device: destination, part: result.changed, kind: part.kind };
    openDevices.add(destination);
    render();
    if (positions) animateDriveMove(positions, partKey(part));
    const device = devices.find((item) => item.id === destination);
    feedback(part.name + ' moved to ' + device.name + '.');
  } finally {
    moving = false;
  }
}

function updateMovePositions() {
  const destination = devices.find((device) => device.id === Number(moveDestination.value));
  const positions = partsOf(destination, moveSelection.part.kind)
    .filter((part) => part.id !== moveSelection.part.id)
    .map((part) => new Option('Before ' + part.name, part.id));
  movePosition.replaceChildren(new Option('At the end', ''), ...positions);
}

function openMove(trigger, device, part) {
  moveSelection = { source: device.id, part };
  const title = part.kind === 'monitor' ? 'Move monitor' : 'Move drive';
  byId('move-title').textContent = title;
  byId('move-submit').textContent = title;
  byId('move-name').textContent = part.name;
  byId('move-error').textContent = '';
  moveDestination.replaceChildren(...devices.map((item) => new Option(item.name, item.id)));
  moveDestination.value = device.id;
  updateMovePositions();
  const siblings = partsOf(device, part.kind);
  const index = siblings.findIndex((item) => item.id === part.id);
  movePosition.value = siblings[index + 1]?.id ?? '';
  openDialog(moveDialog, trigger);
}

moveDestination.addEventListener('change', updateMovePositions);

function openEditor(trigger, device = null, part = null, newPart = false) {
  const isMonitor = part?.kind === 'monitor' || newPart === 'monitor';
  edit = { device, part, isPart: Boolean(part || newPart), isMonitor };
  editForm.reset();
  byId('editor-error').textContent = '';
  byId('editor-title').textContent = edit.isPart
    ? (part ? 'Edit ' : 'Add ') + (isMonitor ? 'monitor' : 'drive')
    : (device ? 'Edit device' : 'Add device');
  const partFields = byId('part-fields');
  partFields.hidden = partFields.disabled = !edit.isPart || isMonitor;
  const monitorFields = byId('monitor-fields');
  monitorFields.hidden = monitorFields.disabled = !isMonitor;
  editForm.elements.namedItem('model').required = !isMonitor;
  const existing = part || (!newPart && device);
  if (existing) {
    const values = isMonitor ? { ...part, monitor_serial: part.serial } : part ? { ...part, ...capacityFields(part.capacity_mb) } : device;
    for (const [key, value] of Object.entries(values)) {
      const field = editForm.elements.namedItem(key);
      if (field) field.value = value;
    }
  }
  const driveFields = byId('drive-fields');
  driveFields.hidden = driveFields.disabled = !edit.isPart || isMonitor;
  openDialog(editor, trigger);
}

function openConfirmation(trigger, device, part) {
  removal = { device, part };
  byId('confirm-error').textContent = '';
  byId('confirm-title').textContent = part?.kind === 'monitor' ? 'Delete monitor?' : part ? 'Delete drive?' : 'Delete device?';
  byId('confirm-copy').textContent = part
    ? 'Delete “' + part.name + '” from “' + device.name + '”?'
    : 'Delete “' + device.name + '” and all of its listed hardware?';
  openDialog(confirmDialog, trigger);
}

function formAction(form, errorId, action) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = byId(errorId);
    const dialog = form.closest('dialog');
    if (dialog.dataset.saving) return;
    error.textContent = '';
    dialog.dataset.saving = 'true';
    const buttons = form.querySelectorAll('button');
    buttons.forEach((node) => { node.disabled = true; });
    try {
      await action();
      dialogTriggers.delete(dialog);
      dialog.close();
      revealDetails(detailsTitle);
    } catch (problem) {
      error.textContent = problem.message;
    } finally {
      delete dialog.dataset.saving;
      buttons.forEach((node) => { node.disabled = false; });
    }
  });
}

formAction(editForm, 'editor-error', async () => {
  const { device, part, isPart, isMonitor } = edit;
  const fields = Object.fromEntries(new FormData(editForm));
  const path = '/api/devices' + (device ? '/' + device.id : '')
    + (isPart ? (isMonitor ? '/monitors' : '/parts') + (part ? '/' + part.id : '') : '');
  if (isMonitor) fields.serial = fields.monitor_serial;
  const result = await request(path, (isPart ? part : device) ? 'PATCH' : 'POST', fields);
  devices = result.devices;
  selection = isPart ? { device: device.id, part: result.changed, kind: isMonitor ? 'monitor' : undefined } : { device: result.changed };
  openDevices.add(selection.device);
  render();
  feedback(isMonitor ? 'Monitor saved.' : isPart ? 'Drive saved.' : 'Device saved.');
});

formAction(confirmForm, 'confirm-error', async () => {
  const { device, part } = removal;
  const collection = part?.kind === 'monitor' ? 'monitors' : 'parts';
  const path = '/api/devices/' + device.id + (part ? '/' + collection + '/' + part.id : '');
  const result = await request(path, 'DELETE');
  devices = result.devices;
  if (part) {
    selection = { device: device.id };
  } else {
    openDevices.delete(device.id);
    selection = null;
  }
  render();
  feedback(part?.kind === 'monitor' ? 'Monitor deleted.' : part ? 'Drive deleted.' : 'Device deleted.');
});

formAction(moveForm, 'move-error', async () => {
  const { source, part } = moveSelection;
  const anchor = movePosition.value ? Number(movePosition.value) : null;
  await movePart(source, part, Number(moveDestination.value), anchor);
});

for (const dialog of [editor, confirmDialog, moveDialog]) {
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (dialog.dataset.saving) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    const trigger = dialogTriggers.get(dialog);
    dialogTriggers.delete(dialog);
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  });
}

addDevice.addEventListener('click', (event) => openEditor(event.currentTarget));
request('/api/inventory').then((result) => {
  devices = result.devices;
  render();
  addDevice.disabled = false;
}).catch((error) => {
  tree.replaceChildren(element('p', 'Inventory unavailable.', 'empty'));
  feedback(error.message, true);
});

setInterval(() => {
  if (!document.hidden && !addDevice.disabled) request('/api/inventory').then(updateReadings).catch(() => {});
}, 30000);
