# Project Rules for Amazon Package Tracker

## Project Overview
This is a Chrome/Edge browser extension (Manifest V3) that tracks Amazon packages with GPS visualization. The extension uses a service worker architecture with content scripts, popup UI, and full-page tracker interface.

## Technology Stack
- **Platform**: Chrome Extension Manifest V3
- **Languages**: JavaScript (vanilla, no frameworks)
- **Libraries**: Leaflet.js for maps, OpenStreetMap tiles
- **APIs**: Chrome Extension APIs (storage, alarms, contextMenus, scripting, cookies)
- **External APIs**: Amazon tracking endpoints, Telegram Bot API

## Code Style & Conventions

### JavaScript
- Use `const` and `let` (no `var`)
- Use async/await for asynchronous operations
- Prefer arrow functions for callbacks
- Use template literals for string interpolation
- Add JSDoc comments for complex functions
- Keep functions focused and single-purpose

### Naming Conventions
- **Variables**: camelCase (e.g., `trackedOrders`, `telegramSettings`)
- **Constants**: UPPER_SNAKE_CASE (e.g., `STORAGE_KEY`, `REFRESH_ALARM`)
- **Functions**: camelCase with descriptive verbs (e.g., `getOrderStatus`, `refreshSingleOrder`)
- **Storage Keys**: camelCase with descriptive suffixes (e.g., `trackedOrders`, `notifiedOrders`)

### File Organization
- `background.js`: Service worker - handles all background tasks, API calls, notifications
- `content.js`: Content script - DOM extraction from Amazon pages
- `pageScript.js`: Page-level script injected into Amazon pages
- `popup.js`: Popup UI logic - quick view of tracked orders
- `tracker.js`: Full tracker page - detailed order management
- `settings.js`: Settings page - configuration and debug logs

## Architecture Patterns

### Message Passing
- Use `chrome.runtime.sendMessage()` for one-time requests
- Use `chrome.runtime.onMessage.addListener()` for receiving messages
- Always check for `chrome.runtime.lastError` in callbacks
- Send response with `sendResponse()` in message listeners

### Storage Management
- Use `chrome.storage.local` for all persistent data
- Always use async/await with storage operations
- Key-value structure: `{ [STORAGE_KEY]: { [orderId]: orderData } }`
- Update storage atomically - read, modify, write

### Background Refresh
- Use `chrome.alarms` API for periodic tasks
- Separate intervals for active/pending/completed orders
- Implement heartbeat mechanism for keepalive
- Check online status before making network requests

### Error Handling
- Wrap API calls in try-catch blocks
- Provide fallback values for missing data
- Log errors to console in development
- Use debug logging system for troubleshooting

## Amazon API Integration

### Order Tracking
- Extract tracking IDs from Amazon order pages
- Use session cookies for authenticated requests
- Parse HTML responses (no official API)
- Handle multiple Amazon domains (.com, .it, .co.uk, etc.)

### Status Categories
- **Active**: `OUT_FOR_DELIVERY`, `IN_TRANSIT`, `PICKED_UP`
- **Pending**: `NOT_READY`, `PENDING_PICKUP`
- **Completed**: `DELIVERED`, `UNKNOWN`

### Refresh Logic
- Active orders: 30-second intervals
- Pending orders: 3-minute intervals
- Deep refresh: 15 minutes (token refresh)
- Respect rate limits - don't spam Amazon servers

## Map Integration (Leaflet.js)

### Map Initialization
- Use Leaflet.js for map rendering
- OpenStreetMap tiles as base layer
- Store map instance globally for updates
- Handle marker creation and updates

### GPS Visualization
- Show package location with custom markers
- Draw routes with polylines
- Auto-zoom to fit all markers
- Update in real-time without full reload

## Telegram Notifications

### Bot Integration
- Store bot token and chat ID in `telegramSettings`
- Use long polling for receiving messages
- Send formatted messages for status updates
- Track notified orders to avoid duplicates

### Message Format
- Use emojis for status indicators
- Include order name, status, and timestamp
- Provide tracking links
- Format with Markdown for readability

## Testing & Debugging

### Debug Logging
- Implement `debugLog(event, type)` function
- Store logs in `chrome.storage.local`
- Provide UI in settings page to view logs
- Keep last 100 log entries

### Testing Checklist
- Test on multiple Amazon domains
- Verify context menu integration
- Check background refresh functionality
- Ensure popup and tracker UI sync
- Test Telegram notifications
- Verify map rendering and updates

## Security & Privacy

### Data Privacy
- All data stored locally (no external servers)
- Use session cookies only for Amazon API calls
- Don't expose sensitive data in logs
- Clear old tracking data periodically

### Content Security Policy
- Follow Manifest V3 CSP requirements
- No inline scripts or eval()
- Whitelist external resources (maps, tiles)
- Use `world: 'MAIN'` for DOM access when needed

## Extension Best Practices

### Manifest V3 Compliance
- Use service worker instead of background page
- Implement proper alarm-based scheduling
- Use `scripting` API for content injection
- Handle service worker lifecycle properly

### Performance
- Minimize storage operations
- Batch updates when possible
- Use efficient DOM queries
- Cleanup unused data and listeners

### User Experience
- Show loading states for async operations
- Provide feedback for user actions
- Handle edge cases gracefully
- Keep UI responsive

## Development Workflow

### Making Changes
1. Test changes in developer mode
2. Check console for errors
3. Verify storage data structure
4. Test across different Amazon domains
5. Ensure background refresh still works

### Adding Features
1. Update manifest.json if new permissions needed
2. Add storage keys to constants section
3. Implement feature with error handling
4. Update UI to reflect changes
5. Test thoroughly before release

### Code Review Checklist
- [ ] Follows code style conventions
- [ ] No `var` declarations
- [ ] Proper error handling
- [ ] Storage operations are async
- [ ] Message passing uses correct patterns
- [ ] No memory leaks (cleanup listeners)
- [ ] Tested on multiple domains
- [ ] Debug logging added for key operations

## Common Gotchas

### Service Worker Lifecycle
- Service workers can be terminated at any time
- Use `chrome.alarms` for persistent scheduling
- Don't rely on global state persisting
- Implement heartbeat for critical tasks

### Amazon Page Variations
- Amazon HTML structure varies by region
- Use flexible selectors (multiple fallbacks)
- Handle missing elements gracefully
- Test on .com, .it, .co.uk at minimum

### Chrome Extension APIs
- Always check `chrome.runtime.lastError`
- Storage operations return promises in Manifest V3
- Content scripts can't access all extension APIs
- Use message passing between contexts

## Useful Commands

### Development
```bash
# No build process - direct extension loading
# Just load unpacked in chrome://extensions/
```

### Git Workflow
```bash
git add .
git commit -m "feat: description of changes"
git push
```

## Resources

- [Chrome Extension Manifest V3 Docs](https://developer.chrome.com/docs/extensions/mv3/)
- [Leaflet.js Documentation](https://leafletjs.com/)
- [OpenStreetMap Tiles](https://wiki.openstreetmap.org/wiki/Tiles)
- [Telegram Bot API](https://core.telegram.org/bots/api)
