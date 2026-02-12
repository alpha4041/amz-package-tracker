# Release Notes

## Version 1.3.4 - Live Map Updates (February 12, 2026)

### New Features
- **Live Map Updates**: Map now updates in real-time as courier positions change
  - Automatic updates every 30 seconds without manual refresh
  - Smart view preservation to prevent jarring map repositioning
  - Seamless marker updates for courier and destination locations

### Technical Improvements
- Added Chrome storage change listeners for real-time data synchronization
- Enhanced map view preservation during live updates in both tracker and popup
- Improved user experience with non-disruptive position updates

### How to Install
1. Download `amz-package-tracker-v1.3.4-extension.zip`
2. Extract the contents to a folder
3. Open Chrome/Edge and go to `chrome://extensions/` (or `edge://extensions/`)
4. Enable "Developer mode"
5. Click "Load unpacked"
6. Select the extracted folder

### Package Contents
- All extension files (background.js, content.js, popup, tracker, settings)
- Leaflet.js map library
- Icons and assets
- Manifest V3 configuration

---

For older releases, see git history.
