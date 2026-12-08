const $ = (id) => document.getElementById(id);
const feed = $('processedFrame');
let toastTimer;
let settingsTimer;
let lastShownError = '';
let lastParkingError = '';
const parkingStorageKey = 'campusParkingLayout';
const countLineStorageKey = 'campusCountLines';
const countLineEngineVersion = 'oriented-lines-v2';
const svgNamespace = 'http://www.w3.org/2000/svg';
let siteLayout = loadParkingLayout();
const storedCountLines = loadCountLines();
let countLines = storedCountLines || [defaultCountLine()];
let hasStoredCountLines = Boolean(storedCountLines);
let countLinesSynced = false;
let countLineBackendReady = null;
let countLineCapabilityWarningShown = false;
let selectedCountLineId = countLines[0].id;
let nextCountLineNumber = Math.max(0, ...countLines.map(line => Number(line.id.match(/\d+$/)?.[0]) || 0)) + 1;
let addCountLineMode = false;
let countLineDrawing = null;
let draggedCountLine = null;
let countLineFrameSize = '';
let selectedMapItems = [];
let marquee = null;
let mapTool = 'select';
let drawing = null;
let draggedItem = null;
let statusSnapshot = null;
let renderedMapSignature = '';
let latestParkingData = null;

function defaultSpace(index) {
  const row = index % 2;
  const column = Math.floor(index / 2);
  return {
    id: `S${String(index + 1).padStart(3, '0')}`,
    x: 54 + column * 40,
    y: row === 0 ? 42 : 140,
    w: 34,
    h: 92,
    row,
  };
}

function defaultCountLine() {
  return {id: 'C001', x1: 0.5, y1: 0.06, x2: 0.5, y2: 0.94, entry_side: -1};
}

function normalizeCountLines(lines) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 16) return null;
  const valid = lines.filter(line => line && typeof line.id === 'string'
    && /^[A-Za-z0-9_-]{1,32}$/.test(line.id)
    && ['x1', 'y1', 'x2', 'y2'].every(key => Number.isFinite(line[key]) && line[key] >= 0 && line[key] <= 1)
    && Math.hypot(line.x2 - line.x1, line.y2 - line.y1) >= 0.05
    && (line.entry_side === -1 || line.entry_side === 1));
  if (valid.length !== lines.length || new Set(valid.map(line => line.id)).size !== valid.length) return null;
  return valid.map(({id, x1, y1, x2, y2, entry_side}) => ({id, x1, y1, x2, y2, entry_side}));
}

function supportsEditableCountLines(data) {
  return data?.count_line_engine === countLineEngineVersion
    && normalizeCountLines(data.count_lines) !== null;
}

function setCountLineBackendReady(ready) {
  const changed = countLineBackendReady !== ready;
  countLineBackendReady = ready;
  if (ready) {
    countLineCapabilityWarningShown = false;
  } else if (!countLineCapabilityWarningShown) {
    showToast('This server has outdated count-line detection. Restart server.py, then reload this page.');
    countLineCapabilityWarningShown = true;
  }
  if (changed) renderCountLineEditor();
}

function countLinesMatch(first, second) {
  return JSON.stringify(normalizeCountLines(first)) === JSON.stringify(normalizeCountLines(second));
}

function loadCountLines() {
  try {
    const saved = localStorage.getItem(countLineStorageKey);
    if (!saved) return null;
    const lines = normalizeCountLines(JSON.parse(saved));
    if (!lines) throw new Error('Invalid saved count-line settings.');
    return lines;
  } catch (error) {
    showToast(`Could not load saved count lines: ${error.message}`);
    return null;
  }
}

function defaultLotWidth(capacity) {
  return Math.max(1000, 108 + Math.ceil(capacity / 2) * 40);
}

function defaultParkingLayout(capacity = 50) {
  const spaces = Array.from({length: capacity}, (_, index) => defaultSpace(index));
  const areas = defaultDriveAreas(capacity);
  const lines = defaultLotLines(capacity);
  return {spaces, areas, lines, nextSpace: capacity + 1, nextArea: areas.length + 1, nextLine: lines.length + 1, isDefault: true, layoutVersion: 3};
}

function defaultDriveAreas(capacity) {
  return [{id: 'A001', x: 28, y: 250, w: defaultLotWidth(capacity) - 56, h: 120, label: 'DRIVE AISLE', labelPosition: 'start'}];
}

function defaultLotLines() {
  return [];
}

function loadParkingLayout() {
  try {
    const saved = localStorage.getItem(parkingStorageKey);
    if (!saved) return defaultParkingLayout();
    const parsed = JSON.parse(saved);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.spaces)
        || !Array.isArray(parsed.areas) || !Array.isArray(parsed.lines)) {
      throw new Error('Invalid saved parking layout.');
    }
    const spaces = parsed.spaces.filter(item => item && typeof item.id === 'string' && Number.isFinite(item.x)
      && Number.isFinite(item.y) && Number.isFinite(item.w) && Number.isFinite(item.h))
      .map(({vehicle, ...space}) => space);
    return {
      spaces,
      areas: parsed.areas.filter(item => item && typeof item.id === 'string' && Number.isFinite(item.x)
        && Number.isFinite(item.y) && Number.isFinite(item.w) && Number.isFinite(item.h)),
      lines: parsed.lines.filter(item => item && typeof item.id === 'string' && item.kind !== 'center' && Number.isFinite(item.x1)
        && Number.isFinite(item.y1) && Number.isFinite(item.x2) && Number.isFinite(item.y2)),
      nextSpace: Number.isInteger(parsed.nextSpace) ? parsed.nextSpace : parsed.spaces.length + 1,
      nextArea: Number.isInteger(parsed.nextArea) ? parsed.nextArea : parsed.areas.length + 1,
      nextLine: Number.isInteger(parsed.nextLine) ? parsed.nextLine : parsed.lines.length + 1,
      isDefault: parsed.isDefault !== false,
      layoutVersion: Number.isInteger(parsed.layoutVersion) ? parsed.layoutVersion : 1,
      // Layouts saved with a screenshot background used raw camera coordinates; recapture to tidy them.
      cameraMapped: parsed.cameraMapped === true && !parsed.snapshot,
    };
  } catch (error) {
    showToast(`Could not load saved parking layout: ${error.message}`);
    return defaultParkingLayout();
  }
}

function showToast(message) {
  const box = $('toast');
  box.textContent = message;
  box.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), 3000);
}

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function showFeed() {
  $('emptyState').style.display = 'none';
  feed.src = `/video_feed?started=${Date.now()}`;
}

function hideFeed() {
  feed.removeAttribute('src');
  $('emptyState').style.display = 'block';
}

function renderEvents(events) {
  const list = $('activity');
  if (!events?.length) {
    list.innerHTML = '<div class="empty-events">Vehicle crossings will appear here.</div>';
    return;
  }
  list.replaceChildren(...events.map((event) => {
    const row = document.createElement('div');
    row.className = 'event';
    const left = document.createElement('div');
    left.className = 'event-left';
    const icon = document.createElement('span');
    icon.className = `event-icon ${event.direction === 'out' ? 'out' : ''}`;
    icon.textContent = event.direction === 'in' ? '→' : '←';
    const label = document.createElement('span');
    const trackId = Number.isInteger(event.track_id) ? ` #${event.track_id}` : '';
    label.textContent = `${event.label || 'Vehicle'}${trackId} ${event.direction === 'in' ? 'entered' : 'exited'}`;
    const time = document.createElement('span');
    time.className = 'event-time';
    time.textContent = event.time || '';
    left.append(icon, label);
    row.append(left, time);
    return row;
  }));
}

function updateCountLineOverlayBounds() {
  const wrapper = $('videoWrap');
  const overlay = $('countLineOverlay');
  const width = feed.naturalWidth || 16;
  const height = feed.naturalHeight || 9;
  const displayScale = Math.min(wrapper.clientWidth / width, wrapper.clientHeight / height);
  const displayWidth = width * displayScale;
  const displayHeight = height * displayScale;
  overlay.style.left = `${(wrapper.clientWidth - displayWidth) / 2}px`;
  overlay.style.top = `${(wrapper.clientHeight - displayHeight) / 2}px`;
  overlay.style.width = `${displayWidth}px`;
  overlay.style.height = `${displayHeight}px`;
  overlay.style.right = 'auto';
  overlay.style.bottom = 'auto';
}

function renderCountLineEditor() {
  const overlay = $('countLineOverlay');
  if (!overlay) return;
  updateCountLineOverlayBounds();
  overlay.classList.toggle('editable', addCountLineMode || Boolean(selectedCountLineId));
  overlay.dataset.mode = addCountLineMode ? 'draw' : 'select';

  const fragment = document.createDocumentFragment();
  const displayWidth = Math.max(1, overlay.clientWidth);
  const displayHeight = Math.max(1, overlay.clientHeight);
  countLines.forEach((line, index) => {
    const group = createSvgElement('g', {'data-count-line-id': line.id});
    const x1 = line.x1 * 1000;
    const y1 = line.y1 * 1000;
    const x2 = line.x2 * 1000;
    const y2 = line.y2 * 1000;
    const vx = (line.x2 - line.x1) * displayWidth;
    const vy = (line.y2 - line.y1) * displayHeight;
    const length = Math.hypot(vx, vy) || 1;
    const normalX = (-vy / length) * line.entry_side;
    const normalY = (vx / length) * line.entry_side;
    const midpointX = (x1 + x2) / 2;
    const midpointY = (y1 + y2) / 2;
    const labelX = midpointX + normalX * 28 * 1000 / displayWidth;
    const labelY = midpointY + normalY * 28 * 1000 / displayHeight;
    const selected = line.id === selectedCountLineId;
    group.append(
      createSvgElement('line', {
        class: 'count-line-hit', 'data-count-line-hit': 'true',
        x1, y1, x2, y2,
      }),
      createSvgElement('line', {
        class: `count-line${selected ? ' selected' : ''}`,
        x1, y1, x2, y2,
      }),
      createSvgElement('text', {
        class: 'count-line-label', x: labelX, y: labelY,
      }),
    );
    group.querySelector('.count-line-label').textContent = `IN ${index + 1}`;
    if (selected) {
      group.append(
        createSvgElement('circle', {
          class: 'count-line-endpoint', 'data-count-endpoint': 'start', cx: x1, cy: y1, r: 16,
        }),
        createSvgElement('circle', {
          class: 'count-line-endpoint', 'data-count-endpoint': 'end', cx: x2, cy: y2, r: 16,
        }),
      );
    }
    fragment.appendChild(group);
  });
  if (countLineDrawing) {
    fragment.appendChild(createSvgElement('line', {
      class: 'count-line-preview',
      x1: countLineDrawing.x1 * 1000, y1: countLineDrawing.y1 * 1000,
      x2: countLineDrawing.x2 * 1000, y2: countLineDrawing.y2 * 1000,
    }));
  }
  overlay.replaceChildren(fragment);

  const list = $('countLineList');
  list.replaceChildren(...countLines.map((line, index) => {
    const row = document.createElement('div');
    row.className = `count-line-row${line.id === selectedCountLineId ? ' selected' : ''}`;
    const select = document.createElement('button');
    select.className = 'btn count-line-name';
    select.type = 'button';
    select.textContent = `Count line ${index + 1} · IN marked side`;
    select.setAttribute('aria-pressed', String(line.id === selectedCountLineId));
    select.addEventListener('click', () => {
      selectedCountLineId = line.id;
      renderCountLineEditor();
    });
    const flip = document.createElement('button');
    flip.className = 'btn';
    flip.type = 'button';
    flip.textContent = 'Flip IN side';
    flip.setAttribute('aria-label', `Flip entry side for count line ${index + 1}`);
    flip.addEventListener('click', () => {
      line.entry_side *= -1;
      selectedCountLineId = line.id;
      renderCountLineEditor();
      void saveCountLines();
    });
    const remove = document.createElement('button');
    remove.className = 'btn';
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove count line ${index + 1}`);
    remove.addEventListener('click', () => {
      if (countLines.length === 1) {
        showToast('Keep at least one count line.');
        return;
      }
      countLines = countLines.filter(candidate => candidate.id !== line.id);
      if (selectedCountLineId === line.id) selectedCountLineId = countLines[0].id;
      renderCountLineEditor();
      void saveCountLines();
    });
    row.append(select, flip, remove);
    return row;
  }));
  const addButton = $('addCountLine');
  addButton.classList.toggle('active', addCountLineMode);
  addButton.textContent = addCountLineMode ? 'Cancel drawing' : '＋ Add count line';
  $('countLineHint').textContent = countLineBackendReady === false
    ? 'Restart server.py and reload this page to apply count-line changes to detection.'
    : addCountLineMode
      ? 'Drag across the camera image to draw a new line.'
      : 'Drag a line or its endpoints to position it.';
}

function countLinePoint(event) {
  const rect = $('countLineOverlay').getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width))),
    y: Math.max(0, Math.min(1, (event.clientY - rect.top) / Math.max(1, rect.height))),
  };
}

function bindCountLineEditor() {
  const overlay = $('countLineOverlay');
  overlay.addEventListener('pointerdown', event => {
    if (addCountLineMode) {
      event.preventDefault();
      const point = countLinePoint(event);
      countLineDrawing = {x1: point.x, y1: point.y, x2: point.x, y2: point.y};
      overlay.setPointerCapture(event.pointerId);
      renderCountLineEditor();
      return;
    }
    const group = event.target.closest('[data-count-line-id]');
    if (!group) return;
    event.preventDefault();
    const line = countLines.find(item => item.id === group.dataset.countLineId);
    if (!line) return;
    selectedCountLineId = line.id;
    const point = countLinePoint(event);
    const endpoint = event.target.dataset.countEndpoint;
    draggedCountLine = {
      id: line.id, kind: endpoint || 'move', point,
      original: {...line},
    };
    overlay.setPointerCapture(event.pointerId);
    renderCountLineEditor();
  });
  overlay.addEventListener('pointermove', event => {
    const point = countLinePoint(event);
    if (countLineDrawing) {
      countLineDrawing.x2 = point.x;
      countLineDrawing.y2 = point.y;
      renderCountLineEditor();
      return;
    }
    if (!draggedCountLine) return;
    const line = countLines.find(item => item.id === draggedCountLine.id);
    if (!line) return;
    const dx = point.x - draggedCountLine.point.x;
    const dy = point.y - draggedCountLine.point.y;
    if (draggedCountLine.kind === 'start') {
      line.x1 = Math.max(0, Math.min(1, draggedCountLine.original.x1 + dx));
      line.y1 = Math.max(0, Math.min(1, draggedCountLine.original.y1 + dy));
    } else if (draggedCountLine.kind === 'end') {
      line.x2 = Math.max(0, Math.min(1, draggedCountLine.original.x2 + dx));
      line.y2 = Math.max(0, Math.min(1, draggedCountLine.original.y2 + dy));
    } else {
      const minDx = -Math.min(draggedCountLine.original.x1, draggedCountLine.original.x2);
      const maxDx = 1 - Math.max(draggedCountLine.original.x1, draggedCountLine.original.x2);
      const minDy = -Math.min(draggedCountLine.original.y1, draggedCountLine.original.y2);
      const maxDy = 1 - Math.max(draggedCountLine.original.y1, draggedCountLine.original.y2);
      const moveX = Math.max(minDx, Math.min(maxDx, dx));
      const moveY = Math.max(minDy, Math.min(maxDy, dy));
      line.x1 = draggedCountLine.original.x1 + moveX;
      line.y1 = draggedCountLine.original.y1 + moveY;
      line.x2 = draggedCountLine.original.x2 + moveX;
      line.y2 = draggedCountLine.original.y2 + moveY;
    }
    renderCountLineEditor();
  });
  overlay.addEventListener('pointerup', () => {
    if (countLineDrawing) {
      const line = {
        id: `C${String(nextCountLineNumber++).padStart(3, '0')}`,
        ...countLineDrawing, entry_side: -1,
      };
      countLineDrawing = null;
      if (Math.hypot(line.x2 - line.x1, line.y2 - line.y1) < 0.05) {
        showToast('Drag a longer line across the camera image.');
      } else {
        countLines.push(line);
        selectedCountLineId = line.id;
        addCountLineMode = false;
        void saveCountLines();
      }
      renderCountLineEditor();
      return;
    }
    if (draggedCountLine) {
      const line = countLines.find(item => item.id === draggedCountLine.id);
      if (line && Math.hypot(line.x2 - line.x1, line.y2 - line.y1) < 0.05) {
        Object.assign(line, draggedCountLine.original);
        showToast('Count lines must be at least 5% of the frame long.');
      } else {
        void saveCountLines();
      }
      draggedCountLine = null;
      renderCountLineEditor();
    }
  });
  overlay.addEventListener('pointercancel', () => {
    if (draggedCountLine) {
      const line = countLines.find(item => item.id === draggedCountLine.id);
      if (line) Object.assign(line, draggedCountLine.original);
    }
    countLineDrawing = null;
    draggedCountLine = null;
    renderCountLineEditor();
  });
  $('addCountLine').addEventListener('click', () => {
    if (!addCountLineMode && countLines.length >= 16) {
      showToast('You can add up to 16 count lines.');
      return;
    }
    addCountLineMode = !addCountLineMode;
    countLineDrawing = null;
    renderCountLineEditor();
  });
  feed.addEventListener('load', () => {
    const frameSize = `${feed.naturalWidth}:${feed.naturalHeight}`;
    if (frameSize !== countLineFrameSize) {
      countLineFrameSize = frameSize;
      renderCountLineEditor();
    }
  });
  window.addEventListener('resize', renderCountLineEditor);
  renderCountLineEditor();
}

async function saveCountLines() {
  try {
    localStorage.setItem(countLineStorageKey, JSON.stringify(countLines));
    hasStoredCountLines = true;
  } catch (error) {
    showToast(`Could not save count lines in this browser: ${error.message}`);
  }
  if (countLineBackendReady === false) return;
  try {
    const data = await api('/api/settings', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({count_lines: countLines}),
    });
    if (!supportsEditableCountLines(data)) {
      countLinesSynced = false;
      setCountLineBackendReady(false);
      return;
    }
    if (!countLinesMatch(data.count_lines, countLines)) {
      countLinesSynced = false;
      showToast('The server did not confirm the updated count lines.');
      return;
    }
    setCountLineBackendReady(true);
    countLinesSynced = true;
    renderStatus(data);
  } catch (error) {
    countLinesSynced = false;
    showToast(`Could not apply count lines: ${error.message}`);
  }
}

async function syncCountLineSettings(data) {
  if (!supportsEditableCountLines(data)) {
    countLinesSynced = false;
    setCountLineBackendReady(false);
    return data;
  }
  setCountLineBackendReady(true);
  // Re-check every poll so a restarted server (which resets to its default line) is re-synced.
  if (countLinesSynced && countLinesMatch(data.count_lines, countLines)) return data;
  if (!hasStoredCountLines) {
    countLines = normalizeCountLines(data.count_lines);
    selectedCountLineId = countLines[0].id;
    try {
      localStorage.setItem(countLineStorageKey, JSON.stringify(countLines));
    } catch (error) {
      showToast(`Could not save count lines in this browser: ${error.message}`);
    }
    countLinesSynced = true;
    renderCountLineEditor();
    return data;
  }
  if (JSON.stringify(countLines) === JSON.stringify(data.count_lines)) {
    countLinesSynced = true;
    renderCountLineEditor();
    return data;
  }
  try {
    const updated = await api('/api/settings', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({count_lines: countLines}),
    });
    if (!supportsEditableCountLines(updated)) {
      countLinesSynced = false;
      setCountLineBackendReady(false);
      return data;
    }
    if (!countLinesMatch(updated.count_lines, countLines)) {
      showToast('The server did not confirm the saved count lines.');
      return data;
    }
    countLinesSynced = true;
    renderCountLineEditor();
    return updated;
  } catch (error) {
    showToast(`Could not apply saved count lines: ${error.message}`);
    renderCountLineEditor();
    return data;
  }
}

function renderStatus(data) {
  $('available').textContent = data.available;
  $('occupied').textContent = data.occupied;
  $('capacityLabel').textContent = data.capacity;
  if (document.activeElement !== $('capacity')) $('capacity').value = data.capacity;
  if (document.activeElement !== $('initial')) $('initial').value = data.occupied;
  if (document.activeElement !== $('threshold')) $('threshold').value = data.threshold;
  $('progressBar').style.width = `${Math.min(100, (data.occupied / data.capacity) * 100)}%`;
  const fullness = data.occupied / data.capacity;
  const full = data.available === 0;
  const nearlyFull = fullness >= data.threshold / 100;
  $('progressBar').className = full ? 'full' : nearlyFull ? 'warn' : '';
  $('lotStatus').className = `status-pill${full ? ' full' : ''}`;
  $('lotStatus').innerHTML = `<span>●</span><span>${full ? 'Lot full' : nearlyFull ? 'Almost full' : 'Spaces available'}</span>`;
  $('availableNote').textContent = full ? 'No spaces available' : nearlyFull ? 'Only a few spaces remain' : 'Ready for arriving students';
  $('modelStatus').textContent = data.status;
  $('modelNote').textContent = data.error || (data.source === 'video' ? 'Video is processed locally' : data.source === 'camera' ? 'Camera is processed locally' : 'Waiting for a local camera or video');
  $('lastUpdated').textContent = data.updated_at ? new Date(data.updated_at).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit', second: '2-digit'}) : '—';
  $('liveDot').classList.toggle('live', data.active);
  $('topState').textContent = data.active ? (data.source === 'video' ? 'Analyzing local video' : 'Local camera detecting') : data.status;
  $('cameraBadge').textContent = data.active ? (data.source === 'video' ? 'LOCAL VIDEO' : 'LOCAL CAMERA') : data.status.toUpperCase();
  $('cameraBadge').style.color = data.active ? 'var(--mint)' : '';
  $('cameraBadge').style.borderColor = data.active ? '#58e0b155' : '';
  $('stopBtn').disabled = !data.active;
  $('startBtn').disabled = data.active;
  if (data.active && $('emptyState').style.display !== 'none') showFeed();
  renderEvents(data.events);
  renderSiteMap(data);
}

function saveParkingLayout() {
  try {
    localStorage.setItem(parkingStorageKey, JSON.stringify(siteLayout));
  } catch (error) {
    showToast(`Could not save parking layout: ${error.message}`);
  }
}

function allMapItems() {
  return [
    ...siteLayout.areas.map(item => ({type: 'area', item})),
    ...siteLayout.spaces.map(item => ({type: 'space', item})),
    ...siteLayout.lines.map(item => ({type: 'line', item})),
  ];
}

function isMapSelected(type, id) {
  return selectedMapItems.some(item => item.type === type && item.id === id);
}

function mapItem(type, id) {
  const collection = type === 'area' ? siteLayout.areas
    : type === 'space' ? siteLayout.spaces : siteLayout.lines;
  return collection.find(item => item.id === id);
}

function createSvgElement(tag, attributes = {}) {
  const element = document.createElementNS(svgNamespace, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function siteMapHeight() {
  const bottom = allMapItems().reduce((max, {type, item}) => {
    const itemBottom = type === 'line' ? Math.max(item.y1, item.y2) : item.y + item.h;
    return Math.max(max, itemBottom);
  }, 0);
  return Math.max(500, Math.ceil((bottom + 70) / 100) * 100);
}

function siteMapWidth() {
  const right = allMapItems().reduce((max, {type, item}) => {
    const itemRight = type === 'line' ? Math.max(item.x1, item.x2) : item.x + item.w;
    return Math.max(max, itemRight);
  }, 0);
  return Math.max(1000, Math.ceil((right + 60) / 100) * 100);
}

function ensureSiteCapacity(capacity) {
  let changed = false;
  if (siteLayout.isDefault && siteLayout.layoutVersion !== 3) {
    siteLayout.spaces = siteLayout.spaces.map((space, index) => ({
      ...defaultSpace(index),
      id: space.id,
    }));
    siteLayout.layoutVersion = 3;
    changed = true;
  }
  if (!siteLayout.cameraMapped) {
    while (siteLayout.spaces.length > capacity) {
      const removed = siteLayout.spaces.pop();
      selectedMapItems = selectedMapItems.filter(item => !(item.type === 'space' && item.id === removed.id));
      changed = true;
    }
    while (siteLayout.spaces.length < capacity) {
      const index = siteLayout.spaces.length;
      const space = defaultSpace(index);
      space.id = `S${String(siteLayout.nextSpace++).padStart(3, '0')}`;
      siteLayout.spaces.push(space);
      changed = true;
    }
    if (siteLayout.isDefault) {
      const areas = defaultDriveAreas(capacity);
      const lines = defaultLotLines(capacity);
      if (JSON.stringify(areas) !== JSON.stringify(siteLayout.areas)) {
        siteLayout.areas = areas;
        changed = true;
      }
      if (JSON.stringify(lines) !== JSON.stringify(siteLayout.lines)) {
        siteLayout.lines = lines;
        changed = true;
      }
      siteLayout.nextArea = areas.length + 1;
      siteLayout.nextLine = lines.length + 1;
      siteLayout.nextSpace = capacity + 1;
    }
  }
  if (changed) saveParkingLayout();
}

function renderMapDraft(parent) {
  if (!drawing) return;
  if (mapTool === 'line') {
    parent.appendChild(createSvgElement('line', {
      class: 'map-preview line',
      x1: drawing.x1, y1: drawing.y1, x2: drawing.x2, y2: drawing.y2,
    }));
    return;
  }
  const x = Math.min(drawing.x1, drawing.x2);
  const y = Math.min(drawing.y1, drawing.y2);
  const width = Math.max(1, Math.abs(drawing.x2 - drawing.x1));
  const height = Math.max(1, Math.abs(drawing.y2 - drawing.y1));
  parent.appendChild(createSvgElement('rect', {class: 'map-preview', x, y, width, height, rx: 3}));
}

function renderSiteMap(data) {
  if (!data) return;
  statusSnapshot = data;
  ensureSiteCapacity(data.capacity);
  if (siteLayout.cameraMapped) {
    const trackedSpaces = siteLayout.spaces.filter(space => space.cameraRect);
    $('siteAvailable').textContent = trackedSpaces.filter(space => space.status === 'free').length;
    $('siteOccupied').textContent = trackedSpaces.filter(space => space.status === 'occupied').length;
    $('siteCapacity').textContent = trackedSpaces.length;
    $('sitePartial').textContent = trackedSpaces.filter(space => space.status === 'partial').length;
    $('siteAvailabilityLabel').textContent = ' spaces free';
    $('sitePartialGroup').hidden = false;
  } else {
    $('siteAvailable').textContent = data.available;
    $('siteOccupied').textContent = data.occupied;
    $('siteCapacity').textContent = data.capacity;
    $('siteAvailabilityLabel').textContent = ' spaces left';
    $('sitePartialGroup').hidden = true;
  }
  const mapCameraActive = siteLayout.cameraMapped ? Boolean(latestParkingData?.active) : data.active;
  $('siteLiveDot').classList.toggle('live', mapCameraActive);
  $('siteCameraStatus').textContent = siteLayout.cameraMapped
    ? mapCameraActive ? 'PARKING CAMERA · LIVE' : 'PARKING CAMERA · STANDBY'
    : data.active ? 'CAMERA 01 · LIVE' : 'CAMERA 01 · STANDBY';

  const height = siteMapHeight();
  const width = siteMapWidth();
  const signature = `${JSON.stringify(siteLayout)}:${JSON.stringify(selectedMapItems)}:${mapTool}:${JSON.stringify(drawing)}:${JSON.stringify(marquee)}:${mapCameraActive}`;
  if (signature === renderedMapSignature) return;
  renderedMapSignature = signature;
  const svg = $('siteMap');
  svg.dataset.tool = mapTool;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.style.width = `${width}px`;
  svg.style.height = `${height}px`;
  const fragment = document.createDocumentFragment();

  for (const area of siteLayout.areas) {
    const group = createSvgElement('g', {'data-map-type': 'area', 'data-map-id': area.id});
    const rect = createSvgElement('rect', {
      class: `drive-area${isMapSelected('area', area.id) ? ' selected' : ''}`,
      x: area.x, y: area.y, width: area.w, height: area.h, rx: 4,
    });
    const label = createSvgElement('text', {
      class: 'drive-label',
      x: area.labelPosition === 'start' ? area.x + 45 : area.x + area.w / 2,
      y: area.y + area.h / 2 + 5,
      'text-anchor': area.labelPosition === 'start' ? 'start' : 'middle',
    });
    label.textContent = area.label || 'DRIVE AREA';
    group.append(rect, label);
    fragment.appendChild(group);
  }

  for (const space of siteLayout.spaces) {
    const selected = isMapSelected('space', space.id);
    const group = createSvgElement('g', {
      'data-map-type': 'space', 'data-map-id': space.id, role: 'img',
      'aria-label': `${space.id}, ${space.status || 'unclassified'} parking space`,
    });
    const rect = createSvgElement('rect', {
      class: `map-space${space.status ? ` ${space.status}` : ''}${selected ? ' selected' : ''}`,
      x: space.x, y: space.y, width: space.w, height: space.h, rx: 3,
    });
    const name = createSvgElement('text', {
      class: 'space-name', x: space.x + space.w / 2, y: space.y + space.h - 4,
    });
    name.textContent = space.id;
    group.append(rect, name);
    fragment.appendChild(group);
  }

  siteLayout.spaces.forEach((space, index) => {
    const parked = siteLayout.cameraMapped
      ? space.status === 'occupied' || space.status === 'partial'
      : index < data.occupied;
    if (!parked) return;
    const car = createSvgElement('g', {class: 'map-car-group', 'pointer-events': 'none'});
    const cx = space.x + space.w / 2;
    const top = space.y + 8;
    const carW = Math.min(space.w - 10, 24);
    const carH = Math.min(space.h - 24, 58);
    const left = cx - carW / 2;
    car.append(
      createSvgElement('rect', {class: 'map-car-wheel', x: left - 2, y: top + carH * 0.18, width: 3, height: 9, rx: 1}),
      createSvgElement('rect', {class: 'map-car-wheel', x: left + carW - 1, y: top + carH * 0.18, width: 3, height: 9, rx: 1}),
      createSvgElement('rect', {class: 'map-car-wheel', x: left - 2, y: top + carH * 0.68, width: 3, height: 9, rx: 1}),
      createSvgElement('rect', {class: 'map-car-wheel', x: left + carW - 1, y: top + carH * 0.68, width: 3, height: 9, rx: 1}),
      createSvgElement('rect', {class: 'map-car-body', x: left, y: top, width: carW, height: carH, rx: 6}),
      createSvgElement('rect', {class: 'map-car-window', x: left + 3, y: top + carH * 0.2, width: carW - 6, height: carH * 0.16, rx: 2}),
      createSvgElement('rect', {class: 'map-car-window', x: left + 3, y: top + carH * 0.66, width: carW - 6, height: carH * 0.14, rx: 2}),
    );
    fragment.appendChild(car);
  });

  for (const line of siteLayout.lines) {
    fragment.appendChild(createSvgElement('line', {
      class: `map-line${line.kind === 'center' ? ' center-line' : ''}${isMapSelected('line', line.id) ? ' selected' : ''}`,
      'data-map-type': 'line', 'data-map-id': line.id,
      x1: line.x1, y1: line.y1, x2: line.x2, y2: line.y2,
    }));
  }
  if (!siteLayout.cameraMapped) {
    const entry = createSvgElement('text', {class: 'entry-mark', x: 68, y: 284, 'text-anchor': 'start'});
    entry.textContent = 'ENTRY →';
    fragment.appendChild(entry);
  }
  renderMapDraft(fragment);
  svg.replaceChildren(fragment);
  $('deleteMapItem').disabled = !selectedMapItems.length;
}

function saveAndRenderMap() {
  saveParkingLayout();
  renderedMapSignature = '';
  if (statusSnapshot) renderSiteMap(statusSnapshot);
}

const mapGridSize = 12;
const mapSnapDistance = 14;
const stallGap = 6;

function snapToGrid(value) {
  return Math.round(value / mapGridSize) * mapGridSize;
}

// Aligns a dragged rectangle with the edges of nearby stalls (same row, or
// side by side with the usual gap); falls back to the grid.
function snapToNeighbors(type, id, x, y, item, free) {
  if (free) return {x, y};
  const others = [...siteLayout.spaces, ...(type === 'space' ? [] : siteLayout.areas)]
    .filter(other => other.id !== id && !selectedMapItems.some(selected => selected.id === other.id));
  const pick = (value, targets) => {
    let best = null;
    for (const target of targets) {
      const distance = Math.abs(target - value);
      if (distance <= mapSnapDistance && (best === null || distance < Math.abs(best - value))) best = target;
    }
    return best;
  };
  const xTargets = [];
  const yTargets = [];
  for (const other of others) {
    xTargets.push(other.x, other.x + other.w - item.w, other.x + other.w + stallGap, other.x - item.w - stallGap);
    yTargets.push(other.y, other.y + other.h - item.h, other.y + other.h + stallGap, other.y - item.h - stallGap);
  }
  const snappedX = pick(x, xTargets);
  const snappedY = pick(y, yTargets);
  return {
    x: snappedX ?? snapToGrid(x),
    y: snappedY ?? snapToGrid(y),
  };
}

function getSvgPoint(event, snapPoint = true) {
  const svg = $('siteMap');
  const point = svg.createSVGPoint();
  point.x = event.clientX;
  point.y = event.clientY;
  const mapped = point.matrixTransform(svg.getScreenCTM().inverse());
  const snap = snapPoint && !event.altKey;
  const x = Math.max(0, Math.min(siteMapWidth(), mapped.x));
  const y = Math.max(0, Math.min(siteMapHeight(), mapped.y));
  return {x: snap ? snapToGrid(x) : x, y: snap ? snapToGrid(y) : y};
}

function setMapTool(tool) {
  mapTool = tool;
  drawing = null;
  updateMapToolUI();
  saveAndRenderMap();
}

function updateMapToolUI() {
  for (const name of ['select', 'space', 'drive', 'line']) {
    $(`tool${name.charAt(0).toUpperCase()}${name.slice(1)}`).classList.toggle('active', name === mapTool);
  }
  const snapNote = ' Items snap to the grid; hold Alt to place freely.';
  $('mapHint').textContent = (mapTool === 'select'
    ? 'Drag spaces or areas to edit. Drag on empty space to select several stalls, or Shift/Ctrl-click to add to the selection.'
    : `Click and drag on the plan to draw a ${mapTool === 'space' ? 'rectangular parking space' : mapTool === 'drive' ? 'driving area' : 'line'}.`) + snapNote;
}

function createMapItem(type, start, end) {
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  const w = Math.abs(end.x - start.x);
  const h = Math.abs(end.y - start.y);
  if (type !== 'line' && (w < 28 || h < 20)) {
    showToast('Drag a larger rectangle to create this map item.');
    return;
  }
  if (type === 'line' && Math.hypot(w, h) < 18) {
    showToast('Drag to draw a longer line.');
    return;
  }
  siteLayout.isDefault = false;
  if (type === 'space') {
    siteLayout.spaces.push({
      id: `S${String(siteLayout.nextSpace++).padStart(3, '0')}`,
      x, y, w, h, row: y + h / 2 < 140 ? 0 : 1,
    });
  } else if (type === 'drive') {
    siteLayout.areas.push({
      id: `A${String(siteLayout.nextArea++).padStart(3, '0')}`,
      x, y, w, h, label: 'DRIVE AREA',
    });
  } else {
    siteLayout.lines.push({
      id: `L${String(siteLayout.nextLine++).padStart(3, '0')}`,
      x1: start.x, y1: start.y, x2: end.x, y2: end.y,
    });
  }
  selectedMapItems = [];
  mapTool = 'select';
  updateMapToolUI();
  if (type === 'space') void syncSiteCapacity();
  saveAndRenderMap();
}

function bindMapEditor() {
  const svg = $('siteMap');
  svg.addEventListener('pointerdown', (event) => {
    if (!statusSnapshot) return;
    event.preventDefault();
    const point = getSvgPoint(event, mapTool !== 'select');
    svg.setPointerCapture(event.pointerId);
    const target = event.target.closest('[data-map-type][data-map-id]');
    if (mapTool !== 'select') {
      drawing = {x1: point.x, y1: point.y, x2: point.x, y2: point.y};
      renderedMapSignature = '';
      renderSiteMap(statusSnapshot);
      return;
    }
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    if (!target) {
      const base = additive ? selectedMapItems : [];
      selectedMapItems = [...base];
      draggedItem = null;
      marquee = {x1: point.x, y1: point.y, x2: point.x, y2: point.y, base};
    } else {
      const type = target.dataset.mapType;
      const id = target.dataset.mapId;
      if (!mapItem(type, id)) return;
      if (additive) {
        selectedMapItems = isMapSelected(type, id)
          ? selectedMapItems.filter(item => !(item.type === type && item.id === id))
          : [...selectedMapItems, {type, id}];
        draggedItem = null;
      } else {
        if (!isMapSelected(type, id)) selectedMapItems = [{type, id}];
        draggedItem = {
          type, id, x: point.x, y: point.y,
          originals: selectedMapItems.map(selected => {
            const item = mapItem(selected.type, selected.id);
            return {
              ...selected,
              original: selected.type === 'line'
                ? {x1: item.x1, y1: item.y1, x2: item.x2, y2: item.y2}
                : {x: item.x, y: item.y},
            };
          }),
        };
      }
    }
    renderedMapSignature = '';
    renderSiteMap(statusSnapshot);
  });
  svg.addEventListener('pointermove', (event) => {
    const point = getSvgPoint(event, Boolean(drawing));
    if (drawing) {
      drawing.x2 = point.x;
      drawing.y2 = point.y;
      renderedMapSignature = '';
      renderSiteMap(statusSnapshot);
    } else if (marquee) {
      marquee.x2 = point.x;
      marquee.y2 = point.y;
      const left = Math.min(marquee.x1, marquee.x2);
      const right = Math.max(marquee.x1, marquee.x2);
      const top = Math.min(marquee.y1, marquee.y2);
      const bottom = Math.max(marquee.y1, marquee.y2);
      const inside = allMapItems()
        .filter(({type}) => type === 'space')
        .filter(({item}) => item.x < right && item.x + item.w > left && item.y < bottom && item.y + item.h > top)
        .map(({type, item}) => ({type, id: item.id}));
      selectedMapItems = [
        ...marquee.base,
        ...inside.filter(entry => !marquee.base.some(item => item.type === entry.type && item.id === entry.id)),
      ];
      renderedMapSignature = '';
      renderSiteMap(statusSnapshot);
    } else if (draggedItem) {
      const primary = draggedItem.originals.find(entry => entry.type === draggedItem.type && entry.id === draggedItem.id);
      const primaryItem = primary && mapItem(primary.type, primary.id);
      if (!primaryItem) return;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const entry of draggedItem.originals) {
        const o = entry.original;
        const item = mapItem(entry.type, entry.id);
        if (entry.type === 'line') {
          minX = Math.min(minX, o.x1, o.x2); maxX = Math.max(maxX, o.x1, o.x2);
          minY = Math.min(minY, o.y1, o.y2); maxY = Math.max(maxY, o.y1, o.y2);
        } else {
          minX = Math.min(minX, o.x); maxX = Math.max(maxX, o.x + item.w);
          minY = Math.min(minY, o.y); maxY = Math.max(maxY, o.y + item.h);
        }
      }
      let dx = Math.max(-minX, Math.min(siteMapWidth() - maxX, point.x - draggedItem.x));
      let dy = Math.max(-minY, Math.min(siteMapHeight() - maxY, point.y - draggedItem.y));
      if (primary.type === 'line') {
        dx = snapToGrid(primary.original.x1 + dx) - primary.original.x1;
        dy = snapToGrid(primary.original.y1 + dy) - primary.original.y1;
      } else {
        const snapped = snapToNeighbors(
          primary.type, primary.id, primary.original.x + dx, primary.original.y + dy, primaryItem, event.altKey,
        );
        dx = snapped.x - primary.original.x;
        dy = snapped.y - primary.original.y;
      }
      for (const entry of draggedItem.originals) {
        const item = mapItem(entry.type, entry.id);
        const o = entry.original;
        if (entry.type === 'line') {
          item.x1 = o.x1 + dx; item.y1 = o.y1 + dy;
          item.x2 = o.x2 + dx; item.y2 = o.y2 + dy;
        } else {
          item.x = Math.max(0, o.x + dx);
          item.y = Math.max(0, o.y + dy);
          if (entry.type === 'space') item.row = item.y + item.h / 2 < 140 ? 0 : 1;
        }
      }
      siteLayout.isDefault = false;
      renderedMapSignature = '';
      renderSiteMap(statusSnapshot);
    }
  });
  svg.addEventListener('pointerup', (event) => {
    if (drawing) {
      const end = getSvgPoint(event);
      const start = {x: drawing.x1, y: drawing.y1};
      const activeTool = mapTool;
      drawing = null;
      createMapItem(activeTool, start, end);
    } else if (marquee) {
      marquee = null;
      renderedMapSignature = '';
      renderSiteMap(statusSnapshot);
    } else if (draggedItem) {
      draggedItem = null;
      saveAndRenderMap();
    }
  });  svg.addEventListener('pointercancel', () => {
    drawing = null;
    marquee = null;
    draggedItem = null;
    renderedMapSignature = '';
    if (statusSnapshot) renderSiteMap(statusSnapshot);
  });
}

async function syncSiteCapacity() {
  try {
    if (statusSnapshot) {
      const occupied = Math.min(statusSnapshot.occupied, siteLayout.spaces.length);
      statusSnapshot = {
        ...statusSnapshot,
        capacity: siteLayout.spaces.length,
        occupied,
        available: siteLayout.spaces.length - occupied,
      };
    }
    const data = await api('/api/settings', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({capacity: siteLayout.spaces.length}),
    });
    renderStatus(data);
  } catch (error) {
    showToast(`Could not update lot capacity: ${error.message}`);
    await refreshStatus();
  }
}

function deleteSelectedMapItem() {
  if (!selectedMapItems.length) return;
  let removedSpace = false;
  for (const {type, id} of selectedMapItems) {
    const collection = type === 'area' ? siteLayout.areas : type === 'space' ? siteLayout.spaces : siteLayout.lines;
    const index = collection.findIndex(candidate => candidate.id === id);
    if (index >= 0) collection.splice(index, 1);
    if (type === 'space') removedSpace = true;
  }
  siteLayout.isDefault = false;
  selectedMapItems = [];
  if (removedSpace) void syncSiteCapacity();
  saveAndRenderMap();
}

async function refreshStatus() {
  try {
    let data = await api('/api/status');
    data = await syncCountLineSettings(data);
    renderStatus(data);
    if (data.error && data.error !== lastShownError) showToast(data.error);
    lastShownError = data.error || '';
  } catch (error) {
    $('modelStatus').textContent = 'Server unavailable';
    $('modelNote').textContent = 'Start server.py, then reload this page';
  }
}

async function refreshCameras() {
  const button = $('refreshCameras');
  button.disabled = true;
  try {
    const data = await api('/api/cameras');
    const select = $('cameraSelect');
    const selected = select.value;
    select.innerHTML = '';
    if (!data.cameras.length) select.innerHTML = '<option value="0">Camera 0 (default)</option>';
    for (const camera of data.cameras) {
      const option = document.createElement('option');
      option.value = camera.index;
      option.textContent = camera.label;
      select.appendChild(option);
    }
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
    if (data.note) showToast(data.note);
    else if (!data.cameras.length) showToast('No camera found. You can still upload a video for the demo.');
    else showToast(`${data.cameras.length} local camera input(s) found.`);
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = false;
  }
}

let lastCameraOccupancy = null;
let cameraOccupancyBusy = false;

// Pushes the camera's occupied-stall count into "Cars currently parked".
async function syncCameraOccupancy(force = false) {
  const capacity = siteLayout.spaces.length;
  const occupied = siteLayout.spaces.filter(space => space.status === 'occupied' || space.status === 'partial').length;
  const key = `${capacity}:${occupied}`;
  while (force && cameraOccupancyBusy) await new Promise(resolve => setTimeout(resolve, 50));
  if (cameraOccupancyBusy || (!force && key === lastCameraOccupancy) || !capacity) return;
  cameraOccupancyBusy = true;
  try {
    const data = await api('/api/settings', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({capacity, occupied}),
    });
    lastCameraOccupancy = key;
    renderStatus(data);
  } catch (error) {
    showToast(`Could not update cars currently parked: ${error.message}`);
  } finally {
    cameraOccupancyBusy = false;
  }
}

function renderParkingStatus(data) {
  latestParkingData = data;
  const layoutChanged = siteLayout.cameraMapped && data.active && applyParkingDetections(data.detections);
  if (layoutChanged) {
    saveParkingLayout();
    renderedMapSignature = '';
  }
  if (siteLayout.cameraMapped && statusSnapshot) renderSiteMap(statusSnapshot);
  if (siteLayout.cameraMapped && data.active) void syncCameraOccupancy();
  const frame = $('parkingFrame');
  const empty = $('parkingEmpty');
  const ready = Boolean(data.model_ready);
  const showingScreenshot = !data.active && Boolean(screenshotView);
  const shownDetections = showingScreenshot ? screenshotView.detections : data.detections || [];
  const countStatus = status => shownDetections.filter(item => item.status === status).length;
  $('parkingDetected').textContent = shownDetections.length;
  $('parkingFree').textContent = showingScreenshot ? countStatus('free') : data.free_count || 0;
  $('parkingOccupied').textContent = showingScreenshot ? countStatus('occupied') : data.occupied_count || 0;
  $('parkingPartial').textContent = showingScreenshot ? countStatus('partial') : data.partial_count || 0;
  $('captureParkingLayoutBtn').disabled = !data.active || !data.detections?.length;
  $('reviewParkingBtn').disabled = !data.active;
  $('updateParkingOccupancyBtn').disabled = !siteLayout.cameraMapped || (!data.active && !ready);
  $('parkingCameraBadge').textContent = data.active
    ? 'PARKING CAMERA LIVE' : ready ? data.status.toUpperCase() : 'MODEL NOT TRAINED';
  $('parkingCameraBadge').style.color = data.active ? 'var(--mint)' : '';
  $('startParkingBtn').textContent = data.active ? 'Stop detection' : 'Start parking detection';
  $('startParkingBtn').classList.toggle('primary', !data.active);
  $('startParkingBtn').disabled = !data.active && !ready;
  $('uploadParkingBtn').disabled = !ready;
  $('parkingCameraHint').textContent = !ready
    ? 'Train the parking-space model using the local Kaggle dataset preparation steps in README.md.'
    : data.error || (data.active
      ? 'Space labels are smoothed across several frames.'
      : 'Select a separate corner-facing camera, then start detection.');
  if (data.active) {
    if (frame.dataset.active !== 'true') {
      delete frame.dataset.screenshot;
      frame.src = `/parking_video_feed?started=${Date.now()}`;
      frame.dataset.active = 'true';
      empty.style.display = 'none';
    }
  } else if (frame.dataset.active === 'true') {
    delete frame.dataset.active;
    if (screenshotView) {
      frame.src = screenshotView.url;
      frame.dataset.screenshot = 'true';
    } else {
      frame.removeAttribute('src');
      empty.style.display = 'block';
    }
  }
  if (data.error && data.error !== lastParkingError) showToast(data.error);
  lastParkingError = data.error || '';
}

function boxIntersectionOverUnion(first, second) {
  const left = Math.max(first.x, second.x);
  const top = Math.max(first.y, second.y);
  const right = Math.min(first.x + first.w, second.x + second.w);
  const bottom = Math.min(first.y + first.h, second.y + second.h);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = first.w * first.h + second.w * second.h - intersection;
  return union > 0 ? intersection / union : 0;
}

function applyParkingDetections(detections) {
  if (!Array.isArray(detections)) return false;
  const candidates = [];
  siteLayout.spaces.forEach((space, spaceIndex) => {
    if (!space.cameraRect) return;
    detections.forEach((detection, detectionIndex) => {
      if (!['free', 'occupied', 'partial'].includes(detection.status)
          || ![detection.x, detection.y, detection.w, detection.h].every(Number.isFinite)) return;
      const overlap = boxIntersectionOverUnion(space.cameraRect, detection);
      // A slightly shifted screenshot can have low overlap even when one box's center is inside the other.
      const contains = (outer, inner) => inner.x + inner.w / 2 >= outer.x && inner.x + inner.w / 2 <= outer.x + outer.w
        && inner.y + inner.h / 2 >= outer.y && inner.y + inner.h / 2 <= outer.y + outer.h;
      const centered = contains(space.cameraRect, detection) || contains(detection, space.cameraRect);
      if (overlap >= 0.15 || centered) candidates.push({overlap: overlap + (centered ? 0.001 : 0), spaceIndex, detectionIndex});
    });
  });
  candidates.sort((first, second) => second.overlap - first.overlap);
  const matchedSpaces = new Set();
  const matchedDetections = new Set();
  let changed = false;
  for (const candidate of candidates) {
    if (matchedSpaces.has(candidate.spaceIndex) || matchedDetections.has(candidate.detectionIndex)) continue;
    matchedSpaces.add(candidate.spaceIndex);
    matchedDetections.add(candidate.detectionIndex);
    const space = siteLayout.spaces[candidate.spaceIndex];
    const detection = detections[candidate.detectionIndex];
    if (space.status !== detection.status) {
      space.status = detection.status;
      changed = true;
    }
  }
  return changed;
}

let reviewState = null;

async function openDetectionReview(data) {
  if (!data?.active) throw new Error('Start parking detection first.');
  const response = await fetch('/api/parking/snapshot');
  if (!response.ok) throw new Error('No camera frame is available yet. Wait a moment and try again.');
  await openReviewWithImage(await response.blob(), data.detections || []);
}

async function openReviewWithImage(blob, detections) {
  const url = URL.createObjectURL(blob);
  const image = new Image();
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('Could not load that image.'));
      image.src = url;
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  if (reviewState?.url) URL.revokeObjectURL(reviewState.url);
  const spots = detections.map((d, index) => ({
    id: `R${index + 1}`, x: d.x, y: d.y, w: d.w, h: d.h, status: d.status,
  }));
  reviewState = {
    url, width: image.naturalWidth, height: image.naturalHeight, nextId: spots.length + 1,
    selected: null, action: null, spots,
  };
  if (!$('reviewDialog').open) $('reviewDialog').showModal();
  renderDetectionReview();
}

async function analyzeParkingImage(file) {
  if (!file) throw new Error('No image selected.');
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file (JPG or PNG).');
  const form = new FormData();
  form.append('image', file);
  const response = await fetch('/api/parking/analyze', {method: 'POST', body: form});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Upload failed (${response.status})`);
  return result.detections || [];
}

let screenshotView = null;

// Shows an analyzed screenshot, with its detections drawn, in the parking feed area.
async function showScreenshotInFeed(file, detections) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const colors = {free: '#58e0b1', occupied: '#ff6b6b', partial: '#ffc66e'};
  context.lineWidth = Math.max(2, canvas.width / 400);
  for (const detection of detections) {
    context.strokeStyle = colors[detection.status] || '#ffffff';
    context.strokeRect(detection.x * canvas.width, detection.y * canvas.height,
      detection.w * canvas.width, detection.h * canvas.height);
  }
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  if (screenshotView?.url) URL.revokeObjectURL(screenshotView.url);
  const frame = $('parkingFrame');
  screenshotView = {url: URL.createObjectURL(blob), detections};
  delete frame.dataset.active;
  frame.src = screenshotView.url;
  frame.dataset.screenshot = 'true';
  $('parkingEmpty').style.display = 'none';
  if (latestParkingData) renderParkingStatus(latestParkingData);
}

async function uploadParkingScreenshot(file) {
  const detections = await analyzeParkingImage(file);
  await showScreenshotInFeed(file, detections);
  await openReviewWithImage(file, detections);
  if (!detections.length) showToast('No spaces were detected. Draw them manually on the image.');
}

async function updateOccupancyFromScreenshot(file) {
  const detections = await analyzeParkingImage(file);
  const before = siteLayout.spaces.map(space => space.status).join();
  applyParkingDetections(detections);
  saveParkingLayout();
  renderedMapSignature = '';
  if (statusSnapshot) renderSiteMap(statusSnapshot);
  await syncCameraOccupancy(true);
  const matched = siteLayout.spaces.filter(space => space.cameraRect).length;
  const changed = before !== siteLayout.spaces.map(space => space.status).join();
  showToast(`Screenshot read: ${detections.length} spaces detected for ${matched} layout stalls${changed ? '' : ' (no status changes)'}.`);
  try {
    await showScreenshotInFeed(file, detections);
  } catch (error) {
    showToast(`Occupancy updated, but the screenshot could not be previewed: ${error.message}`);
  }
}
function closeDetectionReview() {
  if (reviewState?.url) URL.revokeObjectURL(reviewState.url);
  reviewState = null;
  $('reviewDialog').close();
}

function renderDetectionReview() {
  if (!reviewState) return;
  const {width, height, spots, selected} = reviewState;
  const svg = $('reviewSvg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const fragment = document.createDocumentFragment();
  fragment.appendChild(createSvgElement('image', {href: reviewState.url, x: 0, y: 0, width, height}));
  for (const spot of spots) {
    fragment.appendChild(createSvgElement('rect', {
      class: `review-spot ${spot.status}${spot.id === selected ? ' selected' : ''}`,
      'data-spot': spot.id,
      x: spot.x * width, y: spot.y * height, width: spot.w * width, height: spot.h * height,
    }));
  }
  if (reviewState.action?.type === 'draw') {
    const a = reviewState.action;
    fragment.appendChild(createSvgElement('rect', {
      class: 'review-spot draft',
      x: Math.min(a.x1, a.x2) * width, y: Math.min(a.y1, a.y2) * height,
      width: Math.abs(a.x2 - a.x1) * width, height: Math.abs(a.y2 - a.y1) * height,
    }));
  }
  svg.replaceChildren(fragment);
  const hasSelection = Boolean(selected);
  for (const id of ['reviewFree', 'reviewOccupied', 'reviewDelete']) $(id).disabled = !hasSelection;
  $('reviewCount').textContent = `${spots.length} spaces`;
}

function reviewPoint(event) {
  const svg = $('reviewSvg');
  const point = svg.createSVGPoint();
  point.x = event.clientX;
  point.y = event.clientY;
  const mapped = point.matrixTransform(svg.getScreenCTM().inverse());
  return {
    x: Math.max(0, Math.min(1, mapped.x / reviewState.width)),
    y: Math.max(0, Math.min(1, mapped.y / reviewState.height)),
  };
}

function bindDetectionReview() {
  const svg = $('reviewSvg');
  svg.addEventListener('pointerdown', event => {
    if (!reviewState) return;
    event.preventDefault();
    svg.setPointerCapture(event.pointerId);
    const point = reviewPoint(event);
    const target = event.target.closest('[data-spot]');
    if (target) {
      const spot = reviewState.spots.find(item => item.id === target.dataset.spot);
      reviewState.selected = spot.id;
      reviewState.action = {type: 'move', startX: point.x, startY: point.y, ox: spot.x, oy: spot.y};
    } else {
      reviewState.selected = null;
      reviewState.action = {type: 'draw', x1: point.x, y1: point.y, x2: point.x, y2: point.y};
    }
    renderDetectionReview();
  });
  svg.addEventListener('pointermove', event => {
    const action = reviewState?.action;
    if (!action) return;
    const point = reviewPoint(event);
    if (action.type === 'draw') {
      action.x2 = point.x;
      action.y2 = point.y;
    } else {
      const spot = reviewState.spots.find(item => item.id === reviewState.selected);
      spot.x = Math.max(0, Math.min(1 - spot.w, action.ox + point.x - action.startX));
      spot.y = Math.max(0, Math.min(1 - spot.h, action.oy + point.y - action.startY));
    }
    renderDetectionReview();
  });
  svg.addEventListener('pointerup', () => {
    const action = reviewState?.action;
    if (!action) return;
    reviewState.action = null;
    if (action.type === 'draw') {
      const w = Math.abs(action.x2 - action.x1);
      const h = Math.abs(action.y2 - action.y1);
      if (w * reviewState.width >= 12 && h * reviewState.height >= 12) {
        const spot = {
          id: `R${reviewState.nextId++}`, x: Math.min(action.x1, action.x2), y: Math.min(action.y1, action.y2),
          w, h, status: 'free',
        };
        reviewState.spots.push(spot);
        reviewState.selected = spot.id;
      }
    }
    renderDetectionReview();
  });
  const setStatus = status => {
    const spot = reviewState?.spots.find(item => item.id === reviewState.selected);
    if (spot) { spot.status = status; renderDetectionReview(); }
  };
  $('reviewFree').addEventListener('click', () => setStatus('free'));
  $('reviewOccupied').addEventListener('click', () => setStatus('occupied'));
  $('reviewDelete').addEventListener('click', () => {
    reviewState.spots = reviewState.spots.filter(item => item.id !== reviewState.selected);
    reviewState.selected = null;
    renderDetectionReview();
  });
  $('reviewCancel').addEventListener('click', closeDetectionReview);
  $('reviewDialog').addEventListener('cancel', event => { event.preventDefault(); closeDetectionReview(); });
  $('reviewApply').addEventListener('click', async () => {
    if (!reviewState?.spots.length) { showToast('Add at least one parking space.'); return; }
    const edited = reviewState.spots.map(({x, y, w, h, status}) => ({x, y, w, h, status}));
    try {
      if (await captureParkingLayout(latestParkingData, edited)) closeDetectionReview();
    } catch (error) { showToast(error.message); }
  });
}
bindDetectionReview();
async function captureParkingLayout(data, editedDetections = null) {
  const sourceDetections = editedDetections || data?.detections;
  if (!editedDetections && (!data?.active || !data.detections?.length)) {
    throw new Error('Start parking detection and wait for at least one detected space.');
  }
  if (siteLayout.spaces.length && !window.confirm(
    'Replace the parking spaces in the layout with this camera screenshot? Existing drive areas and lines will be kept.',
  )) return false;

  const detected = sourceDetections
    .filter(detection => ['free', 'occupied', 'partial'].includes(detection.status)
      && [detection.x, detection.y, detection.w, detection.h].every(Number.isFinite)
      && detection.w > 0 && detection.h > 0);
  if (!detected.length) throw new Error('No valid parking-space detections were available in this screenshot.');

  // Group detections into rows by camera height, then order each row left to
  // right so the editor keeps the same arrangement the camera sees.
  const centerY = detection => detection.y + detection.h / 2;
  const heights = detected.map(detection => detection.h).sort((first, second) => first - second);
  const rowGap = heights[Math.floor(heights.length / 2)] * 0.6;
  const rows = [];
  for (const detection of [...detected].sort((first, second) => centerY(first) - centerY(second))) {
    const row = rows[rows.length - 1];
    const rowCenter = row ? row.reduce((sum, item) => sum + centerY(item), 0) / row.length : 0;
    if (row && centerY(detection) - rowCenter <= rowGap) row.push(detection);
    else rows.push([detection]);
  }
  rows.forEach(row => row.sort((first, second) => first.x - second.x));
  const capturedSpaces = [];
  rows.forEach((row, rowIndex) => row.forEach((detection, column) => {
    capturedSpaces.push({
      id: `S${String(capturedSpaces.length + 1).padStart(3, '0')}`,
      x: 54 + column * 40,
      y: 42 + rowIndex * 98,
      w: 34,
      h: 92,
      row: Math.min(rowIndex, 1),
      status: detection.status,
      cameraRect: {x: detection.x, y: detection.y, w: detection.w, h: detection.h},
    });
  }));
  const columns = Math.max(...rows.map(row => row.length));
  if (siteLayout.isDefault || !siteLayout.cameraMapped && !siteLayout.areas.length) {
    siteLayout.areas = defaultDriveAreas(columns * 2);
    siteLayout.lines = defaultLotLines(columns * 2);
    siteLayout.nextArea = siteLayout.areas.length + 1;
    siteLayout.nextLine = siteLayout.lines.length + 1;
  }
  siteLayout.spaces = capturedSpaces;
  siteLayout.cameraMapped = true;
  siteLayout.nextSpace = siteLayout.spaces.length + 1;
  siteLayout.isDefault = false;
  selectedMapItems = [];
  mapTool = 'select';
  updateMapToolUI();
  saveAndRenderMap();
  renderSiteMap(statusSnapshot);
  showToast(`Captured ${siteLayout.spaces.length} parking spaces. Occupancy will follow the camera.`);
  return true;
}

async function refreshParkingStatus() {
  try {
    const data = await api('/api/parking/status');
    renderParkingStatus(data);
  } catch (error) {
    $('parkingCameraBadge').textContent = 'SERVER UNAVAILABLE';
    $('parkingCameraHint').textContent = error.message;
    $('startParkingBtn').disabled = true;
  }
}

async function refreshParkingCameras() {
  const button = $('refreshParkingCameras');
  button.disabled = true;
  try {
    const data = await api('/api/parking/cameras');
    const select = $('parkingCameraSelect');
    const previous = select.value;
    select.replaceChildren();
    for (const camera of data.cameras) {
      const option = document.createElement('option');
      option.value = camera.index;
      option.textContent = camera.label;
      option.disabled = camera.in_use;
      select.appendChild(option);
    }
    if (!data.cameras.some(camera => !camera.in_use)) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'No other local camera found';
      option.disabled = true;
      option.selected = true;
      select.appendChild(option);
    } else if (data.cameras.some(camera => String(camera.index) === previous && !camera.in_use)) {
      select.value = previous;
    } else {
      select.value = String(data.cameras.find(camera => !camera.in_use).index);
    }
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = false;
  }
}

async function saveSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(async () => {
    try {
      const data = await api('/api/settings', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          capacity: $('capacity').value,
          occupied: $('initial').value,
          threshold: $('threshold').value,
        }),
      });
      renderStatus(data);
    } catch (error) { showToast(error.message); }
  }, 200);
}

$('startBtn').addEventListener('click', async () => {
  $('startBtn').disabled = true;
  try {
    const cameraIndex = Number($('cameraSelect').value || 0);
    await api('/api/camera/start', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({camera_index: cameraIndex}),
    });
    showFeed();
    await refreshStatus();
  } catch (error) {
    $('startBtn').disabled = false;
    showToast(error.message);
  }
});

$('uploadBtn').addEventListener('click', () => $('videoUpload').click());
$('videoUpload').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const form = new FormData();
  form.append('video', file);
  $('uploadBtn').disabled = true;
  $('modelStatus').textContent = 'Uploading to local machine…';
  try {
    const result = await api('/api/upload', {method: 'POST', body: form});
    showFeed();
    showToast(result.status);
    await refreshStatus();
  } catch (error) {
    showToast(error.message);
  } finally {
    $('uploadBtn').disabled = false;
    event.target.value = '';
  }
});

$('stopBtn').addEventListener('click', async () => {
  try { await api('/api/stop', {method: 'POST'}); hideFeed(); await refreshStatus(); }
  catch (error) { showToast(error.message); }
});
$('refreshCameras').addEventListener('click', refreshCameras);
$('refreshParkingCameras').addEventListener('click', refreshParkingCameras);
$('startParkingBtn').addEventListener('click', async () => {
  const button = $('startParkingBtn');
  const stopping = Boolean(latestParkingData?.active);
  button.disabled = true;
  try {
    if (stopping) {
      await api('/api/parking/stop', {method: 'POST'});
    } else {
      await api('/api/parking/start', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({camera_index: Number($('parkingCameraSelect').value)}),
      });
    }
    await refreshParkingStatus();
  } catch (error) {
    button.disabled = false;
    showToast(error.message);
  }
});
let parkingUploadMode = 'layout';
$('uploadParkingBtn').addEventListener('click', () => {
  parkingUploadMode = 'layout';
  $('parkingUploadInput').click();
});
$('parkingUploadInput').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  const mode = parkingUploadMode;
  parkingUploadMode = 'layout';
  if (!file) return;
  const button = $('uploadParkingBtn');
  button.disabled = true;
  try {
    if (mode === 'update') await updateOccupancyFromScreenshot(file);
    else await uploadParkingScreenshot(file);
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = false;
  }
});$('reviewParkingBtn').addEventListener('click', () => {
  openDetectionReview(latestParkingData).catch(error => showToast(error.message));
});
$('captureParkingLayoutBtn').addEventListener('click', async () => {
  const button = $('captureParkingLayoutBtn');
  button.disabled = true;
  try {
    await captureParkingLayout(latestParkingData);
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = !latestParkingData?.active || !latestParkingData.detections?.length;
  }
});
$('updateParkingOccupancyBtn').addEventListener('click', async () => {
  const button = $('updateParkingOccupancyBtn');
  if (!siteLayout.cameraMapped) {
    showToast('Capture a camera screenshot into the layout first.');
    return;
  }
  if (!latestParkingData?.active) {
    parkingUploadMode = 'update';
    $('parkingUploadInput').click();
    return;
  }
  button.disabled = true;
  try {
    const data = await api('/api/parking/status');
    renderParkingStatus(data);
    showToast('Parking-space occupancy refreshed from the camera.');
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = !siteLayout.cameraMapped;
  }
});
$('resetBtn').addEventListener('click', async () => {
  try { await api('/api/reset', {method: 'POST'}); await refreshStatus(); }
  catch (error) { showToast(error.message); }
});
$('manualIn').addEventListener('click', () => manualCount('in'));
$('manualOut').addEventListener('click', () => manualCount('out'));
async function manualCount(direction) {
  try {
    await api('/api/manual', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({direction}),
    });
    await refreshStatus();
  } catch (error) { showToast(error.message); }
}
$('clearLog').addEventListener('click', async () => {
  try { await api('/api/events/clear', {method: 'POST'}); await refreshStatus(); }
  catch (error) { showToast(error.message); }
});
['capacity', 'initial', 'threshold'].forEach(id => $(id).addEventListener('change', saveSettings));

bindMapEditor();
bindCountLineEditor();
for (const [tool, id] of [['select', 'toolSelect'], ['space', 'toolSpace'], ['drive', 'toolDrive'], ['line', 'toolLine']]) {
  $(id).addEventListener('click', () => setMapTool(tool));
}
$('deleteMapItem').addEventListener('click', deleteSelectedMapItem);
document.addEventListener('keydown', event => {
  if (event.key !== 'Delete' && event.key !== 'Backspace') return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (!selectedMapItems.length) return;
  event.preventDefault();
  deleteSelectedMapItem();
});
setMapTool('select');
refreshStatus();
setInterval(refreshStatus, 900);
refreshParkingStatus();
setInterval(refreshParkingStatus, 1200);