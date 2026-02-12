const STORAGE_KEY = 'trackedOrders';
const OPEN_ORDERS_URL = 'https://www.amazon.it/gp/your-account/order-history/';

// ── Status helpers ────────────────────────────
const getStatusText = (status) => {
  switch (status) {
    case 'OUT_FOR_DELIVERY': return 'In consegna';
    case 'IN_TRANSIT': return 'In transito';
    case 'DELIVERED': return 'Consegnato';
    case 'NOT_READY': return 'In arrivo alla filiale';
    case 'PENDING': return 'In attesa';
    case 'PENDING_PICKUP': return 'In attesa di ritiro';
    case 'PICKED_UP': return 'Ritirato';
    case 'SHIPPED': return 'Spedito';
    case 'SKIPPED_STOP': return 'Stop saltato';
    case 'SESSION_EXPIRED': return 'Sessione scaduta';
    case 'UNKNOWN': return 'Non Amazon Logistics';
    default: return status ? status.replace(/_/g, ' ').toLowerCase() : 'Sconosciuto';
  }
};

const getStatusEmoji = (status) => {
  switch (status) {
    case 'OUT_FOR_DELIVERY': return '🚚';
    case 'IN_TRANSIT': return '📦';
    case 'DELIVERED': return '✅';
    case 'NOT_READY': return '⏳';
    case 'PENDING': return '⏳';
    case 'PENDING_PICKUP': return '📬';
    case 'PICKED_UP': return '📦';
    case 'SHIPPED': return '📤';
    case 'SKIPPED_STOP': return '🔄';
    case 'SESSION_EXPIRED': return '⚠️';
    default: return '📦';
  }
};

const getStatusBadgeClass = (status) => {
  switch (status) {
    case 'OUT_FOR_DELIVERY':
    case 'SKIPPED_STOP':
      return 'badge-delivering';
    case 'IN_TRANSIT':
    case 'SHIPPED':
    case 'PICKED_UP':
      return 'badge-transit';
    case 'DELIVERED':
      return 'badge-delivered';
    case 'PENDING_PICKUP':
    case 'NOT_READY':
    case 'PENDING':
      return 'badge-waiting';
    case 'SESSION_EXPIRED':
      return 'badge-error';
    default:
      return 'badge-default';
  }
};

const formatTime = (timestamp) => {
  return new Date(timestamp).toLocaleString('it-IT', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
};

const truncate = (text, max = 60) => {
  if (!text || text.length <= max) return text;
  const cut = text.lastIndexOf(' ', max);
  return (cut > 18 ? text.slice(0, cut) : text.slice(0, max)).trim() + '…';
};

const el = (id) => document.getElementById(id);
const content = () => el('content');

// ── Render functions ──────────────────────────

function renderEmpty() {
  hideMap();
  content().innerHTML = `
    <div class="state-empty">
      <div class="icon">📦</div>
      <div class="title">Nessun ordine in monitoraggio</div>
      <div class="sub">Vai su una pagina ordine Amazon e usa il pulsante "🚚 Traccia" oppure premi <b>Cerca ordini</b> qui sotto.</div>
    </div>
  `;
}

function renderAllDelivered(deliveredList) {
  hideMap();
  const cards = deliveredList.map(buildDeliveredCard).join('');
  content().innerHTML = `
    <div class="state-empty" style="padding-bottom:8px">
      <div class="icon">✅</div>
      <div class="title">Tutti gli ordini consegnati!</div>
    </div>
    <div class="order-list">${cards}</div>
  `;
  bindDeliveredEvents();
}

function buildDeliveredCard(o) {
  const name = truncate(o.customName || o.productName || o.trackingId, 50);
  const statusLabel = getStatusText(o.status);
  const imgHtml = o.productImage
    ? `<img src="${o.productImage}" alt="" onerror="this.parentElement.innerHTML='📦'">`
    : '📦';
  return `
    <div class="dcard" data-tid="${o.trackingId}">
      <div class="thumb">${imgHtml}</div>
      <div class="body">
        <div class="name">${name}</div>
        <div class="status-label">✅ ${statusLabel}</div>
      </div>
      <div class="open-btn" data-action="open" title="Apri nel Tracker">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
      </div>
      <div class="del-btn" data-action="delete" title="Rimuovi"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg></div>
    </div>
  `;
}

function bindDeliveredEvents() {
  // Open in tracker
  content().querySelectorAll('.dcard .open-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      chrome.runtime.sendMessage({ action: 'openTracker' }).catch(() => { });
      window.close();
    });
  });

  // Delete order
  content().querySelectorAll('.dcard .del-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const card = btn.closest('.dcard');
      const tid = card?.getAttribute('data-tid');
      if (!tid) return;
      const data = await chrome.storage.local.get(STORAGE_KEY);
      const orders = data[STORAGE_KEY] || {};
      delete orders[tid];
      await chrome.storage.local.set({ [STORAGE_KEY]: orders });
      card.style.transition = 'opacity .2s, transform .2s';
      card.style.opacity = '0';
      card.style.transform = 'translateX(30px)';
      setTimeout(() => loadOrders(), 250);
    });
  });
}

// ── Map ───────────────────────────────────────
let map = null;
let courierMarker = null;
let destMarker = null;

function showMap() {
  const mapEl = document.getElementById('map');
  mapEl.classList.add('visible');
  if (!map) {
    map = L.map('map', { zoomControl: false, attributionControl: false })
      .setView([41.9, 12.5], 6);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18
    }).addTo(map);
  }
  setTimeout(() => map.invalidateSize(), 100);
}

function hideMap() {
  document.getElementById('map').classList.remove('visible');
}

// Track the currently displayed order to preserve view on updates
let currentMapOrderId = null;

function updateMapForOrder(o, preserveView = false) {
  if (!map) return;
  
  // Determine if we should preserve the view
  const shouldPreserve = preserveView || (currentMapOrderId === o.trackingId);
  
  // Save current map state if preserving
  let savedCenter = null;
  let savedZoom = null;
  if (shouldPreserve) {
    savedCenter = map.getCenter();
    savedZoom = map.getZoom();
  }
  
  // Update current order ID
  currentMapOrderId = o.trackingId;
  
  // Clear previous markers
  if (courierMarker) { map.removeLayer(courierMarker); courierMarker = null; }
  if (destMarker) { map.removeLayer(destMarker); destMarker = null; }

  const cLat = o.courierLat, cLon = o.courierLon;
  const dLat = o.destLat, dLon = o.destLon;

  if (cLat && cLon) {
    courierMarker = L.marker([cLat, cLon], {
      icon: L.divIcon({
        className: '',
        html: '<div style="font-size:22px;text-shadow:0 1px 3px rgba(0,0,0,.3)">🚚</div>',
        iconSize: [28, 28],
        iconAnchor: [14, 14]
      })
    }).addTo(map);
  }

  if (dLat && dLon) {
    destMarker = L.marker([dLat, dLon], {
      icon: L.divIcon({
        className: '',
        html: '<div style="font-size:18px;text-shadow:0 1px 3px rgba(0,0,0,.3)">🏠</div>',
        iconSize: [24, 24],
        iconAnchor: [12, 12]
      })
    }).addTo(map);
  }

  // Fit bounds only if not preserving view
  if (!shouldPreserve) {
    if (cLat && cLon && dLat && dLon) {
      map.fitBounds([[cLat, cLon], [dLat, dLon]], { padding: [25, 25], maxZoom: 15 });
    } else if (cLat && cLon) {
      map.setView([cLat, cLon], 14);
    } else if (dLat && dLon) {
      map.setView([dLat, dLon], 14);
    }
  } else {
    // Restore the saved view
    if (savedCenter && savedZoom) {
      map.setView(savedCenter, savedZoom);
    }
  }
}

// ── Render orders ─────────────────────────────
function renderOrders(orders) {
  const orderIds = Object.keys(orders);
  if (orderIds.length === 0) { renderEmpty(); return; }

  const allOrders = orderIds.map(id => orders[id]);
  const active = allOrders.filter(o => o.status !== 'DELIVERED')
    .sort((a, b) => (b.lastUpdate || 0) - (a.lastUpdate || 0));
  const deliveredList = allOrders.filter(o => o.status === 'DELIVERED')
    .sort((a, b) => (b.lastUpdate || 0) - (a.lastUpdate || 0));

  if (active.length === 0 && deliveredList.length > 0) {
    renderAllDelivered(deliveredList);
    return;
  }

  // Find orders with GPS data (for map)
  const gpsOrders = active.filter(o => o.courierLat && o.courierLon);

  // Show map if we have GPS data
  if (gpsOrders.length > 0) {
    showMap();
    // Preserve view if updating the same order (for live updates)
    const shouldPreserve = currentMapOrderId === gpsOrders[0].trackingId;
    updateMapForOrder(gpsOrders[0], shouldPreserve);
  } else {
    hideMap();
  }

  // Build header
  const headLabel = `${active.length} ${active.length === 1 ? 'ordine attivo' : 'ordini attivi'}`;
  const headExtra = deliveredList.length > 0
    ? `<span class="extra">✅ ${deliveredList.length} consegnat${deliveredList.length === 1 ? 'o' : 'i'}</span>`
    : '';

  // Build GPS tabs (compact row below map)
  let tabsHtml = '';
  if (gpsOrders.length > 1) {
    tabsHtml = '<div class="order-tabs">' + gpsOrders.map((o, i) => {
      const tabName = truncate(o.customName || o.productName || o.trackingId, 18);
      const emoji = getStatusEmoji(o.status);
      return `<div class="otab${i === 0 ? ' active' : ''}" data-idx="${i}">
        <span class="tab-emoji">${emoji}</span>
        <span class="tab-name">${tabName}</span>
      </div>`;
    }).join('') + '</div>';
  }

  // Build active order cards
  const activeCards = active.map(buildActiveCard).join('');

  // Build delivered section
  let deliveredHtml = '';
  if (deliveredList.length > 0) {
    const dCards = deliveredList.map(buildDeliveredCard).join('');
    deliveredHtml = `
      <div class="delivered-section">
        <div class="section-label">✅ Consegnati</div>
        ${dCards}
      </div>
    `;
  }

  content().innerHTML = `
    ${tabsHtml}
    <div class="orders-head">
      <span class="label">${headLabel}</span>
      ${headExtra}
    </div>
    <div class="order-list">${activeCards}</div>
    ${deliveredHtml}
  `;

  // Bind tab clicks (switch map view)
  if (gpsOrders.length > 1) {
    content().querySelectorAll('.otab').forEach(tab => {
      tab.addEventListener('click', () => {
        const idx = parseInt(tab.getAttribute('data-idx'), 10);
        content().querySelectorAll('.otab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        updateMapForOrder(gpsOrders[idx]);
      });
    });
  }

  // Click on active card body → select + show on map if GPS
  content().querySelectorAll('.ocard').forEach(card => {
    card.addEventListener('click', (e) => {
      // Don't trigger if clicking a button
      if (e.target.closest('.open-btn') || e.target.closest('.del-btn')) return;

      const tid = card.getAttribute('data-tid');
      // Visual selection
      content().querySelectorAll('.ocard').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');

      // Show on map if GPS available
      const order = active.find(o => o.trackingId === tid);
      if (order && order.courierLat && order.courierLon) {
        showMap();
        updateMapForOrder(order);
        // Also update tabs if present
        if (gpsOrders.length > 1) {
          const gpsIdx = gpsOrders.findIndex(o => o.trackingId === tid);
          if (gpsIdx >= 0) {
            content().querySelectorAll('.otab').forEach((t, i) => {
              t.classList.toggle('active', i === gpsIdx);
            });
          }
        }
      }
    });
  });

  // Arrow button → open in tracker
  content().querySelectorAll('.ocard .open-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      chrome.runtime.sendMessage({ action: 'openTracker' }).catch(() => { });
      window.close();
    });
  });

  // Delete button on active cards
  content().querySelectorAll('.ocard .del-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const card = btn.closest('.ocard');
      const tid = card?.getAttribute('data-tid');
      if (!tid) return;
      const data = await chrome.storage.local.get(STORAGE_KEY);
      const orders = data[STORAGE_KEY] || {};
      delete orders[tid];
      await chrome.storage.local.set({ [STORAGE_KEY]: orders });
      card.style.transition = 'opacity .2s, transform .2s';
      card.style.opacity = '0';
      card.style.transform = 'translateX(30px)';
      setTimeout(() => loadOrders(), 250);
    });
  });

  // Bind delivered card events
  bindDeliveredEvents();
}

function buildActiveCard(o) {
  const name = truncate(o.customName || o.productName || o.trackingId, 60);
  const showTid = name !== o.trackingId;
  const badgeClass = getStatusBadgeClass(o.status);
  const statusLabel = getStatusText(o.status);
  const emoji = getStatusEmoji(o.status);

  let distHtml = '';
  if (o.distanceKm !== undefined && o.distanceKm !== null) {
    const distStr = o.distanceKm < 1
      ? `${Math.round(o.distanceKm * 1000)} m`
      : `${parseFloat(o.distanceKm).toFixed(1)} km`;
    distHtml = `<span class="dist">📍 ${distStr}</span>`;
  }

  const timeStr = o.lastUpdate ? formatTime(o.lastUpdate) : '';
  const timeHtml = timeStr ? `<span class="time">${timeStr}</span>` : '';

  const imgHtml = o.productImage
    ? `<img src="${o.productImage}" alt="" onerror="this.parentElement.innerHTML='<div class=thumb-placeholder>📦</div>'">`
    : '<div class="thumb-placeholder">📦</div>';

  return `
    <div class="ocard" data-tid="${o.trackingId}">
      <div class="thumb">${imgHtml}</div>
      <div class="body">
        <div class="name">${name}</div>
        ${showTid ? `<div class="tid">${o.trackingId}</div>` : ''}
        <div class="meta-row">
          <span class="badge ${badgeClass}">${emoji} ${statusLabel}</span>
          ${distHtml}
          ${timeHtml}
        </div>
      </div>
      <div class="open-btn" data-action="open" title="Apri nel Tracker">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
      </div>
      <div class="del-btn" data-action="delete" title="Rimuovi"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg></div>
    </div>
  `;
}

function renderScanning() {
  hideMap();
  content().innerHTML = `
    <div class="state-loading">
      <div class="ldots"><span class="ldot"></span><span class="ldot"></span><span class="ldot"></span></div>
      <div class="title">Scansione ordini in corso…</div>
      <div class="sub">Controllo in background della pagina ordini Amazon</div>
    </div>
  `;
}

function renderCandidates(items, scanned) {
  const multi = (items || []).length > 1;

  const cards = (items || []).map(it => {
    const name = it.productName || '(Nome non disponibile)';
    const img = it.productImage || '';
    const statusLabel = getStatusText(it.status);
    const emoji = getStatusEmoji(it.status);
    const tracking = it.trackingId || 'N/A';
    const identity = it.trackingId || it.url || '';

    const imgHtml = img
      ? `<img src="${img}" alt="" onerror="this.parentElement.innerHTML='<div class=thumb-placeholder>📦</div>'">`
      : '<div class="thumb-placeholder">📦</div>';

    return `
      <div class="ccard" data-identity="${identity}">
        <div class="thumb">${imgHtml}</div>
        <div class="body">
          <div class="name">${name}</div>
          <div class="tid">${tracking}</div>
          <div class="status-line">${emoji} ${statusLabel}</div>
        </div>
        ${multi ? '<div class="chk">✓</div>' : ''}
      </div>
    `;
  }).join('');

  const hint = multi
    ? 'Seleziona uno o più ordini, poi aggiungi'
    : 'Clicca sull\'ordine per aggiungerlo';

  content().innerHTML = `
    <div class="scan-head">
      <div class="title">Ordini rilevati: ${items.length}</div>
      <div class="sub">Scansionati: ${scanned || 0}</div>
      <div class="hint">${hint}</div>
    </div>
    <div class="candidates">${cards}</div>
    ${multi ? `
      <div class="scan-actions">
        <button id="addSelectedBtn" disabled>Aggiungi selezionati (0)</button>
        <button id="addAllBtn" class="act-primary">Aggiungi tutti</button>
      </div>
    ` : ''}
    <div class="fallback-link" id="openAmazonOrdersBtn">Non trovi il tuo ordine? Apri ordini Amazon →</div>
  `;

  // Bind events
  const selected = new Set();

  const refreshCount = () => {
    const btn = el('addSelectedBtn');
    if (!btn) return;
    btn.textContent = `Aggiungi selezionati (${selected.size})`;
    btn.disabled = selected.size === 0;
  };

  content().querySelectorAll('.ccard').forEach(card => {
    card.addEventListener('click', async () => {
      const identity = card.getAttribute('data-identity') || '';
      if (!identity) return;

      if (!multi) {
        // Single mode: add directly
        card.style.opacity = '.5';
        card.style.pointerEvents = 'none';
        const result = await chrome.runtime.sendMessage({ action: 'addSinglePendingOpenOrder', identity });
        if (!result?.success || (result?.added || 0) === 0) {
          renderAddResult(0, 'Ordine non aggiunto — già presente o non tracciabile.');
        } else {
          loadOrders();
        }
        return;
      }

      // Multi mode: toggle selection
      if (selected.has(identity)) {
        selected.delete(identity);
        card.classList.remove('selected');
      } else {
        selected.add(identity);
        card.classList.add('selected');
      }
      refreshCount();
    });
  });

  if (multi) {
    refreshCount();

    el('addSelectedBtn')?.addEventListener('click', async () => {
      if (selected.size === 0) return;
      let added = 0;
      for (const identity of selected) {
        const res = await chrome.runtime.sendMessage({ action: 'addSinglePendingOpenOrder', identity });
        if (res?.success && (res.added || 0) > 0) added += res.added;
      }
      renderAddResult(added);
      setTimeout(() => loadOrders(), 600);
    });

    el('addAllBtn')?.addEventListener('click', async () => {
      const result = await chrome.runtime.sendMessage({ action: 'addPendingOpenOrders' });
      renderAddResult(result?.added || 0);
      setTimeout(() => loadOrders(), 600);
    });
  }

  el('openAmazonOrdersBtn')?.addEventListener('click', () => {
    chrome.tabs.create({ url: OPEN_ORDERS_URL }).catch(() => { });
    window.close();
  });
}

function renderAddResult(added, msg) {
  const text = msg || (added > 0
    ? `${added} ${added === 1 ? 'ordine aggiunto' : 'ordini aggiunti'}!`
    : 'Nessun ordine aggiunto.');
  const icon = added > 0 ? '✅' : 'ℹ️';
  content().innerHTML = `
    <div class="state-empty">
      <div class="icon">${icon}</div>
      <div class="title">${text}</div>
    </div>
  `;
}

function renderNoResults(scanned, details) {
  const rows = (details || []).slice(0, 8).map(d =>
    `<div class="row">• ${d}</div>`
  ).join('');

  content().innerHTML = `
    <div class="result-empty">
      <div class="icon">🔍</div>
      <div class="title">Nessun nuovo ordine rilevato</div>
      <div class="sub">Scansionati: ${scanned || 0}</div>
    </div>
    ${rows ? `<div class="result-details">${rows}</div>` : ''}
    <div class="fallback-link" id="openAmazonOrdersBtn">Non trovi il tuo ordine? Apri ordini Amazon →</div>
  `;

  el('openAmazonOrdersBtn')?.addEventListener('click', () => {
    chrome.tabs.create({ url: OPEN_ORDERS_URL }).catch(() => { });
    window.close();
  });
}

function renderError(message, isLogin) {
  const icon = isLogin ? '🔐' : '❌';
  const title = isLogin ? 'Accesso Amazon richiesto' : 'Errore controllo ordini';
  const sub = isLogin
    ? 'Apri Amazon nel browser, effettua il login e riprova.'
    : (message || 'Errore sconosciuto');

  content().innerHTML = `
    <div class="state-empty">
      <div class="icon">${icon}</div>
      <div class="title">${title}</div>
      <div class="sub">${sub}</div>
    </div>
  `;
}

// ── Load orders ───────────────────────────────
async function loadOrders() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};
  renderOrders(orders);
}

// ── Init ──────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  loadOrders();

  // Listen for storage changes to enable live map updates
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[STORAGE_KEY]) {
      // Storage changed - reload orders and update map in real-time
      loadOrders();
    }
  });

  // Open Tracker
  el('openTracker').addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'openTracker' }).catch(() => { });
    window.close();
  });

  // Open Settings
  el('openSettings').addEventListener('click', () => {
    chrome.runtime.sendMessage({ action: 'openSettings' }).catch(() => {
      window.open(chrome.runtime.getURL('settings.html'), '_blank');
    });
    window.close();
  });

  // Check Open Orders
  el('checkOpenOrders').addEventListener('click', async () => {
    const checkBtn = el('checkOpenOrders');
    checkBtn.disabled = true;

    try {
      renderScanning();
      const result = await chrome.runtime.sendMessage({ action: 'checkOpenOrders' });

      if (!result?.success) {
        if (result?.loginRequired) {
          renderError(null, true);
        } else {
          renderError(result?.error);
        }
        return;
      }

      if (!result.found) {
        const details = (result.details || [])
          .slice(0, 8)
          .map(d => `${d.trackingId || d.url || 'ordine'} → ${d.result}${d.status ? ` (${d.status})` : ''}`);
        renderNoResults(result.scanned || 0, details);
        return;
      }

      renderCandidates(result.candidatePreview || [], result.scanned || 0);
    } catch (e) {
      renderError(e?.message || String(e));
    } finally {
      checkBtn.disabled = false;
    }
  });
});
