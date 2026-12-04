'use strict';

const byId = (id) => document.getElementById(id);
const list = byId('tasks');
const template = byId('task-template');
const addTask = byId('add-task');
const search = byId('task-search');
const feedback = byId('task-feedback');
const retry = byId('task-retry');
const filters = document.querySelector('.task-filters');
const editor = byId('task-editor');
const form = byId('task-editor-form');
const title = form.elements.namedItem('title');
const description = form.elements.namedItem('description');
const save = byId('task-editor-save');
const cancel = byId('task-editor-cancel');
const remove = byId('task-editor-delete');
const draftNotice = byId('task-editor-draft');
const confirmDelete = byId('task-confirm');
const tasks = new Map();
const expanded = new Set();
const pending = new Set();
let filter = 'all';
let edit = null;
let dirty = false;
let saving = false;
let deleting = false;

async function request(path, method = 'GET', fields) {
  const headers = method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Dashboard-Request': '1' };
  const response = await fetch(path, { method, headers, body: fields ? JSON.stringify(fields) : undefined });
  if (response.status === 401) throw new Error('Reload the dashboard and sign in again.');
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || 'Could not reach the To-do page. Try again.');
  return result;
}

function status(message, error = false) {
  feedback.textContent = message;
  feedback.classList.toggle('error', error);
}

function warnAboutDraft(event) {
  event.preventDefault();
  event.returnValue = true;
}

function setDirty(value) {
  if (value === dirty) return;
  dirty = value;
  if (value) window.addEventListener('beforeunload', warnAboutDraft);
  else window.removeEventListener('beforeunload', warnAboutDraft);
}

function currentFilter() {
  return filters.querySelector('[aria-pressed="true"]');
}

function taskMatches(task, query) {
  return (task.title + '\n' + task.description).toLocaleLowerCase().includes(query);
}

function render() {
  const records = [...tasks.values()];
  const completed = records.filter((task) => task.done).length;
  byId('task-count').textContent = completed + ' of ' + records.length;
  const progress = byId('task-progress');
  progress.max = records.length || 1;
  progress.value = completed;
  const parents = records.filter((task) => task.parent_id === null);
  const completedParents = parents.filter((task) => task.done).length;
  const counts = { all: parents.length, open: parents.length - completedParents, completed: completedParents };
  for (const button of filters.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    button.querySelector('span').textContent = counts[button.dataset.filter];
  }

  const childrenByParent = new Map();
  for (const record of records) {
    if (record.parent_id === null) continue;
    if (!childrenByParent.has(record.parent_id)) childrenByParent.set(record.parent_id, []);
    childrenByParent.get(record.parent_id).push(record);
  }
  const query = search.value.trim().toLocaleLowerCase();
  const results = [];
  for (const task of parents) {
    if (filter === 'open' && task.done || filter === 'completed' && !task.done) continue;
    const children = childrenByParent.get(task.id) || [];
    const matchingChildren = query && !taskMatches(task, query) ? children.filter((child) => taskMatches(child, query)) : children;
    if (query && !taskMatches(task, query) && !matchingChildren.length) continue;
    results.push(makeRow(task, matchingChildren, Boolean(query)));
  }
  list.replaceChildren(...results);
  const empty = byId('task-empty');
  empty.hidden = results.length > 0;
  empty.textContent = query ? 'No matching tasks. Try a different search.'
    : !parents.length ? 'No tasks yet. Select Add task to get started.'
    : filter === 'completed' ? 'No completed tasks.' : 'No open tasks.';
}

function makeRow(task, children, searching = false) {
  const card = template.content.firstElementChild.cloneNode(true);
  const check = card.querySelector('input');
  const editButton = card.querySelector('.task-edit');
  const toggle = card.querySelector('.task-expand');
  const subtasks = card.querySelector('.subtasks');
  const isParent = task.parent_id === null;
  card.toggleAttribute('data-done', task.done);
  card.classList.toggle('subtask', !isParent);
  card.querySelector('.task-title').textContent = task.title;
  const detail = card.querySelector('.task-description');
  detail.textContent = task.description;
  detail.hidden = !task.description;
  check.id = 'task-check-' + task.id;
  check.parentNode.querySelector('span').textContent = 'Complete ' + task.title;
  check.checked = task.done;
  check.disabled = pending.has(task.id);
  check.addEventListener('change', () => toggleComplete(task, check));
  editButton.id = 'task-edit-' + task.id;
  editButton.setAttribute('aria-label', 'Edit ' + task.title);
  editButton.disabled = pending.has(task.id);
  editButton.addEventListener('click', () => openEditor(editButton.id, task));

  if (!isParent) {
    subtasks.remove();
    return card;
  }
  const complete = children.filter((child) => child.done).length;
  toggle.id = 'task-expand-' + task.id;
  toggle.hidden = false;
  if (!children.length) {
    toggle.className = 'task-add-inline';
    toggle.textContent = 'Add subtask';
    toggle.addEventListener('click', () => openEditor(toggle.id, null, task.id));
    subtasks.remove();
    return card;
  }
  toggle.textContent = complete + ' of ' + children.length + ' subtasks';
  toggle.setAttribute('aria-controls', subtasks.id = 'task-children-' + task.id);
  subtasks.setAttribute('aria-label', 'Subtasks of ' + task.title);
  subtasks.hidden = !expanded.has(task.id) && !(searching && children.length);
  toggle.setAttribute('aria-expanded', String(!subtasks.hidden));
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    if (open) expanded.add(task.id);
    else expanded.delete(task.id);
    animateDashboardDisclosure(subtasks, open, (visible) => { subtasks.hidden = !visible; });
  });
  const action = document.createElement('li');
  action.className = 'subtask-action';
  const add = document.createElement('button');
  add.id = 'task-add-subtask-' + task.id;
  add.type = 'button';
  add.textContent = 'Add subtask';
  add.addEventListener('click', () => openEditor(add.id, null, task.id));
  action.append(add);
  subtasks.append(...children.map((child) => makeRow(child, [])), action);
  return card;
}

async function toggleComplete(task, checkbox) {
  if (pending.has(task.id)) return;
  pending.add(task.id);
  const done = checkbox.checked;
  checkbox.disabled = true;
  const editButton = byId('task-edit-' + task.id);
  editButton.disabled = true;
  status('');
  try {
    const updated = await request('/api/todos/' + task.id, 'PATCH', { done });
    if (tasks.has(task.id)) tasks.set(task.id, updated);
  } catch (error) {
    status(error.message, true);
  } finally {
    pending.delete(task.id);
    const active = document.activeElement;
    const restore = active === document.body || active === checkbox ? checkbox.id : active.id;
    render();
    if (restore) (byId(restore) || currentFilter()).focus({ preventScroll: true });
  }
}

function openEditor(trigger, task = null, parentId = task?.parent_id ?? null) {
  edit = { trigger, task, parentId };
  setDirty(false);
  form.reset();
  title.value = task?.title ?? '';
  description.value = task?.description ?? '';
  const noun = parentId === null ? 'task' : 'subtask';
  byId('task-editor-title').textContent = (task ? 'Edit ' : 'Add ') + noun;
  const parent = tasks.get(parentId);
  const context = byId('task-editor-context');
  context.textContent = parent ? 'Under “' + parent.title + '”' : '';
  context.hidden = !parent;
  save.textContent = task ? 'Save changes' : 'Add ' + noun;
  remove.textContent = 'Delete ' + noun;
  remove.hidden = !task;
  draftNotice.hidden = true;
  cancel.textContent = 'Cancel';
  byId('task-editor-error').textContent = '';
  editor.showModal();
}

function closeEditor(allowDiscard = false) {
  if (saving || deleting) return;
  if (dirty && !allowDiscard) {
    draftNotice.textContent = 'You have unsaved changes.';
    draftNotice.hidden = false;
    cancel.textContent = 'Discard changes';
    return;
  }
  setDirty(false);
  editor.close();
}

function editorBusy(busy) {
  saving = busy;
  title.readOnly = description.readOnly = busy;
  for (const button of [save, cancel, remove]) button.disabled = busy;
}

form.addEventListener('input', () => {
  setDirty(title.value !== (edit.task?.title ?? '') || description.value !== (edit.task?.description ?? ''));
  draftNotice.hidden = true;
  cancel.textContent = 'Cancel';
  byId('task-editor-error').textContent = '';
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving) return;
  if (!title.value.trim()) {
    byId('task-editor-error').textContent = 'Enter a task title.';
    title.focus();
    return;
  }
  const { task, parentId } = edit;
  const fields = { title: title.value, description: description.value };
  if (!task && parentId !== null) fields.parent_id = parentId;
  const saveLabel = save.textContent;
  status('');
  byId('task-editor-error').textContent = '';
  editorBusy(true);
  save.textContent = 'Saving…';
  try {
    const record = await request(task ? '/api/todos/' + task.id : '/api/todos', task ? 'PATCH' : 'POST', fields);
    tasks.set(record.id, record);
    if (parentId !== null) expanded.add(parentId);
    if (!task) {
      search.value = '';
      if (filter === 'completed') filter = 'all';
    }
    setDirty(false);
    edit.trigger = 'task-edit-' + record.id;
    render();
    editor.close();
  } catch (error) {
    byId('task-editor-error').textContent = error.message;
  } finally {
    editorBusy(false);
    save.textContent = saveLabel;
  }
});
cancel.addEventListener('click', () => closeEditor(!draftNotice.hidden));
editor.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeEditor();
});
editor.addEventListener('close', () => {
  setDirty(false);
  (byId(edit?.trigger) || currentFilter() || addTask).focus();
  edit = null;
});

remove.addEventListener('click', () => {
  const { task } = edit;
  const noun = task.parent_id === null ? 'task' : 'subtask';
  byId('task-confirm-title').textContent = 'Delete ' + noun + '?';
  byId('task-confirm-copy').textContent = task.parent_id === null && [...tasks.values()].some((record) => record.parent_id === task.id)
    ? 'Delete “' + task.title + '” and its subtasks?' : 'Delete “' + task.title + '”?';
  byId('task-confirm-error').textContent = '';
  byId('task-confirm-submit').textContent = 'Delete ' + noun;
  confirmDelete.showModal();
});
byId('task-confirm-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (deleting) return;
  deleting = true;
  status('');
  const buttons = event.currentTarget.querySelectorAll('button');
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const { task } = edit;
    await request('/api/todos/' + task.id, 'DELETE');
    for (const record of tasks.values()) {
      if (record.id === task.id || record.parent_id === task.id) tasks.delete(record.id);
    }
    expanded.delete(task.id);
    edit.trigger = 'task-edit-' + task.parent_id;
    setDirty(false);
    confirmDelete.close();
    render();
    editor.close();
  } catch (error) {
    byId('task-confirm-error').textContent = error.message;
  } finally {
    deleting = false;
    buttons.forEach((button) => { button.disabled = false; });
  }
});
byId('task-cancel').addEventListener('click', () => confirmDelete.close());
confirmDelete.addEventListener('cancel', (event) => {
  if (deleting) event.preventDefault();
});
confirmDelete.addEventListener('close', () => {
  if (editor.open) remove.focus({ preventScroll: true });
});

addTask.addEventListener('click', () => openEditor(addTask.id));
search.addEventListener('input', () => { status(''); render(); });
filters.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  filter = button.dataset.filter;
  status('');
  render();
});

async function loadTasks() {
  retry.hidden = true;
  status('Loading tasks…');
  try {
    const result = await request('/api/todos');
    for (const task of result.tasks) tasks.set(task.id, task);
    render();
    byId('task-summary').hidden = filters.hidden = false;
    addTask.disabled = search.disabled = false;
    status('');
  } catch (error) {
    status(error.message, true);
    retry.hidden = false;
  }
}
retry.addEventListener('click', loadTasks);
loadTasks();
