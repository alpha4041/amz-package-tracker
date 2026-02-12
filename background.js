// Background Service Worker for Amazon Package Tracker
// Handles context menu, order tracking, API calls, and Telegram notifications

const STORAGE_KEY = 'trackedOrders';
const TELEGRAM_STORAGE_KEY = 'telegramSettings';
const NOTIFIED_KEY = 'notifiedOrders'; // Track which orders we've already notified about

let backgroundRefreshActive = false; // Flag for background order refresh
let telegramPollingActive = false; // Flag to prevent multiple concurrent telegram polls
let telegramNeedsFlush = true; // Flag to flush accumulated messages only once when restarting
let isTrackerOpen = false; // Track if tracker UI is currently open

const BACKGROUND_REFRESH_INTERVAL = 30000; // 30 seconds for active deliveries
const PENDING_REFRESH_INTERVAL = 180000; // 3 minutes for pending/not-ready orders
const HEARTBEAT_INTERVAL = 25000; // 25 seconds - unified heartbeat for Telegram + refresh
const TELEGRAM_HEALTH_KEY = 'telegramHealth'; // Track Telegram long poll health
const DEBUG_LOG_KEY = 'debugLog';
const DEBUG_LOG_ENABLED_KEY = 'debugLogEnabled';

// Debug logging function - only logs if enabled
async function debugLog(event, type = 'info') {
  try {
    const data = await chrome.storage.local.get(DEBUG_LOG_ENABLED_KEY);
    if (!data[DEBUG_LOG_ENABLED_KEY]) return;

    const logsData = await chrome.storage.local.get(DEBUG_LOG_KEY);
    const logs = logsData[DEBUG_LOG_KEY] || [];

    logs.push({ time: Date.now(), event, type });

    // Keep only last 100 entries
    if (logs.length > 100) logs.shift();

    await chrome.storage.local.set({ [DEBUG_LOG_KEY]: logs });
  } catch (e) {
    // Silently fail
  }
}

// Status categories for determining refresh interval
const ACTIVE_STATUSES = ['OUT_FOR_DELIVERY', 'IN_TRANSIT', 'PICKED_UP', 'SKIPPED_STOP'];
const PENDING_STATUSES = ['NOT_READY', 'PENDING_PICKUP'];
const COMPLETED_STATUSES = ['DELIVERED', 'UNKNOWN'];
const LAST_REFRESH_KEY = 'lastAmazonRefreshTime';
const LAST_SILENT_REFRESH_DATE_KEY = 'lastSilentRefreshDate'; // Track daily silent refresh
const ORDER_GROUPS_KEY = 'orderGroups'; // Track orders that are on the same truck

// Deep refresh (token refresh) - runs unconditionally every X ms if online
const DEEP_REFRESH_INTERVAL = 900000; // 15 minutes
const LAST_DEEP_REFRESH_KEY = 'lastDeepRefreshTime';


// Alarm name for keepalive
const REFRESH_ALARM = 'background_refresh_alarm';

const AMAZON_DOMAINS = [
  'www.amazon.com', 'www.amazon.co.uk', 'www.amazon.ca', 'www.amazon.de',
  'www.amazon.es', 'www.amazon.fr', 'www.amazon.it', 'track.amazon.it',
  'www.amazon.co.jp', 'www.amazon.in', 'www.amazon.cn', 'www.amazon.com.sg',
  'www.amazon.com.mx', 'www.amazon.ae', 'www.amazon.com.br', 'www.amazon.nl',
  'www.amazon.com.au', 'www.amazon.com.tr', 'www.amazon.sa', 'www.amazon.se',
  'www.amazon.pl', 'www.amazon.com.be', 'www.amazon.eg', 'www.amazon.co'
];
const OPEN_ORDERS_URL = 'https://www.amazon.it/gp/your-account/order-history/';
const OPEN_ORDERS_PENDING_KEY = 'pendingOpenOrderCandidates';

function normalizeOrderStatus(status) {
  if (status === 'SKIPPED_STOP') return 'IN_TRANSIT';
  return status || 'UNKNOWN';
}

function getOrderUrlIdentity(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const p = u.searchParams;
    const orderId = p.get('orderId') || p.get('orderID') || '';
    const itemId = p.get('itemId') || '';
    const shipmentId = p.get('shipmentId') || '';
    const packageIndex = p.get('packageIndex') || '';
    if (!orderId && !itemId && !shipmentId) return null;
    return `${orderId}|${itemId}|${shipmentId}|${packageIndex}`;
  } catch (_) {
    return null;
  }
}

function isOrderAlreadyTracked(orderInfo, orders) {
  if (!orderInfo) return true;
  if (orderInfo.trackingId && orders[orderInfo.trackingId]) return true;

  const candidateIdentity = getOrderUrlIdentity(orderInfo.url);
  if (!candidateIdentity) return false;

  return Object.values(orders).some((o) => {
    if (!o || !o.sourceUrl) return false;
    return getOrderUrlIdentity(o.sourceUrl) === candidateIdentity;
  });
}

function decodeHtmlEntities(value) {
  if (!value) return value;
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

async function getSessionCookiesByDomain(domain) {
  const cookies = await chrome.cookies.getAll({ url: `https://${domain}` });
  return cookies.reduce((acc, cookie) => {
    acc[cookie.name] = cookie.value;
    return acc;
  }, {});
}

async function fetchHtmlWithCookies(url) {
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    credentials: 'include',
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7'
    }
  });
  const html = await res.text();
  return { html, finalUrl: res.url || url, status: res.status, ok: res.ok };
}

async function getOpenOrderTrackUrlsFromDomInHiddenTab() {
  let tabId = null;
  const entriesByUrl = new Map();

  const waitComplete = (id, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error('dom_scan_timeout'));
    }, timeoutMs);

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId !== id) return;
      if (changeInfo.status === 'complete') {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
  });

  const domScanOnce = async (id) => {
    const injected = await chrome.scripting.executeScript({
      target: { tabId: id },
      world: 'MAIN',
      func: () => {
        const abs = (u) => {
          try { return new URL(u, location.origin).toString(); } catch (_) { return null; }
        };
        const cleanText = (v) => (v ? String(v).replace(/\s+/g, ' ').trim() : '');
        const byUrl = new Map();
        let selectorHits = 0;
        let fallbackHits = 0;

        document.querySelectorAll('a[href*="/gp/your-account/ship-track"]').forEach((a) => {
          selectorHits++;
          const u = abs(a.getAttribute('href'));
          if (!u) return;

          const shipmentScope =
            a.closest('.delivery-box') ||
            a.closest('.a-fixed-right-grid') ||
            a.closest('.order-card') ||
            document;
          const titleEl = shipmentScope.querySelector('.yohtmlc-product-title a');
          const imgEl = shipmentScope.querySelector('.product-image img');
          const productName = cleanText(titleEl?.textContent || imgEl?.getAttribute('alt') || '');
          const productImage = imgEl?.getAttribute('src') || imgEl?.getAttribute('data-a-hires') || imgEl?.getAttribute('data-src') || '';
          byUrl.set(u, {
            url: u,
            productName: productName || null,
            productImage: productImage || null
          });
        });

        if (byUrl.size === 0) {
          document.querySelectorAll('a, button, span').forEach((el) => {
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (!txt.includes('traccia il mio pacco')) return;
            fallbackHits++;
            const a = el.closest('a') || el.querySelector?.('a') || el.closest('.a-button')?.querySelector?.('a');
            const u = a ? abs(a.getAttribute('href')) : null;
            if (!u || !u.includes('/gp/your-account/ship-track')) return;
            if (!byUrl.has(u)) {
              byUrl.set(u, {
                url: u,
                productName: null,
                productImage: null
              });
            }
          });
        }

        return {
          entries: Array.from(byUrl.values()),
          selectorHits,
          fallbackHits,
          title: document.title || '',
          readyState: document.readyState || ''
        };
      }
    });
    return injected && injected[0] ? injected[0].result : null;
  };

  try {
    const created = await chrome.tabs.create({ url: OPEN_ORDERS_URL, active: false });
    tabId = created.id;

    if (tabId === null || tabId === undefined) throw new Error('dom_scan_no_tab');
    await waitComplete(tabId, 5000);

    const deadline = Date.now() + 2200;
    let poll = 0;
    while (Date.now() < deadline) {
      poll++;
      const snapshot = await domScanOnce(tabId);
      const found = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
      console.log(
        '[OpenOrders] dom poll#' + poll,
        'ready=' + (snapshot?.readyState || 'n/a'),
        'title=' + (snapshot?.title || 'n/a'),
        'selectorHits=' + (snapshot?.selectorHits || 0),
        'fallbackHits=' + (snapshot?.fallbackHits || 0),
        'urls=' + found.length
      );
      found.forEach((entry) => {
        if (!entry?.url) return;
        entriesByUrl.set(entry.url, entry);
      });
      if (found.length > 0) break;
      await new Promise((r) => setTimeout(r, 180));
    }
  } catch (e) {
    console.warn('[OpenOrders] dom tab scan error:', e?.message || e);
  } finally {
    if (tabId !== null) {
      try { await chrome.tabs.remove(tabId); } catch (_) { }
    }
  }

  return Array.from(entriesByUrl.values());
}

function extractTrackUrlsFromOpenOrdersHtml(baseUrl, html) {
  const urls = new Set();

  const addRawUrl = (raw) => {
    if (!raw) return;
    const cleaned = decodeHtmlEntities(String(raw))
      .replace(/\\u0026/gi, '&')
      .replace(/\\u002f/gi, '/')
      .replace(/\\\//g, '/')
      .replace(/\\u003d/gi, '=')
      .replace(/\\u003f/gi, '?')
      .replace(/&amp;/g, '&')
      .trim();
    if (!/ship-track/i.test(cleaned)) return;
    try {
      const abs = new URL(cleaned, baseUrl).toString();
      urls.add(abs);
    } catch (_) {
      // ignore malformed urls
    }
  };

  // 1) Normal href="..."
  const hrefDouble = /href="([^"]*ship-track[^"]*)"/gi;
  let m;
  while ((m = hrefDouble.exec(html)) !== null) addRawUrl(m[1]);

  // 2) href='...'
  const hrefSingle = /href='([^']*ship-track[^']*)'/gi;
  while ((m = hrefSingle.exec(html)) !== null) addRawUrl(m[1]);

  // 3) Escaped JSON/script URLs e.g. \"\/gp\/your-account\/ship-track?...\" or /gp/your-account/ship-track?...
  const anyShipTrackPath = /((?:https?:\/\/[^"'\\\s<>]+)?\/gp\/your-account\/ship-track\?[^"'\\\s<>]+)/gi;
  while ((m = anyShipTrackPath.exec(html)) !== null) addRawUrl(m[1]);

  // 4) Escaped with backslashes in JSON
  const escapedShipTrackPath = /((?:https?:\\\/\\\/[^"'\\\s<>]+)?\\\/gp\\\/your-account\\\/ship-track\?[^"'<>]+)/gi;
  while ((m = escapedShipTrackPath.exec(html)) !== null) addRawUrl(m[1]);

  // 4b) Unicode-escaped JSON paths (\u002F...\u003F...)
  const unicodeEscapedShipTrackPath = /((?:https?:\\u002f\\u002f[^"'\\\s<>]+)?\\u002f(?:gp|your-orders)\\u002f(?:your-account\\u002fship-track|your-account\\u002forder-history|your-orders\\u002fpop)\\u003f[^"'<>]+)/gi;
  while ((m = unicodeEscapedShipTrackPath.exec(html)) !== null) addRawUrl(m[1]);

  // 5) Direct "Traccia il mio pacco" anchors (desktop IT page)
  const trackButtonAnchorDouble = /<a[^>]*href="([^"]+)"[^>]*>\s*Traccia il mio pacco\s*<\/a>/gi;
  while ((m = trackButtonAnchorDouble.exec(html)) !== null) addRawUrl(m[1]);
  const trackButtonAnchorSingle = /<a[^>]*href='([^']+)'[^>]*>\s*Traccia il mio pacco\s*<\/a>/gi;
  while ((m = trackButtonAnchorSingle.exec(html)) !== null) addRawUrl(m[1]);

  // 6) "pop" tracking links frequently used in order cards
  const popTrackLinks = /href=(?:"|')([^"']*\/your-orders\/pop\?[^"']+)(?:"|')/gi;
  while ((m = popTrackLinks.exec(html)) !== null) addRawUrl(m[1]);

  return Array.from(urls);
}

function extractOrderDetailsUrlsFromOpenOrdersHtml(baseUrl, html) {
  const urls = new Set();
  const addRawUrl = (raw) => {
    if (!raw) return;
    const cleaned = decodeHtmlEntities(String(raw))
      .replace(/\\u0026/gi, '&')
      .replace(/\\u002f/gi, '/')
      .replace(/\\\//g, '/')
      .replace(/\\u003d/gi, '=')
      .replace(/\\u003f/gi, '?')
      .replace(/&amp;/g, '&')
      .trim();
    if (!/order-details/i.test(cleaned)) return;
    try {
      const abs = new URL(cleaned, baseUrl).toString();
      urls.add(abs);
    } catch (_) {
      // ignore malformed
    }
  };

  let m;
  const rx1 = /href="([^"]*\/your-orders\/order-details[^"]*)"/gi;
  while ((m = rx1.exec(html)) !== null) addRawUrl(m[1]);
  const rx2 = /href='([^']*\/your-orders\/order-details[^']*)'/gi;
  while ((m = rx2.exec(html)) !== null) addRawUrl(m[1]);
  const rx3 = /((?:https?:\\u002f\\u002f[^"'\\\s<>]+)?\\u002fyour-orders\\u002forder-details\\u003f[^"'<>]+)/gi;
  while ((m = rx3.exec(html)) !== null) addRawUrl(m[1]);
  const rx4 = /((?:https?:\/\/[^"'\\\s<>]+)?\/your-orders\/order-details\?[^"'\\\s<>]+)/gi;
  while ((m = rx4.exec(html)) !== null) addRawUrl(m[1]);

  return Array.from(urls);
}

function extractOrderInfoFromTrackingHtml(url, html) {
  const cleanText = (value) => value ? String(value).replace(/\s+/g, ' ').trim() : null;
  const u = new URL(url);
  const p = u.searchParams;

  const orderId = p.get('orderId') || p.get('orderID') || '';
  const itemId = p.get('itemId') || '';
  const shipmentId = p.get('shipmentId') || '';
  const packageIndex = p.get('packageIndex') || '';

  let trackingId = null;
  const trackingLabel = html.match(/Numero della spedizione:\s*([A-Z0-9\-]{8,})/i);
  if (trackingLabel) trackingId = trackingLabel[1];
  if (!trackingId) {
    const genericId = html.match(/\b([IT][TB]\d{8,}|[A-Z0-9\-]{10,})\b/);
    if (genericId) trackingId = genericId[1];
  }

  let csrfToken = null;
  const csrfWindow = html.match(/window\.csrfToken\s*=\s*['"]([^'"]+)['"]/i);
  if (csrfWindow) csrfToken = csrfWindow[1];
  if (!csrfToken) {
    const csrfInput = html.match(/name=["']csrfToken["'][^>]*value=["']([^"']+)["']/i);
    if (csrfInput) csrfToken = csrfInput[1];
  }
  if (!csrfToken) {
    const csrfJson = html.match(/["']csrfToken["']\s*:\s*["']([^"']+)["']/i);
    if (csrfJson) csrfToken = csrfJson[1];
  }

  let productName = null;
  let productImage = null;
  const firstAsinImg = html.match(/<img[^>]*class="[^"]*asin-image[^"]*"[^>]*alt="([^"]+)"[^>]*>/i);
  if (firstAsinImg) {
    productName = cleanText(decodeHtmlEntities(firstAsinImg[1]));
    const imgTag = firstAsinImg[0];
    const dataSrc = imgTag.match(/data-src="([^"]+)"/i)?.[1] || null;
    const src = imgTag.match(/src="([^"]+)"/i)?.[1] || null;
    productImage = normalizeProductImageUrl(decodeHtmlEntities(dataSrc || src || ''));
  }

  return {
    trackingId: trackingId || '',
    csrfToken: csrfToken || '',
    orderId,
    itemId,
    shipmentId,
    packageIndex,
    productName,
    productImage,
    debugProduct: {
      nameSource: productName ? 'html_asin_image_alt' : 'missing',
      imageSource: productImage ? 'html_asin_image_src' : 'missing',
      nameLooksDotsOnly: false,
      nameCandidates: productName ? [{ step: 'html_asin_image_alt', value: productName }] : [],
      imageCandidates: productImage ? [{ step: 'html_asin_image_src', value: productImage }] : [],
      scopeSource: 'background_html_parse'
    },
    domain: u.hostname,
    url
  };
}

async function scanOpenOrdersCandidates() {
  const ordersData = await chrome.storage.local.get(STORAGE_KEY);
  const trackedOrders = ordersData[STORAGE_KEY] || {};
  console.log('[OpenOrders] scan start');
  const domTrackEntries = await getOpenOrderTrackUrlsFromDomInHiddenTab();
  console.log('[OpenOrders] open-order track URLs found (dom-only):', domTrackEntries.length);
  const candidates = [];
  const details = [];

  const scanEntry = async (entry) => {
    const url = entry?.url;
    if (!url) return;
    try {
      console.log('[OpenOrders] scanning URL:', url);
      const trackResult = await fetchHtmlWithCookies(url);
      const resolvedUrl = trackResult.finalUrl || url;
      console.log('[OpenOrders] resolved URL:', resolvedUrl);
      const orderInfo = extractOrderInfoFromTrackingHtml(resolvedUrl, trackResult.html);
      if (entry?.productName && !orderInfo.productName) orderInfo.productName = entry.productName;
      if (entry?.productImage && !orderInfo.productImage) {
        orderInfo.productImage = normalizeProductImageUrl(entry.productImage);
      }
      if (!orderInfo?.trackingId || !orderInfo?.csrfToken) {
        details.push({ url, result: 'skip_missing_tracking_or_csrf' });
        console.log('[OpenOrders] skip missing tracking/csrf');
        return;
      }
      if (isOrderAlreadyTracked(orderInfo, trackedOrders)) {
        details.push({ url, trackingId: orderInfo.trackingId, result: 'skip_already_tracked' });
        console.log('[OpenOrders] skip already tracked:', orderInfo.trackingId);
        return;
      }

      const sessionCookies = await getSessionCookiesByDomain(orderInfo.domain);

      const apiData = await fetchTrackingData(orderInfo.trackingId, orderInfo.csrfToken, sessionCookies, orderInfo.domain);
      const status = normalizeOrderStatus(apiData?.packageLocationDetails?.trackingObjectState);
      if (!apiData?.success || !status || status === 'UNKNOWN') {
        details.push({ url, trackingId: orderInfo.trackingId, status: status || 'UNKNOWN', result: 'skip_not_amazon_logistics_or_not_ready_for_tracking' });
        console.log('[OpenOrders] skip non-trackable/non-amz:', orderInfo.trackingId, status);
        return;
      }
      if (status === 'DELIVERED') {
        details.push({ url, trackingId: orderInfo.trackingId, status, result: 'skip_delivered' });
        console.log('[OpenOrders] skip delivered:', orderInfo.trackingId);
        return;
      }
      candidates.push({
        orderInfo,
        status
      });
      details.push({ url, trackingId: orderInfo.trackingId, status, result: 'candidate' });
      console.log('[OpenOrders] candidate:', orderInfo.trackingId, status);
    } catch (e) {
      console.warn('[OpenOrders] candidate scan error:', e?.message || e);
      details.push({ url, result: 'error', error: e?.message || String(e) });
    }
  };

  // Parallelizza i fetch tracking per ridurre drasticamente il tempo totale.
  // Chunk limitato per non saturare troppe connessioni in parallelo.
  const CHUNK_SIZE = 7;
  for (let i = 0; i < domTrackEntries.length; i += CHUNK_SIZE) {
    const chunk = domTrackEntries.slice(i, i + CHUNK_SIZE);
    await Promise.all(chunk.map(scanEntry));
  }

  console.log('[OpenOrders] scan done. scanned:', domTrackEntries.length, 'candidates:', candidates.length);

  return {
    loginRequired: false,
    scanned: domTrackEntries.length,
    candidates,
    details
  };
}

async function addSinglePendingOpenOrdersCandidate(identity) {
  const data = await chrome.storage.local.get(OPEN_ORDERS_PENDING_KEY);
  const pending = data[OPEN_ORDERS_PENDING_KEY] || [];
  if (!Array.isArray(pending) || pending.length === 0) return { added: 0, total: 0 };

  const match = pending.find((item) => {
    const t = item?.orderInfo?.trackingId || '';
    const u = item?.orderInfo?.url || '';
    return identity && (identity === t || identity === u);
  });
  if (!match) return { added: 0, total: pending.length };

  let added = 0;
  try {
    const orderInfo = match.orderInfo;
    if (orderInfo?.trackingId && orderInfo?.csrfToken && orderInfo?.domain) {
      const currentData = await chrome.storage.local.get(STORAGE_KEY);
      const currentOrders = currentData[STORAGE_KEY] || {};
      if (!currentOrders[orderInfo.trackingId]) {
        const sessionCookies = await getSessionCookiesByDomain(orderInfo.domain);
        const apiData = await fetchTrackingData(orderInfo.trackingId, orderInfo.csrfToken, sessionCookies, orderInfo.domain);
        const status = normalizeOrderStatus(apiData?.packageLocationDetails?.trackingObjectState);
        if (apiData?.success && status && status !== 'UNKNOWN') {
          const orderData = await createOrderData(orderInfo.trackingId, orderInfo.csrfToken, orderInfo.domain, apiData, orderInfo.url, {
            productName: orderInfo.productName || null,
            productImage: normalizeProductImageUrl(orderInfo.productImage || null)
          });
          await saveOrder(orderData);
          added = 1;
        }
      }
    }
  } catch (e) {
    console.warn('[OpenOrders] add single candidate error:', e?.message || e);
  }

  const remaining = pending.filter((item) => item !== match);
  if (remaining.length === 0) {
    await chrome.storage.local.remove(OPEN_ORDERS_PENDING_KEY);
  } else {
    await chrome.storage.local.set({ [OPEN_ORDERS_PENDING_KEY]: remaining });
  }

  if (added > 0) openTrackerPage();
  return { added, total: pending.length, remaining: remaining.length };
}

async function addPendingOpenOrdersCandidates() {
  const data = await chrome.storage.local.get(OPEN_ORDERS_PENDING_KEY);
  const pending = data[OPEN_ORDERS_PENDING_KEY] || [];
  if (!Array.isArray(pending) || pending.length === 0) return { added: 0, total: 0 };

  let added = 0;
  for (const item of pending) {
    try {
      const orderInfo = item?.orderInfo;
      if (!orderInfo?.trackingId || !orderInfo?.csrfToken || !orderInfo?.domain) continue;
      const currentData = await chrome.storage.local.get(STORAGE_KEY);
      const currentOrders = currentData[STORAGE_KEY] || {};
      if (currentOrders[orderInfo.trackingId]) continue;

      const sessionCookies = await getSessionCookiesByDomain(orderInfo.domain);
      const apiData = await fetchTrackingData(orderInfo.trackingId, orderInfo.csrfToken, sessionCookies, orderInfo.domain);
      const status = normalizeOrderStatus(apiData?.packageLocationDetails?.trackingObjectState);
      if (!apiData?.success || !status || status === 'UNKNOWN') continue;

      const orderData = await createOrderData(orderInfo.trackingId, orderInfo.csrfToken, orderInfo.domain, apiData, orderInfo.url, {
        productName: orderInfo.productName || null,
        productImage: normalizeProductImageUrl(orderInfo.productImage || null)
      });
      await saveOrder(orderData);
      added += 1;
    } catch (e) {
      console.warn('[OpenOrders] add candidate error:', e?.message || e);
    }
  }

  await chrome.storage.local.remove(OPEN_ORDERS_PENDING_KEY);
  openTrackerPage();
  return { added, total: pending.length };
}

// Long polling and background refresh start only when there are active orders
// They are triggered by saveOrder() when a new order is added

// Create context menu on extension install/update
chrome.runtime.onInstalled.addListener(() => {
  console.log('[Background] Extension installed/updated - triggering silent refresh');

  // Disable right-click tracking: tracking is now FAB-only from content script.
  chrome.contextMenus.removeAll(() => {
    if (chrome.runtime.lastError) {
      console.warn('[Background] contextMenus.removeAll warning:', chrome.runtime.lastError.message);
    }
  });

  // Trigger silent refresh to update all tokens
  silentRefreshAllOrders('extension_install');

  // Start processes immediately on install/update
  checkAndRestartProcesses();
});


// Handle browser startup
chrome.runtime.onStartup.addListener(() => {
  console.log('[Background] Browser started - triggering silent refresh for all orders');
  // Silent refresh: re-sync all orders to refresh tokens without duplicate notifications
  silentRefreshAllOrders('browser_startup');
  checkAndRestartProcesses();
});

// Function injected into page to extract order info
function extractOrderInfo() {
  const cleanText = (value) => value ? String(value).replace(/\s+/g, ' ').trim() : null;
  const currentUrl = window.location.href;
  const urlObj = (() => {
    try { return new URL(currentUrl); } catch (_) { return null; }
  })();
  const qp = urlObj ? urlObj.searchParams : new URLSearchParams();

  // Get CSRF token
  const csrfToken = window.csrfToken ||
    document.querySelector('meta[name="CSRF-TOKEN"]')?.getAttribute('content') ||
    document.querySelector('input[name="csrfToken"]')?.value;

  // Get tracking ID from the page
  const trackingElement = document.querySelector('.pt-delivery-card-trackingId');
  let trackingId = '';

  if (trackingElement) {
    const content = trackingElement.textContent;
    trackingId = content.split(':')[1]?.trim() || '';
  }

  // Try alternate selectors if primary fails
  if (!trackingId) {
    const altTracking = document.querySelector('[data-tracking-id]');
    if (altTracking) {
      trackingId = altTracking.getAttribute('data-tracking-id');
    }
  }

  // Get order ID from URL or page
  let orderId = '';
  const urlMatch = currentUrl.match(/orderID=([^&]+)/i) ||
    currentUrl.match(/orderId=([^&]+)/i);
  if (urlMatch) {
    orderId = urlMatch[1];
  }
  const itemId = qp.get('itemId') || '';
  const shipmentId = qp.get('shipmentId') || '';
  const packageIndex = qp.get('packageIndex') || '';

  const html = document.documentElement ? document.documentElement.innerHTML : '';
  let scope = document;
  let scopeSource = 'document';

  // Try to scope extraction to the specific shipment block matching URL params.
  if (itemId || orderId || shipmentId) {
    const trackLinks = Array.from(document.querySelectorAll('a[href*="/ship-track"], a[href*="/your-account/ship-track"]'));
    const scopedLink = trackLinks.find((a) => {
      const href = a.getAttribute('href') || '';
      if (itemId && !href.includes(`itemId=${itemId}`)) return false;
      if (orderId && !href.includes(`orderId=${orderId}`)) return false;
      if (shipmentId && !href.includes(`shipmentId=${shipmentId}`)) return false;
      if (packageIndex && !href.includes(`packageIndex=${packageIndex}`)) return false;
      return true;
    });
    if (scopedLink) {
      scope =
        scopedLink.closest('[data-component="shipments"]') ||
        scopedLink.closest('.a-box-group') ||
        scopedLink.closest('.a-box') ||
        scopedLink.closest('.a-fixed-right-grid') ||
        scopedLink.closest('.a-section') ||
        document;
      scopeSource = 'ship_track_link_scope';
    }
  }

  // Tracking page: strict scope to promise card only.
  if (currentUrl.includes('/gp/your-account/ship-track')) {
    const promiseCard = document.querySelector('section.pt-card.promise-card');
    if (promiseCard) {
      scope = promiseCard;
      scopeSource = 'tracking_promise_card_scope';
    }
  }

  // Generic tracking-page fallback scope.
  if (scope === document) {
    const trackingCard =
      document.querySelector('.pt-delivery-card-trackingId')?.closest('.a-section') ||
      document.querySelector('.tracking-event-trackingId-text')?.closest('.a-section') ||
      null;
    if (trackingCard) {
      scope = trackingCard;
      scopeSource = 'tracking_card_scope';
    }
  }

  const scopedHtml = scope === document ? html : (scope.innerHTML || '');
  const isTrackingPage = currentUrl.includes('/gp/your-account/ship-track');

  let productName = null;
  let productImage = null;
  const debugProduct = {
    nameSource: null,
    imageSource: null,
    nameLooksDotsOnly: false,
    nameCandidates: [],
    imageCandidates: [],
    scopeSource
  };

  let imgEl = null;
  if (isTrackingPage) {
    imgEl = scope.querySelector('#promise-card-asin-image-carousel ol.a-carousel > li.a-carousel-card:first-child a.image-wrapper[href*="/gp/product/"] img.asin-image, #promise-card-asin-image-carousel ol.a-carousel > li.a-carousel-card:first-child a.image-wrapper[href*="/dp/"] img.asin-image');
    if (imgEl) {
      debugProduct.imageCandidates.push({ step: 'tracking_hard_selector', value: true });
    } else {
      debugProduct.imageCandidates.push({ step: 'tracking_hard_selector', value: false });
    }
  } else {
    imgEl = scope.querySelector('[data-component="itemImage"] img, .past-purchase-tile__asin-thumbnail img, .pt-delivery-card-image img, .pt-product-image img, img.asin-image, img[src*="m.media-amazon.com/images/I/"][alt], img[data-a-image-name][alt], .product-image img');
  }
  if (imgEl) {
    const domDataSrc = imgEl.getAttribute('data-src') || null;
    const domSrc = imgEl.getAttribute('src') || null;
    const domOldHires = imgEl.getAttribute('data-old-hires') || null;
    const domAHires = imgEl.getAttribute('data-a-hires') || null;
    productImage = domDataSrc || domSrc || domOldHires || domAHires || null;
    if (productImage) debugProduct.imageSource = 'dom_img';
    debugProduct.imageCandidates.push({
      step: 'dom_img',
      dataSrc: domDataSrc,
      src: domSrc,
      oldHires: domOldHires,
      aHires: domAHires
    });
    if (imgEl.alt) {
      productName = cleanText(imgEl.alt);
      if (productName) debugProduct.nameSource = 'dom_img_alt';
      debugProduct.nameCandidates.push({ step: 'dom_img_alt', value: cleanText(imgEl.alt) });
    }
  }

  if (!productName && !isTrackingPage) {
    const nameEl = scope.querySelector('[data-component="itemTitle"] a, .past-purchase-tile__asin-information-primary-text-container .a-truncate .a-truncate-full.a-offscreen, .pt-delivery-card-title, .pt-product-title, [data-a-target="delivery-card-title"], .a-truncate-full.a-offscreen');
    if (nameEl) {
      productName = cleanText(nameEl.textContent);
      if (productName) debugProduct.nameSource = 'dom_name_el';
      debugProduct.nameCandidates.push({ step: 'dom_name_el', value: cleanText(nameEl.textContent) });
    }
  }

  if (!productName && !isTrackingPage) {
    let regexStep = null;
    let nameMatch = scopedHtml.match(/<img[^>]*class="[^"]*asin-image[^"]*"[^>]*alt="([^"]+)"/i);
    if (nameMatch) regexStep = 'regex_img_class_asin_alt';
    if (!nameMatch) {
      nameMatch = scopedHtml.match(/<img[^>]*src="https?:\/\/m\.media-amazon\.com\/images\/I\/[^\"]+"[^>]*alt="([^"]+)"/i);
      if (nameMatch) regexStep = 'regex_img_src_then_alt';
    }
    if (!nameMatch) {
      nameMatch = scopedHtml.match(/<img[^>]*alt="([^"]+)"[^>]*src="https?:\/\/m\.media-amazon\.com\/images\/I\/[^\"]+"/i);
      if (nameMatch) regexStep = 'regex_img_alt_then_src';
    }
    if (!nameMatch) {
      nameMatch = scopedHtml.match(/<span[^>]*class="[^"]*a-truncate-full[^"]*a-offscreen[^"]*"[^>]*>([^<]+)<\/span>/i);
      if (nameMatch) regexStep = 'regex_offscreen_span';
    }
    if (nameMatch) {
      productName = cleanText(nameMatch[1]);
      if (productName) debugProduct.nameSource = 'html_regex_name';
      debugProduct.nameCandidates.push({ step: regexStep || 'regex_unknown', value: cleanText(nameMatch[1]) });
    }
  }

  if (!productImage && !isTrackingPage) {
    let regexImgStep = null;
    let imgMatch = scopedHtml.match(/<img[^>]*src="(https?:\/\/m\.media-amazon\.com\/images\/I\/[^\"]+)"[^>]*alt=/i);
    if (imgMatch) regexImgStep = 'regex_img_src_then_alt';
    if (!imgMatch) {
      imgMatch = scopedHtml.match(/<img[^>]*alt="[^"]+"[^>]*src="(https?:\/\/m\.media-amazon\.com\/images\/I\/[^\"]+)"/i);
      if (imgMatch) regexImgStep = 'regex_img_alt_then_src';
    }
    if (imgMatch) {
      productImage = imgMatch[1];
      debugProduct.imageSource = 'html_regex_img';
      debugProduct.imageCandidates.push({ step: regexImgStep || 'regex_unknown', value: imgMatch[1] });
    }
  }

  if (productName && /^\.+$/.test(productName)) {
    debugProduct.nameLooksDotsOnly = true;
    productName = null;
  }

  return {
    trackingId,
    csrfToken,
    orderId,
    productName,
    productImage,
    debugProduct,
    domain: window.location.hostname,
    url: currentUrl
  };
}

function normalizeProductImageUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  return trimmed;
}

function shortLogValue(value, max = 180) {
  if (value == null) return 'null';
  const s = String(value).replace(/\s+/g, ' ').trim();
  if (!s) return '""';
  return s.length > max ? `${s.slice(0, max)}...` : s;
}


// Handle the extracted order information
// silent = true: don't show overlays or open tracker (for Telegram)
async function handleOrderExtraction(orderInfo, tab, silent = false) {
  const { trackingId, csrfToken, orderId, productName, productImage, debugProduct, domain, url } = orderInfo;

  // Check if we have tracking ID
  if (!trackingId) {
    // Check if this is a tracking page at all
    if (!url.includes('progress-tracker') && !url.includes('track')) {
      if (!silent) showOverlayMessage(tab.id, 'info',
        '📦 Questa non sembra essere una pagina di tracking.\n\nVai sulla pagina "Traccia il mio pacco" del tuo ordine e riprova.');
    } else {
      if (!silent) showOverlayMessage(tab.id, 'warning',
        '📦 Spedizione non ancora disponibile per il tracking GPS.\n\nQuesto può significare:\n• La spedizione non è ancora partita\n• Non è una spedizione Amazon Logistics\n\nRiprova quando l\'ordine è "In consegna".');
    }
    return;
  }

  if (!csrfToken) {
    if (!silent) showOverlayMessage(tab.id, 'warning',
      '⚠️ Sessione Amazon scaduta.\n\nRicarica la pagina e riprova.');
    return;
  }

  // Try to get tracking data
  const cookies = await chrome.cookies.getAll({ url: `https://${domain}` });
  const sessionCookies = cookies.reduce((acc, cookie) => {
    acc[cookie.name] = cookie.value;
    return acc;
  }, {});

  try {
    const extractMsg =
      `[ProductMeta][add_extract] ${trackingId || 'no-tracking'} ` +
      `name=${productName ? 'ok' : 'missing'}(${debugProduct?.nameSource || 'n/a'}) ` +
      `nameVal="${shortLogValue(productName)}" ` +
      `image=${productImage ? 'ok' : 'missing'}(${debugProduct?.imageSource || 'n/a'}) ` +
      `imageVal="${shortLogValue(productImage)}" ` +
      `dotsOnly=${debugProduct?.nameLooksDotsOnly ? 'yes' : 'no'} ` +
      `nameCandidates=${JSON.stringify(debugProduct?.nameCandidates || []).slice(0, 500)} ` +
      `imageCandidates=${JSON.stringify(debugProduct?.imageCandidates || []).slice(0, 500)} ` +
      `scope=${debugProduct?.scopeSource || 'document'} ` +
      `domain=${domain || 'n/a'} url="${shortLogValue(url, 220)}"`;
    if (productName || productImage) console.log(extractMsg);
    else console.warn(extractMsg);

    const data = await fetchTrackingData(trackingId, csrfToken, sessionCookies, domain);

    if (!data.success) {
      if (!silent) showOverlayMessage(tab.id, 'warning',
        '📦 Il tracking GPS non è ancora attivo.\n\nIl corriere non ha ancora iniziato il giro di consegne.\nRiprova quando lo stato è "In consegna oggi".');
      return;
    }

    // Check the status
    const status = normalizeOrderStatus(data.packageLocationDetails?.trackingObjectState);
    const hasGpsData = data.packageLocationDetails?.transporterDetails?.geoLocation?.latitude;
    const hasDestination = data.packageLocationDetails?.destinationAddress?.geoLocation?.latitude;

    // Reject if status is UNKNOWN or missing - this means it's not Amazon Logistics
    if (!status || status === 'UNKNOWN') {
      if (!silent) showOverlayMessage(tab.id, 'warning',
        '🚫 Questa spedizione NON è Amazon Logistics.\n\nIl tracking GPS funziona solo per le spedizioni gestite direttamente da Amazon.\n\nQuesta spedizione è gestita da un corriere esterno (es. Poste, BRT, GLS, ecc.).');
      return;
    }

    // Check if duplicate
    const currentData = await chrome.storage.local.get(STORAGE_KEY);
    const orders = currentData[STORAGE_KEY] || {};
    if (orders[trackingId]) {
      if (!silent) {
        showOverlayMessage(tab.id, 'info', `📦 La spedizione ${trackingId} è già monitorata!\n\nApertura tracker...`);
        setTimeout(() => {
          openTrackerPage();
          chrome.runtime.sendMessage({ action: 'selectOrder', trackingId }).catch(() => { });
        }, 1500);
      }
      return;
    }

    if (status === 'NOT_READY' || status === 'PENDING_PICKUP') {
      if (!silent) showOverlayMessage(tab.id, 'info',
        '🕐 Ordine in attesa di ritiro...\n\nIl tracking GPS si attiverà quando il corriere inizierà le consegne.\n\n⚠️ L\'ordine è stato aggiunto ma potrebbe essere necessario riaggiungerlo se passa troppo tempo.');
    } else if (status === 'DELIVERED') {
      if (!silent) showOverlayMessage(tab.id, 'success',
        '✅ Questo ordine risulta già consegnato!\n\nAggiunto comunque per test.');
      // Allow delivered orders for testing (was: return;)
    } else {
      // Calculate distance from courier to destination if coordinates available
      const courierLat = data.packageLocationDetails?.transporterDetails?.geoLocation?.latitude;
      const courierLon = data.packageLocationDetails?.transporterDetails?.geoLocation?.longitude;
      const destLat = data.packageLocationDetails?.destinationAddress?.geoLocation?.latitude;
      const destLon = data.packageLocationDetails?.destinationAddress?.geoLocation?.longitude;

      let infoText = 'Il corriere è in viaggio.';
      if (courierLat && courierLon && destLat && destLon) {
        const R = 6371;
        const dLat = (destLat - courierLat) * Math.PI / 180;
        const dLon = (destLon - courierLon) * Math.PI / 180;
        const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
          Math.cos(courierLat * Math.PI / 180) * Math.cos(destLat * Math.PI / 180) *
          Math.sin(dLon / 2) * Math.sin(dLon / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        const distanceKm = R * c;

        if (distanceKm < 1) {
          infoText = `Distanza: ${Math.round(distanceKm * 1000)} metri`;
        } else {
          infoText = `Distanza: ${distanceKm.toFixed(1)} km`;
        }
      }

      if (!silent) showOverlayMessage(tab.id, 'success',
        `🚚 Tracking attivo!\n\n${infoText}\n\nApertura tracker...`);
    }

    const finalProductName = productName || null;
    const finalProductImage = normalizeProductImageUrl(productImage);

    const finalMsg =
      `[ProductMeta][add_final] ${trackingId} name=${finalProductName ? 'ok' : 'missing'} ` +
      `nameVal="${shortLogValue(finalProductName)}" ` +
      `image=${finalProductImage ? 'ok' : 'missing'} ` +
      `imageVal="${shortLogValue(finalProductImage)}"`;
    if (finalProductName || finalProductImage) console.log(finalMsg);
    else console.warn(finalMsg);

    // Save the order
    const orderData = await createOrderData(trackingId, csrfToken, domain, data, url, {
      productName: finalProductName,
      productImage: finalProductImage
    });
    await saveOrder(orderData);

    // Open the tracker page after a short delay (unless silent mode)
    if (!silent) {
      setTimeout(() => {
        openTrackerPage();
      }, 1500);
    }

  } catch (error) {
    console.error('Error fetching tracking data:', error);
    if (!silent) showOverlayMessage(tab.id, 'error',
      '❌ Errore di connessione.\n\nVerifica la tua connessione internet e riprova.');
  }
}

// Show overlay message on the page
function showOverlayMessage(tabId, type, message) {
  chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: displayOverlay,
    args: [type, message]
  }).catch(err => console.error('Failed to show overlay:', err));
}

// Function injected to display overlay
function displayOverlay(type, message) {
  // Remove existing overlay if any
  const existing = document.getElementById('amz-tracker-overlay');
  if (existing) existing.remove();

  // Create overlay container
  const overlay = document.createElement('div');
  overlay.id = 'amz-tracker-overlay';
  overlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 999999;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  `;

  // Colors based on type
  const colors = {
    success: { bg: '#dcfce7', border: '#22c55e', icon: '✅' },
    warning: { bg: '#fef3c7', border: '#f59e0b', icon: '⚠️' },
    error: { bg: '#fee2e2', border: '#ef4444', icon: '❌' },
    info: { bg: '#dbeafe', border: '#3b82f6', icon: 'ℹ️' }
  };
  const color = colors[type] || colors.info;

  // Create message box
  const box = document.createElement('div');
  box.style.cssText = `
    background: white;
    border-radius: 16px;
    padding: 24px 32px;
    max-width: 420px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
    text-align: center;
    border-left: 5px solid ${color.border};
    animation: slideIn 0.3s ease;
  `;

  // Add animation style
  const style = document.createElement('style');
  style.textContent = `
    @keyframes slideIn {
      from { opacity: 0; transform: scale(0.9) translateY(-20px); }
      to { opacity: 1; transform: scale(1) translateY(0); }
    }
  `;
  document.head.appendChild(style);

  // Format message with line breaks
  const formattedMessage = message.replace(/\n/g, '<br>');

  box.innerHTML = `
    <div style="font-size: 32px; margin-bottom: 16px;">${color.icon}</div>
    <div style="font-size: 15px; line-height: 1.6; color: #333; white-space: pre-line;">${formattedMessage}</div>
    <button id="amz-tracker-close" style="
      margin-top: 20px;
      padding: 10px 28px;
      background: linear-gradient(135deg, #ff9900, #ffad33);
      color: white;
      border: none;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: transform 0.2s, box-shadow 0.2s;
    ">OK</button>
  `;

  overlay.appendChild(box);
  document.body.appendChild(overlay);

  // Close handlers
  const closeOverlay = () => {
    overlay.style.opacity = '0';
    overlay.style.transition = 'opacity 0.2s';
    setTimeout(() => overlay.remove(), 200);
  };

  document.getElementById('amz-tracker-close').addEventListener('click', closeOverlay);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeOverlay();
  });

  // Auto-close after 5 seconds for success and info messages
  if (type === 'success' || type === 'info') {
    setTimeout(closeOverlay, 5000);
  }
}

/**
 * Preserve important order fields when updating an order with fresh data.
 * This ensures customName, positionHistory, sameTruckWith persist across refreshes.
 */
function preserveOrderFields(updatedOrder, originalOrder) {
  // Core metadata
  updatedOrder.addedAt = originalOrder.addedAt;

  // User-set fields
  if (originalOrder.customName) {
    updatedOrder.customName = originalOrder.customName;
  }
  if (originalOrder.productName) {
    updatedOrder.productName = originalOrder.productName;
  }
  if (originalOrder.productImage) {
    updatedOrder.productImage = originalOrder.productImage;
  }
  if (!updatedOrder.sourceUrl && originalOrder.sourceUrl) {
    updatedOrder.sourceUrl = originalOrder.sourceUrl;
  }

  // Same-truck detection data (critical for persistent grouping)
  if (originalOrder.positionHistory && originalOrder.positionHistory.length > 0) {
    updatedOrder.positionHistory = originalOrder.positionHistory;
  }
  if (originalOrder.sameTruckWith && originalOrder.sameTruckWith.length > 0) {
    updatedOrder.sameTruckWith = originalOrder.sameTruckWith;
  }

  // Demo-specific fields (for clones/grouping)
  if (originalOrder.isDemo) {
    updatedOrder.isDemo = originalOrder.isDemo;
    updatedOrder.demoStep = originalOrder.demoStep;
    updatedOrder.demoRoutePoints = originalOrder.demoRoutePoints;
    updatedOrder.demoTotalSteps = originalOrder.demoTotalSteps;
    updatedOrder.demoTotalDistanceKm = originalOrder.demoTotalDistanceKm;
    updatedOrder.demoStartLat = originalOrder.demoStartLat;
    updatedOrder.demoStartLon = originalOrder.demoStartLon;
    updatedOrder.demoCloneOf = originalOrder.demoCloneOf;
  }
}

// Create order data object from API response
async function createOrderData(trackingId, csrfToken, domain, data, sourceUrl = null, options = {}) {
  const pkgDetails = data.packageLocationDetails;
  const status = normalizeOrderStatus(pkgDetails?.trackingObjectState);
  const storageData = await chrome.storage.local.get(STORAGE_KEY);
  const existingOrders = storageData[STORAGE_KEY] || {};
  const existingOrder = existingOrders[trackingId] || {};
  const candidateName = (typeof options.productName === 'string' && options.productName.trim())
    ? options.productName.trim()
    : null;
  const candidateImage = normalizeProductImageUrl(options.productImage);

  let orderData = {
    trackingId,
    csrfToken,
    domain,
    sourceUrl: sourceUrl || existingOrder.sourceUrl || null,
    status,
    addedAt: existingOrder.addedAt || Date.now(),
    lastUpdate: Date.now(),
    customName: existingOrder.customName || null,
    productName: candidateName || existingOrder.productName || null,
    productImage: candidateImage || normalizeProductImageUrl(existingOrder.productImage) || null
  };

  if (pkgDetails) {
    // Parse stopsRemaining (it's a string)
    if (pkgDetails.stopsRemaining !== undefined) {
      orderData.stopsRemaining = parseInt(pkgDetails.stopsRemaining, 10) || pkgDetails.stopsRemaining;
    }

    // Transporter session state
    if (pkgDetails.transporterDetails?.transporterSessionState) {
      orderData.sessionState = pkgDetails.transporterDetails.transporterSessionState;
    }

    if (pkgDetails.transporterDetails?.geoLocation) {
      const geo = pkgDetails.transporterDetails.geoLocation;
      orderData.courierLat = geo.latitude;
      orderData.courierLon = geo.longitude;
      if (geo.locationTime) {
        orderData.lastUpdate = geo.locationTime * 1000;
      }
    }

    if (pkgDetails.destinationAddress?.geoLocation) {
      const dest = pkgDetails.destinationAddress.geoLocation;
      orderData.destLat = dest.latitude;
      orderData.destLon = dest.longitude;
    }

    // Calculate road distance if we have both coordinates
    if (orderData.courierLat && orderData.courierLon && orderData.destLat && orderData.destLon) {
      try {
        const roadInfo = await getRoadDistance(
          orderData.courierLat, orderData.courierLon,
          orderData.destLat, orderData.destLon
        );
        orderData.distanceKm = roadInfo.distance;
        orderData.routePolyline = roadInfo.polyline;
      } catch (err) {
        console.warn('[Background] Road distance failed, using Haversine:', err);
        orderData.distanceKm = calculateHaversineDistance(
          orderData.courierLat, orderData.courierLon,
          orderData.destLat, orderData.destLon
        );
      }
    }
  }

  return orderData;
}

// Get realistic road distance and route using OSRM
async function getRoadDistance(lat1, lon1, lat2, lon2) {
  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${lon1},${lat1};${lon2},${lat2}?overview=full&geometries=geojson`;
    const response = await fetch(url);
    const data = await response.json();

    if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
      const route = data.routes[0];
      return {
        distance: Math.round((route.distance / 1000) * 10) / 10,
        polyline: route.geometry // GeoJSON format
      };
    }
    throw new Error('OSRM error: ' + data.code);
  } catch (err) {
    throw err;
  }
}

// Fallback Haversine formula
function calculateHaversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

// Save order to storage
async function saveOrder(orderData) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  orders[orderData.trackingId] = orderData;

  console.log(`[💾 Save Order] ${orderData.trackingId}`);
  console.log(`  → sourceUrl: ${orderData.sourceUrl || 'NOT SET'}`);
  console.log(`  → csrfToken: ${orderData.csrfToken ? orderData.csrfToken.substring(0, 12) + '...' : 'NOT SET'}`);

  await chrome.storage.local.set({ [STORAGE_KEY]: orders });


  // Notify tracker page if open
  chrome.runtime.sendMessage({ action: 'orderAdded', order: orderData }).catch(() => { });

  // Start background refresh when a new order is added (handles Telegram too)
  startBackgroundRefresh();
}

// Fetch tracking data from Amazon API
async function fetchTrackingData(trackingId, csrfToken, cookies, domain) {
  const url = `https://${domain}/progress-tracker/package/actions/map-tracking-deans-proxy`;

  const formBody = new URLSearchParams({
    trackingId: trackingId,
    csrfToken: csrfToken,
  }).toString();

  const response = await fetch(url, {
    method: 'POST',
    body: formBody,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Cookie: Object.entries(cookies)
        .map(([name, value]) => `${name}=${value}`)
        .join('; '),
    },
  });

  const data = await response.json();

  // Log FULL API response to discover all fields
  console.log('=== FULL API RESPONSE ===');
  console.log(JSON.stringify(data, null, 2));
  console.log('=========================');

  return data;
}

// Open or focus the tracker page
function openTrackerPage() {
  console.log('[Background] openTrackerPage called');
  const trackerUrl = chrome.runtime.getURL('tracker.html');

  chrome.tabs.query({ url: trackerUrl }, (tabs) => {
    if (tabs.length > 0) {
      console.log('[Background] Focusing existing tracker tab');
      chrome.tabs.update(tabs[0].id, { active: true });
      chrome.windows.update(tabs[0].windowId, { focused: true });
    } else {
      console.log('[Background] Creating new tracker tab');
      chrome.tabs.create({ url: trackerUrl });
    }
  });
}

// Handle messages from popup and tracker page
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'trackCurrentOrderFromTab') {
    (async () => {
      try {
        const tabId = sender?.tab?.id;
        if (!tabId) {
          sendResponse({ success: false, error: 'Missing sender tab' });
          return;
        }

        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          func: extractOrderInfo
        });
        if (!results || !results[0] || !results[0].result) {
          sendResponse({ success: false, error: 'Extraction returned no result' });
          return;
        }

        await handleOrderExtraction(results[0].result, sender.tab, !!request.silent);
        sendResponse({ success: true });
      } catch (err) {
        console.error('[Background] trackCurrentOrderFromTab error:', err);
        try {
          if (sender?.tab?.id) {
            showOverlayMessage(sender.tab.id, 'error', 'Impossibile tracciare questo ordine. Riprova dalla pagina ordine o "Traccia pacco".');
          }
        } catch (_) { }
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.action === 'getTrackingInfo' || request.action === 'refreshTracking') {
    handleLegacyTracking(request, sendResponse);
    return true;
  }

  if (request.action === 'refreshOrder') {
    refreshSingleOrder(request.trackingId, request.isManual || false)
      .then(sendResponse)
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'refreshAllOrders') {
    refreshAllOrders(request.isManual || false)
      .then(sendResponse)
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'checkNotifications') {
    // Trigger Telegram notification check
    telegramRefreshCycle()
      .then(() => sendResponse({ success: true }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'getRoadDistance') {
    // Get real road distance and route from OSRM
    getRoadDistance(request.lat1, request.lon1, request.lat2, request.lon2)
      .then(result => sendResponse({
        success: true,
        distance: result.distance,
        polyline: result.polyline
      }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.action === 'openTracker') {
    openTrackerPage();
    sendResponse({ success: true });
    return true;
  }

  if (request.action === 'sendTelegramStatus') {
    (async () => {
      try {
        await sendStatusUpdate();
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.action === 'sendTelegramPhoto') {
    (async () => {
      try {
        if (!request.dataUrl) {
          sendResponse({ success: false, error: 'No image data' });
          return;
        }

        // Build caption from order info
        let caption = '📦 Stato Spedizione';

        if (request.orderInfo) {
          const info = request.orderInfo;
          if (info) {
            const statusEmoji = getStatusEmoji(info.status);
            caption = `${statusEmoji} <code>${info.trackingId}</code>`;
            if (info.stopsRemaining !== undefined) {
              caption += `\n⏱ ${info.stopsRemaining} fermate`;
            }
            if (info.distanceKm !== undefined) {
              caption += `\n📍 ${info.distanceKm} km`;
            }
          }
        }

        const result = await sendPhotoToTelegram(request.dataUrl, caption);
        sendResponse({ success: result.ok, error: result.description });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (request.action === 'openSettings') {
    chrome.tabs.create({ url: chrome.runtime.getURL('settings.html') });
    sendResponse({ success: true });
    return true;
  }

  if (request.action === 'checkOpenOrders') {
    (async () => {
      try {
        const result = await scanOpenOrdersCandidates();
        if (result.loginRequired) {
          sendResponse({ success: false, loginRequired: true });
          return;
        }

        const candidates = result.candidates || [];
        if (candidates.length === 0) {
          sendResponse({ success: true, scanned: result.scanned || 0, found: 0 });
          return;
        }

        await chrome.storage.local.set({ [OPEN_ORDERS_PENDING_KEY]: candidates });
        const candidatePreview = candidates.slice(0, 20).map((c) => ({
          trackingId: c?.orderInfo?.trackingId || '',
          url: c?.orderInfo?.url || '',
          status: c?.status || '',
          productName: c?.orderInfo?.productName || '',
          productImage: normalizeProductImageUrl(c?.orderInfo?.productImage || '')
        }));
        sendResponse({
          success: true,
          scanned: result.scanned || 0,
          found: candidates.length,
          pendingConfirm: true,
          candidatePreview,
          trackingPreview: candidates
            .slice(0, 5)
            .map((c) => c?.orderInfo?.trackingId || 'N/A'),
          details: result.details || []
        });
      } catch (e) {
        console.error('[OpenOrders] checkOpenOrders failed:', e);
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'addPendingOpenOrders') {
    (async () => {
      try {
        const res = await addPendingOpenOrdersCandidates();
        sendResponse({ success: true, ...res });
      } catch (e) {
        console.error('[OpenOrders] addPendingOpenOrders failed:', e);
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'addSinglePendingOpenOrder') {
    (async () => {
      try {
        const res = await addSinglePendingOpenOrdersCandidate(request.identity);
        sendResponse({ success: true, ...res });
      } catch (e) {
        console.error('[OpenOrders] addSinglePendingOpenOrder failed:', e);
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'discardPendingOpenOrders') {
    (async () => {
      try {
        await chrome.storage.local.remove(OPEN_ORDERS_PENDING_KEY);
        sendResponse({ success: true });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (request.action === 'orderAdded') {
    // When a new order is added (including demo orders), start background processes
    console.log('[Background] Order added notification received, starting background refresh');
    startBackgroundRefresh();
    sendResponse({ success: true });
    return true;
  }


  // Handle Telegram settings update - start polling if activated with existing orders
  if (request.action === 'telegramSettingsUpdated') {
    (async () => {
      const settings = request.settings;
      console.log('[Background] Telegram settings updated, isActive:', settings?.isActive);

      if (settings && settings.isActive) {
        const data = await chrome.storage.local.get(STORAGE_KEY);
        const orders = data[STORAGE_KEY] || {};
        const activeOrders = Object.values(orders).filter(o => o.status !== 'DELIVERED');

        if (activeOrders.length > 0) {
          console.log('[Background] Found', activeOrders.length, 'existing active orders, starting background refresh');
          startBackgroundRefresh();
        }
      }
      sendResponse({ success: true });
    })();
    return true;
  }

  // Handle UI state change from tracker.js
  if (request.action === 'uiStateChanged') {
    isTrackerOpen = !!request.isOpen;
    console.log('[Background] UI State Changed - isOpen:', isTrackerOpen);

    if (isTrackerOpen) {
      // Re-evaluate and start heartbeat if needed (will set 30s alarm)
      startBackgroundRefresh();
    }
    sendResponse({ success: true });
    return true;
  }
});


// Refresh a single order
async function refreshSingleOrder(trackingId, isManual = false) {
  console.log('[Background] Refreshing order:', trackingId, isManual ? '(manual)' : '(auto)');

  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};
  const order = orders[trackingId];

  if (!order) {
    console.log('[Background] Order not found in storage');
    return { success: false, error: 'Order not found' };
  }

  // Handle demo orders: advance simulation instead of API call
  if (order.isDemo) {
    // Don't advance if demo was just created (less than 25s ago), unless it's a manual refresh
    const orderAge = Date.now() - (order.addedAt || 0);
    if (!isManual && orderAge < 25000) {
      console.log('[Background] Demo order too young, skipping advance:', order.trackingId, orderAge + 'ms');
      return { success: true, order: order, skipped: 'too young' };
    }

    console.log('[Background] Advancing demo order simulation:', order.trackingId);

    // Get all orders to check for clones
    const freshData = await chrome.storage.local.get(STORAGE_KEY);
    const freshOrders = freshData[STORAGE_KEY] || {};

    const updatedOrder = await advanceDemoOrder(order, freshOrders);
    freshOrders[updatedOrder.trackingId] = updatedOrder;

    // Also sync any clones of this order
    for (const [id, o] of Object.entries(freshOrders)) {
      if (o.demoCloneOf === updatedOrder.trackingId) {
        const syncedClone = await advanceDemoOrder(o, freshOrders);
        freshOrders[id] = syncedClone;
      }
    }

    // Save ALWAYS - to ensure UI sees the "DELIVERED" state
    await chrome.storage.local.set({ [STORAGE_KEY]: freshOrders });


    // Run all notification checks (proximity, steps, etc.)
    await checkProximityNotifications(updatedOrder);
    await checkDistanceStepNotification(updatedOrder);
    await sendPickupNotification(updatedOrder);
    await checkDeliveryNotification(updatedOrder); // Removal handled here if delivered

    // Check for same-truck grouping
    await detectSameTruckOrders();

    // Notify UI - Single consolidated message
    chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });

    return { success: true, order: updatedOrder };
  }


  try {
    const cookies = await chrome.cookies.getAll({ url: `https://${order.domain}` });
    const sessionCookies = cookies.reduce((acc, cookie) => {
      acc[cookie.name] = cookie.value;
      return acc;
    }, {});

    console.log('[Background] Calling API for', order.trackingId);
    const trackingData = await fetchTrackingData(order.trackingId, order.csrfToken, sessionCookies, order.domain);

    if (trackingData.success) {
      const updatedOrder = await createOrderData(order.trackingId, order.csrfToken, order.domain, trackingData, order.sourceUrl);
      // Preserve user-set and tracking-related data
      preserveOrderFields(updatedOrder, order);
      // Clear any previous error status
      delete updatedOrder.errorMsg;

      orders[trackingId] = updatedOrder;
      await chrome.storage.local.set({ [STORAGE_KEY]: orders });

      // Run all checks even for manual refresh
      await checkProximityNotifications(updatedOrder);
      await checkDistanceStepNotification(updatedOrder);
      await sendPickupNotification(updatedOrder);
      await checkDeliveryNotification(updatedOrder);

      // Check for same-truck grouping (real orders)
      await detectSameTruckOrders();

      // Notify UI - Single consolidated message
      chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });

      return { success: true, order: updatedOrder };
    } else {
      // API FAILED - Attempt auto-recovery with deep refresh
      console.log('[Background] API failed for', order.trackingId, '- attempting auto-recovery...');

      // Check if we have sourceUrl for deep refresh
      if (!order.sourceUrl) {
        console.warn('[Background] No sourceUrl available for auto-recovery');
        return markOrderAsSessionExpired(orders, trackingId, 'No source URL saved');
      }

      // STEP 1: Attempt deep refresh (fetch page, extract new token)
      console.log('[🔄 Auto-Recovery] Fetching fresh token from:', order.sourceUrl.substring(0, 50) + '...');

      try {
        const response = await fetch(order.sourceUrl);
        const html = await response.text();

        // Extract CSRF token
        const patterns = [
          /csrfToken\s*[:=]\s*["']([^"']+)["']/i,
          /["']csrfToken["']\s*[:=]\s*["']([^"']+)["']/i,
          /name="csrfToken"\s+value="([^"]+)"/i,
          /value="([^"]+)"\s+name="csrfToken"/i
        ];

        let newCsrf = null;
        for (const pattern of patterns) {
          const match = html.match(pattern);
          if (match && match[1]) {
            newCsrf = match[1];
            break;
          }
        }

        if (!newCsrf) {
          console.warn('[🔄 Auto-Recovery] Could not extract CSRF token from page');
          return markOrderAsSessionExpired(orders, trackingId, 'Token extraction failed');
        }

        console.log('[🔄 Auto-Recovery] Token refresh:');
        console.log(`  → OLD: ${order.csrfToken ? order.csrfToken.substring(0, 12) + '...' : 'NOT SET'}`);
        console.log(`  → NEW: ${newCsrf.substring(0, 12)}...`);

        // STEP 2: Retry API with new token
        const retryData = await fetchTrackingData(order.trackingId, newCsrf, sessionCookies, order.domain);

        if (retryData.success) {
          console.log('[🔄 Auto-Recovery] ✅ SUCCESS! Order recovered with new token');

          const updatedOrder = await createOrderData(order.trackingId, newCsrf, order.domain, retryData, order.sourceUrl);
          // Preserve user-set and tracking-related data
          preserveOrderFields(updatedOrder, order);
          updatedOrder.lastTokenRefresh = Date.now();
          delete updatedOrder.errorMsg;

          orders[trackingId] = updatedOrder;
          await chrome.storage.local.set({ [STORAGE_KEY]: orders });

          // Run notification checks
          await checkProximityNotifications(updatedOrder);
          await checkDistanceStepNotification(updatedOrder);
          await sendPickupNotification(updatedOrder);
          await checkDeliveryNotification(updatedOrder);

          // Check for same-truck grouping
          await detectSameTruckOrders();

          chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });
          return { success: true, order: updatedOrder, recovered: true };
        } else {
          console.warn('[🔄 Auto-Recovery] ❌ FAILED - API still returns error with new token');
          return markOrderAsSessionExpired(orders, trackingId, 'API still fails after token refresh');
        }

      } catch (recoveryError) {
        console.error('[🔄 Auto-Recovery] Error during recovery:', recoveryError.message);
        return markOrderAsSessionExpired(orders, trackingId, recoveryError.message);
      }
    }
  } catch (error) {
    console.error('[Background] Error refreshing order:', error);
    return { success: false, error: error.message };
  }
}

// Helper: Mark order as SESSION_EXPIRED
async function markOrderAsSessionExpired(orders, trackingId, reason) {
  console.log(`[❌ Session Expired] Marking ${trackingId} as SESSION_EXPIRED: ${reason}`);

  if (orders[trackingId]) {
    orders[trackingId].status = 'SESSION_EXPIRED';
    orders[trackingId].lastUpdate = Date.now();
    orders[trackingId].errorMsg = '⚠️ Sessione Amazon scaduta. Se il problema persiste, rimuovi e riaggiungi la spedizione.';

    await chrome.storage.local.set({ [STORAGE_KEY]: orders });
    chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });
  }

  return { success: false, error: 'Session expired', sessionExpired: true };
}


// Refresh all orders
async function refreshAllOrders(isManual = false) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  // FIRST: Advance ALL demo orders once (before individual refreshes)
  let demoAdvanced = false;
  for (const trackingId of Object.keys(orders)) {
    const order = orders[trackingId];
    if (order.isDemo && order.status !== 'DELIVERED') {
      // Don't advance if demo was just created (less than 25s ago), unless manual
      const orderAge = Date.now() - (order.addedAt || 0);
      if (!isManual && orderAge < 25000) {
        console.log('[Background] Demo order too young, skipping:', trackingId);
        continue;
      }
      console.log('[Background] Advancing demo order:', trackingId);
      const updatedOrder = await advanceDemoOrder(order, orders);
      orders[trackingId] = updatedOrder;

      // Also sync any clones of this order
      for (const [id, o] of Object.entries(orders)) {
        if (o.demoCloneOf === updatedOrder.trackingId) {
          const syncedClone = await advanceDemoOrder(o, orders);
          orders[id] = syncedClone;
        }
      }

      demoAdvanced = true;
    }

  }

  // Save all advanced demo orders at once and notify tracker page
  if (demoAdvanced) {
    await chrome.storage.local.set({ [STORAGE_KEY]: orders });
    chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });
  }

  // THEN: Refresh each order (for real orders = API call, for demo = just reload data)
  const results = [];
  for (const trackingId of Object.keys(orders)) {
    const order = orders[trackingId];

    // For demo orders, skip the "refresh" since we already advanced them
    if (order.isDemo) {
      results.push({ trackingId, success: true, order, skipped: 'demo already advanced' });
    } else {
      const result = await refreshSingleOrder(trackingId);
      results.push({ trackingId, ...result });
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  // Run Telegram checks after refreshing orders
  await telegramRefreshCycle();

  // Detect orders on the same truck (same position for 2+ consecutive updates)
  await detectSameTruckOrders();

  return { success: true, results };
}


// Advance a demo order simulation step
async function advanceDemoOrder(order, allOrders = null) {
  if (!order.isDemo || order.status === 'DELIVERED') return order;

  // If this is a clone, sync from the original demo
  if (order.demoCloneOf && allOrders) {
    const original = allOrders[order.demoCloneOf];
    if (original && original.isDemo) {
      // Copy position and state from original
      order.demoStep = original.demoStep;
      order.status = original.status;
      order.courierLat = original.courierLat;
      order.courierLon = original.courierLon;
      order.distanceKm = original.distanceKm;
      order.stopsRemaining = original.stopsRemaining;
      order.routePolyline = original.routePolyline;
      order.lastUpdate = new Date().toISOString();
      console.log(`[Demo] Clone ${order.trackingId} synced from ${order.demoCloneOf}`);
      return order;
    }
  }

  const wasPickup = order.status === 'PENDING_PICKUP';

  // Se era in PENDING_PICKUP (demoStep era -1), ora diventa 0 (primo punto del percorso)
  if (wasPickup) {
    order.demoStep = 0;
    order.status = 'IN_TRANSIT';
    order.courierLat = order.demoStartLat;
    order.courierLon = order.demoStartLon;

    // Inizializza distanza e fermate
    const totalDistance = order.demoTotalDistanceKm || 4;
    order.distanceKm = parseFloat(totalDistance.toFixed(1));
    order.stopsRemaining = Math.min(5, order.demoTotalSteps);

    // Crea il percorso completo
    if (order.demoRoutePoints && order.demoRoutePoints.length > 1) {
      order.routePolyline = {
        type: 'LineString',
        coordinates: order.demoRoutePoints
      };
    }

    console.log('[Demo] Order picked up:', order.trackingId);

    // Invia notifica Telegram se abilitata
    await sendPickupNotification(order);
  } else {
    // Avanza normalmente solo se NON era in PENDING_PICKUP
    order.demoStep = (order.demoStep || 0) + 1;

    if (order.demoStep > order.demoTotalSteps) {
      // Delivered!
      order.status = 'DELIVERED';
      order.stopsRemaining = 0;
      order.distanceKm = 0;
      order.courierLat = order.destLat;
      order.courierLon = order.destLon;
      order.routePolyline = null;
    } else if (order.demoRoutePoints && order.demoRoutePoints[order.demoStep]) {
      // Move courier along route points
      const point = order.demoRoutePoints[order.demoStep];
      order.courierLon = point[0];
      order.courierLat = point[1];

      const remainingSteps = order.demoTotalSteps - order.demoStep;
      const totalDistance = order.demoTotalDistanceKm || 4;

      if (remainingSteps === 0) {
        order.distanceKm = 0.15;
        order.stopsRemaining = 0;
        order.routePolyline = null; // No route left
      } else {
        const remainingProgress = remainingSteps / order.demoTotalSteps;
        order.distanceKm = parseFloat((totalDistance * remainingProgress).toFixed(1));
        order.stopsRemaining = Math.max(1, Math.min(5, remainingSteps));

        // Update route polyline to show only remaining path
        const remainingPoints = order.demoRoutePoints.slice(order.demoStep);
        if (remainingPoints.length > 1) {
          order.routePolyline = {
            type: 'LineString',
            coordinates: remainingPoints
          };
        } else {
          order.routePolyline = null;
        }
      }

      // Update status based on progress
      const progress = order.demoStep / order.demoTotalSteps;
      if (progress > 0.8) order.status = 'OUT_FOR_DELIVERY';
      else if (progress > 0.3) order.status = 'IN_TRANSIT';
    }
  }

  // Note: Don't save here! Saving is done by refreshAllOrders() after advancing ALL demos
  order.lastUpdate = new Date().toISOString();

  return order;
}

/**
 * Detect orders that are on the same truck by tracking position history.
 * If 2+ orders have the SAME GPS position for 3 consecutive refreshes, they get grouped.
 */
async function detectSameTruckOrders() {
  try {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const orders = data[STORAGE_KEY] || {};
    let changed = false;

    // Get all orders with GPS coordinates (demo or real, active)
    const ordersWithGPS = Object.values(orders).filter(o =>
      o.courierLat && o.courierLon &&
      o.status !== 'DELIVERED' && o.status !== 'PENDING_PICKUP'
    );

    console.log(`[🚚 Same Truck] Checking ${ordersWithGPS.length} orders with GPS`);

    if (ordersWithGPS.length < 2) {
      return;
    }

    // Round coordinates to ~10m precision
    const roundCoord = (c) => Math.round(c * 10000) / 10000;

    // Update position history for each order (keep last 3 positions)
    for (const order of ordersWithGPS) {
      const currentPos = `${roundCoord(order.courierLat)},${roundCoord(order.courierLon)}`;

      // Initialize history array if not exists
      if (!order.positionHistory) {
        order.positionHistory = [];
      }

      // Add current position to history (only if different from last, to avoid duplicates from same refresh)
      const lastPos = order.positionHistory[order.positionHistory.length - 1];
      if (lastPos !== currentPos) {
        order.positionHistory.push(currentPos);
      }

      // Keep only last 3 positions
      if (order.positionHistory.length > 3) {
        order.positionHistory = order.positionHistory.slice(-3);
      }

      console.log(`[🚚] ${order.trackingId} history: [${order.positionHistory.join(' -> ')}]`);
    }

    // Now check if any orders have matching position histories (at least 3 entries)
    const readyOrders = ordersWithGPS.filter(o => o.positionHistory && o.positionHistory.length >= 3);

    console.log(`[🚚 Same Truck] ${readyOrders.length} orders have 3+ position history entries`);

    // Helper: Check if a position history shows MOVEMENT (at least 2 different positions)
    const hasMovement = (history) => {
      if (!history || history.length < 2) return false;
      const uniquePositions = new Set(history);
      return uniquePositions.size >= 2; // At least 2 different positions = movement
    };

    // Group orders by their position history signature (only if they show movement)
    const historyGroups = {};
    for (const order of readyOrders) {
      // CRITICAL: Only consider orders that are MOVING (not stuck at same point)
      if (!hasMovement(order.positionHistory)) {
        console.log(`[🚚] ${order.trackingId} skipped: stationary (no movement detected)`);
        continue;
      }

      // Create a signature from the history
      const historyKey = order.positionHistory.join('|');
      if (!historyGroups[historyKey]) {
        historyGroups[historyKey] = [];
      }
      historyGroups[historyKey].push(order.trackingId);
    }

    // Find groups with 2+ orders that share the same position history
    for (const [historyKey, orderIds] of Object.entries(historyGroups)) {
      if (orderIds.length >= 2) {
        console.log(`[🚚 Same Truck] ✅ MATCH! Orders ${orderIds.join(', ')} have identical MOVING position history`);

        // Mark all as grouped
        for (const orderId of orderIds) {
          const others = orderIds.filter(id => id !== orderId);
          orders[orderId].sameTruckWith = others;
        }
        changed = true;
      }
    }

    // Clean up: ungroup orders that no longer match
    for (const order of Object.values(orders)) {
      if (order.sameTruckWith && order.sameTruckWith.length > 0) {
        // Check if still matching
        const myHistory = order.positionHistory?.join('|') || '';
        order.sameTruckWith = order.sameTruckWith.filter(otherId => {
          const other = orders[otherId];
          if (!other || other.status === 'DELIVERED') return false;
          const otherHistory = other.positionHistory?.join('|') || '';
          return myHistory === otherHistory && myHistory.length > 0;
        });

        if (order.sameTruckWith.length === 0) {
          delete order.sameTruckWith;
          changed = true;
        }
      }
    }

    // Save if changed
    if (changed) {
      await chrome.storage.local.set({ [STORAGE_KEY]: orders });
      chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });
      console.log('[🚚 Same Truck] Groups updated and saved');
    } else {
      // Still save position history even if no grouping changed  
      await chrome.storage.local.set({ [STORAGE_KEY]: orders });
    }

  } catch (err) {
    console.error('[🚚 Same Truck] Detection error:', err);
  }
}


// Start background refresh loop (runs even when tracker page is closed)
async function startBackgroundRefresh() {
  if (backgroundRefreshActive) {
    console.log('[Background] Refresh loop already active');
    return;
  }

  console.log('[⏰ Scheduler] Starting unified heartbeat loop');
  backgroundRefreshActive = true;

  // Run the loop immediately
  await backgroundRefreshLoop();
}

// Determine the appropriate refresh interval based on order statuses
// Determine the appropriate refresh interval (Heartbeat vs Refresh)
async function getRefreshInterval(orders) {
  const statuses = Object.values(orders).map(o => o.status);
  const hasActiveDelivery = statuses.some(s => ACTIVE_STATUSES.includes(s));
  const hasDemo = Object.values(orders).some(o => o.isDemo && o.status !== 'DELIVERED');

  const settings = await getTelegramSettings();
  const telegramActive = settings && settings.isActive && settings.enableCommands;

  // 1. If tracker is open or we have active deliveries/demo, we MUST refresh every 30s
  if (isTrackerOpen || hasActiveDelivery || hasDemo) {
    if (isTrackerOpen) console.log('[⏰ Scheduler] Tracker UI open - using 30s interval');
    return BACKGROUND_REFRESH_INTERVAL; // 30 seconds
  }

  // 2. If Telegram is active, we want a "Heartbeat" every 25s to keep long polling alive
  if (telegramActive) {
    return HEARTBEAT_INTERVAL; // 25 seconds Heartbeat
  }

  // 3. Otherwise, if there are pending orders, use 3 minutes
  const hasPending = statuses.some(s => PENDING_STATUSES.includes(s));
  if (hasPending) {
    return PENDING_REFRESH_INTERVAL; // 3 minutes
  }

  // Default fallback
  return BACKGROUND_REFRESH_INTERVAL;
}

async function backgroundRefreshLoop(isAlarm = false) {
  try {
    const now = Date.now();
    const data = await chrome.storage.local.get([STORAGE_KEY, LAST_REFRESH_KEY]);
    const orders = data[STORAGE_KEY] || {};
    const lastRefresh = data[LAST_REFRESH_KEY] || 0;
    const settings = await getTelegramSettings();

    const activeOrdersArr = Object.values(orders).filter(o => o.status !== 'DELIVERED');

    // ONLY stop if no active orders AND the tracker UI is closed
    if (activeOrdersArr.length === 0 && !isTrackerOpen) {
      console.log('[⏰ Scheduler] No active orders and UI closed - stopping processes');
      backgroundRefreshActive = false;
      await chrome.alarms.clear(REFRESH_ALARM);
      return;
    }

    if (isAlarm) {
      console.log('[❤️ Heartbeat] ⏰ Alarm triggered - Service Worker awake');
      await debugLog('Alarm triggered - SW awake');

      // Check if we need to do a daily silent refresh (token refresh)
      await checkDailySilentRefresh();

      // Check if we need to do a periodic deep refresh (unconditional token refresh)
      await checkPeriodicDeepRefresh();
    }

    // --- PHASE 1: TELEGRAM POLL ---
    const telegramActive = settings && settings.isActive && settings.enableCommands;
    if (telegramActive && activeOrdersArr.length > 0) {
      if (!telegramPollingActive) {
        console.log('[❤️ Heartbeat] Telegram poll not active, starting/restarting...');
        checkTelegramCommands();
      } else {
        console.log('[❤️ Heartbeat] Telegram poll already running');
      }
    }

    // --- PHASE 2: AMAZON REFRESH ---
    // Determine how often we SHOULD refresh Amazon
    const statuses = activeOrdersArr.map(o => o.status);
    const hasActiveDelivery = statuses.some(s => ACTIVE_STATUSES.includes(s));
    const hasDemo = activeOrdersArr.some(o => o.isDemo);

    // Amazon interval: 30s for active/demo, 3min for pending
    const amazonInterval = (hasActiveDelivery || hasDemo) ? BACKGROUND_REFRESH_INTERVAL : PENDING_REFRESH_INTERVAL;
    const timeSinceLastRefresh = now - lastRefresh;

    if (timeSinceLastRefresh >= amazonInterval) {
      console.log(`[📦 Order] Time for Amazon refresh (${Math.round(timeSinceLastRefresh / 1000)}s since last)`);

      for (const order of activeOrdersArr) {
        await refreshSingleOrder(order.trackingId);
        await new Promise(resolve => setTimeout(resolve, 500));
      }

      // Run Telegram notification checks (status changes)
      await telegramRefreshCycle();

      // Update last refresh timestamp
      await chrome.storage.local.set({ [LAST_REFRESH_KEY]: now });
    } else {
      const remaining = Math.round((amazonInterval - timeSinceLastRefresh) / 1000);
      console.log(`[📦 Order] Skipping Amazon refresh (next in ${remaining}s)`);
    }

    // --- PHASE 3: SCHEDULING ---
    const nextInterval = await getRefreshInterval(orders);
    const delayMinutes = nextInterval / 60000;

    await chrome.alarms.clear(REFRESH_ALARM);
    chrome.alarms.create(REFRESH_ALARM, { delayInMinutes: delayMinutes });

    const type = nextInterval === HEARTBEAT_INTERVAL ? 'Heartbeat' : 'Refresh';
    const delayDisplay = nextInterval < 60000 ? `${nextInterval / 1000}s` : `${delayMinutes.toFixed(1)} min`;
    console.log(`[⏰ Scheduler] Next ${type} scheduled in ${delayDisplay}`);

  } catch (err) {
    console.error('[📦 Order] Background loop error:', err.message);
    // Generic retry in 1 min
    chrome.alarms.create(REFRESH_ALARM, { delayInMinutes: 1 });
  }
}

// Listen for alarm events
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === REFRESH_ALARM) {
    await backgroundRefreshLoop(true);
  }
});

// Check if there are active orders and restart processes if needed
async function checkAndRestartProcesses() {
  try {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const orders = data[STORAGE_KEY] || {};
    const activeOrdersArr = Object.values(orders).filter(o => o.status !== 'DELIVERED');

    if (activeOrdersArr.length > 0) {
      console.log(`[Background] Found ${activeOrdersArr.length} active orders - triggering heartbeat check`);

      // If already active, running backgroundRefreshLoop(false) will just refresh/restart what's needed
      // without creating a second alarm loop because backgroundRefreshLoop clears and sets a new alarm.
      if (!backgroundRefreshActive) {
        startBackgroundRefresh();
      } else {
        // Just trigger a check/restart without scheduling a new loop (it will happen automatically)
        backgroundRefreshLoop(false);
      }
    } else {
      console.log('[Background] No active orders - processes remain stopped');
    }
  } catch (err) {
    console.error('[Background] Error checking orders:', err);
  }
}

// ============================================
// SILENT REFRESH (Token Refresh Mechanism)
// ============================================
// This mechanism "silently" re-syncs all orders from Amazon API
// to refresh CSRF tokens and session data without sending duplicate notifications.
// It's triggered:
// 1. On browser startup (onStartup)
// 2. Once per day (first time a new day is detected)

async function silentRefreshAllOrders(reason = 'unknown') {
  console.log(`[🔄 Silent Refresh] Starting deep refresh (reason: ${reason})`);

  try {
    const data = await chrome.storage.local.get([STORAGE_KEY, NOTIFIED_KEY, LAST_SILENT_REFRESH_DATE_KEY]);
    const orders = data[STORAGE_KEY] || {};
    const lastRefreshDate = data[LAST_SILENT_REFRESH_DATE_KEY] || null;

    // Get today's date string (YYYY-MM-DD)
    const today = new Date().toISOString().split('T')[0];

    // If this is a daily check and we already refreshed today, skip
    if (reason === 'daily_check' && lastRefreshDate === today) {
      console.log('[🔄 Silent Refresh] Already refreshed today, skipping');
      return;
    }

    // For periodic deep refresh, we still only refresh non-delivered orders
    const activeOrders = Object.values(orders).filter(o => !o.isDemo && o.status !== 'DELIVERED');

    if (activeOrders.length === 0) {
      console.log('[🔄 Silent Refresh] No real orders to refresh');
      await chrome.storage.local.set({ [LAST_SILENT_REFRESH_DATE_KEY]: today });
      return;
    }

    console.log(`[🔄 Silent Refresh] Deep refreshing ${activeOrders.length} active order(s)`);

    let refreshedCount = 0;
    let errorCount = 0;

    for (const order of activeOrders) {
      try {
        // If we don't have sourceUrl, we can't do deep refresh - just do normal refresh
        if (!order.sourceUrl) {
          console.log(`[🔄 Silent Refresh] ${order.trackingId}: No sourceUrl, doing normal refresh`);
          const result = await refreshSingleOrder(order.trackingId, false);
          if (result.success) refreshedCount++; else errorCount++;
          await new Promise(resolve => setTimeout(resolve, 500));
          continue;
        }

        console.log(`[🔄 Silent Refresh] ${order.trackingId}: Fetching fresh token from page...`);

        // STEP 1: Fetch the Amazon page to get fresh token
        const response = await fetch(order.sourceUrl);
        const html = await response.text();
        console.log(`[🔄 Silent Refresh] ${order.trackingId}: HTML received (${Math.round(html.length / 1024)} KB)`);

        // STEP 2: Extract CSRF token from HTML
        const patterns = [
          /csrfToken\s*[:=]\s*["']([^"']+)["']/i,
          /["']csrfToken["']\s*[:=]\s*["']([^"']+)["']/i,
          /name="csrfToken"\s+value="([^"]+)"/i,
          /value="([^"]+)"\s+name="csrfToken"/i,
          /<meta[^>]+name="csrf-token"[^>]+content="([^"]+)"/i,
          /CSRF_TOKEN\s*[:=]\s*["']([^"']+)["']/i,
          /csrf-token\s*[:=]\s*["']([^"']+)["']/i
        ];

        let newCsrf = null;
        for (const pattern of patterns) {
          const match = html.match(pattern);
          if (match && match[1]) {
            newCsrf = match[1];
            break;
          }
        }

        if (!newCsrf) {
          console.warn(`[🔄 Silent Refresh] ${order.trackingId}: Could not extract CSRF token, trying normal refresh`);
          const result = await refreshSingleOrder(order.trackingId, false);
          if (result.success) refreshedCount++; else errorCount++;
          await new Promise(resolve => setTimeout(resolve, 500));
          continue;
        }

        console.log(`[🔄 Silent Refresh] ${order.trackingId}: Token refresh:`);
        console.log(`  → OLD: ${order.csrfToken ? order.csrfToken.substring(0, 12) + '...' : 'NOT SET'}`);
        console.log(`  → NEW: ${newCsrf.substring(0, 12)}...`);

        // STEP 3: Update order with new token
        orders[order.trackingId].csrfToken = newCsrf;
        orders[order.trackingId].lastTokenRefresh = Date.now();


        // STEP 4: Fetch fresh tracking data with new token
        const cookies = await chrome.cookies.getAll({ url: `https://${order.domain}` });
        const sessionCookies = cookies.reduce((acc, cookie) => {
          acc[cookie.name] = cookie.value;
          return acc;
        }, {});

        const trackingData = await fetchTrackingData(order.trackingId, newCsrf, sessionCookies, order.domain);

        if (trackingData.success) {
          // Create updated order with fresh data
          const updatedOrder = await createOrderData(order.trackingId, newCsrf, order.domain, trackingData, order.sourceUrl);

          // Preserve user-set and tracking-related data
          preserveOrderFields(updatedOrder, order);
          updatedOrder.lastTokenRefresh = Date.now();

          console.log(`[🔄 Silent Refresh] ${order.trackingId}: Successfully refreshed (status: ${updatedOrder.status})`);

          // Update the order in storage
          orders[order.trackingId] = updatedOrder;
          refreshedCount++;
        } else {
          console.warn(`[🔄 Silent Refresh] ${order.trackingId}: API returned success:false even with fresh token`);
          errorCount++;
        }

        // Small delay between orders
        await new Promise(resolve => setTimeout(resolve, 500));

      } catch (err) {
        console.error(`[🔄 Silent Refresh] Error refreshing ${order.trackingId}:`, err.message);
        errorCount++;
      }
    }

    // Save updated orders
    await chrome.storage.local.set({
      [STORAGE_KEY]: orders,
      [LAST_SILENT_REFRESH_DATE_KEY]: today
    });

    // Update same-truck grouping using refreshed positions (silent refresh counts as a refresh)
    await detectSameTruckOrders();

    console.log(`[🔄 Silent Refresh] Complete. Refreshed: ${refreshedCount}, Errors: ${errorCount}`);

    // Notify UI if open
    chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });

  } catch (err) {
    console.error('[🔄 Silent Refresh] Fatal error:', err);
  }
}


// Check if daily silent refresh is needed (called from backgroundRefreshLoop)
async function checkDailySilentRefresh() {
  try {
    const data = await chrome.storage.local.get(LAST_SILENT_REFRESH_DATE_KEY);
    const lastRefreshDate = data[LAST_SILENT_REFRESH_DATE_KEY] || null;
    const today = new Date().toISOString().split('T')[0];

    if (lastRefreshDate !== today) {
      console.log(`[🔄 Silent Refresh] New day detected (last: ${lastRefreshDate}, today: ${today})`);
      await silentRefreshAllOrders('daily_check');
    }
  } catch (err) {
    console.error('[🔄 Silent Refresh] Error checking daily refresh:', err);
  }
}

// Check if periodic deep refresh is needed (unconditional token refresh every DEEP_REFRESH_INTERVAL)
// This is the "last resort" mechanism to ensure tokens are always fresh
async function checkPeriodicDeepRefresh() {
  try {
    // Check if we're online first
    if (!navigator.onLine) {
      console.log('[🔄 Deep Refresh] Offline - skipping periodic deep refresh');
      return;
    }

    const data = await chrome.storage.local.get([LAST_DEEP_REFRESH_KEY, STORAGE_KEY]);
    const lastDeepRefresh = data[LAST_DEEP_REFRESH_KEY] || 0;
    const orders = data[STORAGE_KEY] || {};
    const now = Date.now();
    const timeSinceLastDeep = now - lastDeepRefresh;

    // Check if any non-delivered orders exist
    const activeOrders = Object.values(orders).filter(o => !o.isDemo && o.status !== 'DELIVERED');

    if (activeOrders.length === 0) {
      console.log('[🔄 Deep Refresh] No active orders to deep refresh');
      return;
    }

    if (timeSinceLastDeep >= DEEP_REFRESH_INTERVAL) {
      console.log(`[🔄 Deep Refresh] ⏰ Time for periodic deep refresh (${Math.round(timeSinceLastDeep / 1000)}s since last)`);
      console.log(`[🔄 Deep Refresh] Interval: ${DEEP_REFRESH_INTERVAL / 1000}s | Orders: ${activeOrders.length}`);

      // Update timestamp BEFORE refresh to prevent concurrent triggers
      await chrome.storage.local.set({ [LAST_DEEP_REFRESH_KEY]: now });

      // Trigger deep refresh with special reason
      await silentRefreshAllOrders('periodic_deep_refresh');
    } else {
      const remaining = Math.round((DEEP_REFRESH_INTERVAL - timeSinceLastDeep) / 1000);
      console.log(`[🔄 Deep Refresh] Next periodic deep refresh in ${remaining}s`);
    }
  } catch (err) {
    console.error('[🔄 Deep Refresh] Error checking periodic deep refresh:', err);
  }
}


// Legacy tracking support for the original popup
async function handleLegacyTracking(request, sendResponse) {
  const domain = request.domain;
  const trackingId = request.trackingId;
  const csrfToken = request.csrfToken;

  if (!domain || !trackingId) {
    sendResponse({ success: false, error: 'Missing tracking info' });
    return;
  }

  try {
    const cookies = await chrome.cookies.getAll({ url: `https://${domain}` });
    const sessionCookies = cookies.reduce((acc, cookie) => {
      acc[cookie.name] = cookie.value;
      return acc;
    }, {});

    const data = await fetchTrackingData(trackingId, csrfToken, sessionCookies, domain);
    sendResponse(data);
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

// ============================================
// TELEGRAM INTEGRATION
// ============================================

// Get Telegram settings
async function getTelegramSettings() {
  const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
  return data[TELEGRAM_STORAGE_KEY] || null;
}

// Get all authorized chat IDs (only enabled users)
function getAllChatIds(settings) {
  if (!settings || !settings.users) return [];
  return settings.users
    .filter(u => u.enabled !== false) // enabled by default if not set
    .map(u => u.chatId)
    .filter(id => id);
}

// Get owner chat ID
function getOwnerChatId(settings) {
  if (!settings || !settings.users) return null;
  const owner = settings.users.find(u => u.isOwner);
  return owner?.chatId || null;
}

// Check if a chat ID is authorized
function isAuthorizedChatId(settings, chatId) {
  const allIds = getAllChatIds(settings);
  return allIds.includes(chatId.toString());
}

// Send message to a specific Telegram chat
async function sendTelegramMessageTo(chatId, text, parseMode = 'Markdown') {
  const settings = await getTelegramSettings();
  if (!settings || !settings.isActive || !settings.botToken) {
    return { ok: false, error: 'Telegram not configured' };
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${settings.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
        parse_mode: parseMode
      })
    });
    return await response.json();
  } catch (error) {
    console.error('[Telegram] Send error:', error);
    return { ok: false, error: error.message };
  }
}

// Send message to ALL authorized Telegram users
async function sendTelegramMessage(text, parseMode = 'Markdown') {
  const settings = await getTelegramSettings();
  if (!settings || !settings.isActive || !settings.botToken) {
    return { ok: false, error: 'Telegram not configured' };
  }

  const chatIds = getAllChatIds(settings);
  if (chatIds.length === 0) {
    return { ok: false, error: 'No chat IDs configured' };
  }

  let lastResult = { ok: false };
  for (const chatId of chatIds) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${settings.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: text,
          parse_mode: parseMode
        })
      });
      lastResult = await response.json();
    } catch (error) {
      console.error('[Telegram] Send error to', chatId, ':', error);
    }
  }
  return lastResult;
}

// Send photo to Telegram from data URL (to all users)
async function sendPhotoToTelegram(dataUrl, caption = '📍 Mappa Tracker') {
  const settings = await getTelegramSettings();
  if (!settings || !settings.isActive || !settings.botToken) {
    return { ok: false, error: 'Telegram not configured' };
  }

  const chatIds = getAllChatIds(settings);
  if (chatIds.length === 0) {
    return { ok: false, error: 'No chat IDs configured' };
  }

  try {
    console.log('[Telegram] Sending photo to', chatIds.length, 'users');

    // Convert data URL to blob
    const base64Data = dataUrl.split(',')[1];
    const binaryData = atob(base64Data);
    const bytes = new Uint8Array(binaryData.length);
    for (let i = 0; i < binaryData.length; i++) {
      bytes[i] = binaryData.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: 'image/png' });

    let lastResult = { ok: false };
    for (const chatId of chatIds) {
      const formData = new FormData();
      formData.append('chat_id', chatId);
      formData.append('photo', blob, 'map.png');
      formData.append('caption', caption);
      formData.append('parse_mode', 'HTML');

      const response = await fetch(`https://api.telegram.org/bot${settings.botToken}/sendPhoto`, {
        method: 'POST',
        body: formData
      });
      lastResult = await response.json();
    }
    return lastResult;
  } catch (error) {
    console.error('[Telegram] Photo send error:', error);
    return { ok: false, error: error.message };
  }
}

// Note: startTelegramLongPoll removed - Telegram polling is now handled by backgroundRefreshLoop heartbeat

// Flush old Telegram messages - process ONLY the last one, ignore the rest
async function flushOldTelegramMessages(settings) {
  try {
    console.log('[Telegram] Checking for accumulated messages...');

    // Get updates with timeout=0 to get only pending messages without waiting
    const response = await fetch(
      `https://api.telegram.org/bot${settings.botToken}/getUpdates?timeout=0`,
      { signal: AbortSignal.timeout(5000) }
    );
    const data = await response.json();

    if (data.ok && data.result && data.result.length > 0) {
      console.log('[Telegram] Found', data.result.length, 'accumulated message(s)');

      // Process ONLY the last message
      const lastUpdate = data.result[data.result.length - 1];

      if (lastUpdate.message && lastUpdate.message.text) {
        const chatId = lastUpdate.message.chat.id.toString();
        if (chatId === settings.chatId) {
          console.log('[Telegram] Processing last accumulated command:', lastUpdate.message.text);
          await handleTelegramCommand(lastUpdate.message.text);
        }
      }

      // Mark ALL messages as read (including the one we just processed)
      settings.lastUpdateId = lastUpdate.update_id;
      await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });

      if (data.result.length > 1) {
        console.log('[Telegram] Skipped', data.result.length - 1, 'older message(s)');
      }
    } else {
      console.log('[Telegram] No accumulated messages');
    }
  } catch (error) {
    console.error('[Telegram] Error processing accumulated messages:', error.message);
  }
}

// Check for Telegram commands - Gapless long polling loop
// Heartbeat alarm acts as a watchdog to restart it if it dies
async function checkTelegramCommands() {
  if (telegramPollingActive) return;

  const settings = await getTelegramSettings();
  if (!settings || !settings.isActive || !settings.enableCommands) {
    return;
  }

  // Check if there are active orders
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};
  const activeOrders = Object.values(orders).filter(o => o.status !== 'DELIVERED');

  if (activeOrders.length === 0) {
    console.log('[Telegram] Poll skipped - no active orders');
    return;
  }

  telegramPollingActive = true;

  // Flush old messages ONLY when restarting from stopped state (not on every recursive call)
  let currentSettings = settings;
  if (telegramNeedsFlush) {
    telegramNeedsFlush = false;
    await flushOldTelegramMessages(settings);
    // Re-read settings to get updated lastUpdateId after flush
    const freshSettings = await getTelegramSettings();
    currentSettings = freshSettings || settings;
  }

  try {
    const offset = currentSettings.lastUpdateId ? currentSettings.lastUpdateId + 1 : 0;
    console.log('[Telegram] Polling for messages (25s timeout)...');
    await debugLog('Poll started (25s timeout)');

    // Long polling with 25 second timeout
    const response = await fetch(
      `https://api.telegram.org/bot${settings.botToken}/getUpdates?offset=${offset}&timeout=25`,
      { signal: AbortSignal.timeout(30000) }
    );
    const result = await response.json();

    if (result.ok && result.result && result.result.length > 0) {
      console.log('[Telegram] Received', result.result.length, 'message(s)');
      await debugLog(`Received ${result.result.length} message(s)`);

      const authorizedChatIds = getAllChatIds(settings);

      for (const update of result.result) {
        if (update.message && update.message.text) {
          const chatId = update.message.chat.id.toString();
          const username = update.message.chat.username || '';
          const firstName = update.message.chat.first_name || '';

          if (authorizedChatIds.includes(chatId)) {
            // Authorized user - process command
            console.log('[Telegram] Processing command from', chatId, ':', update.message.text);
            await handleTelegramCommand(update.message.text, chatId);
          } else {
            // Unknown user - add to pending for review
            console.log('[Telegram] Unknown user detected:', chatId, username || firstName);
            await addPendingUser(chatId, username, firstName);
          }
        }
        settings.lastUpdateId = update.update_id;
      }
      await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
    } else {
      console.log('[Telegram] Poll complete - no new messages');
      await debugLog('Poll complete - no messages');
    }

    // Update health status - success
    await updateTelegramHealth(true);

  } catch (error) {
    console.error('[Telegram] Poll error:', error.message);
    await debugLog(`Poll ERROR: ${error.message}`, 'error');
    await updateTelegramHealth(false, error.message);
  } finally {
    telegramPollingActive = false;

    // Self-recursive call to keep the loop gapless
    // We fetch settings again to be sure they haven't changed
    try {
      const data = await chrome.storage.local.get([STORAGE_KEY, TELEGRAM_STORAGE_KEY]);
      const orders = data[STORAGE_KEY] || {};
      const activeOrdersCount = Object.values(orders).filter(o => o.status !== 'DELIVERED').length;
      const currentSettings = data[TELEGRAM_STORAGE_KEY];

      if (currentSettings && currentSettings.isActive && currentSettings.enableCommands && activeOrdersCount > 0) {
        setTimeout(checkTelegramCommands, 500);
      } else {
        // Polling is stopping - next restart will need to flush
        telegramNeedsFlush = true;
      }
    } catch (e) {
      // If storage fails, we'll rely on the heartbeat alarm to restart
      telegramNeedsFlush = true;
    }
  }
}

// Add a pending user (detected but not yet authorized)
async function addPendingUser(chatId, username, firstName) {
  const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
  const settings = data[TELEGRAM_STORAGE_KEY] || {};

  if (!settings.pendingUsers) settings.pendingUsers = [];

  // Check if already pending
  if (settings.pendingUsers.some(u => u.chatId === chatId)) {
    return;
  }

  settings.pendingUsers.push({
    chatId,
    username,
    firstName,
    detectedAt: Date.now()
  });

  await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
  console.log('[Telegram] Added pending user:', chatId, username || firstName);
}

// Update Telegram health tracking
async function updateTelegramHealth(success, errorMessage = null) {
  const now = Date.now();
  const healthData = (await chrome.storage.local.get(TELEGRAM_HEALTH_KEY))[TELEGRAM_HEALTH_KEY] || {
    lastSuccess: null,
    lastError: null,
    lastErrorMessage: null,
    consecutiveErrors: 0
  };

  if (success) {
    healthData.lastSuccess = now;
    healthData.consecutiveErrors = 0;
  } else {
    healthData.lastError = now;
    healthData.lastErrorMessage = errorMessage;
    healthData.consecutiveErrors = (healthData.consecutiveErrors || 0) + 1;
  }

  await chrome.storage.local.set({ [TELEGRAM_HEALTH_KEY]: healthData });

  // Log warning if too many consecutive errors
  if (healthData.consecutiveErrors >= 5) {
    console.warn('[Telegram] ⚠️ Health alert: ' + healthData.consecutiveErrors + ' consecutive errors!');
  }
}

// Handle Telegram commands
// replyTo: chatId to send the response to (only the user who sent the command)
async function handleTelegramCommand(text, replyTo = null) {
  const command = text.toLowerCase().trim();

  // Helper to send response to the user who sent the command
  const reply = async (message, parseMode = 'Markdown') => {
    if (replyTo) {
      await sendTelegramMessageTo(replyTo, message, parseMode);
    } else {
      await sendTelegramMessage(message, parseMode);
    }
  };

  // /status IT123456 - specific order
  if (command.startsWith('/status ')) {
    const trackingId = text.substring(8).trim().toUpperCase();
    await sendOrderStatusTo(trackingId, replyTo);
    return;
  }

  // /status - list orders or send single order
  if (command === '/status' || command === '/stato') {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const orders = data[STORAGE_KEY] || {};
    const orderList = Object.values(orders).filter(o => o.status !== 'DELIVERED');

    if (orderList.length === 0) {
      await reply('📦 Nessuna spedizione attiva.');
      return;
    }

    if (orderList.length === 1) {
      // Single order - send full status
      await sendOrderStatusTo(orderList[0].trackingId, replyTo);
    } else {
      // Multiple orders - ask which one
      let message = '📦 *Spedizioni attive*\n\nScegli quale visualizzare:\n\n';
      message += '📋 /all - Mostra stato di tutte\n\n';
      for (const order of orderList) {
        const emoji = getStatusEmoji(order.status);
        const displayName = order.customName || order.trackingId;
        let statusInfo = '';
        if (order.distanceKm !== undefined && order.distanceKm !== null) {
          statusInfo = ` - a ${order.distanceKm} km`;
        } else {
          // Pacco non ancora sul camion per la consegna finale
          const waitingMsg = await getWaitingForTruckMessage();
          statusInfo = `\n${waitingMsg}`;
        }
        message += `${emoji} \`/status ${order.trackingId}\` ${displayName}${statusInfo}\n`;
      }
      await reply(message, 'Markdown');
    }
    return;
  }

  // /all - send status for all orders at once
  if (command === '/all' || command === '/tutti') {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const orders = data[STORAGE_KEY] || {};
    const orderList = Object.values(orders).filter(o => o.status !== 'DELIVERED');

    if (orderList.length === 0) {
      await reply('📦 Nessuna spedizione attiva.');
      return;
    }

    // Send status for each order
    for (const order of orderList) {
      await sendOrderStatusTo(order.trackingId, replyTo);
      await new Promise(r => setTimeout(r, 500)); // Small delay between messages
    }
    return;
  }

  // /rename TRACKINGID NuovoNome - rename an order
  if (command.startsWith('/rename ') || command.startsWith('/rinomina ')) {
    const prefix = command.startsWith('/rename') ? 8 : 10;
    const parts = text.substring(prefix).trim().split(' ');
    if (parts.length < 2) {
      await reply('❌ Uso: /rename TRACKINGID NuovoNome');
      return;
    }
    const trackingId = parts[0].toUpperCase();
    const newName = parts.slice(1).join(' ');

    const data = await chrome.storage.local.get(STORAGE_KEY);
    const orders = data[STORAGE_KEY] || {};

    if (!orders[trackingId]) {
      await reply(`❌ Spedizione ${trackingId} non trovata.`);
      return;
    }

    orders[trackingId].customName = newName;
    await chrome.storage.local.set({ [STORAGE_KEY]: orders });
    await reply(`✅ Spedizione rinominata: *${newName}*`, 'Markdown');
    return;
  }

  if (command === '/stop') {
    const settings = await getTelegramSettings();
    settings.isActive = false;
    await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
    await reply('🔕 Notifiche disattivate.\n\n/start per riattivare.');
    return;
  }

  if (command === '/start') {
    const settings = await getTelegramSettings();
    settings.isActive = true;
    await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
    await reply('🔔 Notifiche attivate!\n\nComandi:\n/status - Stato spedizioni\n/stop - Disattiva');
    return;
  }

  // /help - show available commands
  if (command === '/help' || command === '/aiuto') {
    await showHelpTo(replyTo);
    return;
  }

  // DEFAULT: show help for any unknown message
  await showHelpTo(replyTo);
}

// Helper to show commands - to a specific user or all
async function showHelpTo(chatId = null) {
  const message = '📦 *Comandi disponibili:*\n\n' +
    '/status - Stato spedizioni attive\n' +
    '/all - Stato di tutte le spedizioni\n' +
    '/rename ID Nome - Rinomina spedizione\n' +
    '/start - Attiva notifiche\n' +
    '/stop - Disattiva notifiche\n' +
    '/help - Mostra questo messaggio';

  if (chatId) {
    await sendTelegramMessageTo(chatId, message, 'Markdown');
  } else {
    await sendTelegramMessage(message, 'Markdown');
  }
}

// Legacy wrapper for showHelp
async function showHelp() {
  await showHelpTo(null);
}

// Handle /track command - add order from Amazon link
async function handleTrackCommand(url) {
  console.log('[Telegram] Track command received (raw):', url);

  // Clean up URL from Telegram formatting
  let cleanUrl = url
    .replace(/^\/track\s*/i, '')  // Remove /track prefix if present
    .replace(/[<>]/g, '')          // Remove angle brackets
    .replace(/[\[\]()]/g, '')      // Remove markdown brackets
    .replace(/\s+/g, '')           // Remove whitespace
    .trim();

  // Extract URL from text if it contains other text
  const urlMatch = cleanUrl.match(/https?:\/\/[^\s<>"]+/i);
  if (urlMatch) {
    cleanUrl = urlMatch[0];
  }

  console.log('[Telegram] Track command (cleaned):', cleanUrl);

  // Validate URL
  if (!cleanUrl || !cleanUrl.includes('amazon')) {
    await sendTelegramMessage('❌ Link non valido.\n\nUsa: `/track https://www.amazon.it/...`', 'Markdown');
    return;
  }

  // Use the original URL directly - it's already a valid Amazon tracking page
  // ship-track and progress-tracker URLs both work
  let trackingUrl = cleanUrl;

  console.log('[Telegram] Opening URL:', trackingUrl);

  try {
    // Open URL in background tab
    const tab = await chrome.tabs.create({
      url: trackingUrl,
      active: false // Background tab
    });

    console.log('[Telegram] Opened background tab:', tab.id);

    // Wait for page to load
    await new Promise(resolve => {
      const listener = (tabId, changeInfo) => {
        if (tabId === tab.id && changeInfo.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      // Timeout after 15 seconds
      setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, 15000);
    });

    // Wait a bit more for JS to initialize
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Execute extraction script
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: extractOrderInfo
    });

    // Close the background tab
    await chrome.tabs.remove(tab.id);

    if (results && results[0] && results[0].result) {
      const orderInfo = results[0].result;

      if (!orderInfo.trackingId) {
        await sendTelegramMessage('❌ Impossibile estrarre i dati.\n\nPossibili cause:\n• La spedizione non ha ancora un tracking\n• Non sei loggato su Amazon nel browser\n• Il link non è valido');
        return;
      }

      // Use existing handler to add the order (silent mode - don't open tracker)
      await handleOrderExtraction(orderInfo, { id: -1 }, true);

      await sendTelegramMessage(
        `✅ Spedizione aggiunta!\n\n📦 \`${orderInfo.trackingId}\`\n\nUsa /status per vedere lo stato.`,
        'Markdown'
      );
    } else {
      await sendTelegramMessage('❌ Errore durante l\'estrazione dei dati.');
    }

  } catch (error) {
    console.error('[Telegram] Track command error:', error);
    await sendTelegramMessage(`❌ Errore: ${error.message}`);
  }
}

// Helper function to generate the "waiting for truck" message based on notifyPickup setting
async function getWaitingForTruckMessage() {
  const settings = await getTelegramSettings();
  const notifyPickup = settings?.notifyPickup !== false; // Default true

  if (notifyPickup) {
    // Pickup notification is ENABLED
    return `*In attesa di ritiro: la tua spedizione non è ancora sul camion.*\nSarai avvisato appena il pacco sarà caricato sul camion e pronto a essere consegnato.`;
  } else {
    // Pickup notification is DISABLED - remind user to enable it
    return `*In attesa di ritiro: la tua spedizione non è ancora sul camion.*\nRicorda di attivare l'opzione "Notifica pacco sul camion" nelle impostazioni per ricevere una notifica quando il pacco è caricato sul camion dell'autista che effettuerà la consegna.`;
  }
}

// Send status for a specific order
async function sendOrderStatus(trackingId) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};
  const order = orders[trackingId];

  if (!order) {
    await sendTelegramMessage(`❌ Spedizione ${trackingId} non trovata.`);
    return;
  }

  // If order has coordinates, try to send map image
  if (order.courierLat && order.courierLon) {
    console.log('[Telegram] Command: trying to send map for', trackingId);
    const result = await sendMapImage(order);
    if (result.ok) return;
  }

  // Fallback: send text message
  const emoji = getStatusEmoji(order.status);
  const displayName = order.customName ? `*${order.customName}*\n` : '';
  let message = `${emoji} ${displayName}\`${order.trackingId}\`\n`;

  // Mostra info basate sullo stato
  if (order.distanceKm !== undefined && order.distanceKm !== null) {
    message += `In transito - ${order.distanceKm} km dall'arrivo`;
  } else {
    // Pacco non ancora sul camion per la consegna finale (include PENDING_PICKUP)
    const waitingMsg = await getWaitingForTruckMessage();
    message += waitingMsg;
  }

  await sendTelegramMessage(message, 'Markdown');
}

// Send status for a specific order to a specific user (or all if chatId is null)
async function sendOrderStatusTo(trackingId, chatId = null) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};
  const order = orders[trackingId];

  if (!order) {
    if (chatId) {
      await sendTelegramMessageTo(chatId, `❌ Spedizione ${trackingId} non trovata.`, 'Markdown');
    } else {
      await sendTelegramMessage(`❌ Spedizione ${trackingId} non trovata.`, 'Markdown');
    }
    return;
  }

  // If order has coordinates, try to send map image
  if (order.courierLat && order.courierLon) {
    console.log('[Telegram] Command: trying to send map for', trackingId, 'to', chatId || 'all');
    const result = await sendMapImageTo(order, null, chatId);
    if (result.ok) return;
  }

  // Fallback: send text message
  const emoji = getStatusEmoji(order.status);
  const displayName = order.customName ? `*${order.customName}*\n` : '';
  let message = `${emoji} ${displayName}\`${order.trackingId}\`\n`;

  if (order.distanceKm !== undefined && order.distanceKm !== null) {
    message += `In transito - ${order.distanceKm} km dall'arrivo`;
  } else {
    // Pacco non ancora sul camion per la consegna finale (include PENDING_PICKUP)
    const waitingMsg = await getWaitingForTruckMessage();
    message += waitingMsg;
  }

  if (chatId) {
    await sendTelegramMessageTo(chatId, message, 'Markdown');
  } else {
    await sendTelegramMessage(message, 'Markdown');
  }
}

// Send pickup notification when order transitions from PENDING_PICKUP
async function sendPickupNotification(order) {
  const settings = await getTelegramSettings();
  // notifyPickup defaults to true if not set
  const notifyPickup = settings?.notifyPickup !== false;
  if (!settings || !settings.isActive || !notifyPickup) {
    console.log('[Telegram] Pickup notification disabled or Telegram not active');
    return;
  }

  // Solo se lo stato è uno di quelli "attivi" (ritirato, in transito, etc.)
  const isStatusActive = ACTIVE_STATUSES.includes(order.status);
  if (!isStatusActive) {
    return;
  }

  // Verifica che non abbiamo già notificato questo pickup
  const notifiedData = await chrome.storage.local.get(NOTIFIED_KEY);
  const notified = notifiedData[NOTIFIED_KEY] || {};
  const pickupKey = `${order.trackingId}_pickup`;

  if (notified[pickupKey]) {
    console.log('[Telegram] Pickup already notified for', order.trackingId);
    return;
  }

  console.log('[Telegram] Sending pickup notification for', order.trackingId);

  const displayName = order.customName ? `<b>${order.customName}</b>\n<code>${order.trackingId}</code>` : `<code>${order.trackingId}</code>`;
  const message = `🚚 <b>Pacco ritirato!</b>\n\n📦 ${displayName}\n✅ Il corriere ha ritirato il pacco e sta iniziando la consegna`;

  await sendTelegramMessage(message, 'HTML');

  // Marca come notificato
  notified[pickupKey] = Date.now();
  await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });
}

// Send status update (used by Test Connection button)
async function sendStatusUpdate() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};
  const activeOrders = Object.values(orders).filter(o => o.status !== 'DELIVERED');

  if (activeOrders.length === 0) {
    await sendTelegramMessage('📦 Nessuna spedizione attiva.');
    return;
  }

  // Send the "premium" map update for each active order
  for (const order of activeOrders) {
    if (order.courierLat && order.courierLon) {
      await sendMapImage(order);
    } else {
      // Basic text update if no GPS
      const emoji = getStatusEmoji(order.status);
      const displayName = order.customName ? `*${order.customName}*\n\`${order.trackingId}\`` : `\`${order.trackingId}\``;
      let message = `${emoji} ${displayName} (GPS non ancora disponibile)`;
      await sendTelegramMessage(message, 'Markdown');
    }
  }
}

// Send location update
async function sendLocationUpdate() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  // Find active orders with GPS
  const activeOrders = Object.values(orders).filter(o =>
    o.status !== 'DELIVERED' && o.courierLat && o.courierLon
  );

  if (activeOrders.length === 0) {
    await sendTelegramMessage('🚚 Nessun corriere attivo con GPS disponibile.');
    return;
  }

  for (const order of activeOrders) {
    const stopsText = order.stopsRemaining !== undefined ? `${order.stopsRemaining} fermate rimanenti` : 'In viaggio';
    const distanceText = order.distanceKm !== undefined ? `📍 Distanza: ${order.distanceKm} km` : '';

    let message = `🚚 *Corriere in arrivo!*\n\n`;
    message += `📦 \`${order.trackingId}\`\n`;
    message += `⏱ ${stopsText}\n`;
    if (distanceText) message += `${distanceText}\n`;
    message += `\n📍 [Vedi su mappa](https://www.google.com/maps?q=${order.courierLat},${order.courierLon})`;

    await sendTelegramMessage(message, 'Markdown');

    // Try to capture and send screenshot
    await captureAndSendScreenshot(order.trackingId);
  }
}
// Send map image to Telegram (generated directly in background using OffscreenCanvas)
// Sends to all enabled users, or to a specific chatId if provided
async function sendMapImage(order, customCaption = null) {
  return await sendMapImageTo(order, customCaption, null);
}

// Send map image to a specific user (or all if chatId is null)
async function sendMapImageTo(order, customCaption = null, chatId = null) {
  console.log('[Telegram] Generating map image for', order.trackingId, 'to', chatId || 'all users');

  const settings = await getTelegramSettings();
  if (!settings || !settings.isActive) {
    return { ok: false, error: 'Telegram not configured' };
  }

  // Need courier coordinates at minimum
  if (!order || !order.courierLat || !order.courierLon) {
    return { ok: false, error: 'No GPS coordinates' };
  }

  try {
    const TILE_SIZE = 256;
    const WIDTH = 800;
    const HEIGHT = 600;

    // Map state calculations
    const courierLatLng = { lat: order.courierLat, lng: order.courierLon };
    const destLatLng = (order.destLat && order.destLon) ? { lat: order.destLat, lng: order.destLon } : null;

    // Calculate center and zoom
    let captureCenter, captureZoom;
    if (destLatLng) {
      // Midpoint
      captureCenter = {
        lat: (courierLatLng.lat + destLatLng.lat) / 2,
        lng: (courierLatLng.lng + destLatLng.lng) / 2
      };
      // Determine zoom based on distance
      const latDiff = Math.abs(courierLatLng.lat - destLatLng.lat);
      const lngDiff = Math.abs(courierLatLng.lng - destLatLng.lng);
      const maxDiff = Math.max(latDiff * 1.8, lngDiff);

      if (maxDiff < 0.005) captureZoom = 17;
      else if (maxDiff < 0.012) captureZoom = 16;
      else if (maxDiff < 0.025) captureZoom = 15;
      else if (maxDiff < 0.06) captureZoom = 14;
      else if (maxDiff < 0.15) captureZoom = 13;
      else if (maxDiff < 0.4) captureZoom = 11;
      else captureZoom = 10;
    } else {
      captureCenter = courierLatLng;
      captureZoom = 16;
    }

    // Math helpers
    const latLngToTile = (lat, lng, zoom) => {
      const x = Math.floor((lng + 180) / 360 * Math.pow(2, zoom));
      const y = Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * Math.pow(2, zoom));
      return { x, y };
    };

    const latLngToPixel = (lat, lng, centerLat, centerLng, zoom, canvasWidth, canvasHeight) => {
      const scale = Math.pow(2, zoom);
      const worldX = (lng + 180) / 360 * TILE_SIZE * scale;
      const worldY = (1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * TILE_SIZE * scale;
      const centerWorldX = (centerLng + 180) / 360 * TILE_SIZE * scale;
      const centerWorldY = (1 - Math.log(Math.tan(centerLat * Math.PI / 180) + 1 / Math.cos(centerLat * Math.PI / 180)) / Math.PI) / 2 * TILE_SIZE * scale;
      return {
        x: worldX - centerWorldX + canvasWidth / 2,
        y: worldY - centerWorldY + canvasHeight / 2
      };
    };

    // Use OffscreenCanvas (MV3 standard for background rendering)
    const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
    const ctx = canvas.getContext('2d');

    // Fill background
    ctx.fillStyle = '#f5f5f7';
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    // Calculate tiles needed
    const centerTile = latLngToTile(captureCenter.lat, captureCenter.lng, captureZoom);
    const scale = Math.pow(2, captureZoom);
    const centerWorldX = (captureCenter.lng + 180) / 360 * TILE_SIZE * scale;
    const centerWorldY = (1 - Math.log(Math.tan(captureCenter.lat * Math.PI / 180) + 1 / Math.cos(captureCenter.lat * Math.PI / 180)) / Math.PI) / 2 * TILE_SIZE * scale;

    const tilePromises = [];
    const tilesX = Math.ceil(WIDTH / TILE_SIZE) + 2;
    const tilesY = Math.ceil(HEIGHT / TILE_SIZE) + 2;

    for (let dx = -Math.floor(tilesX / 2); dx <= Math.floor(tilesX / 2); dx++) {
      for (let dy = -Math.floor(tilesY / 2); dy <= Math.floor(tilesY / 2); dy++) {
        const tileX = centerTile.x + dx;
        const tileY = centerTile.y + dy;
        const tileUrl = `https://tile.openstreetmap.org/${captureZoom}/${tileX}/${tileY}.png`;
        const canvasX = tileX * TILE_SIZE - centerWorldX + WIDTH / 2;
        const canvasY = tileY * TILE_SIZE - centerWorldY + HEIGHT / 2;

        tilePromises.push(
          fetch(tileUrl)
            .then(res => res.blob())
            .then(blob => createImageBitmap(blob))
            .then(bitmap => {
              ctx.drawImage(bitmap, canvasX, canvasY, TILE_SIZE, TILE_SIZE);
            })
            .catch(() => { }) // Skip failed tiles
        );
      }
    }

    await Promise.all(tilePromises);

    // Draw markers
    if (destLatLng) {
      const pos = latLngToPixel(destLatLng.lat, destLatLng.lng, captureCenter.lat, captureCenter.lng, captureZoom, WIDTH, HEIGHT);
      ctx.fillStyle = '#ff5a5a'; ctx.beginPath(); ctx.arc(pos.x, pos.y, 16, 0, 2 * Math.PI); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 3; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 20px Arial'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('🏠', pos.x, pos.y);
    }

    const courierPos = latLngToPixel(courierLatLng.lat, courierLatLng.lng, captureCenter.lat, captureCenter.lng, captureZoom, WIDTH, HEIGHT);
    ctx.fillStyle = '#00d4aa'; ctx.beginPath(); ctx.arc(courierPos.x, courierPos.y, 18, 0, 2 * Math.PI); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 3; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = 'bold 22px Arial'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('🚚', courierPos.x, courierPos.y);

    // Convert canvas to blob
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });

    // Build caption
    let caption;
    if (customCaption) {
      caption = customCaption;
    } else {
      const statusEmoji = getStatusEmoji(order.status);
      const displayName = order.customName ? `${order.customName}</b>\n<code>${order.trackingId}</code>` : `${order.trackingId}</b>`;
      caption = `${statusEmoji} <b>${displayName}\n`;
      if (order.distanceKm !== undefined && order.distanceKm !== null) {
        caption += `📍 A ${order.distanceKm} km dall'arrivo`;
      }
    }

    // Determine target chat IDs
    const targetChatIds = chatId ? [chatId] : getAllChatIds(settings);

    if (targetChatIds.length === 0) {
      return { ok: false, error: 'No chat IDs to send to' };
    }

    let lastResult = { ok: false };
    for (const targetId of targetChatIds) {
      const formData = new FormData();
      formData.append('chat_id', targetId);
      formData.append('photo', blob, 'map.jpg');
      formData.append('caption', caption);
      formData.append('parse_mode', 'HTML');

      console.log('[Telegram] Sending map to', targetId);
      const telegramResponse = await fetch(`https://api.telegram.org/bot${settings.botToken}/sendPhoto`, {
        method: 'POST',
        body: formData
      });
      lastResult = await telegramResponse.json();
    }

    return lastResult;

  } catch (error) {
    console.error('[Telegram] sendMapImage error:', error);
    return { ok: false, error: error.message };
  }
}

// Legacy function name for compatibility
async function captureAndSendScreenshot(trackingId) {
  // Get order data
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  // Find order by trackingId or get first active one
  let order = null;
  if (trackingId && orders[trackingId]) {
    order = orders[trackingId];
  } else {
    // Get first active order with GPS
    order = Object.values(orders).find(o =>
      o.status !== 'DELIVERED' && o.courierLat && o.courierLon
    );
  }

  if (!order) {
    await sendTelegramMessage('❌ Nessun ordine attivo con GPS disponibile.');
    return { ok: false, error: 'No order with GPS' };
  }

  return await sendMapImage(order);
}

// Get status emoji
function getStatusEmoji(status) {
  switch (status) {
    case 'DELIVERED': return '✅';
    case 'OUT_FOR_DELIVERY': return '🚚';
    case 'IN_TRANSIT': return '📦';
    case 'PENDING_PICKUP':
    case 'NOT_READY': return '⏳';
    default: return '❓';
  }
}

// Check if we should send proximity notification
async function checkProximityNotifications(order) {
  const settings = await getTelegramSettings();
  if (!settings || !settings.isActive || !settings.notifyNearby) {
    return;
  }

  if (!order.distanceKm || order.status === 'DELIVERED') {
    return;
  }

  // Convert km to meters
  const distanceMeters = order.distanceKm * 1000;
  const threshold = settings.nearbyDistance || 500;

  // Check if we've already notified for this order at this threshold
  const notifiedData = await chrome.storage.local.get([NOTIFIED_KEY, STORAGE_KEY]);
  const notified = notifiedData[NOTIFIED_KEY] || {};
  const allOrders = notifiedData[STORAGE_KEY] || {};

  // Use fresh order data from storage (has latest sameTruckWith info)
  const freshOrder = allOrders[order.trackingId] || order;
  const notifyKey = `${freshOrder.trackingId}_nearby_${threshold}`;

  // Hysteresis: reset the notification flag if courier moved away beyond 1.5x the threshold
  const resetThreshold = threshold * 1.5;
  if (distanceMeters > resetThreshold && notified[notifyKey]) {
    console.log('[Telegram] Courier moved away, resetting proximity flag for', freshOrder.trackingId);
    delete notified[notifyKey];
    await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });
  }

  // Check if this order OR any order in its group was already notified
  if (freshOrder.sameTruckWith && freshOrder.sameTruckWith.length > 0) {
    for (const otherId of freshOrder.sameTruckWith) {
      const otherKey = `${otherId}_nearby_${threshold}`;
      if (notified[otherKey]) {
        console.log('[Telegram] Group already notified via', otherId, '- skipping', freshOrder.trackingId);
        return;
      }
    }
  }

  if (distanceMeters <= threshold && !notified[notifyKey]) {
    console.log('[Telegram] Sending proximity notification for', freshOrder.trackingId, 'at', freshOrder.distanceKm, 'km');

    // Mark this order AND all grouped orders as notified IMMEDIATELY
    notified[notifyKey] = Date.now();
    if (freshOrder.sameTruckWith) {
      for (const otherId of freshOrder.sameTruckWith) {
        notified[`${otherId}_nearby_${threshold}`] = Date.now();
      }
    }
    await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });

    // Build notification message
    let caption;

    if (freshOrder.sameTruckWith && freshOrder.sameTruckWith.length > 0) {
      // GROUPED notification - show all packages
      const allPackages = [freshOrder, ...freshOrder.sameTruckWith.map(id => allOrders[id]).filter(o => o)];
      const packageCount = allPackages.length;
      const packageNames = allPackages.map(o => o.customName || o.trackingId);


      caption = `🚚 <b>Corriere vicino!</b>\n\n` +
        `📦 <b>${packageCount} pacchi sullo stesso camion:</b>\n` +
        packageNames.map(n => `  • ${n}`).join('\n') +
        `\n\n📍 A circa ${freshOrder.distanceKm} km da te`;

      console.log('[Telegram] Sending GROUPED notification for', packageCount, 'packages');
    } else {
      // Single package notification
      const displayName = freshOrder.customName ? `<b>${freshOrder.customName}</b>\n<code>${freshOrder.trackingId}</code>` : `<code>${freshOrder.trackingId}</code>`;
      caption = `🚚 <b>Corriere vicino!</b>\n\n📦 ${displayName}\n📍 A circa ${freshOrder.distanceKm} km da te`;
    }

    // Send map with caption
    await sendMapImage(freshOrder, caption);
    console.log('[Telegram] Sent proximity notification for', freshOrder.trackingId);

  } else if (distanceMeters <= threshold) {
    console.log('[Telegram] Already notified proximity for', freshOrder.trackingId);
  }
}


// Check if we should send distance step notification (every X meters of approach)
async function checkDistanceStepNotification(order) {
  const settings = await getTelegramSettings();

  if (!settings || !settings.isActive || !settings.notifyEveryDistance) {
    return;
  }

  if (!order.distanceKm || order.status === 'DELIVERED') {
    return;
  }

  const distanceMeters = order.distanceKm * 1000;
  const stepMeters = settings.notifyEveryMeters || 1000;

  // Calculate which "step" the courier is at (e.g., 3500m with 1000m step = step 3)
  const currentStep = Math.floor(distanceMeters / stepMeters);

  const notifiedData = await chrome.storage.local.get([NOTIFIED_KEY, STORAGE_KEY]);
  const notified = notifiedData[NOTIFIED_KEY] || {};
  const allOrders = notifiedData[STORAGE_KEY] || {};

  // Use fresh order data from storage
  const freshOrder = allOrders[order.trackingId] || order;

  // Key format: trackingId_distanceStep_stepSize
  const notifyKey = `${freshOrder.trackingId}_distanceStep_${stepMeters}`;
  const lastNotifiedStep = notified[notifyKey];

  // Check if any order in the group was already notified for this step
  if (freshOrder.sameTruckWith && freshOrder.sameTruckWith.length > 0) {
    for (const otherId of freshOrder.sameTruckWith) {
      const otherKey = `${otherId}_distanceStep_${stepMeters}`;
      const otherLastStep = notified[otherKey];
      if (otherLastStep !== undefined && otherLastStep === currentStep) {
        console.log('[Telegram] Group already notified distance step via', otherId, '- skipping', freshOrder.trackingId);
        // Still update our own step counter
        notified[notifyKey] = currentStep;
        await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });
        return;
      }
    }
  }

  // Only notify if we crossed into a new (lower) step - courier is getting closer
  if (lastNotifiedStep !== undefined && currentStep < lastNotifiedStep) {
    const steppedDistance = (currentStep + 1) * stepMeters / 1000;
    console.log('[Telegram] Distance step notification:', freshOrder.trackingId, 'crossed', steppedDistance, 'km mark');

    // Update step for this order AND all grouped orders
    notified[notifyKey] = currentStep;
    if (freshOrder.sameTruckWith) {
      for (const otherId of freshOrder.sameTruckWith) {
        notified[`${otherId}_distanceStep_${stepMeters}`] = currentStep;
      }
    }
    await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });

    // Send notification
    if (freshOrder.courierLat && freshOrder.courierLon) {
      // Build grouped caption if applicable
      if (freshOrder.sameTruckWith && freshOrder.sameTruckWith.length > 0) {
        const allPackages = [freshOrder, ...freshOrder.sameTruckWith.map(id => allOrders[id]).filter(o => o)];
        const packageNames = allPackages.map(o => o.customName || o.trackingId);
        const caption = `🚚 <b>${allPackages.length} pacchi sullo stesso camion</b>\n` +
          packageNames.map(n => `📦 ${n}`).join('\n') +
          `\n\n📍 A circa ${freshOrder.distanceKm} km da te`;
        await sendMapImage(freshOrder, caption);
      } else {
        await sendMapImage(freshOrder);
      }
    } else {
      await sendOrderStatus(freshOrder.trackingId);
    }

    console.log('[Telegram] Sent distance step notification for', freshOrder.trackingId);
  } else if (lastNotifiedStep === undefined) {
    // First detection: just record the current step without notifying
    notified[notifyKey] = currentStep;
    await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });
    console.log('[Telegram] Initial distance step recorded for', freshOrder.trackingId, ':', currentStep);
  } else if (currentStep > lastNotifiedStep) {
    // Courier moved away - update the step
    notified[notifyKey] = currentStep;
    await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });
    console.log('[Telegram] Courier moved away, updating step for', freshOrder.trackingId, ':', currentStep);
  }
}


// Check if we should send delivery notification AND auto-remove delivered order
async function checkDeliveryNotification(order) {
  if (order.status !== 'DELIVERED') {
    return;
  }

  const settings = await getTelegramSettings();
  const notifyEnabled = settings && settings.isActive && settings.notifyDelivered;
  // autoRemoveDelivered defaults to true if not set
  const autoRemove = settings ? (settings.autoRemoveDelivered !== false) : true;

  // --- STEP 1: Send Telegram notification (if enabled) ---
  if (notifyEnabled) {
    const notifiedData = await chrome.storage.local.get([NOTIFIED_KEY, STORAGE_KEY]);
    const notified = notifiedData[NOTIFIED_KEY] || {};
    const allOrders = notifiedData[STORAGE_KEY] || {};
    const freshOrder = allOrders[order.trackingId] || order;
    const notifyKey = `${freshOrder.trackingId}_delivered`;

    // Check if this order OR any order in its group was already notified
    if (freshOrder.sameTruckWith && freshOrder.sameTruckWith.length > 0) {
      for (const otherId of freshOrder.sameTruckWith) {
        if (notified[`${otherId}_delivered`]) {
          console.log('[Telegram] Group already notified delivery via', otherId, '- skipping', freshOrder.trackingId);
          // Still mark this one as notified
          notified[notifyKey] = Date.now();
          await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });
          return;
        }
      }
    }

    if (!notified[notifyKey]) {
      console.log('[Telegram] Sending delivery notification for', freshOrder.trackingId);

      let message;
      if (freshOrder.sameTruckWith && freshOrder.sameTruckWith.length > 0) {
        // GROUPED delivery notification
        const allPackages = [freshOrder, ...freshOrder.sameTruckWith.map(id => allOrders[id]).filter(o => o && o.status === 'DELIVERED')];
        if (allPackages.length > 1) {
          const packageNames = allPackages.map(o => o.customName || o.trackingId);
          message = `✅ *${allPackages.length} pacchi consegnati!*\n\n` +
            packageNames.map(n => `📦 ${n}`).join('\n') +
            `\n\n🕐 ${new Date().toLocaleString('it-IT')}`;

          // Mark all as notified
          for (const pkg of allPackages) {
            notified[`${pkg.trackingId}_delivered`] = Date.now();
          }
        } else {
          const displayName = freshOrder.customName ? `*${freshOrder.customName}*\n\`${freshOrder.trackingId}\`` : `\`${freshOrder.trackingId}\``;
          message = `✅ *Pacco consegnato!*\n\n📦 ${displayName}\n🕐 ${new Date().toLocaleString('it-IT')}`;
          notified[notifyKey] = Date.now();
        }
      } else {
        // Single package
        const displayName = freshOrder.customName ? `*${freshOrder.customName}*\n\`${freshOrder.trackingId}\`` : `\`${freshOrder.trackingId}\``;
        message = `✅ *Pacco consegnato!*\n\n📦 ${displayName}\n🕐 ${new Date().toLocaleString('it-IT')}`;
        notified[notifyKey] = Date.now();
      }

      await sendTelegramMessage(message, 'Markdown');
      await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });

      console.log('[Telegram] Sent delivery notification for', freshOrder.trackingId);
    } else {
      console.log('[Telegram] Already notified delivery for', freshOrder.trackingId);
    }
  }


  // --- STEP 2: Auto-remove delivered order (if enabled) ---
  if (autoRemove) {
    // Wait a bit before removing to allow UI to show "Delivered" state
    console.log('[Background] Waiting 5s before auto-removing delivered order:', order.trackingId);

    setTimeout(async () => {
      // Re-fetch fresh data at removal time
      const orderData = await chrome.storage.local.get(STORAGE_KEY);
      const orders = orderData[STORAGE_KEY] || {};

      const currentOrder = orders[order.trackingId];
      if (currentOrder && currentOrder.status === 'DELIVERED') {
        console.log('[Background] Auto-removing delivered order now:', order.trackingId);

        // Clean up group references before removing
        if (currentOrder.sameTruckWith && currentOrder.sameTruckWith.length > 0) {
          console.log('[Background] Cleaning up group references for:', order.trackingId, '- group:', currentOrder.sameTruckWith);
          for (const otherId of currentOrder.sameTruckWith) {
            const otherOrder = orders[otherId];
            if (otherOrder && otherOrder.sameTruckWith) {
              console.log('[Background] Removing', order.trackingId, 'from', otherId, 'group');
              otherOrder.sameTruckWith = otherOrder.sameTruckWith.filter(id => id !== order.trackingId);
              if (otherOrder.sameTruckWith.length === 0) {
                console.log('[Background]', otherId, 'is now a single order');
                delete otherOrder.sameTruckWith;
              }
            }
          }
        }

        delete orders[order.trackingId];
        await chrome.storage.local.set({ [STORAGE_KEY]: orders });
        chrome.runtime.sendMessage({ action: 'ordersUpdated' }).catch(() => { });
        console.log('[Background] Order removed and groups updated:', order.trackingId);
      }
    }, 5000); // 5 seconds delay
  }
}



// Integrate Telegram checks into refresh cycle (notifications only, commands use long poll)
async function telegramRefreshCycle() {
  const settings = await getTelegramSettings();
  if (!settings || !settings.isActive) {
    return;
  }

  // NOTE: Commands are now handled by long polling loop (checkTelegramCommands)
  // This function only handles notifications

  // Check all orders for notifications
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const orders = data[STORAGE_KEY] || {};

  for (const order of Object.values(orders)) {
    await checkProximityNotifications(order);
    await checkDistanceStepNotification(order);
    await checkDeliveryNotification(order);
    await sendPickupNotification(order);
  }

  // Check for periodic notifications
  if (settings.periodicNotify && settings.periodicInterval) {
    await checkPeriodicNotification(orders, settings);
  }
}

// Check if we should send periodic status notification
async function checkPeriodicNotification(orders, settings) {
  const interval = (settings.periodicInterval || 5) * 60 * 1000; // Convert to ms

  // Get last periodic notification time and last known positions
  const notifiedData = await chrome.storage.local.get(NOTIFIED_KEY);
  const notified = notifiedData[NOTIFIED_KEY] || {};
  const lastPeriodicKey = 'lastPeriodicNotification';
  const lastTime = notified[lastPeriodicKey] || 0;
  const now = Date.now();

  // Check if enough time has passed
  if (now - lastTime < interval) {
    return;
  }

  // Check if there are any active (non-delivered) orders
  const activeOrders = Object.values(orders).filter(o => o.status !== 'DELIVERED');

  if (activeOrders.length === 0) {
    return;
  }

  // Track if at least one notification was sent
  let anySent = false;

  // Send status for active orders only if position changed
  for (const order of activeOrders) {
    const positionKey = `lastPosition_${order.trackingId}`;
    const lastPosition = notified[positionKey];

    // Build current position string (null if no GPS)
    const currentPosition = (order.courierLat && order.courierLon)
      ? `${order.courierLat.toFixed(4)},${order.courierLon.toFixed(4)}`
      : null;

    // Skip if position hasn't changed (including if both are null = no GPS yet)
    if (currentPosition === lastPosition) {
      console.log('[Telegram] Periodic: skipping', order.trackingId, '- position unchanged:', currentPosition || 'no GPS');
      continue;
    }

    // Skip if no GPS data yet (don't send "waiting" message repeatedly)
    if (!currentPosition) {
      console.log('[Telegram] Periodic: skipping', order.trackingId, '- no GPS data yet');
      continue;
    }

    // Position changed! Send notification
    console.log('[Telegram] Periodic: position changed for', order.trackingId,
      'from', lastPosition || 'none', 'to', currentPosition);

    // If order has GPS, try to send map image
    if (order.courierLat && order.courierLon) {
      console.log('[Telegram] Periodic: sending map for', order.trackingId);
      const result = await sendMapImage(order);
      if (result.ok) {
        // Update last known position
        notified[positionKey] = currentPosition;
        anySent = true;
      } else {
        // If map fails, just log and skip (don't send confusing text fallback)
        console.log('[Telegram] Periodic: map failed for', order.trackingId, '- skipping');
      }
    }
  }

  // Update last check time (always, to maintain the interval)
  notified[lastPeriodicKey] = now;
  await chrome.storage.local.set({ [NOTIFIED_KEY]: notified });

  if (anySent) {
    console.log('[Telegram] Sent periodic notifications cycle');
  } else {
    console.log('[Telegram] Periodic check complete - no position changes detected');
  }
}

