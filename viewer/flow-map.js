/* One hypothetical path through the documented edges. Never mutate the 2D trail. */
globalThis.pFlow = globalThis.pFlow || {};
function indexFlowMap(architecture) {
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
  return { flows, nodes, owners, outgoing };
}

globalThis.pFlow.planFlowMap = function (architecture, state, choices = new Map(), index = indexFlowMap(architecture)) {
  const { flows, nodes, owners, outgoing } = index;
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
        if (exit || child.edges.some(item => item.kind === 'exception')) {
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

// Replay each distinct fork alternative once. Independent forks do not require
// a Cartesian product of paths. Keep separate occurrences of reusable calls.
globalThis.pFlow.buildFlowGraph = function (architecture, state) {
  const index = indexFlowMap(architecture);
  const sheets = new Map(), cards = new Map(), wires = new Map(), notices = new Set();
  const pending = [new Map()], explored = new Set();
  const limit = 256;
  let truncated = false;
  function reaches(start, target) {
    const seen = new Set([start]);
    for (const card of seen) {
      if (card === target) return true;
      for (const wire of card.outgoing) seen.add(wire.to);
    }
    return false;
  }
  for (const choices of pending) {
    const plan = globalThis.pFlow.planFlowMap(architecture, state, choices, index);
    if (plan.unknownTiming) notices.add('Documented sequence only. Execution timing is unknown.');
    if (plan.stop) notices.add('Stops at: ' + plan.stop);
    const branches = new Map();
    for (const fork of plan.forks) {
      branches.set(fork.destination, fork);
      const key = JSON.stringify([fork.key, fork.edges.map(e => e.id)]);
      if (explored.has(key)) continue;
      explored.add(key);
      for (const edge of fork.edges) {
        if (edge === fork.edge) continue;
        if (pending.length >= limit) { truncated = true; break; }
        pending.push(new Map(choices).set(fork.key, edge.id));
      }
    }
    let prev;
    for (const [i, step] of plan.steps.entries()) {
      const { layer, node, link } = step;
      const id = JSON.stringify([layer.rootId, ...layer.via]);
      const key = JSON.stringify([id, node.id]);
      if (!cards.has(key)) {
        if (cards.size >= limit) { truncated = true; break; }
        if (!sheets.has(id)) sheets.set(id, { ...layer, cards: [] });
        const sheet = sheets.get(id);
        const card = { key, node, sheet, incoming: [], outgoing: [], x: 0 };
        sheet.cards.push(card);
        cards.set(key, card);
      }
      const card = cards.get(key);
      if (prev) {
        const fork = branches.get(i);
        const edge = fork?.edge;
        const wireId = JSON.stringify([prev.key, key, edge?.id]);
        if (!wires.has(wireId)) {
          // Two individually acyclic routes can form a cycle when combined.
          if (reaches(card, prev)) { notices.add('Stops at: Loop boundary'); break; }
          const wire = { from: prev, to: card, link, edge };
          prev.outgoing.push(wire);
          card.incoming.push(wire);
          wires.set(wireId, wire);
        }
      }
      prev = card;
    }
  }
  if (truncated) notices.add('Large map. Some paths are omitted. Open a detail in 2D to explore it.');
  // Rank shared destinations after every predecessor, including longer paths.
  const order = [], ranked = new Set();
  for (const card of cards.values()) {
    card.waiting = card.incoming.length;
    if (!card.waiting) order.push(card);
  }
  for (const card of order) {
    if (card.incoming.some(w => w.link === 'return')) {
      for (const other of card.sheet.cards) {
        if (ranked.has(other)) card.x = Math.max(card.x, other.x + 226);
      }
    }
    ranked.add(card);
    for (const { to, edge, link } of card.outgoing) {
      const gap = link === 'call' ? 0 : link === 'return' ? 36 : edge ? 332 : 226;
      to.x = Math.max(to.x, card.x + gap);
      if (!--to.waiting) order.push(to);
    }
  }
  // One lane per overlapping card. Keep return columns clear of later calls.
  let z = 0;
  for (const sheet of sheets.values()) {
    const lanes = [];
    const shortExit = card => card.outgoing.some(w => w.link === 'return' && w.to.incoming.length > 1);
    const sorted = [...sheet.cards].sort((a,b) => a.x - b.x || Number(shortExit(b)) - Number(shortExit(a)));
    for (const card of sorted) {
      const parents = card.incoming.filter(w => w.from.sheet === sheet);
      let lane = parents.length ? Math.min(...parents.map(w => w.from.lane)) : 0;
      while (lanes[lane] !== undefined && lanes[lane] + 212 > card.x) lane++;
      lanes[lane] = card.x;
      card.lane = lane;
      card.y = lane * 145;
      card.z = z;
    }
    sheet.z = z;
    z -= 365 + (lanes.length - 1) * 220;
  }
  return { cards: [...cards.values()], sheets: [...sheets.values()], wires: [...wires.values()], notices: [...notices] };
};
globalThis.pFlow.showFlowMap = function (architecture, state, open) {
  const get = id => document.getElementById(id);
  const dialog = get('flow-map'), world = get('map-world'), viewport = get('map-window');
  const { cards, sheets, wires, notices } = globalThis.pFlow.buildFlowGraph(architecture, state);
  get('map-notice').textContent = notices.join(' ');
  get('map-notice').hidden = !notices.length;
  world.replaceChildren();
  let selected, hovered, drag, moved = false;
  const touches = new Map();
  const opened = new Set(), visible = new Set();
  const expand = get('map-expand');
  const branches = wires.filter(w => w.edge);
  const closed = wire => wire.edge && !opened.has(wire);
  function highlight(item) {
    const lit = new Set();
    function walk(card, direction, endpoint) {
      const queue = [card], seen = new Set(queue);
      for (const c of queue) {
        lit.add(c);
        for (const wire of c[direction]) {
          lit.add(wire);
          if (closed(wire)) continue;
          if (!seen.has(wire[endpoint])) {
            seen.add(wire[endpoint]);
            queue.push(wire[endpoint]);
          }
        }
      }
    }
    if (item) {
      lit.add(item);
      walk(item.from || item, 'incoming', 'from');
      walk(item.to || item, 'outgoing', 'to');
    }
    for (const part of [...cards, ...wires]) {
      for (const el of [part.el, part.chip]) {
        if (!el) continue;
        el.classList.toggle('dim', !!item && !lit.has(part) && !closed(part));
        el.classList.toggle('lit', !!item && lit.has(part));
      }
      if (part.chip || part.node) (part.chip || part.el).setAttribute('aria-pressed', String(selected === part));
    }
    for (const card of cards) {
      card.el.classList.toggle('map-destination', card === (item?.to || item));
      card.el.classList.toggle('map-branch-source', card === selected?.from);
    }
  }
  function button(kind, text, action) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = kind;
    el.textContent = el.title = text;
    el.onclick = e => { if (!moved || !e.detail) action(); };
    world.append(el);
    return el;
  }
  function control(item, kind, text) {
    const el = button(kind, text, () => {
      if (closed(item)) {
        opened.add(item);
        reveal(item);
      }
      selected = item === selected ? undefined : item;
      highlight(selected);
    });
    // A camera pan can move a card under a stationary pointer after Escape.
    el.onpointermove = e => {
      if (drag || selected || hovered === item || e.pointerType !== 'mouse') return;
      if (!e.movementX && !e.movementY) return;
      hovered = item;
      highlight(item);
    };
    el.onpointerleave = () => {
      hovered = undefined;
      if (!drag && !touches.size) highlight(selected);
    };
    el.onfocus = () => {
      if (!el.matches(':focus-visible') || touches.size) return;
      const box = el.getBoundingClientRect(), bounds = viewport.getBoundingClientRect();
      if (box.left < bounds.left || box.right > bounds.right || box.top < bounds.top || box.bottom > bounds.bottom) {
        panX += bounds.left + bounds.width/2 - box.left - box.width/2;
        panY += bounds.top + bounds.height/2 - box.top - box.height/2;
        paint();
      }
    };
    return el;
  }
  function inspect(sheet, node) {
    dialog.close();
    open(sheet.via, node?.id, sheet.rootId);
  }
  for (const sheet of sheets) {
    sheet.el = button('map-sheet' + (sheet.current ? ' here' : ''),
      (sheet.current ? 'Here · ' : '') + 'L' + (sheet.via.length + 1) + '  /  ' + sheet.flow.label, () => inspect(sheet));
  }
  for (const card of cards) {
    const el = card.el = control(card, 'map-step', card.node.label);
    el.dataset.kind = card.node.kind;
    el.title += ' · Double-click to open in 2D';
    el.ondblclick = () => { if (!moved) inspect(card.sheet, card.node); };
    el.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); inspect(card.sheet, card.node); }
    };
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden','true');
  world.prepend(svg);
  for (const wire of wires) {
    wire.el = document.createElementNS(svg.namespaceURI, 'path');
    wire.el.setAttribute('class', 'map-wire ' + wire.link);
    wire.arrow = document.createElementNS(svg.namespaceURI, 'path');
    wire.arrow.setAttribute('d','M0 0L-12 -6V6Z');
    svg.append(wire.el, wire.arrow);
    if (wire.edge) {
      const label = wire.edge.label || wire.edge.kind;
      const alternatives = wire.to.incoming.filter(other => other.edge);
      wire.offset = (alternatives.indexOf(wire) - (alternatives.length - 1)/2)*50;
      wire.chip = control(wire, 'map-option', label);
      const caption = document.createElement('span');
      caption.textContent = label;
      wire.chip.replaceChildren(caption);
      wire.chip.setAttribute('aria-label', label + ' → ' + wire.to.node.label);
    }
  }

  // A join can be visible through one path while another incoming branch is closed.
  // Keep expansion on the edge, independent of selection and camera position.
  function reveal(trigger) {
    const added = [], appearing = [];
    const queue = new Set([cards[0]]);
    for (const card of queue) {
      if (!visible.has(card)) added.push(card.el);
      visible.add(card);
      for (const wire of card.outgoing) if (!closed(wire)) queue.add(wire.to);
    }
    for (const card of cards) card.el.hidden = !visible.has(card);
    for (const sheet of sheets) {
      const shown = sheet.cards.some(card => visible.has(card));
      if (shown && sheet.el.hidden) appearing.push(sheet.el);
      sheet.el.hidden = !shown;
      if (!sheet.el.hidden) sheet.labelWidth = sheet.el.offsetWidth;
    }
    for (const wire of wires) {
      const shown = visible.has(wire.from);
      if (shown && wire.el.style.display === 'none') appearing.push(wire.el);
      if (shown && !closed(wire) && wire.arrow.style.display === 'none') appearing.push(wire.arrow);
      wire.el.style.display = shown ? '' : 'none';
      wire.arrow.style.display = shown && !closed(wire) ? '' : 'none';
      if (wire.chip) {
        if (shown && wire.chip.hidden) added.push(wire.chip);
        wire.chip.hidden = !shown;
        wire.chip.setAttribute('aria-expanded', String(opened.has(wire)));
      }
    }
    expand.hidden = !branches.length;
    expand.disabled = opened.size === branches.length;
    if (!trigger) return;
    paint();
    if (trigger === expand) fitVisible();
    else if (added.length) bringIntoView(added, trigger.to.el);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      for (const el of [...added, ...appearing]) el.animate([{opacity:0},{}], {duration:360, easing:'ease-out'});
    }
  }
  function boundsOf(elements) {
    const boxes = elements.map(el => el.getBoundingClientRect());
    return { left:Math.min(...boxes.map(b => b.left)), right:Math.max(...boxes.map(b => b.right)),
      top:Math.min(...boxes.map(b => b.top)), bottom:Math.max(...boxes.map(b => b.bottom)) };
  }
  function bringIntoView(added, destination) {
    const box = boundsOf(added), view = viewport.getBoundingClientRect();
    const target = destination.getBoundingClientRect();
    function shift(lo, hi, min, max, near, far) {
      if (hi-lo > max-min) { lo = near; hi = far; }
      if (hi-lo > max-min) return (min+max-lo-hi)/2;
      return Math.max(min-lo, Math.min(0, max-hi));
    }
    const previous = world.style.transform;
    panX += shift(box.left,box.right,view.left+12,view.right-12,target.left,target.right);
    panY += shift(box.top,box.bottom,view.top+12,view.bottom-12,target.top,target.bottom);
    paint();
    if (previous !== world.style.transform && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      world.animate([{transform:previous},{transform:world.style.transform}], {duration:320,easing:'ease-out'});
    }
  }
  function fitVisible() {
    const view = viewport.getBoundingClientRect();
    const box = boundsOf([...world.querySelectorAll('button:not([hidden])')]);
    const factor = Math.min((view.width-32)/(box.right-box.left), (view.height-36)/(box.bottom-box.top), 1/(zoom*fit));
    const dx = (view.left+view.right-box.left-box.right)/2;
    const dy = (view.top+view.bottom-box.top-box.bottom)/2;
    zoom *= factor;
    panX = (panX+dx)*factor;
    panY = (panY+dy)*factor;
    paint();
  }
  expand.onclick = () => {
    for (const wire of branches) opened.add(wire);
    selected = undefined;
    reveal(expand);
    highlight();
    viewport.focus({preventScroll:true});
  };

  // Perspective projection of a single XYZ scene. Text faces the camera.
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const degrees = 180/Math.PI;
  const home = new DOMMatrix().rotate(.66*degrees,0,0).rotate(-.095*degrees);
  const placements = new WeakMap();
  let orientation, zoom, panX, panY, fit, centerX, centerY;
  const span = axis => Math.max(0,...cards.map(c => c[axis])) - Math.min(0,...cards.map(c => c[axis]));
  const width = span('x'), height = span('y'), depth = span('z');
  const distance = Math.max(2200, Math.hypot(width,height,depth) * 3.6);
  function project(card) {
    const point = orientation.transformPoint({x:card.x-width/2, y:card.y-height/2, z:card.z+depth/2});
    const scale = distance/(distance-point.z);
    return { x:point.x*scale, y:point.y*scale, d:point.z, scale };
  }
  // Keep the original grab point fixed, even when the gesture starts off center.
  function grab(x, y, target) {
    const rect = world.getBoundingClientRect();
    const localX = x-rect.left, localY = y-rect.top;
    const button = target.closest('button');
    const start = placements.get(button);
    const bounds = viewport.getBoundingClientRect();
    const base = { orientation, x:x-bounds.left-bounds.width/2, y:y-bounds.top-bounds.height/2 };
    if (start) {
      // Labels face the camera. Preserve the exact position within the label.
      return { ...base, button, u:(localX-start.x)/start.scale, v:(localY-start.y)/start.scale };
    }
    // Empty space has no unique depth. Use the closest layer's depth only,
    // then unproject the pointer itself instead of snapping to a card center.
    let nearest = Infinity, depthAtPointer = 0;
    for (const card of visible) {
      const delta = Math.hypot(card.p.x-localX, card.p.y-localY);
      if (delta < nearest) { nearest = delta; depthAtPointer = card.p.d; }
    }
    const inverseScale = 1-depthAtPointer/distance;
    const point = orientation.inverse().transformPoint({
      x:(localX/(fit*zoom)+centerX)*inverseScale,
      y:(localY/(fit*zoom)+centerY)*inverseScale,
      z:depthAtPointer,
    });
    return { ...base, point };
  }
  function orbit(anchor, dx, dy) {
    const speed = .005*degrees / Math.sqrt(Math.max(1,zoom));
    // Compose in screen space so horizontal drags turn about Y and vertical drags about X.
    orientation = new DOMMatrix().rotate(-dy*speed,dx*speed,0).multiply(anchor.orientation);
  }
  function pin(anchor) {
    if (anchor.button) {
      const p = placements.get(anchor.button);
      panX = anchor.x - p.x - anchor.u*p.scale;
      panY = anchor.y - p.y - anchor.v*p.scale;
    } else {
      const p = orientation.transformPoint(anchor.point);
      const scale = distance/Math.max(distance*.25, distance-p.z);
      panX = anchor.x - (p.x*scale-centerX)*fit*zoom;
      panY = anchor.y - (p.y*scale-centerY)*fit*zoom;
    }
  }
  function place(el, x, y, scale, depth) {
    placements.set(el, {x,y,scale});
    el.style.transform = 'translate(' + x + 'px,' + y + 'px) translate(-50%,-50%) scale(' + scale + ')' + (el.classList.contains('map-step') ? ' rotate(var(--tilt))' : '');
    el.style.zIndex = String(Math.round(distance + depth));
  }
  function paint(anchor) {
    for (const motion of world.getAnimations()) motion.cancel();
    const scale = zoom*fit;
    for (const card of cards) {
      const p = project(card);
      card.p = {x:(p.x-centerX)*scale, y:(p.y-centerY)*scale, s:p.scale*scale, d:p.d};
      place(card.el, card.p.x, card.p.y, card.p.s, p.d);
    }
    for (const sheet of sheets) {
      const first = sheet.cards[0], p = first.p;
      place(sheet.el, p.x - 92*p.s + sheet.labelWidth/2 - (first.incoming.length ? 150*p.s : 0), p.y - 67*p.s, p.s, distance);
    }
    for (const wire of wires) {
      if (!visible.has(wire.from)) continue;
      const a = wire.from.p, b = wire.to.p;
      const dx = b.x-a.x, dy = b.y-a.y;
      const horizontal = wire.edge ? Math.abs(dx) > 180*scale : Math.abs(dx) > Math.abs(dy)*.85;
      const dir = Math.sign(horizontal ? dx : dy) || 1;
      const x = b.x - (horizontal ? dir*94*b.s : 0);
      const y = b.y - (horizontal ? 0 : dir*41*b.s);
      const mid = horizontal ? (a.x+x)/2 : (a.y+y)/2;
      const bend = horizontal ? [mid,a.y,mid,y] : [a.x,mid,x,mid];
      const rightExit = !horizontal && wire.link === 'return' && dx > 150*scale;
      const route = rightExit ? [x,a.y,x,a.y,x,y] : [...bend,x,y];
      if (horizontal && wire.chip) {
        route[2] = x-dir*160*b.s;
        route[0] = route[2];
      }
      const start = horizontal && wire.chip ? a.x + dir*84*a.s : a.x;
      const tx = x-(horizontal ? dir*68 : wire.offset)*b.s;
      const ty = y-(horizontal ? wire.offset : dir*32)*b.s;
      const path = closed(wire) ? 'C'+[route[0],a.y,route[2],ty,tx,ty].join(' ') : wire.offset
        ? 'Q'+[tx,a.y,tx,ty].join(' ')+' T'+x+' '+y
        : 'C'+route.join(' ');
      wire.el.setAttribute('d', 'M'+start+' '+a.y+' '+path);
      wire.arrow.setAttribute('transform', 'translate('+x+' '+y+') rotate('+(horizontal ? dir>0?0:180 : dir*90)+') scale('+scale+')');
      if (wire.chip) {
        const chipScale = Math.min(b.s*1.24, Math.max(b.s, .52));
        place(wire.chip, tx, ty, chipScale, distance);
        wire.chip.style.setProperty('--tap-size', Math.min(108,44/chipScale)+'px');
      }
    }
    if (anchor) pin(anchor);
    world.style.transform = 'translate('+panX+'px,'+panY+'px)';
  }
  function reset(preserve = false) {
    const previous = { orientation, scale: fit*zoom, panX, panY };
    orientation = home; zoom = 1; panX = panY = 0;
    for (const sheet of sheets) sheet.labelWidth = sheet.el.offsetWidth;
    const points = cards.map(project);
    const xs = points.map(p => p.x), ys = points.map(p => p.y);
    const left = Math.min(...xs)-132, right = Math.max(...xs)+120;
    const top = Math.min(...ys)-106, bottom = Math.max(...ys)+72;
    centerX = (left+right)/2;
    centerY = (top+bottom)/2;
    fit = Math.min(1, viewport.clientWidth/(right-left), viewport.clientHeight/(bottom-top));
    if (preserve && previous.scale) {
      orientation = previous.orientation;
      zoom = previous.scale / fit;
      panX = previous.panX; panY = previous.panY;
    }
    paint();
    if (!preserve) fitVisible();
  }
  function magnify(factor, x=0, y=0) {
    const old = zoom;
    zoom = clamp(zoom*factor, .45, Math.max(6, 2/fit));
    panX = x + (panX-x)*zoom/old;
    panY = y + (panY-y)*zoom/old;
    paint();
  }
  get('map-fit').onclick = () => reset();
  get('map-in').onclick = () => magnify(1.25);
  get('map-out').onclick = () => magnify(.8);
  get('map-close').onclick = () => dialog.close();
  viewport.onwheel = e => {
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode ? r.height : 1);
    magnify(Math.exp(clamp(-delta*.0018,-.5,.5)), e.clientX-r.left-r.width/2, e.clientY-r.top-r.height/2);
  };
  viewport.oncontextmenu = e => e.preventDefault();
  // Use the start of each gesture as a fixed reference. Pointer events for the
  // two fingers arrive separately, including when both are moving together.
  let gesture, frame;
  const panButton = get('map-pan');
  panButton.setAttribute('aria-pressed', 'false');
  panButton.onclick = () => {
    const active = panButton.getAttribute('aria-pressed') === 'true';
    panButton.setAttribute('aria-pressed', String(!active));
  };
  function beginGesture() {
    const [a,b] = touches.values();
    gesture = undefined;
    if (!a) return;
    const r = viewport.getBoundingClientRect();
    const cx = r.left + r.width/2, cy = r.top + r.height/2;
    if (b) {
      moved = true;
      gesture = { cx, cy, zoom, distance: Math.max(8, Math.hypot(b.x-a.x,b.y-a.y)),
        x:(a.x+b.x)/2-cx-panX, y:(a.y+b.y)/2-cy-panY };
      return;
    }
    // After a pinch, the remaining finger can keep panning until it lifts.
    const pan = moved || panButton.getAttribute('aria-pressed') === 'true';
    gesture = { x:a.x, y:a.y, panX, panY, pan, anchor:pan ? null : grab(a.x,a.y,a.target) };
  }
  function flushTouch() {
    if (!frame) return;
    cancelAnimationFrame(frame);
    frame = undefined;
    paint(gesture?.anchor);
  }
  function touchMove(e) {
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId, {x:e.clientX,y:e.clientY,target:e.target});
    const [a,b] = touches.values(), g = gesture;
    if (b) {
      zoom = clamp(g.zoom * Math.hypot(b.x-a.x,b.y-a.y)/g.distance, .45, Math.max(6,2/fit));
      panX = (a.x+b.x)/2-g.cx-g.x*zoom/g.zoom;
      panY = (a.y+b.y)/2-g.cy-g.y*zoom/g.zoom;
    } else {
      const dx = a.x-g.x, dy = a.y-g.y;
      if (!moved && Math.hypot(dx,dy) < 7) return;
      moved = true;
      if (g.pan) {
        panX = g.panX + dx; panY = g.panY + dy;
      } else {
        orbit(g.anchor, dx, dy);
      }
    }
    if (!frame) frame = requestAnimationFrame(flushTouch);
  }
  viewport.onpointerdown = e => {
    if (e.pointerType === 'touch') {
      flushTouch();
      if (!touches.size) moved = false;
      touches.set(e.pointerId, {x:e.clientX,y:e.clientY,target:e.target});
      // Capture on the original button so a tap still activates that button.
      e.target.setPointerCapture(e.pointerId);
      beginGesture();
      return;
    }
    if (!e.isPrimary || touches.size) return;
    if (e.button || e.shiftKey) e.preventDefault();
    moved = false;
    drag = { x:e.clientX, y:e.clientY, id:e.pointerId, pan:e.shiftKey || e.button !== 0 };
    if (drag.pan) viewport.setPointerCapture(e.pointerId);
    else drag.anchor = grab(drag.x,drag.y,e.target);
  };
  viewport.onpointermove = e => {
    if (e.pointerType === 'touch') return touchMove(e);
    if (!drag || e.pointerId !== drag.id || !e.buttons) return;
    const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
    if (!moved && Math.hypot(dx,dy)<4) return;
    if (!moved) highlight(selected);
    moved = true;
    viewport.setPointerCapture(e.pointerId);
    if (drag.pan) {
      panX += dx; panY += dy;
      drag.x = e.clientX; drag.y = e.clientY;
    } else orbit(drag.anchor, dx, dy);
    paint(drag.anchor);
  };
  viewport.onpointerup = viewport.onpointercancel = viewport.onlostpointercapture = e => {
    if (touches.has(e.pointerId)) flushTouch();
    if (touches.delete(e.pointerId)) beginGesture();
    if (drag?.id === e.pointerId) drag = undefined;
  };
  viewport.onclick = e => {
    if (!moved && !e.target.closest('button')) { selected = undefined; highlight(); }
  };
  viewport.onkeydown = e => {
    const delta = {ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
    if (!delta) return;
    e.preventDefault();
    if (e.shiftKey) { panX -= delta[0]*50; panY -= delta[1]*50; }
    else orientation = new DOMMatrix().rotate(-delta[1]*5,delta[0]*5,0).multiply(orientation);
    paint();
  };
  dialog.onkeydown = e => {
    if (e.key === 'Escape' && selected) { e.preventDefault(); selected = undefined; highlight(); }
  };
  let size;
  const observer = new ResizeObserver(() => {
    const next = viewport.clientWidth + 'x' + viewport.clientHeight;
    if (size && size !== next) {
      reset(zoom !== 1 || panX !== 0 || panY !== 0 || orientation !== home);
      beginGesture();
    }
    size = next;
  });
  dialog.onclose = () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    touches.clear();
  };
  dialog.showModal();
  // If the map starts inside a detail, expose the path to the reader's location.
  let current = cards.find(card => card.sheet.current);
  while (current?.incoming.length) {
    const wire = current.incoming[0];
    if (wire.edge) opened.add(wire);
    current = wire.from;
  }
  reveal();
  highlight();
  reset();
  observer.observe(viewport);
};
