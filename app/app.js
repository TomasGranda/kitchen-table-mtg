const els = {
  card: document.getElementById('card'),
  search: document.getElementById('search'),
  searchResults: document.getElementById('search-results'),
  activation: document.getElementById('activation'),
  reset: document.getElementById('reset'),
  prev: document.getElementById('prev'),
  next: document.getElementById('next'),
  play: document.getElementById('play'),
  stepLabel: document.getElementById('step-label'),
  oracle: document.getElementById('oracle'),
  inputs: document.getElementById('inputs'),
  resetInputs: document.getElementById('reset-inputs'),
  clearBoard: document.getElementById('clear-board'),
  commitSession: document.getElementById('commit-session'),
  resetSession: document.getElementById('reset-session'),
  sessionStatus: document.getElementById('session-status'),
  operations: document.getElementById('operations'),
  life: document.getElementById('life'),
  battlefield: document.getElementById('battlefield'),
  zones: document.getElementById('zones'),
  current: document.getElementById('current'),
  flags: document.getElementById('flags'),
  state: document.getElementById('state'),
};

const STORAGE_KEY = 'mtg-viewer-added-cards';
const BOARD_STORAGE_KEY = 'mtg-viewer-board';
const ui = {
  payload: null,
  board: [],
  sessionState: null,
  activationIndex: 0,
  step: 0,
  timer: null,
  searchTimer: null,
  searchSequence: 0,
  inputTimer: null,
  inputsSequence: 0,
  renderingInputs: false,
};

function currentActivation() {
  return ui.payload?.activations?.[ui.activationIndex] ?? null;
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function stopAuto() {
  if (ui.timer) clearInterval(ui.timer);
  ui.timer = null;
  els.play.textContent = 'Auto play';
}

function toggleAuto() {
  const activation = currentActivation();
  if (!activation) return;
  if (ui.timer) {
    stopAuto();
    return;
  }
  if (ui.step >= activation.steps.length - 1) goTo(0);
  els.play.textContent = 'Pause';
  ui.timer = setInterval(() => {
    if (ui.step >= activation.steps.length - 1) {
      stopAuto();
      return;
    }
    goTo(ui.step + 1);
  }, 850);
}

function goTo(step) {
  const activation = currentActivation();
  if (!activation) return;
  ui.step = Math.max(0, Math.min(step, activation.steps.length - 1));
  render();
}

function selectActivation(index) {
  stopAuto();
  ui.activationIndex = index;
  renderInputs();
  goTo(0);
}

function cardOptionLabel(name, payload) {
  const operations = payload.activations.reduce(
    (sum, activation) => sum + activation.steps.length - 1, 0,
  );
  return `${name} (${operations} ops / ${payload.activations.length} abilities)`;
}

function ensureCardOption(name, payload) {
  let option = [...els.card.options].find((item) => item.value === name);
  if (!option) {
    option = document.createElement('option');
    option.value = name;
    els.card.append(option);
  }
  option.textContent = cardOptionLabel(name, payload);
}

function addedNames() {
  try {
    const names = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

function rememberName(name) {
  const names = new Set(addedNames());
  names.add(name);
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...names]));
}

function loadBoard() {
  try {
    const entries = JSON.parse(localStorage.getItem(BOARD_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(entries)) return [];
    return entries
      .filter((entry) => entry && typeof entry.name === 'string')
      .map((entry) => ({
        name: entry.name,
        controller: entry.controller === 'opponent' ? 'opponent' : 'you',
        zone: entry.zone ?? 'battlefield',
        tapped: Boolean(entry.tapped),
        counters: entry.counters ?? '',
        ...(entry.power == null ? {} : { power: entry.power }),
        ...(entry.toughness == null ? {} : { toughness: entry.toughness }),
        ...(entry.loyalty == null ? {} : { loyalty: entry.loyalty }),
      }));
  } catch {
    return [];
  }
}

function saveBoard() {
  localStorage.setItem(BOARD_STORAGE_KEY, JSON.stringify(ui.board));
}

function clearSearchResults() {
  els.searchResults.replaceChildren();
  els.searchResults.hidden = true;
}

function renderSearchResults(cards) {
  els.searchResults.replaceChildren();
  if (!cards.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No matches';
    els.searchResults.append(empty);
  } else {
    for (const card of cards) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = card.name;
      button.addEventListener('click', () => chooseFoundCard(card.name));
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'board-add';
      add.textContent = '+ board';
      add.title = `Add ${card.name} to the battlefield`;
      add.addEventListener('click', () => addBoardCard(card.name));
      item.append(button, add);
      els.searchResults.append(item);
    }
  }
  els.searchResults.hidden = false;
}

async function runSearch() {
  const query = els.search.value.trim();
  if (query.length < 2) {
    clearSearchResults();
    return;
  }
  const sequence = ++ui.searchSequence;
  try {
    const { cards } = await getJson(`/api/search?q=${encodeURIComponent(query)}`);
    if (sequence !== ui.searchSequence || els.search.value.trim() !== query) return;
    renderSearchResults(cards);
  } catch {
    if (sequence === ui.searchSequence) renderSearchResults([]);
  }
}

async function chooseFoundCard(name) {
  clearSearchResults();
  els.search.value = '';
  await selectCard(name);
  rememberName(name);
}

async function addBoardCard(name) {
  ui.sessionState = null;
  ui.board.push({
    name,
    controller: 'you',
    zone: 'battlefield',
    tapped: false,
    counters: '',
  });
  saveBoard();
  renderInputs();
  await applyInputs();
}

async function removeBoardCard(index) {
  if (index < 0 || index >= ui.board.length) return;
  ui.sessionState = null;
  ui.board.splice(index, 1);
  saveBoard();
  renderInputs();
  await applyInputs();
}

async function clearBoard() {
  if (!ui.board.length) return;
  ui.sessionState = null;
  ui.board = [];
  saveBoard();
  renderInputs();
  await applyInputs();
}

async function selectCard(name) {
  stopAuto();
  ui.payload = await getJson(`/api/card?name=${encodeURIComponent(name)}`);
  ensureCardOption(name, ui.payload);
  els.card.value = name;
  els.oracle.innerHTML = `<strong>${escapeHtml(ui.payload.name)}</strong><br>${escapeHtml(ui.payload.oracleText).replace(/\n/g, '<br>')}`;
  els.activation.replaceChildren();
  ui.payload.activations.forEach((activation, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = `${activation.label} (${activation.steps.length - 1} ops)`;
    els.activation.append(option);
  });
  selectActivation(0);
  if (ui.board.length || ui.sessionState) await applyInputs();
}

function makeInput(type, value, attributes = {}) {
  const input = document.createElement('input');
  input.type = type;
  if (type !== 'checkbox') input.value = value ?? '';
  else input.checked = Boolean(value);
  for (const [key, setting] of Object.entries(attributes)) {
    input.setAttribute(key, String(setting));
  }
  return input;
}

function makeSelect(options, value) {
  const select = document.createElement('select');
  for (const { value: optionValue, label } of options) {
    const option = document.createElement('option');
    option.value = optionValue == null ? '' : String(optionValue);
    option.textContent = label;
    if (option.value === String(value ?? '')) option.selected = true;
    select.append(option);
  }
  return select;
}

function labeled(label, control, inline = false) {
  const wrapper = document.createElement('label');
  if (inline) wrapper.className = 'inline';
  const caption = document.createElement('span');
  caption.textContent = label;
  wrapper.append(caption, control);
  return wrapper;
}

function objectOptions(objects, candidates = null) {
  const allowed = candidates == null
    ? objects
    : objects.filter((object) => candidates.includes(object.id));
  return [
    { value: '', label: '—' },
    ...allowed.map((object) => ({
      value: object.id,
      label: `${object.name} (#${object.id}, ${object.zone}, ${object.controller ?? 'you'})`,
    })),
  ];
}

function boardEditor(descriptor = []) {
  const row = document.createElement('div');
  row.className = 'inputs-row board-editor';
  const heading = document.createElement('h4');
  heading.textContent = `Board (${ui.board.length})`;
  row.append(heading);
  if (!ui.board.length) {
    const empty = document.createElement('div');
    empty.className = 'sub';
    empty.textContent = 'No added cards. Use "+ board" in search results.';
    row.append(empty);
    return row;
  }
  const grid = document.createElement('div');
  grid.className = 'inputs-grid';
  ui.board.forEach((entry, index) => {
    const shown = descriptor[index] ?? {};
    const wrapper = document.createElement('div');
    wrapper.className = 'board-entry';
    const title = document.createElement('div');
    title.className = 'board-name';
    title.textContent = `${entry.name}${shown.id ? ` (#${shown.id})` : ''}`;
    wrapper.append(title);

    const bind = (control, key) => {
      control.dataset.board = String(index);
      control.dataset.boardKey = key;
      return control;
    };
    const controller = bind(makeSelect([
      { value: 'you', label: 'you' },
      { value: 'opponent', label: 'opponent' },
    ], entry.controller), 'controller');
    wrapper.append(labeled('Controller', controller));
    const zone = bind(makeSelect([
      { value: 'battlefield', label: 'battlefield' },
      { value: 'hand', label: 'hand' },
      { value: 'library', label: 'library' },
      { value: 'graveyard', label: 'graveyard' },
      { value: 'exile', label: 'exile' },
    ], entry.zone), 'zone');
    wrapper.append(labeled('Zone', zone));
    const tapped = bind(makeInput('checkbox', entry.tapped), 'tapped');
    wrapper.append(labeled('Tapped', tapped, true));
    for (const key of ['power', 'toughness', 'loyalty']) {
      const value = entry[key] ?? shown[key] ?? '';
      if (key === 'loyalty' && value === '') continue;
      const control = bind(makeInput('number', value, { step: 1, placeholder: 'printed' }), key);
      wrapper.append(labeled(`Source ${key}`.replace('Source ', 'Board '), control));
    }
    const counters = bind(makeInput('text', entry.counters ?? '', {
      placeholder: '+1/+1:2, charge:1',
    }), 'counters');
    wrapper.append(labeled('Counters', counters));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'board-remove';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => removeBoardCard(index));
    wrapper.append(remove);
    grid.append(wrapper);
  });
  row.append(grid);
  return row;
}

function fieldControl(field, objects) {
  switch (field.key) {
    case 'targetRef':
      return makeSelect(objectOptions(objects, field.candidates), field.value);
    case 'playerRef':
      return makeSelect([
        { value: '', label: '—' },
        { value: 'you', label: 'you' },
        { value: 'opponent', label: 'opponent' },
      ], field.value);
    case 'coin':
      return makeSelect([
        { value: '', label: '—' },
        { value: 'heads', label: 'heads' },
        { value: 'tails', label: 'tails' },
      ], field.value);
    case 'revealRef':
      return makeInput('text', Array.isArray(field.value) ? field.value.join(', ') : field.value ?? '');
    case 'amount':
      return makeInput('number', field.value, { step: 1 });
    case 'condition':
    case 'costPaid':
      return makeInput('checkbox', field.value);
    default:
      return makeInput('text', field.value);
  }
}

function renderInputs() {
  const activation = currentActivation();
  ui.renderingInputs = true;
  try {
    els.sessionStatus.textContent = ui.sessionState
    ? `Session: committed (${ui.sessionState.objects?.length ?? 0} objects)`
    : 'Session: fresh';
    els.inputs.replaceChildren();
    if (!activation?.inputs) return;
    const inputs = activation.inputs;
    const grid = document.createElement('div');
    grid.className = 'inputs-grid';
    for (const player of ['you', 'opponent']) {
      const control = makeInput('number', inputs.life?.[player] ?? 20, { min: 0, step: 1 });
      control.dataset.group = 'life';
      control.dataset.key = player;
      grid.append(labeled(`Life · ${player}`, control));
    }
    for (const key of ['xPaid', 'manaValue']) {
      const control = makeInput('number', inputs[key], { step: 1 });
      control.dataset.group = 'global';
      control.dataset.key = key;
      grid.append(labeled(key === 'xPaid' ? 'X paid' : 'Mana value', control));
    }
    if (inputs.source) {
      const source = inputs.source;
      const zone = makeSelect([
        { value: 'battlefield', label: 'battlefield' },
        { value: 'hand', label: 'hand' },
        { value: 'library', label: 'library' },
        { value: 'graveyard', label: 'graveyard' },
        { value: 'exile', label: 'exile' },
      ], source.zone);
      zone.dataset.group = 'source';
      zone.dataset.key = 'zone';
      grid.append(labeled(`Source · ${source.name}`, zone));
      const tapped = makeInput('checkbox', source.tapped);
      tapped.dataset.group = 'source';
      tapped.dataset.key = 'tapped';
      grid.append(labeled('Tapped', tapped, true));
      for (const key of ['power', 'toughness', 'loyalty']) {
        if (source[key] == null && key === 'loyalty') continue;
        const control = makeInput('number', source[key], { step: 1 });
        control.dataset.group = 'source';
        control.dataset.key = key;
        grid.append(labeled(`Source ${key}`, control));
      }
      const counters = makeInput('text', source.counters ?? '', { placeholder: '+1/+1:2, charge:1' });
      counters.dataset.group = 'source';
      counters.dataset.key = 'counters';
      grid.append(labeled('Counters', counters));
    }
    els.inputs.append(grid);
    els.inputs.append(boardEditor(inputs.board));

    for (const operation of inputs.operations) {
      const row = document.createElement('div');
      row.className = 'inputs-row';
      const heading = document.createElement('h4');
      heading.textContent = `#${operation.id} ${operation.type} · ${operation.actionText}`;
      row.append(heading);
      const fields = document.createElement('div');
      fields.className = 'inputs-grid';
      for (const field of operation.fields) {
        const control = fieldControl(field, inputs.objects);
        control.dataset.op = String(operation.id);
        control.dataset.key = field.key;
        fields.append(labeled(field.label, control));
      }
      row.append(fields);
      els.inputs.append(row);
    }
    if (activation.warnings?.length) {
      const warning = document.createElement('div');
      warning.className = 'inputs-warning';
      warning.textContent = activation.warnings.join('\n');
      els.inputs.append(warning);
    }
  } finally {
    ui.renderingInputs = false;
  }
}

function readControl(control) {
  return control.type === 'checkbox' ? control.checked : control.value;
}

function collectInputs() {
  const inputs = {
    life: {}, global: {}, source: {}, operations: {},
    board: ui.board.map((entry) => ({ ...entry })),
  };
  if (ui.sessionState) inputs.session = ui.sessionState;
  for (const control of els.inputs.querySelectorAll('[data-board]')) {
    const index = Number(control.dataset.board);
    const key = control.dataset.boardKey;
    const entry = inputs.board[index];
    if (!entry) continue;
    const value = readControl(control);
    if (['power', 'toughness', 'loyalty'].includes(key)) {
      if (value === '') delete entry[key];
      else entry[key] = Number(value);
    } else if (key === 'tapped') {
      entry[key] = Boolean(value);
    } else {
      entry[key] = value;
    }
  }
  ui.board = inputs.board;
  saveBoard();
  for (const control of els.inputs.querySelectorAll('[data-group]')) {
    const key = control.dataset.key;
    const value = readControl(control);
    if (control.dataset.group === 'life') {
      inputs.life[key] = Number(value);
    } else if (control.dataset.group === 'global') {
      inputs[key] = value === '' ? null : Number(value);
    } else if (control.dataset.group === 'source') {
      inputs.source[key] = ['power', 'toughness', 'loyalty'].includes(key)
        ? (value === '' ? null : Number(value)) : value;
    }
  }
  for (const control of els.inputs.querySelectorAll('[data-op]')) {
    const id = control.dataset.op;
    const key = control.dataset.key;
    const value = readControl(control);
    inputs.operations[id] ??= {};
    if (key === 'amount') {
      inputs.operations[id][key] = value === '' ? null : Number(value);
    } else if (key === 'condition' || key === 'costPaid') {
      inputs.operations[id][key] = Boolean(value);
    } else if (key === 'revealRef') {
      inputs.operations[id][key] = String(value).split(',')
        .map((entry) => entry.trim()).filter(Boolean)
        .map((entry) => (/^\d+$/.test(entry) ? Number(entry) : entry));
    } else {
      inputs.operations[id][key] = value;
    }
  }
  return inputs;
}

async function applyInputs() {
  const activation = currentActivation();
  if (!activation || !ui.payload || ui.renderingInputs) return;
  const sequence = ++ui.inputsSequence;
  const overrides = collectInputs();
  try {
    const updated = await postJson('/api/resolve', {
      name: ui.payload.name,
      activation: ui.activationIndex,
      inputs: overrides,
    });
    if (sequence !== ui.inputsSequence) return;
    ui.payload.activations[ui.activationIndex] = updated;
    ui.step = Math.min(ui.step, updated.steps.length - 1);
    renderInputs();
    render();
  } catch (error) {
    console.error('Failed to apply inputs', error);
  }
}

function scheduleInputs() {
  if (ui.renderingInputs) return;
  if (ui.inputTimer) clearTimeout(ui.inputTimer);
  ui.inputTimer = setTimeout(applyInputs, 250);
}

async function resetInputs() {
  const name = ui.payload?.name;
  if (!name) return;
  if (ui.inputTimer) clearTimeout(ui.inputTimer);
  ui.inputsSequence += 1;
  ui.sessionState = null;
  const index = ui.activationIndex;
  await selectCard(name);
  if (index < ui.payload.activations.length) {
    els.activation.value = String(index);
    selectActivation(index);
  }
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state, (_key, value) => (
    value instanceof Set ? [...value] : value
  )));
}

async function commitSession() {
  const activation = currentActivation();
  if (!activation) return;
  const snapshot = activation.steps[ui.step];
  if (!snapshot?.state) return;
  ui.sessionState = cloneState(snapshot.state);
  ui.board = (ui.sessionState.objects ?? [])
    .filter((object) => object.id >= 200)
    .map((object) => ({
      id: object.id,
      name: object.name,
      controller: object.controller,
      zone: object.zone,
      tapped: Boolean(object.status?.tapped),
      power: object.power ?? null,
      toughness: object.toughness ?? null,
      loyalty: object.loyalty ?? null,
      counters: Object.entries(object.counters ?? {}).map(([name, count]) => `${name}:${count}`).join(', '),
    }));
  saveBoard();
  renderInputs();
  await applyInputs();
}

async function resetSession() {
  if (!ui.sessionState) return;
  ui.sessionState = null;
  renderInputs();
  await applyInputs();
}

function renderOperations(activation, snapshot) {
  els.operations.replaceChildren();
  activation.operations.forEach((operation, index) => {
    const done = index < ui.step;
    const entry = done ? snapshot.trace[index] : null;
    const status = done ? entry.status : 'pending';
    const item = document.createElement('li');
    item.className = `${status}${index === ui.step - 1 ? ' current' : ''}`;
    item.addEventListener('click', () => {
      stopAuto();
      goTo(index + 1);
    });
    const layer = operation.layer
      ? ` L${operation.layer}${operation.sublayer ? `/${operation.sublayer}` : ''}`
      : '';
    const condition = operation.condition ? ` [${operation.condition}]` : '';
    const dependency = operation.dependsOn ? ` after #${operation.dependsOn.id}` : '';
    const choice = entry?.choiceMade ? ' <span class="choice-mark">choice</span>' : '';
    const reason = entry?.reason ? ` (${escapeHtml(entry.reason)})` : '';
    item.innerHTML = `<span class="badge ${status}">${status}</span>`
      + `<span class="op-meta">${index + 1}. #${operation.id} ${escapeHtml(operation.type)}${layer}${escapeHtml(condition + dependency)}</span>`
      + `<span class="op-text">${escapeHtml(operation.actionText)}${choice}${reason}</span>`;
    els.operations.append(item);
  });
}

function renderCurrent(activation, snapshot) {
  if (ui.step === 0) {
    els.current.innerHTML = '<div class="box">Initial state. Press <em>Next</em> to apply the first operation.</div>';
    return;
  }
  const entry = snapshot.trace[ui.step - 1];
  const operation = activation.operations[ui.step - 1];
  const params = JSON.stringify(operation?.params ?? {}, null, 2);
  els.current.innerHTML = '<div class="box">'
    + `<div class="op-meta">#${entry.id} ${escapeHtml(entry.type)} &middot; ${escapeHtml(entry.phase)}`
    + `${entry.layer ? ` &middot; L${entry.layer}${entry.sublayer ? `/${entry.sublayer}` : ''}` : ''}</div>`
    + `<div>${escapeHtml(entry.actionText)}</div>`
    + `<div class="op-meta">status: ${escapeHtml(entry.status)} &middot; choiceMade: ${entry.choiceMade}</div>`
    + (entry.reason ? `<div class="reason">${escapeHtml(entry.reason)}</div>` : '')
    + `<pre>${escapeHtml(params)}</pre>`
    + '</div>';
}

function cardTile(object, byId) {
  const typeLine = [...(object.types ?? []), ...(object.subtypes ?? [])].join(' / ');
  const shownPower = object.effectivePower ?? object.power;
  const shownToughness = object.effectiveToughness ?? object.toughness;
  const pt = shownPower != null && shownToughness != null
    ? `${shownPower}/${shownToughness}` : '';
  const counters = Object.entries(object.counters ?? {})
    .map(([name, count]) => `${name}: ${count}`).join(', ');
  const status = Object.entries(object.status ?? {})
    .filter(([, value]) => value === true).map(([name]) => name).join(', ');
  const attached = object.attachedTo != null
    ? `attached to ${byId.get(object.attachedTo)?.name ?? object.attachedTo}` : '';
  const damage = object.damage ? `damage ${object.damage}` : '';
  const abilities = (object.abilities ?? []).join(', ');
  return '<article class="card">'
    + `<strong>${escapeHtml(object.name)}</strong>`
    + (typeLine ? `<div class="sub">${escapeHtml(typeLine)}</div>` : '')
    + (pt ? `<div class="pt">${escapeHtml(pt)}</div>` : '')
    + (counters ? `<div class="counters">${escapeHtml(counters)}</div>` : '')
    + (abilities ? `<div class="abilities">${escapeHtml(abilities)}</div>` : '')
    + ([status, damage, attached].filter(Boolean).length
      ? `<div class="status">${escapeHtml([status, damage, attached].filter(Boolean).join(' · '))}</div>`
      : '')
    + '</article>';
}

function renderBoard(state) {
  const objects = state.objects ?? [];
  const byId = new Map(objects.map((object) => [object.id, object]));
  const groups = new Map();
  for (const object of objects) {
    const zone = object.zone ?? 'battlefield';
    if (!groups.has(zone)) groups.set(zone, []);
    groups.get(zone).push(object);
  }

  els.life.replaceChildren();
  for (const player of Object.keys(state.life ?? {})) {
    const span = document.createElement('span');
    span.textContent = `${player}: ${state.life[player]}`;
    els.life.append(span);
  }

  els.battlefield.replaceChildren();
  for (const object of groups.get('battlefield') ?? []) {
    els.battlefield.insertAdjacentHTML('beforeend', cardTile(object, byId));
  }
  if (!groups.get('battlefield')?.length) {
    const empty = document.createElement('span');
    empty.className = 'sub';
    empty.textContent = 'No objects on the battlefield.';
    els.battlefield.append(empty);
  }

  els.zones.replaceChildren();
  for (const [zone, members] of groups) {
    if (zone === 'battlefield') continue;
    const section = document.createElement('div');
    section.className = 'zone';
    const entries = members.map((object) => `<div class="entry">${escapeHtml(object.name)}</div>`).join('');
    section.innerHTML = `<h4>${escapeHtml(zone)} (${members.length})</h4>${entries}`;
    els.zones.append(section);
  }
}

function prettyFlags(flags) {
  const visible = Object.fromEntries(Object.entries(flags ?? {}).filter(([, value]) => {
    if (Array.isArray(value)) return value.length > 0;
    return value != null && value !== false;
  }));
  return JSON.stringify(visible, null, 2);
}

function render() {
  const activation = currentActivation();
  if (!activation) return;
  const snapshot = activation.steps[ui.step];
  els.stepLabel.textContent = `${activation.key} · Step ${ui.step} / ${activation.steps.length - 1}`
    + ` · ${snapshot.summary.applied} applied`
    + ` · ${snapshot.summary.skipped} skipped`
    + ` · ${snapshot.summary.unsupported} unsupported`;
  els.prev.disabled = ui.step === 0;
  els.next.disabled = ui.step >= activation.steps.length - 1;
  renderOperations(activation, snapshot);
  renderCurrent(activation, snapshot);
  renderBoard(snapshot.state);
  els.state.textContent = JSON.stringify(snapshot.state, null, 2);
  els.flags.textContent = prettyFlags(snapshot.state.flags);
}

async function restoreAddedCard(name) {
  if ([...els.card.options].some((option) => option.value === name)) return;
  try {
    const payload = await getJson(`/api/card?name=${encodeURIComponent(name)}`);
    ensureCardOption(name, payload);
  } catch {
    // A stale stored name is ignored; the search can add it again.
  }
}

async function init() {
  ui.board = loadBoard();
  const { cards } = await getJson('/api/cards');
  els.card.replaceChildren();
  for (const card of cards) {
    const option = document.createElement('option');
    option.value = card.name;
    option.textContent = `${card.name} (${card.operationCount} ops / ${card.activationCount} abilities)`;
    els.card.append(option);
  }
  await Promise.all(addedNames().map(restoreAddedCard));

  els.card.addEventListener('change', () => selectCard(els.card.value));
  els.activation.addEventListener('change', () => selectActivation(Number(els.activation.value)));
  els.inputs.addEventListener('change', scheduleInputs);
  els.resetInputs.addEventListener('click', resetInputs);
  els.clearBoard.addEventListener('click', clearBoard);
  els.commitSession.addEventListener('click', commitSession);
  els.resetSession.addEventListener('click', resetSession);
  els.search.addEventListener('input', () => {
    if (ui.searchTimer) clearTimeout(ui.searchTimer);
    ui.searchTimer = setTimeout(runSearch, 120);
  });
  els.search.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') clearSearchResults();
    if (event.key === 'Enter') {
      event.preventDefault();
      const first = els.searchResults.querySelector('button');
      if (first) first.click();
      else runSearch();
    }
  });
  document.addEventListener('click', (event) => {
    if (!els.searchResults.hidden
      && !els.searchResults.contains(event.target)
      && event.target !== els.search) clearSearchResults();
  });
  els.reset.addEventListener('click', () => {
    stopAuto();
    goTo(0);
  });
  els.prev.addEventListener('click', () => {
    stopAuto();
    goTo(ui.step - 1);
  });
  els.next.addEventListener('click', () => {
    stopAuto();
    goTo(ui.step + 1);
  });
  els.play.addEventListener('click', toggleAuto);
  document.addEventListener('keydown', (event) => {
    if (['INPUT', 'SELECT'].includes(event.target.tagName)) return;
    if (event.key === 'ArrowRight') {
      stopAuto();
      goTo(ui.step + 1);
    } else if (event.key === 'ArrowLeft') {
      stopAuto();
      goTo(ui.step - 1);
    }
  });
  await selectCard(els.card.value);
}

init().catch((error) => {
  els.stepLabel.textContent = `Failed to load: ${error.message}`;
});
