# Amazon Package Tracker

A Chrome/Edge browser extension that tracks Amazon packages with GPS visualization on an interactive map.

## Overview

Amazon Package Tracker is a Manifest V3 browser extension that allows users to monitor their Amazon deliveries in real-time with GPS tracking visualization. The extension provides:

- 📦 Real-time package tracking from multiple Amazon domains
- 🗺️ Interactive map visualization using Leaflet.js
- 🔔 Telegram notifications for delivery updates
- 📊 Multiple package monitoring with status grouping
- 🚚 Same-truck order grouping
- ⚙️ Customizable settings and refresh intervals

## Features

### Core Functionality
- **GPS Tracking**: Visual representation of package location on interactive maps
- **Multi-Domain Support**: Works with Amazon sites across 20+ countries
- **Status Tracking**: Real-time updates for delivery status (In Transit, Out for Delivery, Delivered, etc.)
- **Background Refresh**: Automatic updates every 30 seconds for active deliveries
- **Order Management**: Add, remove, and rename tracked orders

### Advanced Features
- **Telegram Integration**: Push notifications for delivery updates
- **Order Grouping**: Automatically groups packages on the same delivery truck
- **Context Menu Integration**: Right-click on Amazon order pages to start tracking
- **Debug Logging**: Built-in debug mode for troubleshooting

## Architecture

### Components

1. **background.js** (Service Worker)
   - Handles API calls to Amazon tracking endpoints
   - Manages background refresh logic
   - Telegram notification system
   - Context menu management
   - Order data synchronization

2. **content.js** (Content Script)
   - Injects into Amazon pages
   - Extracts order information from DOM
   - Communicates with background service worker

3. **popup.html/js** (Extension Popup)
   - Quick overview of tracked orders
   - Interactive map display
   - Order status visualization
   - Tab-based navigation between orders

4. **tracker.html/js** (Full-page Tracker)
   - Dedicated tracking interface
   - Larger map view
   - Detailed order information
   - Auto-refresh functionality

5. **settings.html/js** (Settings Page)
   - Telegram bot configuration
   - Debug log viewing
   - Extension preferences

### Technology Stack
- **Manifest V3**: Latest Chrome extension API
- **Leaflet.js**: Interactive map library
- **OpenStreetMap**: Map tile provider
- **Chrome Storage API**: Local data persistence
- **Chrome Alarms API**: Background task scheduling

## Installation

### For Development
1. Clone or extract the extension files
2. Open Chrome/Edge and navigate to `chrome://extensions/` (or `edge://extensions/`)
3. Enable "Developer mode"
4. Click "Load unpacked"
5. Select the extension directory

### For Production
Package the extension as a .crx file or publish to the Chrome Web Store.

## Usage

### Adding Orders
1. Navigate to an Amazon order page
2. Right-click anywhere on the page
3. Select "Traccia questo ordine" (Track this order)
4. The order will be added to your tracked list

### Viewing Tracked Orders
- Click the extension icon for a quick popup view
- Open the full tracker page for detailed information
- View orders on an interactive map with real-time updates

### Telegram Notifications
1. Open the extension settings
2. Configure your Telegram bot token and chat ID
3. Enable notifications for delivery status changes

## Development

### File Structure
```
amz-package-tracker/
├── background.js          # Service worker
├── content.js            # Content script
├── pageScript.js         # Page-level script
├── popup.html/js         # Popup interface
├── tracker.html/js/css   # Full tracker page
├── settings.html/js      # Settings page
├── manifest.json         # Extension manifest
├── icons/               # Extension icons
└── leaflet/             # Leaflet.js library
```

### Key APIs Used
- `chrome.storage.local`: Order data persistence
- `chrome.contextMenus`: Right-click menu integration
- `chrome.alarms`: Background refresh scheduling
- `chrome.scripting`: DOM injection for order extraction
- `chrome.cookies`: Amazon session management

### Refresh Logic
- **Active deliveries**: 30-second intervals
- **Pending orders**: 3-minute intervals
- **Deep refresh**: 15-minute token refresh
- **Telegram polling**: 25-second heartbeat

## Configuration

### Supported Amazon Domains
The extension works with Amazon sites in:
- 🇺🇸 United States (.com)
- 🇬🇧 United Kingdom (.co.uk)
- 🇨🇦 Canada (.ca)
- 🇩🇪 Germany (.de)
- 🇪🇸 Spain (.es)
- 🇫🇷 France (.fr)
- 🇮🇹 Italy (.it)
- 🇯🇵 Japan (.co.jp)
- And 15+ more regions

### Storage Keys
- `trackedOrders`: Main order data
- `telegramSettings`: Telegram configuration
- `notifiedOrders`: Notification tracking
- `orderGroups`: Same-truck grouping data
- `debugLog`: Debug logging data

## Troubleshooting

### Enable Debug Logging
1. Open extension settings
2. Enable "Debug Log"
3. View logs in the settings page

### Common Issues
- **Orders not tracking**: Ensure you're logged into Amazon
- **Map not loading**: Check internet connection and CSP settings
- **Notifications not working**: Verify Telegram bot configuration

## Privacy & Security

- All order data is stored locally in Chrome storage
- No data is sent to external servers (except Amazon and Telegram APIs)
- Session cookies are used only for Amazon API calls
- Codebase indexing does not store code on external servers

## Version

Current version: **1.3.4**

## License

This extension is for personal use. Amazon and related trademarks are property of Amazon.com, Inc.

## Contributing

When contributing to this project:
1. Follow existing code style
2. Test on multiple Amazon domains
3. Ensure Manifest V3 compliance
4. Update documentation for new features

## Roadmap

- [ ] Multi-language support
- [ ] Enhanced notification options
- [ ] Export/import tracked orders
- [ ] Historical tracking data
- [ ] Delivery time predictions
