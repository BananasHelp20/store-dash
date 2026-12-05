'use strict';

(() => {
  const byId = (id) => document.getElementById('instructor-' + id);
  const api = '/api/instructor/lists';
  const workspace = byId('workspace');
  const selector = byId('lists');
  const tasks = byId('tasks');
  const newList = byId('new');
  const editor = byId('editor');
  const shortField = byId('short');
  const longField = byId('long');
  const editorError = byId('editor-error');
  const remove = byId('remove');
  let lists = [];
  let active;
  let edit;
  let busy = false;
  let loaded = false;

  async function request(path, method = 'GET', fields) {
    const response = await fetch(path, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Dashboard-Request': '1' },
      body: fields ? JSON.stringify(fields) : undefined,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error || 'Could not reach Instructor. Try again.');
    return result;
  }

  function node(tag, label, className) {
    const element = document.createElement(tag);
    if (label) element.textContent = label;
    if (className) element.className = className;
    return element;
  }

  function button(label, action, className, accessibleName) {
    const element = node('button', label, className);
    element.type = 'button';
    if (accessibleName) element.setAttribute('aria-label', accessibleName);
    element.addEventListener('click', () => action(element));
    return element;
  }

  async function run(action, errorField = byId('error')) {
    if (busy) return;
    busy = true;
    workspace.setAttribute('aria-busy', 'true');
    editor.querySelectorAll('button').forEach((control) => { control.disabled = true; });
    errorField.textContent = '';
    try {
      return await action();
    } catch (error) {
      errorField.textContent = error.message;
    } finally {
      busy = false;
      newList.disabled = !loaded;
      workspace.setAttribute('aria-busy', 'false');
      editor.querySelectorAll('button').forEach((control) => { control.disabled = false; });
    }
  }

  function setActive(list) {
    active = list;
    const url = new URL(location.href);
    if (list) url.searchParams.set('list', list.id);
    else url.searchParams.delete('list');
    history.replaceState(null, '', url);
    render();
  }

  async function openList(id) {
    if (!id) {
      setActive(null);
      return;
    }
    try {
      setActive(await request(api + '/' + id));
    } finally {
      selector.value = active?.id ?? '';
    }
  }

  function render() {
    workspace.hidden = !active;
    byId('empty').hidden = !loaded || !!lists.length;
    selector.replaceChildren(...lists.map((list) => new Option(list.name, list.id)));
    if (!active) {
      tasks.replaceChildren();
      return;
    }
    selector.value = active.id;
    const children = new Map();
    for (const item of active.items) {
      if (item.parent_id === null) continue;
      if (!children.has(item.parent_id)) children.set(item.parent_id, []);
      children.get(item.parent_id).push(item);
    }
    const parents = active.items.filter((item) => item.parent_id === null);
    tasks.replaceChildren(...parents.map((item) => taskRow(item, children.get(item.id) ?? [])));
    byId('no-tasks').hidden = !!parents.length;
  }

  function taskRow(item, children) {
    const card = node('li', '', 'panel task');
    card.toggleAttribute('data-done', item.done);
    const row = node('div', '', 'task-row');
    const label = node('label', '', 'task-check');
    const check = node('input');
    check.type = 'checkbox';
    check.checked = item.done;
    label.append(check, node('span', 'Complete ' + item.text, 'visually-hidden'));
    check.addEventListener('change', async () => {
      check.disabled = true;
      const updated = await run(() => request(itemPath(item.id), 'PATCH', { done: check.checked }));
      if (updated) item.done = updated.done;
      check.checked = item.done;
      card.toggleAttribute('data-done', item.done);
      check.disabled = false;
    });
    const copy = node('div', '', 'task-copy');
    copy.append(node('p', item.text, 'task-title'),
      button('Add subtask', (trigger) => showEditor('subtask', null, item.id, trigger), 'instructor-add-subtask'));
    row.append(label, copy,
      button('Edit', (trigger) => showEditor('task', item, null, trigger), 'task-edit', 'Edit ' + item.text));
    card.append(row);
    if (children.length) {
      const subtasks = node('ol', '', 'instruction-subtasks');
      children.forEach((child, index) => {
        const line = node('li', '', 'panel subtask instruction-subtask');
        const text = node('textarea', '', 'instruction-text');
        text.value = child.text;
        text.readOnly = true;
        text.rows = 3;
        text.setAttribute('aria-label', 'Subtask ' + (index + 1) + ' for ' + item.text);
        line.append(text, button('Edit', (trigger) => showEditor('subtask', child, item.id, trigger), 'task-edit',
          'Edit subtask ' + (index + 1) + ' for ' + item.text));
        subtasks.append(line);
      });
      card.append(subtasks);
    }
    return card;
  }

  function itemPath(itemId) {
    return api + '/' + active.id + '/items' + (itemId ? '/' + itemId : '');
  }

  function showEditor(kind, record, parentId, trigger) {
    if (busy) return;
    edit = { kind, record, parentId, trigger };
    const isLong = kind === 'subtask';
    byId('editor-title').textContent = (record ? 'Edit ' : 'New ') + kind;
    byId('field-label').textContent = kind === 'list' ? 'List name' : 'Task';
    byId('short-label').hidden = shortField.disabled = isLong;
    byId('long-label').hidden = longField.disabled = !isLong;
    shortField.value = record?.name ?? record?.text ?? '';
    longField.value = record?.text ?? '';
    remove.hidden = !record;
    editorError.textContent = '';
    editor.showModal();
    (isLong ? longField : shortField).focus();
  }

  byId('form').addEventListener('submit', (event) => {
    event.preventDefault();
    run(async () => {
      const { kind, record, parentId } = edit;
      const method = record ? 'PATCH' : 'POST';
      if (kind === 'list') {
        const result = await request(api + (record ? '/' + record.id : ''), method, { name: shortField.value });
        if (record) {
          record.name = result.name;
          lists = lists.map((list) => list.id === result.id ? result : list);
          render();
        } else {
          lists.push(result);
          setActive({ ...result, items: [] });
        }
      } else {
        const text = kind === 'subtask' ? longField.value : shortField.value;
        const result = await request(itemPath(record?.id), method, { text, parent_id: parentId });
        if (record) Object.assign(record, result);
        else active.items.push(result);
        render();
      }
      editor.close();
    }, editorError);
  });

  remove.addEventListener('click', () => {
    const { kind, record } = edit;
    const question = kind === 'list' ? 'Delete this list and all its tasks?' :
      kind === 'task' ? 'Delete this task and its subtasks?' : 'Delete this subtask?';
    if (!record || !confirm(question)) return;
    run(async () => {
      if (kind === 'list') {
        await request(api + '/' + record.id, 'DELETE');
        lists = lists.filter((list) => list.id !== record.id);
        setActive(null);
        editor.close();
        try {
          await openList(lists[0]?.id);
        } catch (error) {
          byId('error').textContent = error.message;
          byId('retry').hidden = false;
        }
      } else {
        await request(itemPath(record.id), 'DELETE');
        active.items = active.items.filter((item) => item.id !== record.id && item.parent_id !== record.id);
        render();
        editor.close();
      }
    }, editorError);
  });

  editor.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
  editor.addEventListener('close', () => {
    const trigger = edit?.trigger;
    (trigger?.isConnected ? trigger : active ? byId('add-task') : newList).focus();
    edit = null;
  });
  byId('cancel').addEventListener('click', () => editor.close());
  newList.addEventListener('click', () => showEditor('list', null, null, newList));
  byId('manage').addEventListener('click', (event) => showEditor('list', active, null, event.currentTarget));
  byId('add-task').addEventListener('click', (event) => showEditor('task', null, null, event.currentTarget));
  selector.addEventListener('change', () => {
    const selected = selector.value;
    selector.value = active.id;
    run(() => openList(selected));
  });

  async function load() {
    byId('retry').hidden = true;
    await run(async () => {
      lists = (await request(api)).lists;
      const wanted = new URLSearchParams(location.search).get('list');
      await openList(lists.find((list) => String(list.id) === wanted)?.id ?? lists[0]?.id);
      loaded = true;
      render();
    });
    byId('retry').hidden = !byId('error').textContent;
  }

  byId('retry').addEventListener('click', load);
  load();
})();
