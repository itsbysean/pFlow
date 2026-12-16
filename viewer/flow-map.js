/* One hypothetical path through the documented edges. Never mutate the 2D trail. */
globalThis.pFlow = globalThis.pFlow || {};
globalThis.pFlow.planFlowMap = function (architecture, state, choices = new Map()) {
  const flows = new Map(architecture.flows.map(flow => [flow.id, flow]));
  const nodes = new Map(), owners = new Map(), outgoing = new Map();
  for (const flow of architecture.flows) {
    for (const node of flow.nodes) {
      nodes.set(node.id, node);
      owners.set(node.id, flow);
    }
    for (const edge of flow.edges) {
      if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
      outgoing.get(edge.from).push(edge);
    }
  }
  const layers = [], steps = [], forks = [];
  let stop = '', column = 0, unknownTiming = false;

  // Prefer the shortest route to the call site the reader actually opened.
  function routeTo(flow, target) {
    const incoming = new Map(), route = new Map();
    if (!target) return route;
    for (const edge of flow.edges) {
      if (!incoming.has(edge.to)) incoming.set(edge.to, []);
      incoming.get(edge.to).push(edge);
    }
    const queue = [target];
    for (const id of queue) {
      for (const edge of incoming.get(id) || []) {
        if (edge.from === target || route.has(edge.from)) continue;
        route.set(edge.from, edge);
        queue.push(edge.from);
      }
    }
    return route;
  }

  function visit(flow, via, ancestors, start = flow.startNodeId) {
    if (steps.length >= 100) { stop = 'Step limit'; return; }
    if (ancestors.includes(flow.id)) { stop = 'Recursive call'; return; }
    if (layers.length >= 24) { stop = 'Layer limit'; return; }
    const rootId = ancestors[0] ?? flow.id;
    const currentPath = rootId === state.path[0].flowId && via.every((id, i) => state.path[i + 1]?.viaNodeId === id);
    const target = currentPath && state.path[via.length + 1]?.viaNodeId;
    const preferred = routeTo(flow, target);
    const layer = { flow, via, rootId, row: layers.length, current: currentPath && via.length + 1 === state.path.length };
    layers.push(layer);
    const seen = new Set();
    let outcome;
    let node = nodes.get(start), link = via.length ? 'call' : steps.length ? 'transfer' : 'start';
    while (node) {
      if (seen.has(node.id)) { stop = 'Loop boundary'; return; }
      if (steps.length >= 100) { stop = 'Step limit'; return; }
      seen.add(node.id);
      const step = { layer, node, column, link };
      steps.push(step);
      let edges = outgoing.get(node.id) || [];
      const child = flows.get(node.expandFlowId);
      if (child) {
        const exit = visit(child, [...via, node.id], [...ancestors, flow.id]);
        if (stop) return;
        // A direct transfer overrides the implicit return, even across several callers.
        if (exit?.target) {
          if (owners.get(exit.target) !== flow) return exit;
          node = nodes.get(exit.target);
          if (column === step.column || node.expandFlowId) column++;
          link = 'return';
          outcome = exit.outcome;
          continue;
        }
        if (!edges.length) return exit;
        // Pair a simulated child exit with its matching caller continuation.
        if (exit) {
          edges = edges.filter(item => exit === 'exception' ? item.kind === 'exception' : item.kind !== 'exception');
          if (!edges.length) { stop = 'No matching continuation'; return; }
        }
      }
      if (!edges.length) return outcome;
      const key = JSON.stringify([...via, node.id]);
      const edge = edges.find(item => item.id === choices.get(key))
        || edges.find(item => item === preferred.get(node.id))
        || edges.find(item => item.kind !== 'exception' && item.mode === 'sync') || edges[0];
      if (edges.length > 1) forks.push({ key, node, edge, edges, nodes, source: steps.indexOf(step), destination: steps.length });
      outcome = ['exception', 'return'].includes(edge.kind) ? edge.kind : undefined;
      // Process descriptions can specify a sequence without asserting call timing.
      if (edge.mode === 'unknown' && ['next', 'branch'].includes(edge.kind)) {
        unknownTiming = true;
      } else if (edge.mode !== 'sync' || ['send', 'receive'].includes(edge.kind)) {
        stop = 'No confirmed synchronous order';
        return;
      }
      link = child ? 'return' : 'next';
      if (owners.has(edge.to) && owners.get(edge.to) !== flow) return { target: edge.to, outcome };
      node = nodes.get(edge.to);
      // Keep the next descent clear of the previous detail's return wire.
      if (column === step.column || node?.expandFlowId) column++;
    }
    stop = 'Missing step';
  }
  // Transfers outside the active trail start a separate 2D root at the named step.
  let start = flows.get(state.path[0].flowId).startNodeId;
  const entries = new Set();
  while (start) {
    if (entries.has(start)) { stop = 'Loop boundary'; break; }
    entries.add(start);
    const exit = visit(owners.get(start), [], [], start);
    start = exit?.target;
    if (start) column++;
  }
  return { layers, steps, forks, stop, unknownTiming };
};

globalThis.pFlow.showFlowMap = function (architecture, state, open) {
  const get = id => document.getElementById(id);
  const dialog = get('flow-map'), world = get('map-world'), viewport = get('map-window');
  const choices = new Map();
  let expanded;
  function collapse(restoreFocus = false) {
    if (!expanded) return;
    const control = expanded;
    expanded = undefined;
    routes.hidden = true;
    control.setAttribute('aria-expanded', 'false');
    if (restoreFocus) control.focus();
  }
  const routes = get('map-choices');
  function positionRoutes() {
    if (routes.hidden || !expanded) return;
    const rect = expanded.parentElement.getBoundingClientRect();
    const bounds = dialog.getBoundingClientRect();
    const left = rect.left - bounds.left + (rect.width - routes.offsetWidth) / 2;
    const below = rect.bottom - bounds.top + 8;
    const top = below + routes.offsetHeight <= dialog.clientHeight - 8
      ? below : rect.top - bounds.top - routes.offsetHeight - 8;
    routes.style.left = clamp(left, 8, dialog.clientWidth - routes.offsetWidth - 8) + 'px';
    routes.style.top = clamp(top, 8, dialog.clientHeight - routes.offsetHeight - 8) + 'px';
  }
  function toggle(control, fork) {
    const wasOpen = expanded === control;
    collapse();
    if (wasOpen) return;
    expanded = control;
    renderChoices(fork);
    routes.hidden = false;
    control.setAttribute('aria-expanded', 'true');
    positionRoutes();
    const selected = routes.querySelector('[aria-pressed="true"]') || routes.querySelector('button');
    selected?.focus({preventScroll:true});
    selected.scrollIntoView({block:'nearest'});
  }
  viewport.onscroll = positionRoutes;
  dialog.onpointerdown = dialog.onfocusin = event => {
    if (expanded && !routes.contains(event.target) && !expanded.contains(event.target)) collapse();
  };
  dialog.onkeydown = event => {
    if (expanded && event.key === 'Escape') {
      event.preventDefault();
      collapse(true);
    }
  };
  // One perspective camera. The sheets and route segments share XYZ coordinates.
  const scene = get('map-scene');
  let pitch, yaw, zoom, width, depth, drag, suppressClick;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  function camera() {
    const tilt = pitch * Math.PI / 180, turn = Math.abs(yaw) * Math.PI / 180;
    const spanX = width * Math.cos(turn) + depth * Math.sin(turn) + 48;
    const spanY = (depth * Math.cos(turn) + width * Math.sin(turn)) * Math.sin(tilt)
      + (width * .07 + 165) * Math.cos(tilt) + 56;
    const scale = Math.min(1, (viewport.clientWidth-36) / spanX, (viewport.clientHeight-36) / spanY);
    const factor = Math.max(.27, scale) * zoom;
    scene.style.width = Math.max(viewport.clientWidth, spanX * factor) + 'px';
    scene.style.height = Math.max(viewport.clientHeight, spanY * factor) + 'px';
    scene.style.perspective = Math.max(3000, (depth + width) * factor * 2) + 'px';
    world.style.transform = 'scale3d(' + [factor,factor,factor] + ') rotateX(' + pitch +
      'deg) rotateY(' + yaw + 'deg) rotateZ(-4deg)';
    positionRoutes();
  }
  function resetView() {
    pitch = 44; yaw = -6; zoom = 1;
    camera();
    viewport.scrollTo((scene.clientWidth-viewport.clientWidth)/2, (scene.clientHeight-viewport.clientHeight)/2);
  }
  function orbit(dx, dy) {
    yaw = clamp(yaw+dx, -48, 48);
    pitch = clamp(pitch+dy, 14, 76);
    camera();
  }
  function magnify(value) {
    const old = zoom;
    zoom = clamp(zoom*value, .55, 4);
    camera();
    viewport.scrollTo((viewport.scrollLeft + viewport.clientWidth/2)*zoom/old - viewport.clientWidth/2,
      (viewport.scrollTop + viewport.clientHeight/2)*zoom/old - viewport.clientHeight/2);
  }
  get('map-fit').onclick = resetView;
  get('map-in').onclick = () => magnify(1.2);
  get('map-out').onclick = () => magnify(1/1.2);
  viewport.onpointerdown = event => {
    if (event.pointerType === 'touch' && !event.isPrimary && drag) {
      drag.pan = true;
      suppressClick = true;
      return;
    }
    if (event.button || !event.isPrimary) return;
    suppressClick = false;
    drag = { x:event.clientX, y:event.clientY, id:event.pointerId, pan:event.shiftKey };
  };
  viewport.onpointermove = event => {
    if (!drag || drag.id !== event.pointerId || !event.buttons) return;
    const dx = event.clientX-drag.x, dy = event.clientY-drag.y;
    if (!suppressClick && Math.hypot(dx,dy)<4) return;
    suppressClick = true;
    viewport.setPointerCapture(event.pointerId);
    if (drag.pan) viewport.scrollBy(-dx,-dy);
    else orbit(dx*.28, -dy*.28);
    drag.x = event.clientX; drag.y = event.clientY;
  };
  viewport.onpointerup = viewport.onpointercancel = event => { if (drag?.id === event.pointerId) drag = undefined; };
  viewport.onkeydown = event => {
    const delta = {ArrowLeft:[-5,0], ArrowRight:[5,0], ArrowUp:[0,5], ArrowDown:[0,-5]}[event.key];
    if (delta && !event.shiftKey) { event.preventDefault(); orbit(...delta); }
  };
  const observer = new ResizeObserver(() => { if (width && dialog.open) camera(); });
  dialog.onclose = () => { observer.disconnect(); collapse(); };
  function part(kind, x, y, z, tag = 'div') {
    const el = document.createElement(tag);
    el.className = kind;
    el.style.transform = 'translate3d(' + x + 'px,' + y + 'px,' + z + 'px)';
    world.append(el);
    return el;
  }
  function button(kind, x, y, z, text, action) {
    const control = part(kind, x, y, z, 'button');
    control.type = 'button';
    control.textContent = control.title = text;
    control.onclick = event => {
      if (suppressClick && event.detail) return;
      dialog.close(); action();
    };
    return control;
  }
  function renderChoices(fork) {
    const { key, node, edge, edges, nodes, source } = fork;
    const group = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = 'Step ' + (source + 1) + ' · ' + node.label;
    group.append(legend);
    for (const option of edges) {
      const choice = document.createElement('button');
      choice.type = 'button';
      const destination = nodes.get(option.to)?.label || option.kind;
      choice.textContent = option.label && option.label !== destination
        ? option.label + ' → ' + destination : destination;
      choice.setAttribute('aria-pressed', String(option === edge));
      choice.onclick = () => {
        collapse();
        choices.set(key, option.id);
        render(fork);
      };
      group.append(choice);
    }
    routes.replaceChildren(group);
    routes.scrollTop = 0;
  }
  function attachPicker(card, fork) {
    const wrapper = document.createElement('div');
    wrapper.className = 'map-fork';
    wrapper.style.transform = card.style.transform;
    card.style.transform = '';
    const picker = document.createElement('button');
    picker.type = 'button';
    picker.className = 'map-picker';
    picker.textContent = fork.edges.length + ' routes';
    picker.setAttribute('aria-label', picker.textContent + ' for ' + fork.node.label);
    picker.setAttribute('aria-controls', 'map-choices');
    picker.setAttribute('aria-expanded', 'false');
    picker.onclick = event => {
      if (!suppressClick || !event.detail) toggle(picker, fork);
    };
    card.replaceWith(wrapper);
    wrapper.append(card, picker);
  }
  function render(fork) {
    const plan = globalThis.pFlow.planFlowMap(architecture, state, choices);
    const notice = get('map-notice');
    notice.textContent = [
      !plan.layers.some(layer => layer.current) && 'Your 2D flow is outside this route.',
      plan.unknownTiming && 'Documented sequence only. Execution timing is unknown.',
      plan.stop && 'Stops at: ' + plan.stop,
    ].filter(Boolean).join(' ');
    notice.hidden = !notice.textContent;
    world.replaceChildren();
    const { layers, steps } = plan;
    if (!steps.length) return;
    const spacing = 214;
    depth = (layers.length-1) * spacing;
    width = Math.max(480, Math.max(...steps.map(step => step.column)) * 184 + 224);
    const x = step => 112 + step.column * 184 - width/2;
    const z = layer => depth/2 - layer.row*spacing;
    for (const layer of layers) {
      const sheet = part('map-sheet' + (layer.current ? ' here' : ''), -width/2, -78, z(layer));
      sheet.style.width = width+'px';
      const title = button('map-layer', 24-width/2, -72, z(layer)+3,
        (layer.current ? 'Here  /  ' : '') + 'L' + (layer.via.length+1) + '  ·  ' + layer.flow.label,
        () => open(layer.via, undefined, layer.rootId));
      title.classList.toggle('here', layer.current);
    }
    const cards = steps.map((step, i) => {
      const cx = x(step), cz = z(step.layer) + 22;
      const card = button('map-step', cx-72, 6, cz, step.node.label, () => open(step.layer.via, step.node.id, step.layer.rootId));
      card.style.transform += ' rotateX(-25deg)';
      card.dataset.index = i+1;
      card.dataset.kind = step.node.kind;
      if (!i) return card;
      const prior = steps[i-1];
      const dz = cz - (z(prior.layer)+22);
      const dx = cx - x(prior);
      const wire = part('map-wire '+step.link, x(prior) + (dz ? 0 : 72), 34, cz-dz);
      const vertical = dz - Math.sign(dz)*80;
      wire.style.width = (dz ? Math.hypot(dx, vertical) : dx-144)+'px';
      if (dz) wire.style.transform += dz < 0 ? ' translateZ(-32px)' : ' translateZ(48px)';
      // A local X axis rotated about Y spans the gap between two paper sheets.
      if (dz) wire.style.transform += ' rotateY('+Math.atan2(-vertical, dx)+'rad) rotateX(90deg)';
      return card;
    });
    for (const branch of plan.forks) attachPicker(cards[branch.source], branch);
    if (fork) {
      // The prefix through this call site is unchanged, even when later forks disappear.
      camera();
      cards[fork.destination]?.classList.add('map-destination');
      const source = cards[fork.source];
      source.scrollIntoView({block:'center', inline:'center'});
      source.classList.add('map-branch-source');
      source.parentElement.querySelector('.map-picker')?.focus({preventScroll:true});
      return;
    }
    resetView();
    const current = steps.findIndex(step => step.layer.current);
    if (current >= 0) cards[current].scrollIntoView({block:'nearest', inline:'nearest'});
  }
  get('map-close').onclick = () => dialog.close();
  dialog.showModal();
  render();
  observer.observe(viewport);
};
