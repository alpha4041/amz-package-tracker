// Tracker Page JavaScript
// Manages order list, map display, and auto-refresh

let map = null;
let markers = {};
let selectedOrderId = null;
let countdownInterval = null;
let routeLayer = null;
let demoMode = false;

const STORAGE_KEY = 'trackedOrders';

// Initialize the page
document.addEventListener('DOMContentLoaded', () => {
  initMap();
  loadOrders();
  setupEventListeners();
  startAutoRefresh();

  // Notify background that UI is open
  chrome.runtime.sendMessage({ action: 'uiStateChanged', isOpen: true });

  // Handle page visibility/closure to notify background
  document.addEventListener('visibilitychange', () => {
    chrome.runtime.sendMessage({ action: 'uiStateChanged', isOpen: document.visibilityState === 'visible' });
  });

  window.addEventListener('pagehide', () => {
    chrome.runtime.sendMessage({ action: 'uiStateChanged', isOpen: false });
  });

  // Listen for updates from background script
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'orderAdded' || request.action === 'orderUpdated' || request.action === 'ordersUpdated') {
      loadOrders();
    } else if (request.action === 'selectOrder') {
      selectOrderById(request.trackingId);
      sendResponse({ success: true });
    }
  });

  // Listen for storage changes to enable live map updates
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[STORAGE_KEY]) {
      // Storage changed - reload orders to update map in real-time
      loadOrders();
    }
  });
});

// Initialize Leaflet map
function initMap() {
  map = L.map('map', {
    zoomControl: true,
    attributionControl: true
  }).setView([41.9028, 12.4964], 6); // Default to Italy

  // Standard OpenStreetMap tiles
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19
  }).addTo(map);
}

// Load orders from storage
async function loadOrders() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  renderOrdersList(orders);
  updateOrderCount(Object.keys(orders).length);

  const orderIds = Object.keys(orders);

  // Auto-select the most recent active order if nothing selected
  if (!selectedOrderId && orderIds.length > 0) {
    // Find most recently added active order
    const activeOrders = orderIds
      .map(id => orders[id])
      .filter(o => o.status !== 'DELIVERED')
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));

    if (activeOrders.length > 0) {
      selectedOrderId = activeOrders[0].trackingId;
    } else {
      // If all delivered, select the most recent one
      const sorted = orderIds
        .map(id => orders[id])
        .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      selectedOrderId = sorted[0].trackingId;
    }
  }

  // If we have a selected order, refresh its details
  if (selectedOrderId && orders[selectedOrderId]) {
    showOrderDetails(orders[selectedOrderId]);
    // Always preserve map view when updating an already-selected order (for live updates)
    updateMapForOrder(orders[selectedOrderId], true);
  }
}

// Render the orders list
function renderOrdersList(orders) {
  const ordersList = document.getElementById('ordersList');
  const emptyState = document.getElementById('emptyState');

  const orderIds = Object.keys(orders);

  if (orderIds.length === 0) {
    if (emptyState) {
      ordersList.innerHTML = '';
      ordersList.appendChild(emptyState);
      emptyState.style.display = 'flex';
    } else {
      ordersList.innerHTML = '<div class="empty-state"><p>Nessun ordine monitorato</p></div>';
    }
    return;
  }

  if (emptyState) {
    emptyState.style.display = 'none';
  }

  // Sort by status (delivering first, then transit, then delivered)
  const sortedOrders = orderIds
    .map(id => orders[id])
    .sort((a, b) => {
      const statusOrder = { 'IN_TRANSIT': 0, 'OUT_FOR_DELIVERY': 1, 'PICKED_UP': 1, 'NOT_READY': 2, 'DELIVERED': 3 };
      return (statusOrder[a.status] || 2) - (statusOrder[b.status] || 2);
    });

  // Group same-truck orders - show only one card per group
  const processedIds = new Set();
  const cardsToRender = [];

  for (const order of sortedOrders) {
    if (processedIds.has(order.trackingId)) continue;

    if (order.sameTruckWith && order.sameTruckWith.length > 0) {
      // This order is part of a group - create a grouped card
      const groupOrders = [order, ...order.sameTruckWith.map(id => orders[id]).filter(o => o)];
      groupOrders.forEach(o => processedIds.add(o.trackingId));
      cardsToRender.push(createGroupedOrderCard(groupOrders, orders));
    } else {
      // Single order - create normal card
      processedIds.add(order.trackingId);
      cardsToRender.push(createOrderCard(order));
    }
  }

  ordersList.innerHTML = cardsToRender.join('');


  // Add click listeners to order cards
  ordersList.querySelectorAll('.order-card').forEach(card => {
    card.addEventListener('click', () => {
      const orderId = card.dataset.orderId;
      selectOrder(orderId, orders);
    });
  });

  // Add click listeners to remove buttons
  ordersList.querySelectorAll('.btn-remove').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const orderId = btn.dataset.orderId;
      removeOrder(orderId);
    });
  });

  // Add click listeners to refresh buttons
  ordersList.querySelectorAll('.btn-refresh').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const orderId = btn.dataset.orderId;
      refreshSingleOrder(orderId);
    });
  });

  // Add click listeners for editable order names
  ordersList.querySelectorAll('.order-name.editable').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const orderId = el.dataset.orderId;
      renameOrder(orderId, orders[orderId]?.customName || '');
    });
  });

  // Add click listeners for expand buttons (grouped orders)
  ordersList.querySelectorAll('.btn-expand').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const groupIds = btn.dataset.groupIds.split(',');
      expandGroupedOrders(groupIds, orders);
    });
  });
}

// Temporarily expand a grouped order to show individual cards
function expandGroupedOrders(groupIds, allOrders) {
  const ordersList = document.getElementById('ordersList');

  // Find and replace the grouped card with individual cards
  const groupedCard = ordersList.querySelector(`[data-group-ids="${groupIds.join(',')}"]`);
  if (!groupedCard) return;

  // Create individual cards HTML
  const individualCards = groupIds.map(id => {
    const order = allOrders[id];
    if (!order) return '';
    return createOrderCard(order);
  }).join('');

  // Create a wrapper with collapse button
  const expandedWrapper = document.createElement('div');
  expandedWrapper.className = 'expanded-group';
  expandedWrapper.innerHTML = `
    <div class="expanded-group-header">
      <span>🚚 ${groupIds.length} pacchi espansi</span>
      <button class="btn-collapse" data-group-ids="${groupIds.join(',')}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="18 15 12 9 6 15"></polyline>
        </svg>
        Raggruppa
      </button>
    </div>
    ${individualCards}
  `;

  groupedCard.replaceWith(expandedWrapper);

  // Add collapse listener
  expandedWrapper.querySelector('.btn-collapse').addEventListener('click', () => {
    loadOrders(); // Reload to restore grouped view
  });

  // Re-attach event listeners to new cards
  expandedWrapper.querySelectorAll('.order-card').forEach(card => {
    card.addEventListener('click', () => {
      selectOrder(card.dataset.orderId, allOrders);
    });
  });

  expandedWrapper.querySelectorAll('.btn-remove').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeOrder(btn.dataset.orderId);
    });
  });

  expandedWrapper.querySelectorAll('.btn-refresh').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      refreshSingleOrder(btn.dataset.orderId);
    });
  });
}


// Create a GROUPED order card for multiple orders on the same truck
function createGroupedOrderCard(groupOrders, allOrders) {
  const primaryOrder = groupOrders[0]; // Use first order for status/distance
  const statusClass = getStatusClass(primaryOrder.status);
  const statusText = getStatusText(primaryOrder.status);
  const lastUpdate = primaryOrder.lastUpdate ? formatTime(primaryOrder.lastUpdate) : 'Mai aggiornato';

  // Build names list
  const orderNames = groupOrders.map(o => o.customName || o.productName || o.trackingId);
  const orderIds = groupOrders.map(o => o.trackingId);

  // Distance text
  let stopsText = 'In attesa di dati...';
  if (primaryOrder.status === 'PENDING_PICKUP' || primaryOrder.status === 'NOT_READY') {
    stopsText = 'In attesa del corriere';
  } else if (primaryOrder.distanceKm !== undefined && primaryOrder.distanceKm !== null) {
    stopsText = `${primaryOrder.distanceKm} km di distanza`;
  }

  return `
    <div class="order-card order-card-grouped ${selectedOrderId === primaryOrder.trackingId ? 'active' : ''}" 
         data-order-id="${primaryOrder.trackingId}" 
         data-group-ids="${orderIds.join(',')}">
      <div class="grouped-header">
        <div class="grouped-icon">🚚</div>
        <div class="grouped-info">
          <div class="grouped-title">${groupOrders.length} pacchi sullo stesso camion</div>
          <div class="grouped-names">
            ${orderNames.map(name => `<div class="grouped-name-item">📦 ${name}</div>`).join('')}
          </div>
        </div>
        <span class="order-status ${statusClass}">${statusText}</span>
      </div>

      <div class="order-info">
        <div class="order-stops">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
            <circle cx="12" cy="10" r="3"></circle>
          </svg>
          <span>${stopsText}</span>
        </div>
        <span class="order-time">Ultimo aggiornamento: ${lastUpdate}</span>
      </div>
      <div class="order-actions">
        <button class="btn-icon btn-expand" data-group-ids="${orderIds.join(',')}" title="Espandi gruppo">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <button class="btn-icon btn-refresh" data-order-id="${primaryOrder.trackingId}" title="Aggiorna">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M23 4v6h-6"></path>
            <path d="M1 20v-6h6"></path>
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
          </svg>
        </button>
      </div>
    </div>
  `;
}

// Create an order card HTML

function createOrderCard(order) {
  const statusClass = getStatusClass(order.status);
  const statusText = getStatusText(order.status);
  const lastUpdate = order.lastUpdate ? formatTime(order.lastUpdate) : 'Mai aggiornato';
  const productName = order.productName || null;
  const displayName = order.customName || productName || order.trackingId;
  const useProductClamp = !order.customName && !!productName;

  // Handle distance text based on status (fermate rimanenti nascoste dalla UX)
  let stopsText = 'In attesa di dati...';
  if (order.status === 'PENDING_PICKUP' || order.status === 'NOT_READY') {
    stopsText = 'In attesa del corriere';
  } else if (order.distanceKm !== undefined && order.distanceKm !== null) {
    stopsText = `${order.distanceKm} km di distanza`;
  }

  return `
    <div class="order-card ${selectedOrderId === order.trackingId ? 'active' : ''}" data-order-id="${order.trackingId}">
      <div class="order-header">
        <div class="order-name-container">
          <div class="order-name-wrapper">
            <span class="order-name editable ${useProductClamp ? 'product-name' : ''}" data-order-id="${order.trackingId}" title="Clicca per rinominare">${displayName}</span>
            <svg class="edit-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
            </svg>
          </div>
          ${displayName !== order.trackingId ? `<span class="order-id-small">${order.trackingId}</span>` : ''}
        </div>
      </div>
      <div class="order-info">
        <div class="order-info-content">
          <div class="order-stops">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
              <circle cx="12" cy="10" r="3"></circle>
            </svg>
            <span>${stopsText}</span>
          </div>
          <span class="order-time">Ultimo aggiornamento: ${lastUpdate}</span>
        </div>
        ${order.productImage ? `<img class="order-product-image" src="${order.productImage}" alt="" onerror="this.style.display='none'">` : ''}
      </div>
      <div class="order-actions">
        <button class="btn-icon btn-remove" data-order-id="${order.trackingId}" title="Rimuovi">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
          </svg>
        </button>
        <button class="btn-icon btn-refresh" data-order-id="${order.trackingId}" title="Aggiorna">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M23 4v6h-6"></path>
            <path d="M1 20v-6h6"></path>
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
          </svg>
        </button>
        <span class="order-status ${statusClass} order-status-inline">${statusText}</span>
      </div>
    </div>
  `;
}


// Get status CSS class
function getStatusClass(status) {
  switch (status) {
    case 'OUT_FOR_DELIVERY':
    case 'IN_TRANSIT':
    case 'PICKED_UP':
    case 'SKIPPED_STOP':
      return 'status-delivering';
    case 'DELIVERED':
      return 'status-delivered';
    case 'NOT_READY':
    case 'PENDING_PICKUP':
      return 'status-waiting';
    case 'SESSION_EXPIRED':
      return 'status-error';
    default:
      return 'status-transit';
  }
}

// Get status display text
function getStatusText(status) {
  switch (status) {
    case 'OUT_FOR_DELIVERY':
      return 'IN CONSEGNA';
    case 'IN_TRANSIT':
      return 'IN TRANSITO';
    case 'PICKED_UP':
      return 'RITIRATO';
    case 'SKIPPED_STOP':
      return 'IN TRANSITO';
    case 'PENDING_PICKUP':
      return 'IN ATTESA DI RITIRO';
    case 'DELIVERED':
      return 'CONSEGNATO';
    case 'NOT_READY':
      return 'IN ARRIVO ALLA FILIALE';
    case 'PENDING':
      return 'IN ATTESA';
    case 'UNKNOWN':
      return 'NON AMAZON LOGISTICS';
    case 'SESSION_EXPIRED':
      return 'SESSIONE SCADUTA';
    default:
      return status || 'Sconosciuto';
  }
}

// Format timestamp
function formatTime(timestamp) {
  const date = new Date(timestamp);
  return date.toLocaleString('it-IT', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

// Select an order
async function selectOrder(orderId, orders) {
  selectedOrderId = orderId;

  // Update UI
  document.querySelectorAll('.order-card').forEach(card => {
    card.classList.toggle('active', card.dataset.orderId === orderId);
  });

  const order = orders ? orders[orderId] : null;
  if (!order) {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const allOrders = data[STORAGE_KEY] || {};
    if (allOrders[orderId]) {
      showOrderDetails(allOrders[orderId]);
      updateMapForOrder(allOrders[orderId]);
    }
  } else {
    showOrderDetails(order);
    updateMapForOrder(order);
  }
}

// Select order by ID (used for messages)
async function selectOrderById(orderId) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};
  if (orders[orderId]) {
    selectOrder(orderId, orders);
  }
}

// Show order details in the overlay
function showOrderDetails(order) {
  const detailsTitle = document.getElementById('detailsTitle');
  const detailsContent = document.getElementById('detailsContent');

  detailsTitle.textContent = order.customName
    ? `${order.customName} (${order.trackingId})`
    : `Tracking: ${order.trackingId}`;

  if (order.status === 'NOT_READY') {
    detailsContent.innerHTML = `
      <p class="details-placeholder">📦 Ordine non ancora in consegna.<br>Il tracking GPS si attiverà quando il corriere partirà.</p>
    `;
    return;
  }

  if (order.status === 'DELIVERED') {
    detailsContent.innerHTML = `
      <div class="detail-row">
        <span class="detail-label">Stato</span>
        <span class="detail-value highlight">✅ Consegnato!</span>
      </div>
      <div class="detail-row">
        <span class="detail-label">Consegnato il</span>
        <span class="detail-value">${order.lastUpdate ? formatTime(order.lastUpdate) : 'N/A'}</span>
      </div>
    `;
    return;
  }

  if (order.status === 'SESSION_EXPIRED') {
    detailsContent.innerHTML = `
      <div class="detail-row">
        <span class="detail-label">Stato</span>
        <span class="detail-value" style="color: #ef4444;">⚠️ Problema di sessione (Amazon)</span>
      </div>
      <div class="detail-row">
        <span class="detail-label">Dettagli</span>
        <span class="detail-value" style="font-size: 0.85rem;">${order.errorMsg || 'Sessione Amazon scaduta. Rimuovi e riaggiungi la spedizione.'}</span>
      </div>
      <div class="detail-row">
        <span class="detail-label">Ultimo aggiornamento</span>
        <span class="detail-value">${order.lastUpdate ? formatTime(order.lastUpdate) : 'N/A'}</span>
      </div>
    `;
    return;
  }

  const isPendingPickup = order.status === 'PENDING_PICKUP' || order.status === 'NOT_READY';
  const hasDistance = order.distanceKm !== undefined && order.distanceKm !== null && !isPendingPickup;
  // hasStops rimossa - fermate rimanenti nascoste dalla UX

  detailsContent.innerHTML = `
    <div class="detail-row">
      <span class="detail-label">Stato</span>
      <span class="detail-value">${getStatusText(order.status)}</span>
    </div>
    ${hasDistance ? `
    <div class="detail-row clickable" id="toggleRoute" title="Clicca per vedere il percorso sulla mappa">
      <span class="detail-label">Distanza stradale (OSRM)</span>
      <span class="detail-value highlight">${order.distanceKm} km <span style="font-size: 0.9rem;">🗺️</span></span>
    </div>
    <div style="font-size: 0.7rem; color: var(--text-muted); text-align: right; margin-top: -0.4rem; margin-bottom: 0.4rem;">
      👆 Clicca per mostrare il percorso stradale
    </div>
    ` : ''}

    <div class="detail-row">
      <span class="detail-label">Ultimo aggiornamento</span>
      <span class="detail-value">${order.lastUpdate ? formatTime(order.lastUpdate) : 'N/A'}</span>
    </div>
    ${order.courierLat && order.courierLon ? `
    <div class="detail-row">
      <span class="detail-label">Posizione corriere</span>
      <span class="detail-value" style="font-size:0.75rem;">${order.courierLat.toFixed(4)}, ${order.courierLon.toFixed(4)}</span>
    </div>
    ` : ''}
    `;

  // Add click listener for route toggle
  const toggleBtn = document.getElementById('toggleRoute');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      toggleRouteOnMap(order);
    });
  }
}

// Toggle route line on map
function toggleRouteOnMap(order) {
  if (routeLayer) {
    routeLayer.remove();
    routeLayer = null;
  } else {
    showRouteOnMap(order);
  }
}

// Ensure route is shown and map fitted
function showRouteOnMap(order, forScreenshot = false) {
  if (routeLayer) {
    routeLayer.remove();
    routeLayer = null;
  }

  if (order.routePolyline) {
    routeLayer = L.geoJSON(order.routePolyline, {
      style: {
        color: '#00f2ff', // Cyan Neon
        weight: 10,
        opacity: 0.9,
      },
      onEachFeature: (feature, layer) => {
        // Set classes for glow and animation
        if (layer.setStyle) {
          layer.options.className = 'route-line route-line-main';
        }
      }
    }).addTo(map);

    // Absolute Minimum Padding: 2px for everyone
    const p = 2;
    // For interactive use, we leave just enough space for the overlay at the bottom
    const bp = forScreenshot ? 2 : 80;

    map.fitBounds(routeLayer.getBounds(), {
      padding: [p, p],
      paddingBottomRight: [p, bp],
      maxZoom: 18,
      animate: !forScreenshot
    });
  }
}

// Update map for selected order
function updateMapForOrder(order, preserveView = false) {
  // Save current map state if we want to preserve it
  let savedCenter = null;
  let savedZoom = null;
  if (preserveView && map) {
    savedCenter = map.getCenter();
    savedZoom = map.getZoom();
  }

  // Clear ALL existing markers (not just this order's markers)
  Object.keys(markers).forEach(trackingId => {
    if (markers[trackingId]) {
      markers[trackingId].forEach(m => m.remove());
    }
  });
  markers = {}; // Reset markers object
  markers[order.trackingId] = [];

  // Clear existing route if any
  if (routeLayer) {
    routeLayer.remove();
    routeLayer = null;
  }

  if (!order.courierLat || !order.courierLon) {
    // No GPS data yet, show destination if available
    if (order.destLat && order.destLon) {
      const destMarker = L.marker([order.destLat, order.destLon], {
        icon: createCustomIcon('destination')
      }).addTo(map).bindPopup('🏠 Destinazione');
      markers[order.trackingId].push(destMarker);
      if (!preserveView) {
        map.setView([order.destLat, order.destLon], 15);
      }
    }
    
    // Restore view if needed
    if (preserveView && savedCenter && savedZoom) {
      map.setView(savedCenter, savedZoom);
    }
    return;
  }

  // Courier marker
  const courierMarker = L.marker([order.courierLat, order.courierLon], {
    icon: createCustomIcon('courier')
  }).addTo(map).bindPopup('🚚 Corriere');
  markers[order.trackingId].push(courierMarker);

  // Destination marker
  if (order.destLat && order.destLon) {
    const destMarker = L.marker([order.destLat, order.destLon], {
      icon: createCustomIcon('destination')
    }).addTo(map).bindPopup('🏠 Destinazione');
    markers[order.trackingId].push(destMarker);

    if (!preserveView) {
      // Fit bounds to show both markers with extra padding at bottom for overlay
      const bounds = L.latLngBounds([
        [order.courierLat, order.courierLon],
        [order.destLat, order.destLon]
      ]);
      map.fitBounds(bounds, {
        paddingTopLeft: [50, 50],
        paddingBottomRight: [50, 200] // Extra padding at bottom for details overlay
      });
    }
  } else {
    if (!preserveView) {
      // Center on courier with offset for overlay
      map.setView([order.courierLat, order.courierLon], 15);
      // Pan up slightly to account for bottom overlay
      map.panBy([0, -80]);
    }
  }

  // Restore view if needed
  if (preserveView && savedCenter && savedZoom) {
    map.setView(savedCenter, savedZoom);
  }
}

// Create custom map icons
function createCustomIcon(type) {
  if (type === 'courier') {
    // Bigger, pulsing courier icon
    return L.divIcon({
      className: 'courier-marker',
      html: `
        <div class="courier-marker-container">
          <div class="courier-pulse"></div>
          <div class="courier-icon">🚚</div>
        </div>
      `,
      iconSize: [60, 60],
      iconAnchor: [30, 30]
    });
  } else {
    // Destination icon
    return L.divIcon({
      className: 'dest-marker',
      html: `<div style="
        background: #22c55e;
        width: 40px;
        height: 40px;
        border-radius: 50%;
        border: 3px solid white;
        box-shadow: 0 3px 12px rgba(0,0,0,0.3);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 20px;
      ">🏠</div>`,
      iconSize: [40, 40],
      iconAnchor: [20, 20]
    });
  }
}

// Update order count badge
function updateOrderCount(count) {
  document.getElementById('orderCount').textContent = count;
}

// Remove an order
async function removeOrder(orderId) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  // Before removing, clean up group references
  const removedOrder = orders[orderId];
  if (removedOrder && removedOrder.sameTruckWith) {
    for (const otherId of removedOrder.sameTruckWith) {
      const otherOrder = orders[otherId];
      if (otherOrder && otherOrder.sameTruckWith) {
        // Remove this order from the other's group
        otherOrder.sameTruckWith = otherOrder.sameTruckWith.filter(id => id !== orderId);

        // If only 0 left, remove the sameTruckWith property entirely (becomes single)
        if (otherOrder.sameTruckWith.length === 0) {
          delete otherOrder.sameTruckWith;
        }
      }
    }
  }

  delete orders[orderId];

  await chrome.storage.local.set({ [STORAGE_KEY]: orders });

  // Clear markers
  if (markers[orderId]) {
    markers[orderId].forEach(m => m.remove());
    delete markers[orderId];
  }

  // Clear selection if this was selected
  if (selectedOrderId === orderId) {
    selectedOrderId = null;
    document.getElementById('detailsTitle').textContent = 'Seleziona un ordine';
    document.getElementById('detailsContent').innerHTML = '<p class="details-placeholder">Clicca su un ordine dalla lista per vedere i dettagli</p>';
  }

  loadOrders();
}


// Rename an order (inline edit)
function renameOrder(orderId, currentName) {
  const el = document.querySelector(`.order-name[data-order-id="${orderId}"]`);
  if (!el || el.contentEditable === 'true') return; // Already editing

  const originalText = el.textContent;
  el.contentEditable = 'true';
  el.classList.add('editing');
  el.focus();

  // Select all text
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);

  const saveEdit = async () => {
    el.contentEditable = 'false';
    el.classList.remove('editing');

    const newName = el.textContent.trim();

    const data = await chrome.storage.local.get(STORAGE_KEY);
    const orders = data[STORAGE_KEY] || {};

    if (orders[orderId]) {
      if (newName === '' || newName === orderId) {
        delete orders[orderId].customName;
      } else {
        orders[orderId].customName = newName;
      }
      await chrome.storage.local.set({ [STORAGE_KEY]: orders });
      loadOrders();
    }
  };

  const cancelEdit = () => {
    el.contentEditable = 'false';
    el.classList.remove('editing');
    el.textContent = originalText;
  };

  el.addEventListener('blur', saveEdit, { once: true });

  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      el.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      el.removeEventListener('blur', saveEdit);
      cancelEdit();
    }
  });
}

// Clear all delivered orders
async function clearDeliveredOrders() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  const updatedOrders = {};
  Object.keys(orders).forEach(id => {
    if (orders[id].status !== 'DELIVERED') {
      updatedOrders[id] = orders[id];
    } else {
      // Clear markers for delivered orders
      if (markers[id]) {
        markers[id].forEach(m => m.remove());
        delete markers[id];
      }
    }
  });

  await chrome.storage.local.set({ [STORAGE_KEY]: updatedOrders });
  loadOrders();
}

// Refresh a single order
async function refreshSingleOrder(orderId) {
  // Visual feedback: find the button and add spinning class to its SVG icon
  const btn = document.querySelector(`.btn-refresh[data-order-id="${orderId}"]`);
  const svg = btn ? btn.querySelector('svg') : null;
  if (svg) svg.classList.add('spinning');

  // Send message to background to refresh order (handles both real and demo)
  chrome.runtime.sendMessage({
    action: 'refreshOrder',
    trackingId: orderId,
    isManual: true
  }).then((response) => {
    console.log('[Tracker] Single refresh response:', response);
    // Give a tiny bit of time for the animation to be seen
    setTimeout(() => {
      if (svg) svg.classList.remove('spinning');
    }, 500);
  }).catch(() => {
    if (svg) svg.classList.remove('spinning');
    console.log('[Tracker] Background not ready or connection lost');
  });
}

// Start auto-refresh (now synced with background alarm)
function startAutoRefresh() {
  if (countdownInterval) clearInterval(countdownInterval);

  // Update countdown display by querying the background alarm
  countdownInterval = setInterval(async () => {
    try {
      const alarm = await chrome.alarms.get('background_refresh_alarm');
      const countdownEl = document.getElementById('refreshCountdown');

      if (!alarm) {
        countdownEl.textContent = 'Auto-refresh in pausa';
        return;
      }

      const remainingMs = alarm.scheduledTime - Date.now();
      const secondsTotal = Math.max(0, Math.floor(remainingMs / 1000));

      const minutes = Math.floor(secondsTotal / 60);
      const seconds = secondsTotal % 60;
      const timeText = minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;

      // If we are very close to zero, show a message
      if (secondsTotal === 0) {
        countdownEl.textContent = 'Aggiornamento in corso...';
      } else {
        countdownEl.textContent = `Aggiornamento tra ${timeText}`;
      }
    } catch (e) {
      console.error('[Tracker] Error syncing alarm:', e);
    }
  }, 1000);
}


// Refresh all orders
async function refreshAllOrders(isManual = false) {
  console.log('[Tracker] Sending refresh request to background...', isManual ? '(manual)' : '(auto)');

  // Refresh via background (handles both real and demo orders)
  chrome.runtime.sendMessage({
    action: 'refreshAllOrders',
    isManual: isManual
  }).then((response) => {
    console.log('[Tracker] Refresh all response:', response);
    // Reload orders from storage after refresh
    loadOrders();
  }).catch(() => {
    console.log('[Tracker] Background not ready or connection lost');
  });
}

// Setup event listeners
function setupEventListeners() {
  // Clear delivered button
  document.getElementById('clearDelivered').addEventListener('click', clearDeliveredOrders);

  // Close details button
  document.getElementById('closeDetails').addEventListener('click', () => {
    selectedOrderId = null;
    document.querySelectorAll('.order-card').forEach(card => card.classList.remove('active'));
    document.getElementById('detailsTitle').textContent = 'Seleziona un ordine';
    document.getElementById('detailsContent').innerHTML = '<p class="details-placeholder">Clicca su un ordine dalla lista per vedere i dettagli</p>';
  });

  // Telegram test button - capture map and send with status
  document.getElementById('sendTelegramStatus').addEventListener('click', async () => {
    const btn = document.getElementById('sendTelegramStatus');
    const originalText = btn.innerHTML;
    btn.innerHTML = '📤 Invio...';
    btn.disabled = true;

    try {
      // Use the background script's sendStatusUpdate which generates maps automatically
      const response = await chrome.runtime.sendMessage({
        action: 'sendTelegramStatus'
      });

      if (response && response.success) {
        btn.innerHTML = '✅ Inviato!';
      } else {
        btn.innerHTML = '❌ Errore';
        console.error('Telegram send error:', response?.error);
      }

      setTimeout(() => { btn.innerHTML = originalText; btn.disabled = false; }, 2000);
    } catch (err) {
      btn.innerHTML = '❌ Errore';
      setTimeout(() => { btn.innerHTML = originalText; btn.disabled = false; }, 2000);
      console.error('Telegram error:', err);
    }
  });


  // Settings button
  document.getElementById('openSettings').addEventListener('click', () => {
    // Navigate in the same tab instead of opening a new one
    window.location.href = chrome.runtime.getURL('settings.html');
  });

  // Demo button - add a demo order for testing
  document.getElementById('addDemoOrder').addEventListener('click', async () => {
    const btn = document.getElementById('addDemoOrder');
    const originalText = btn.innerHTML;
    btn.innerHTML = '➕ Aggiunta...';
    btn.disabled = true;

    try {
      await addDemoOrder();
      btn.innerHTML = '✅ Aggiunto!';
      setTimeout(() => { btn.innerHTML = originalText; btn.disabled = false; }, 1500);
    } catch (err) {
      btn.innerHTML = '❌ Errore';
      setTimeout(() => { btn.innerHTML = originalText; btn.disabled = false; }, 1500);
      console.error('Demo error:', err);
    }
  });
}

// Add a demo order for testing
async function addDemoOrder() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  // Check if there's a demo created in the last 5 seconds - if so, clone it
  // This allows creating multiple demos that move together (same truck simulation)
  const recentDemo = Object.values(orders).find(o =>
    o.isDemo &&
    o.addedAt &&
    (Date.now() - o.addedAt) < 5000 &&
    !o.demoCloneOf  // Find the original, not another clone
  );


  if (recentDemo) {
    console.log('[Demo] Found recent demo, cloning route and positions...');

    // Clone the demo with same route but different ID
    const clonedDemo = {
      ...recentDemo,
      trackingId: 'DEMO' + Date.now(),
      addedAt: Date.now(),
      lastUpdate: new Date().toISOString(),
      // Link to the original demo for synchronized advancement
      demoCloneOf: recentDemo.trackingId
    };

    orders[clonedDemo.trackingId] = clonedDemo;
    await chrome.storage.local.set({ [STORAGE_KEY]: orders });

    demoMode = true;
    loadOrders();
    chrome.runtime.sendMessage({ action: 'orderAdded', order: clonedDemo }).catch(() => { });
    return;
  }


  // Random starting positions around Italy (major cities)
  const startPositions = [
    { lat: 45.4642, lon: 9.1900, city: 'Milano' },
    { lat: 41.9028, lon: 12.4964, city: 'Roma' },
    { lat: 45.4408, lon: 12.3155, city: 'Venezia' },
    { lat: 43.7696, lon: 11.2558, city: 'Firenze' },
    { lat: 40.8518, lon: 14.2681, city: 'Napoli' },
    { lat: 45.0703, lon: 7.6869, city: 'Torino' },
    { lat: 44.4056, lon: 8.9463, city: 'Genova' },
    { lat: 44.4949, lon: 11.3426, city: 'Bologna' }
  ];

  let routePoints = [];
  let realDistanceKm = 3.8;
  let randomStart, destLat, destLon;
  let attempts = 0;
  const maxAttempts = 10;

  // Retry until we find valid road coordinates
  while (attempts < maxAttempts) {
    attempts++;

    randomStart = startPositions[Math.floor(Math.random() * startPositions.length)];

    // Destination is 3-5 km away in a random direction
    const distance = 0.03 + Math.random() * 0.02; // ~3-5 km
    const angle = Math.random() * 2 * Math.PI;
    destLat = randomStart.lat + distance * Math.cos(angle);
    destLon = randomStart.lon + distance * Math.sin(angle);

    console.log(`[Demo] Attempt ${attempts}: Trying route from ${randomStart.city}...`);

    // Try to get real road route from OSRM via background script
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'getRoadDistance',
        lat1: randomStart.lat,
        lon1: randomStart.lon,
        lat2: destLat,
        lon2: destLon
      });

      if (response && response.success && response.polyline) {
        // OSRM succeeded - but check if it had to snap coordinates too far
        const fullRoute = response.polyline.coordinates || [];

        if (fullRoute.length > 0) {
          // Check if start and end points are close to what we requested
          const startPoint = fullRoute[0];
          const endPoint = fullRoute[fullRoute.length - 1];

          // Calculate distance between requested and actual points (Haversine)
          const startDist = Math.sqrt(
            Math.pow((startPoint[1] - randomStart.lat) * 111, 2) +
            Math.pow((startPoint[0] - randomStart.lon) * 111 * Math.cos(randomStart.lat * Math.PI / 180), 2)
          );
          const endDist = Math.sqrt(
            Math.pow((endPoint[1] - destLat) * 111, 2) +
            Math.pow((endPoint[0] - destLon) * 111 * Math.cos(destLat * Math.PI / 180), 2)
          );

          // If OSRM had to snap more than 200m, coordinates were probably in water/buildings
          if (startDist > 0.2 || endDist > 0.2) {
            console.log(`[Demo] ❌ Coordinates too far from roads (start: ${startDist.toFixed(2)}km, end: ${endDist.toFixed(2)}km), retrying...`);
            continue; // Try again
          }
        }

        // Coordinates are valid and on roads!
        realDistanceKm = response.distance || 3.8;

        if (fullRoute.length > 8) {
          // Sample 8 points evenly from the full route
          const step = (fullRoute.length - 1) / 7;
          for (let i = 0; i < 8; i++) {
            const idx = Math.round(i * step);
            routePoints.push(fullRoute[Math.min(idx, fullRoute.length - 1)]);
          }
        } else {
          routePoints = fullRoute;
        }

        console.log(`[Demo] ✅ Valid route found! Distance: ${realDistanceKm} km, Points: ${routePoints.length}`);
        break; // Success! Exit the retry loop
      } else {
        console.log(`[Demo] ❌ OSRM failed for this location, retrying...`);
      }
    } catch (err) {
      console.log(`[Demo] ❌ Error: ${err.message}, retrying...`);
    }
  }

  // If all attempts failed, use fallback (should rarely happen)
  if (routePoints.length === 0) {
    console.log('[Demo] ⚠️ All attempts failed, using fallback route');
    randomStart = startPositions[0]; // Use Milano as fallback
    const distance = 0.03;
    const angle = Math.random() * 2 * Math.PI;
    destLat = randomStart.lat + distance * Math.cos(angle);
    destLon = randomStart.lon + distance * Math.sin(angle);

    // Create fake route points
    const numPoints = 8;
    for (let i = 0; i < numPoints; i++) {
      const t = i / (numPoints - 1);
      const variation = (Math.random() - 0.5) * 0.003;
      routePoints.push([
        randomStart.lon + (destLon - randomStart.lon) * t + variation,
        randomStart.lat + (destLat - randomStart.lat) * t + variation
      ]);
    }
  }

  // Add a point at ~150m from destination (before the final point)
  if (routePoints.length > 2) {
    const lastPoint = routePoints[routePoints.length - 1];
    const angle150m = Math.random() * 2 * Math.PI;
    const offset150m = 0.0013; // ~150m
    const point150m = [
      lastPoint[0] - offset150m * Math.cos(angle150m),
      lastPoint[1] - offset150m * Math.sin(angle150m)
    ];
    routePoints.splice(routePoints.length - 1, 0, point150m);
  }

  console.log('[Demo] Final route with', routePoints.length, 'points');

  // Demo order starts in PENDING_PICKUP state (waiting for courier to pick it up)
  const demoOrder = {
    trackingId: 'DEMO' + Date.now(),
    status: 'PENDING_PICKUP', // Inizia in attesa di ritiro
    courierLat: null, // GPS non disponibile finché non viene ritirato
    courierLon: null,
    destLat: destLat,
    destLon: destLon,
    stopsRemaining: null, // Non ancora disponibile
    distanceKm: null, // Non ancora disponibile
    demoTotalDistanceKm: realDistanceKm,
    demoStartLat: randomStart.lat, // Salviamo la posizione di partenza
    demoStartLon: randomStart.lon,
    lastUpdate: new Date().toISOString(),
    addedAt: Date.now(),
    domain: 'www.amazon.it',
    csrfToken: 'demo-token',
    isDemo: true,
    demoStep: -1, // -1 = in attesa di ritiro, 0+ = in consegna
    demoTotalSteps: routePoints.length - 1,
    demoRoutePoints: routePoints,
    routePolyline: null // Nessun percorso finché non viene ritirato
  };

  orders[demoOrder.trackingId] = demoOrder;
  await chrome.storage.local.set({ [STORAGE_KEY]: orders });

  demoMode = true;
  loadOrders();

  // Trigger background refresh and long polling for the new demo order
  chrome.runtime.sendMessage({ action: 'orderAdded', order: demoOrder }).catch(() => { });
}


// Advance demo orders (called on refresh)
async function advanceDemoOrders() {
  // Demo advancement is now handled entirely by background.js
  // to avoid double-advancing when both background refresh and page refresh run
  console.log('[Demo] Skipping page-side advancement - handled by background');
  return;
}

// Cleanup on page unload
window.addEventListener('unload', () => {
  if (countdownInterval) clearInterval(countdownInterval);
});



