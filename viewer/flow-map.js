/* One hypothetical path through the documented edges. Never mutate the 2D trail. */
globalThis.pFlow = globalThis.pFlow || {};
globalThis.pFlow.planFlowMap = function (architecture, state, choices = new Map()) {
  const flows = new Map(architecture.flows.map(flow => [flow.id, flow]));
  const layers = [], steps = [], forks = [];
  let stop = '', column = 0;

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

  function visit(flow, via, ancestors) {
    if (ancestors.includes(flow.id)) { stop = 'Recursive call'; return; }
    if (layers.length >= 24) { stop = 'Layer limit'; return; }
    const currentPath = via.every((id, i) => state.path[i + 1]?.viaNodeId === id);
    const target = currentPath && state.path[via.length + 1]?.viaNodeId;
    const preferred = routeTo(flow, target);
    const nodes = new Map(flow.nodes.map(node => [node.id, node]));
    const outgoing = new Map();
    for (const edge of flow.edges) {
      if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
      outgoing.get(edge.from).push(edge);
    }
    const layer = { flow, via, row: layers.length, current: currentPath && via.length + 1 === state.path.length };
    layers.push(layer);
    const seen = new Set();
    let outcome;
    let node = nodes.get(flow.startNodeId), link = via.length ? 'call' : 'start';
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
        if (!edges.length) return exit;
        // Pair a simulated child exit with its matching caller continuation.
        if (exit && edges.every(item => ['exception', 'return'].includes(item.kind))) {
          edges = edges.filter(item => item.kind === exit);
          if (!edges.length) { stop = 'No matching continuation'; return; }
        }
      }
      if (!edges.length) return outcome;
      const key = JSON.stringify([...via, node.id]);
      const edge = edges.find(item => item.id === choices.get(key))
        || edges.find(item => item === preferred.get(node.id))
        || edges.find(item => item.kind !== 'exception' && item.mode === 'sync') || edges[0];
      if (edges.length > 1) forks.push({ key, node, edge, edges, nodes, source: steps.indexOf(step), cursor: steps.length });
      outcome = ['exception', 'return'].includes(edge.kind) ? edge.kind : undefined;
      if (edge.mode !== 'sync' || ['send', 'receive'].includes(edge.kind)) {
        stop = 'No confirmed synchronous order';
        return;
      }
      link = child ? 'return' : 'next';
      // Even a single-step detail needs a separate landing card on return.
      if (column === step.column) column++;
      node = nodes.get(edge.to);
    }
    stop = 'Missing step';
  }
  visit(flows.get(state.path[0].flowId), [], []);
  return { layers, steps, forks, stop };
};

globalThis.pFlow.showFlowMap = function (architecture, state, open) {
  const get = id => document.getElementById(id);
  const dialog = get('flow-map'), world = get('map-world'), viewport = get('map-window');
  const play = get('map-play'), next = get('map-next');
  const choices = new Map(), reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let plan, cards, paths, position, frame, fraction, previous;
  let expanded;
  const panelFor = control => get(control.getAttribute('aria-controls'));
  function collapse(restoreFocus = false) {
    if (!expanded) return;
    const control = expanded;
    expanded = undefined;
    panelFor(control).hidden = true;
    control.setAttribute('aria-expanded', 'false');
    if (restoreFocus) control.focus();
  }
  for (const control of dialog.querySelectorAll('.map-head [aria-controls]')) {
    const panel = panelFor(control);
    control.after(panel);
    control.onclick = () => {
      const wasOpen = expanded === control;
      collapse();
      if (wasOpen) return;
      expanded = control;
      panel.hidden = false;
      control.setAttribute('aria-expanded', 'true');
      panel.querySelector('input:checked,button')?.focus({preventScroll:true});
    };
  }
  dialog.onpointerdown = dialog.onfocusin = event => {
    if (expanded && !panelFor(expanded).contains(event.target) && !expanded.contains(event.target)) collapse();
  };
  dialog.onkeydown = event => {
    if (expanded && event.key === 'Escape') {
      event.preventDefault();
      collapse(true);
    }
  };
  function playLabel(text) {
    play.title = text;
    play.setAttribute('aria-label', text);
  }
  let speed = Number(dialog.querySelector('[name="map-speed"]:checked').value);
  get('map-settings').onchange = event => { speed = Number(event.target.value); };
  // One perspective camera. The sheets, route segments and cursor share XYZ coordinates.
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
  }
  function resetView() {
    pitch = 44; yaw = -6; zoom = 1;
    get('map-pan').setAttribute('aria-pressed', 'false');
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
  const pan = get('map-pan');
  pan.onclick = () => pan.setAttribute('aria-pressed', String(pan.getAttribute('aria-pressed') !== 'true'));
  get('map-fit').onclick = resetView;
  get('map-in').onclick = () => magnify(1.2);
  get('map-out').onclick = () => magnify(1/1.2);
  viewport.onpointerdown = event => {
    if (event.button || !event.isPrimary) return;
    suppressClick = false;
    drag = { x:event.clientX, y:event.clientY, id:event.pointerId, pan:event.shiftKey || pan.getAttribute('aria-pressed') === 'true' };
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
  viewport.onpointerup = viewport.onpointercancel = () => { drag = undefined; };
  viewport.onkeydown = event => {
    const delta = {ArrowLeft:[-5,0], ArrowRight:[5,0], ArrowUp:[0,5], ArrowDown:[0,-5]}[event.key];
    if (delta && !event.shiftKey) { event.preventDefault(); orbit(...delta); }
  };
  const observer = new ResizeObserver(() => { if (width && dialog.open) camera(); });
  dialog.onclose = () => { observer.disconnect(); collapse(); pause(); };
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
      close(); action();
    };
    return control;
  }
  function pause() {
    cancelAnimationFrame(frame);
    frame = previous = undefined;
    playLabel('Play');
  }
  function close() {
    pause();
    dialog.close();
  }
  function seek(index, follow = true) {
    position = index;
    fraction = 0;
    cards.forEach((card, i) => {
      card.classList.toggle('arrived', i < index);
      if (i === index) card.setAttribute('aria-current', 'step');
      else card.removeAttribute('aria-current');
    });
    paths.forEach(({ trail, wire, pulse }, i) => {
      trail.style.width = i < index ? '100%' : '0';
      wire.classList.toggle('arrived', i < index);
      pulse.style.visibility = 'hidden';
    });
    const step = plan.steps[index];
    next.disabled = index === cards.length - 1;
    play.disabled = cards.length < 2;
    const progress = get('map-progress');
    progress.textContent = (index + 1) + '/' + cards.length;
    progress.title = step.layer.flow.label + ' → ' + step.node.label;
    progress.setAttribute('aria-label', progress.textContent + ' · ' + progress.title);
    if (follow) cards[index].scrollIntoView({block: 'nearest', inline: 'nearest'});
    if (next.disabled) pause();
  }
  function tick(now) {
    if (!dialog.open) return pause();
    fraction += Math.min(100, now - (previous ?? now)) * speed / 1300;
    previous = now;
    if (fraction >= 1) {
      seek(position + 1);
      if (next.disabled) return;
    } else if (!reduced.matches) {
      const { trail, pulse } = paths[position];
      const t = Math.max(0, (fraction - .22) / .78);
      trail.style.width = pulse.style.left = t * 100 + '%';
      pulse.style.visibility = t ? 'visible' : 'hidden';
    }
    frame = requestAnimationFrame(tick);
  }
  function renderChoices() {
    const bar = get('map-choices');
    get('map-route').hidden = !plan.forks.length;
    bar.replaceChildren();
    const heading = document.createElement('strong');
    heading.textContent = 'Choose the next step';
    bar.append(heading);
    for (const fork of plan.forks) {
      const { key, node, edge, edges, nodes, source } = fork;
      const group = document.createElement('fieldset');
      const legend = document.createElement('legend');
      legend.textContent = 'Step ' + (source + 1) + ' · ' + node.label;
      group.append(legend);
      for (const option of edges) {
        const button = document.createElement('button');
        button.type = 'button';
        const destination = nodes.get(option.to)?.label || option.kind;
        button.textContent = option.label && option.label !== destination
          ? option.label + ' → ' + destination : destination;
        button.setAttribute('aria-pressed', String(option === edge));
        button.onclick = () => {
          collapse(true);
          choices.set(key, option.id);
          render(fork);
        };
        group.append(button);
      }
      bar.append(group);
    }
    const notice = get('map-notice');
    notice.textContent = [
      !plan.layers.some(layer => layer.current) && 'Your 2D flow is outside this route.',
      plan.stop && 'Stops at: ' + plan.stop,
    ].filter(Boolean).join(' ');
    notice.hidden = !notice.textContent;
  }
  function render(fork) {
    pause();
    plan = globalThis.pFlow.planFlowMap(architecture, state, choices);
    renderChoices();
    world.replaceChildren();
    if (!plan.steps.length) {
      play.disabled = next.disabled = get('map-reset').disabled = true;
      get('map-progress').textContent = 'No route available';
      return;
    }
    get('map-reset').disabled = false;
    const { layers, steps } = plan;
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
        () => open(layer.via));
      title.classList.toggle('here', layer.current);
    }
    paths = [];
    cards = steps.map((step, i) => {
      const cx = x(step), cz = z(step.layer) + 22;
      const card = button('map-step', cx-72, 6, cz, step.node.label, () => open(step.layer.via, step.node.id));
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
      const trail = document.createElement('div'), pulse = document.createElement('div');
      trail.className = 'map-trail';
      pulse.className = 'map-pulse';
      wire.append(trail, pulse);
      paths.push({wire, trail, pulse});
      return card;
    });
    if (fork) {
      // The prefix through this call site is unchanged, even when later forks disappear.
      camera();
      seek(Math.min(fork.cursor, cards.length - 1), false);
      const source = cards[fork.source];
      source.scrollIntoView({block:'center', inline:'center'});
      source.classList.add('map-branch-source');
      return;
    }
    resetView();
    seek(0, false);
    const current = steps.findIndex(step => step.layer.current);
    if (current >= 0) cards[current].scrollIntoView({block:'nearest', inline:'nearest'});
  }
  get('map-reset').onclick = () => { collapse(true); pause(); seek(0); };
  next.onclick = () => { pause(); seek(position+1); };
  play.onclick = () => {
    if (frame !== undefined) return pause();
    if (next.disabled) seek(0);
    playLabel('Pause');
    frame = requestAnimationFrame(tick);
  };
  get('map-close').onclick = close;
  dialog.oncancel = pause;
  dialog.showModal();
  render();
  observer.observe(viewport);
};
