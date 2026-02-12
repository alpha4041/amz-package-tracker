// Amazon page FAB tracker trigger (right-click flow disabled).
// Visible only on order-detail or tracking pages, hidden on order list/home pages.
(function () {
  const AUTO_TRACK_KEY = 'amzTrackerAutoTrackOnLoad';
  const FAB_WRAP_ID = 'amz-tracker-fab-wrap';
  const FAB_BTN_ID = 'amz-tracker-fab-btn';
  const FAB_STYLE_ID = 'amz-tracker-fab-style';

  function isTrackingPage() {
    const href = window.location.href;
    return href.includes('/ship-track') || href.includes('/progress-tracker') || href.includes('/your-orders/pop');
  }

  function isOrderHistoryPage() {
    const href = window.location.href;
    return href.includes('/order-history') || href.includes('/your-orders/orders');
  }

  function isOrderDetailPage() {
    const href = window.location.href;
    if (href.includes('/order-details') || href.includes('/summary/edit.html')) return true;
    const breadcrumb = document.body ? document.body.textContent || '' : '';
    return /dettagli dell'ordine|order details/i.test(breadcrumb);
  }

  function shouldShowFab() {
    if (isTrackingPage()) return true;
    if (isOrderHistoryPage()) return false;
    return isOrderDetailPage();
  }

  function findTrackLink() {
    const links = Array.from(document.querySelectorAll('a[href], button, input[type="button"]'));
    return links.find((el) => {
      const txt = (el.textContent || el.value || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const href = el.getAttribute && (el.getAttribute('href') || '');
      return txt.includes('traccia il mio pacco') ||
        txt.includes('traccia pacco') ||
        txt.includes('track package') ||
        (href && (href.includes('/ship-track') || href.includes('/progress-tracker')));
    }) || null;
  }

  function sendTrackMessage(silent = false) {
    return chrome.runtime.sendMessage({ action: 'trackCurrentOrderFromTab', silent }).catch(() => { });
  }

  function ensureStyle() {
    if (document.getElementById(FAB_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = FAB_STYLE_ID;
    style.textContent = `
      @keyframes amzTrackerPulse {
        0% { transform: scale(1); box-shadow: 0 8px 22px rgba(255,153,0,0.38); }
        50% { transform: scale(1.06); box-shadow: 0 10px 26px rgba(255,153,0,0.50); }
        100% { transform: scale(1); box-shadow: 0 8px 22px rgba(255,153,0,0.38); }
      }
      #${FAB_WRAP_ID} {
        position: fixed;
        left: 540px;
        top: 102px;
        transform: none;
        width: 72px;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        z-index: 2147483647;
      }
      #${FAB_WRAP_ID} .amz-tracker-label {
        background: #0f1a3a;
        color: #fff;
        border-radius: 12px;
        font-size: 12px;
        font-weight: 800;
        letter-spacing: .5px;
        padding: 6px 10px;
        line-height: 1;
        box-shadow: 0 4px 12px rgba(0,0,0,.28);
        user-select: none;
      }
      #${FAB_BTN_ID} {
        width: 64px;
        height: 64px;
        border: 0;
        border-radius: 50%;
        cursor: pointer;
        background: linear-gradient(135deg, #ff9900, #e68a00);
        color: #fff;
        font-size: 30px;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 8px 22px rgba(255,153,0,0.38);
        animation: amzTrackerPulse 1.2s ease-in-out infinite;
      }
      #${FAB_BTN_ID}:hover { filter: brightness(1.03); }
      #${FAB_BTN_ID}:active { transform: scale(.97); }
      /* Keep fixed position across resize to avoid jumping. */
    `;
    document.documentElement.appendChild(style);
  }

  function removeFab() {
    const wrap = document.getElementById(FAB_WRAP_ID);
    if (wrap) wrap.remove();
  }

  function placeFab() {
    const wrap = document.getElementById(FAB_WRAP_ID);
    if (!wrap) return;
    // Anchor to the real central content container (not header/nav containers).
    function findContentAnchor() {
      // Tracking page: use tracking-specific blocks first.
      if (isTrackingPage()) {
        const trackSpecific =
          document.querySelector('.pt-delivery-card-trackingId') ||
          document.querySelector('.tracking-event-trackingId-text') ||
          document.querySelector('.a-carousel-col.a-carousel-center') ||
          document.querySelector('a[href*="/gp/product/"] img.asin-image');
        if (trackSpecific) {
          const c = trackSpecific.closest('.a-container, .a-section, .a-box, .a-row');
          if (c) return c;
        }

        // Text fallback for italian tracking pages.
        const trackHeading = Array.from(document.querySelectorAll('h1,h2,h3,span,div')).find((el) => {
          const t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          return t.includes('consegna da amazon') || t.includes('numero della spedizione');
        });
        if (trackHeading) {
          const c = trackHeading.closest('.a-container, .a-section, .a-box, .a-row');
          if (c) return c;
        }
      }

      const heading = Array.from(document.querySelectorAll('h1,h2,h3,span,div')).find((el) => {
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return t.includes("dettagli dell'ordine") || t.includes('consegna da amazon');
      });
      if (heading) {
        const c = heading.closest('.a-container, .a-section, .a-box');
        if (c) return c;
      }

      // Fallback heuristic: pick centered, medium-width content container.
      const candidates = Array.from(document.querySelectorAll('.a-container, #a-page .a-section'))
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 700 && r.width < (window.innerWidth - 120) && r.left > 40 && r.top > 80)
        .sort((a, b) => b.r.width - a.r.width);
      return candidates[0]?.el || null;
    }

    const contentAnchor = findContentAnchor();
    let baseLeft = 80;
    if (contentAnchor) {
      const r = contentAnchor.getBoundingClientRect();
      baseLeft = Math.max(0, r.left);
    }

    // Tunable horizontal offset from content left edge.
    const offsetFromContentLeft = 520;
    const leftPx = baseLeft + offsetFromContentLeft;

    wrap.style.position = 'fixed';
    wrap.style.left = `${Math.round(leftPx)}px`;
    wrap.style.top = '102px';
    wrap.style.right = 'auto';
    wrap.style.transform = 'none';
  }

  function ensureFab() {
    ensureStyle();
    if (!shouldShowFab()) {
      removeFab();
      return;
    }

    let wrap = document.getElementById(FAB_WRAP_ID);
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = FAB_WRAP_ID;
      wrap.innerHTML = `
        <div class="amz-tracker-label">TRACCIA</div>
        <button id="${FAB_BTN_ID}" type="button" aria-label="Traccia ordine">📦</button>
      `;
      document.documentElement.appendChild(wrap);
    }

    const fabBtn = wrap.querySelector(`#${FAB_BTN_ID}`);
    fabBtn.onclick = async (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (isTrackingPage()) {
        await sendTrackMessage(false);
        return;
      }

      const link = findTrackLink();
      if (link) {
        try { sessionStorage.setItem(AUTO_TRACK_KEY, '1'); } catch (_) { }
        link.click();
      } else {
        await sendTrackMessage(false);
      }
    };

    placeFab();
  }

  function runAutoTrackIfPending() {
    try {
      const shouldAutoTrack = sessionStorage.getItem(AUTO_TRACK_KEY) === '1';
      if (!shouldAutoTrack) return;
      sessionStorage.removeItem(AUTO_TRACK_KEY);
      setTimeout(() => { sendTrackMessage(false); }, 300);
    } catch (_) { }
  }

  function boot() {
    ensureFab();
    runAutoTrackIfPending();
    setTimeout(placeFab, 120);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  window.addEventListener('popstate', () => setTimeout(boot, 80));
  window.addEventListener('pageshow', () => setTimeout(boot, 80));
  window.addEventListener('resize', () => setTimeout(placeFab, 50));
})();
