// Settings Page JavaScript
// Manages Telegram configuration with multi-user support

const TELEGRAM_STORAGE_KEY = 'telegramSettings';

// Default settings - now with multi-user support
const defaultSettings = {
    botToken: '',
    users: [], // Array of user objects { chatId, name, username, isOwner, verified }
    notifyNearby: true,
    nearbyDistance: 500,
    notifyPickup: true,
    notifyDelivered: true,
    periodicNotify: false,
    periodicInterval: 10,
    notifyEveryDistance: false,
    notifyEveryMeters: 1000,
    enableCommands: true,
    autoRemoveDelivered: true,
    lastUpdateId: 0,
    isActive: false,
    pendingUsers: [] // Users detected but not yet added
};

// Load settings from storage
async function loadSettings() {
    const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
    const settings = { ...defaultSettings, ...data[TELEGRAM_STORAGE_KEY] };

    // Migration: convert old chatId format to new users array
    if (settings.chatId && (!settings.users || settings.users.length === 0)) {
        settings.users = [{
            chatId: settings.chatId,
            name: '',
            username: '',
            isOwner: true,
            verified: true
        }];
        delete settings.chatId;
    }

    // Ensure users array exists
    if (!settings.users) settings.users = [];
    if (!settings.pendingUsers) settings.pendingUsers = [];

    // Populate form
    document.getElementById('botToken').value = settings.botToken || '';

    // Show bot link if configured
    if (settings.botToken && settings.botUsername) {
        showBotLink(settings.botUsername);
    } else if (settings.botToken) {
        // Try to fetch bot username
        fetchBotUsername(settings.botToken);
    }

    // Populate owner
    const owner = settings.users.find(u => u.isOwner);
    if (owner) {
        document.getElementById('ownerChatId').value = owner.chatId || '';
        document.getElementById('ownerName').value = owner.name || '';
    }

    // Populate additional users
    renderAdditionalUsers(settings.users.filter(u => !u.isOwner));

    // Populate notification preferences
    document.getElementById('notifyNearby').checked = settings.notifyNearby;
    document.getElementById('nearbyDistance').value = settings.nearbyDistance;
    document.getElementById('notifyPickup').checked = settings.notifyPickup !== false;
    document.getElementById('notifyDelivered').checked = settings.notifyDelivered;
    document.getElementById('periodicNotify').checked = settings.periodicNotify;
    document.getElementById('periodicInterval').value = settings.periodicInterval || 10;
    document.getElementById('periodicIntervalGroup').style.display = settings.periodicNotify ? 'block' : 'none';
    document.getElementById('notifyEveryDistance').checked = settings.notifyEveryDistance || false;
    document.getElementById('notifyEveryMeters').value = settings.notifyEveryMeters || 1000;
    document.getElementById('notifyEveryDistanceGroup').style.display = settings.notifyEveryDistance ? 'block' : 'none';
    document.getElementById('enableCommands').checked = settings.enableCommands;
    document.getElementById('autoRemoveDelivered').checked = settings.autoRemoveDelivered !== false;

    updateStatus(settings);

    // Show pending users if any
    if (settings.pendingUsers && settings.pendingUsers.length > 0) {
        renderPendingUsers(settings.pendingUsers);
    }

    return settings;
}

// Fetch bot username from token and display it
async function fetchBotUsername(botToken) {
    try {
        const response = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
        const data = await response.json();
        if (data.ok && data.result.username) {
            showBotLink(data.result.username);
            // Save username for next time
            const storageData = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
            const settings = storageData[TELEGRAM_STORAGE_KEY] || {};
            settings.botUsername = data.result.username;
            await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
        }
    } catch (e) {
        console.log('[Settings] Could not fetch bot username');
    }
}

// Show bot link box
function showBotLink(username) {
    const box = document.getElementById('botLinkBox');
    const urlEl = document.getElementById('botLinkUrl');

    box.style.display = 'block';
    urlEl.textContent = `@${username}`;
    urlEl.dataset.link = `https://t.me/${username}`;
}

// Copy bot link to clipboard (called when clicking the bot link)
async function copyBotLink() {
    const urlEl = document.getElementById('botLinkUrl');
    const link = urlEl.dataset.link || `https://t.me/${urlEl.textContent.replace('@', '')}`;
    const originalText = urlEl.textContent;

    try {
        await navigator.clipboard.writeText(link);
        urlEl.textContent = '✅ Copiato!';
        setTimeout(() => { urlEl.textContent = originalText; }, 1500);
    } catch (e) {
        console.error('Copy failed', e);
    }
}

// Render additional users list
function renderAdditionalUsers(users) {
    const container = document.getElementById('additionalUsersList');
    container.innerHTML = '';

    users.forEach((user, index) => {
        const row = createUserRow(user, index);
        container.appendChild(row);
    });
}

// Create a user row element
function createUserRow(user, index) {
    const row = document.createElement('div');
    row.className = 'user-row';
    row.dataset.index = index;

    const isEnabled = user.enabled !== false; // enabled by default
    if (!isEnabled) row.classList.add('disabled');

    row.innerHTML = `
        <label class="user-checkbox">
            <input type="checkbox" class="user-enabled-check" ${isEnabled ? 'checked' : ''}>
            <span class="checkmark"></span>
        </label>
        <div class="user-fields">
            <input type="text" class="chatid-input" value="${user.chatId || ''}" placeholder="Chat ID" data-field="chatId">
            <input type="text" class="name-input" value="${user.name || ''}" placeholder="Nome" data-field="name">
        </div>
        <div class="user-actions">
            <button class="btn-find">Trova</button>
            <button class="btn-remove" title="Rimuovi">×</button>
        </div>
    `;

    // Event listeners
    row.querySelector('.user-enabled-check').addEventListener('change', (e) => {
        toggleUserEnabled(index);
        row.classList.toggle('disabled', !e.target.checked);
    });
    row.querySelector('.btn-find').addEventListener('click', () => findUserChatId(row));
    row.querySelector('.btn-remove').addEventListener('click', () => removeUser(index));

    // Auto-save on input change
    row.querySelectorAll('input').forEach(input => {
        input.addEventListener('change', saveSettings);
    });

    return row;
}

// Render pending users (detected but not added)
function renderPendingUsers(pendingUsers) {
    const section = document.getElementById('pendingUsersSection');
    const list = document.getElementById('pendingUsersList');

    if (!pendingUsers || pendingUsers.length === 0) {
        section.style.display = 'none';
        return;
    }

    section.style.display = 'block';
    list.innerHTML = '';

    pendingUsers.forEach((user, index) => {
        const item = document.createElement('div');
        item.className = 'pending-user-item';
        item.innerHTML = `
            <span><strong>${user.username || user.firstName || 'Utente'}</strong> (${user.chatId})</span>
            <div>
                <button class="btn-test" style="padding: 0.3rem 0.5rem; font-size: 0.8rem;" onclick="addPendingUser(${index})">✅ Aggiungi</button>
                <button class="btn-remove" style="padding: 0.3rem 0.5rem; font-size: 0.8rem;" onclick="dismissPendingUser(${index})">❌</button>
            </div>
        `;
        list.appendChild(item);
    });
}

// Add pending user to users list
async function addPendingUser(index) {
    const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
    const settings = { ...defaultSettings, ...data[TELEGRAM_STORAGE_KEY] };

    if (settings.pendingUsers && settings.pendingUsers[index]) {
        const pendingUser = settings.pendingUsers[index];

        // Add to users list
        settings.users.push({
            chatId: pendingUser.chatId,
            name: pendingUser.username || pendingUser.firstName || '',
            username: pendingUser.username || '',
            isOwner: false,
            verified: true
        });

        // Remove from pending
        settings.pendingUsers.splice(index, 1);

        await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
        loadSettings();
        showTestResult('success', `✅ Utente ${pendingUser.username || pendingUser.chatId} aggiunto!`);
    }
}

// Dismiss pending user
async function dismissPendingUser(index) {
    const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
    const settings = { ...defaultSettings, ...data[TELEGRAM_STORAGE_KEY] };

    if (settings.pendingUsers && settings.pendingUsers[index]) {
        settings.pendingUsers.splice(index, 1);
        await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
        loadSettings();
    }
}

// Make functions globally accessible
window.addPendingUser = addPendingUser;
window.dismissPendingUser = dismissPendingUser;

// Add new user row
function addUserRow() {
    const container = document.getElementById('additionalUsersList');
    const index = container.children.length;
    const row = createUserRow({ chatId: '', name: '', verified: false, enabled: true }, index);
    container.appendChild(row);

    // Focus on the chatId input
    row.querySelector('.chatid-input').focus();
}

// Toggle user enabled/disabled
async function toggleUserEnabled(index) {
    const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
    const settings = { ...defaultSettings, ...data[TELEGRAM_STORAGE_KEY] };

    const additionalUsers = settings.users.filter(u => !u.isOwner);
    if (additionalUsers[index]) {
        const userChatId = additionalUsers[index].chatId;
        const user = settings.users.find(u => u.chatId === userChatId && !u.isOwner);
        if (user) {
            user.enabled = user.enabled === false ? true : false;
            await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
            loadSettings();

            const statusText = user.enabled ? 'attivato' : 'disattivato';
            showTestResult('success', `${user.enabled ? '🔔' : '🔕'} Utente ${user.name || user.chatId} ${statusText}`);
        }
    }
}

// Remove user from list
async function removeUser(index) {
    const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
    const settings = { ...defaultSettings, ...data[TELEGRAM_STORAGE_KEY] };

    const additionalUsers = settings.users.filter(u => !u.isOwner);
    if (additionalUsers[index]) {
        const userChatId = additionalUsers[index].chatId;
        settings.users = settings.users.filter(u => u.isOwner || u.chatId !== userChatId);
        await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });
        loadSettings();
    }
}

// Get user info from Telegram API using chatId
async function getUserInfo(botToken, chatId) {
    try {
        const response = await fetch(`https://api.telegram.org/bot${botToken}/getChat?chat_id=${chatId}`);
        const data = await response.json();

        if (data.ok) {
            return {
                chatId: data.result.id.toString(),
                username: data.result.username || '',
                firstName: data.result.first_name || '',
                lastName: data.result.last_name || '',
                type: data.result.type
            };
        }
        return null;
    } catch (error) {
        console.error('[Settings] Error getting user info:', error);
        return null;
    }
}

// Save settings to storage
async function saveSettings() {
    const botToken = document.getElementById('botToken').value.trim();
    const ownerChatId = document.getElementById('ownerChatId').value.trim();
    const ownerName = document.getElementById('ownerName').value.trim();

    // Load existing settings to preserve enabled state
    const existingData = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
    const existingSettings = existingData[TELEGRAM_STORAGE_KEY] || {};
    const existingUsers = existingSettings.users || [];

    // Helper to get existing user's enabled state
    const getExistingEnabled = (chatId) => {
        const existing = existingUsers.find(u => u.chatId === chatId);
        return existing ? existing.enabled : true; // default enabled
    };

    // Collect additional users from DOM, preserving enabled state
    const additionalUsers = [];
    document.querySelectorAll('#additionalUsersList .user-row').forEach(row => {
        const chatId = row.querySelector('.chatid-input').value.trim();
        const name = row.querySelector('.name-input').value.trim();
        const checkbox = row.querySelector('.user-enabled-check');
        const isEnabled = checkbox ? checkbox.checked : getExistingEnabled(chatId);

        if (chatId) {
            additionalUsers.push({
                chatId,
                name,
                username: '',
                isOwner: false,
                enabled: isEnabled
            });
        }
    });

    // Build users array
    const users = [];
    if (ownerChatId) {
        users.push({
            chatId: ownerChatId,
            name: ownerName,
            username: '',
            isOwner: true,
            enabled: true // owner always enabled
        });
    }
    users.push(...additionalUsers);

    const settings = {
        botToken,
        users,
        botUsername: existingSettings.botUsername || '',
        notifyNearby: document.getElementById('notifyNearby').checked,
        nearbyDistance: parseInt(document.getElementById('nearbyDistance').value) || 500,
        notifyPickup: document.getElementById('notifyPickup').checked,
        notifyDelivered: document.getElementById('notifyDelivered').checked,
        periodicNotify: document.getElementById('periodicNotify').checked,
        periodicInterval: parseInt(document.getElementById('periodicInterval').value) || 10,
        notifyEveryDistance: document.getElementById('notifyEveryDistance').checked,
        notifyEveryMeters: parseInt(document.getElementById('notifyEveryMeters').value) || 1000,
        enableCommands: document.getElementById('enableCommands').checked,
        autoRemoveDelivered: document.getElementById('autoRemoveDelivered').checked,
        lastUpdateId: existingSettings.lastUpdateId || 0,
        isActive: false,
        pendingUsers: existingSettings.pendingUsers || []
    };

    // Validate and set active
    if (settings.botToken && users.length > 0 && users[0].chatId) {
        settings.isActive = true;
    }

    await chrome.storage.local.set({ [TELEGRAM_STORAGE_KEY]: settings });

    // Notify background script
    chrome.runtime.sendMessage({ action: 'telegramSettingsUpdated', settings }).catch(() => { });

    // Show auto-save toast
    showAutoSaveToast();
    updateStatus(settings);
}

// Show auto-save toast notification
function showAutoSaveToast() {
    const toast = document.getElementById('autoSaveToast');
    if (toast) {
        toast.classList.add('show');
        setTimeout(() => {
            toast.classList.remove('show');
        }, 2000);
    }
}

// Update status badge
function updateStatus(settings) {
    const statusEl = document.getElementById('telegramStatus');
    const owner = settings.users?.find(u => u.isOwner);

    if (settings.isActive && settings.botToken && owner?.chatId) {
        const userCount = settings.users.length;
        const userText = userCount > 1 ? `${userCount} utenti` : '1 utente';
        statusEl.innerHTML = `<span class="status-badge success">✅ Telegram configurato (${userText})</span>`;
    } else if (settings.botToken) {
        statusEl.innerHTML = '<span class="status-badge pending">⚠️ Configurazione incompleta</span>';
    } else {
        statusEl.innerHTML = '<span class="status-badge error">❌ Non configurato</span>';
    }
}

// Test Telegram connection for all users
async function testTelegram() {
    const botToken = document.getElementById('botToken').value.trim();
    const ownerChatId = document.getElementById('ownerChatId').value.trim();

    if (!botToken) {
        showTestResult('error', '❌ Inserisci il Bot Token');
        return;
    }

    if (!ownerChatId) {
        showTestResult('error', '❌ Inserisci almeno il Chat ID del proprietario');
        return;
    }

    showTestResult('pending', '⏳ Test in corso...');

    try {
        // Verify bot token
        const botInfoResponse = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
        const botInfo = await botInfoResponse.json();

        if (!botInfo.ok) {
            showTestResult('error', `❌ Token non valido: ${botInfo.description}`);
            return;
        }

        const botName = botInfo.result.username;

        // Get saved settings to find enabled users
        const data = await chrome.storage.local.get(TELEGRAM_STORAGE_KEY);
        const settings = data[TELEGRAM_STORAGE_KEY] || {};

        // Collect enabled chat IDs (owner is always tested)
        const chatIdsToTest = new Set();
        chatIdsToTest.add(ownerChatId);

        if (settings.users) {
            settings.users.forEach(user => {
                // Only test enabled users (enabled by default if not set)
                if (user.enabled !== false && user.chatId && !user.isOwner) {
                    chatIdsToTest.add(user.chatId);
                }
            });
        }

        // Test each chat ID
        let successCount = 0;
        let failedUsers = [];

        for (const chatId of chatIdsToTest) {
            try {
                const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        chat_id: chatId,
                        text: '🧪 *Test connessione riuscito!*\n\nAmazon Package Tracker è connesso.',
                        parse_mode: 'Markdown'
                    })
                });
                const result = await response.json();

                if (result.ok) {
                    successCount++;
                } else {
                    console.log('[Test] Failed for', chatId, ':', result.description);
                    failedUsers.push(chatId);
                }
            } catch (e) {
                console.log('[Test] Error for', chatId, ':', e.message);
                failedUsers.push(chatId);
            }
        }

        if (failedUsers.length === 0) {
            showTestResult('success', `✅ Connessione riuscita!\n\nBot: @${botName}\n${successCount} utent${successCount > 1 ? 'i' : 'e'} collegat${successCount > 1 ? 'i' : 'o'}.`);
            await saveSettings();
        } else {
            showTestResult('error', `⚠️ ${successCount} riusciti, ${failedUsers.length} falliti.\n\nChat ID non validi: ${failedUsers.join(', ')}`);
        }

    } catch (error) {
        showTestResult('error', `❌ Errore di rete: ${error.message}`);
    }
}

// Update user name in the form
function updateUserName(chatId, name) {
    if (!name) return;

    // Check owner
    if (document.getElementById('ownerChatId').value === chatId) {
        const nameInput = document.getElementById('ownerName');
        if (!nameInput.value) nameInput.value = name;
        document.getElementById('ownerStatus').textContent = '✅';
        return;
    }

    // Check additional users
    document.querySelectorAll('#additionalUsersList .user-row').forEach(row => {
        if (row.querySelector('[data-field="chatId"]').value === chatId) {
            const nameInput = row.querySelector('[data-field="name"]');
            if (!nameInput.value) nameInput.value = name;
            row.querySelector('.user-status').textContent = '✅';
        }
    });
}

// Test connection for a single user
async function testUserConnection(chatId) {
    const botToken = document.getElementById('botToken').value.trim();

    if (!botToken || !chatId) {
        showTestResult('error', '❌ Token o Chat ID mancante');
        return;
    }

    try {
        const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: '🧪 Test connessione riuscito!',
                parse_mode: 'Markdown'
            })
        });
        const result = await response.json();

        if (result.ok) {
            showTestResult('success', `✅ Messaggio inviato a ${chatId}`);
            const userInfo = await getUserInfo(botToken, chatId);
            if (userInfo) {
                updateUserName(chatId, userInfo.username || userInfo.firstName);
            }
        } else {
            showTestResult('error', `❌ Errore: ${result.description}`);
        }
    } catch (error) {
        showTestResult('error', `❌ Errore di rete: ${error.message}`);
    }
}

// Show test result
function showTestResult(type, message) {
    const resultEl = document.getElementById('testResult');
    resultEl.className = `test-result show ${type}`;
    resultEl.innerHTML = message.replace(/\n/g, '<br>');

    if (type === 'success') {
        setTimeout(() => {
            resultEl.classList.remove('show');
        }, 5000);
    }
}

// Find Chat ID for owner
let findChatIdInterval = null;
let chatIdFound = false;

async function findOwnerChatId() {
    await findChatIdGeneric('ownerChatId', 'ownerName', 'ownerHelp', 'findOwnerChatId', 'ownerStatus');
}

// Find Chat ID for a user row
async function findUserChatId(row) {
    const chatIdInput = row.querySelector('[data-field="chatId"]');
    const nameInput = row.querySelector('[data-field="name"]');
    const statusSpan = row.querySelector('.user-status');
    const findBtn = row.querySelector('.btn-find');

    await findChatIdGeneric(chatIdInput, nameInput, null, findBtn, statusSpan);
}

// Generic find chat ID function
async function findChatIdGeneric(chatIdEl, nameEl, helpEl, btnEl, statusEl) {
    const botToken = document.getElementById('botToken').value.trim();

    if (!botToken) {
        showTestResult('error', '❌ Inserisci prima il Bot Token');
        return;
    }

    // Get elements (can be ID strings or elements)
    const chatIdInput = typeof chatIdEl === 'string' ? document.getElementById(chatIdEl) : chatIdEl;
    const nameInput = typeof nameEl === 'string' ? document.getElementById(nameEl) : nameEl;
    const helpSpan = helpEl ? (typeof helpEl === 'string' ? document.getElementById(helpEl) : helpEl) : null;
    const btn = typeof btnEl === 'string' ? document.getElementById(btnEl) : btnEl;
    const status = typeof statusEl === 'string' ? document.getElementById(statusEl) : statusEl;

    // If already searching, stop
    if (findChatIdInterval) {
        clearInterval(findChatIdInterval);
        findChatIdInterval = null;
        chatIdFound = false;
        btn.textContent = '🔍';
        if (helpSpan) helpSpan.textContent = 'Ricerca annullata';
        return;
    }

    chatIdFound = false;

    try {
        // Verify bot token
        const botInfoResponse = await fetch(`https://api.telegram.org/bot${botToken}/getMe`);
        const botInfo = await botInfoResponse.json();

        if (!botInfo.ok) {
            showTestResult('error', `❌ Token non valido: ${botInfo.description}`);
            return;
        }

        const botUsername = botInfo.result.username;

        // Get current last update_id
        const currentUpdates = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates?offset=-1`);
        const currentData = await currentUpdates.json();
        let lastKnownUpdateId = 0;
        if (currentData.ok && currentData.result && currentData.result.length > 0) {
            lastKnownUpdateId = currentData.result[currentData.result.length - 1].update_id;
        }

        const botLink = `https://t.me/${botUsername}`;

        btn.textContent = '⏳';
        if (helpSpan) helpSpan.innerHTML = `✉️ Scrivi al bot 👉 <a href="${botLink}" target="_blank" style="color: #ff9900; font-weight: bold;">@${botUsername}</a>`;
        showTestResult('pending', `⏳ In attesa del messaggio...\n\n📱 Scrivi qualcosa al bot:\n\n@${botUsername}`);

        let attempts = 0;
        const maxAttempts = 60;

        findChatIdInterval = setInterval(async () => {
            if (chatIdFound) return;
            attempts++;

            if (attempts > maxAttempts) {
                clearInterval(findChatIdInterval);
                findChatIdInterval = null;
                btn.textContent = '🔍';
                if (helpSpan) helpSpan.textContent = 'Tempo scaduto. Riprova.';
                showTestResult('error', '❌ Tempo scaduto.');
                return;
            }

            try {
                const offset = lastKnownUpdateId > 0 ? lastKnownUpdateId + 1 : 0;
                const response = await fetch(`https://api.telegram.org/bot${botToken}/getUpdates?offset=${offset}`);
                const data = await response.json();

                if (data.ok && data.result && data.result.length > 0) {
                    const lastUpdate = data.result[data.result.length - 1];
                    const chatId = lastUpdate.message?.chat?.id;
                    const username = lastUpdate.message?.chat?.username || '';
                    const firstName = lastUpdate.message?.chat?.first_name || '';

                    if (chatId) {
                        chatIdFound = true;
                        clearInterval(findChatIdInterval);
                        findChatIdInterval = null;

                        chatIdInput.value = chatId;
                        if (nameInput && !nameInput.value) {
                            nameInput.value = username || firstName;
                        }
                        if (status) status.textContent = '✅';

                        btn.textContent = '✅';
                        if (helpSpan) helpSpan.textContent = `✅ Trovato: ${username || firstName} (${chatId})`;
                        showTestResult('success', `✅ Chat ID trovato!\n\n${chatId}\n\nClicca "Salva" per confermare.`);

                        setTimeout(() => { btn.textContent = '🔍'; }, 3000);
                        return;
                    }
                }

                btn.textContent = `⏳`;
            } catch (err) {
                console.error('Polling error:', err);
            }
        }, 1000);

    } catch (error) {
        showTestResult('error', `❌ Errore di rete: ${error.message}`);
    }
}

// Initialize
document.addEventListener('DOMContentLoaded', async () => {
    // IMPORTANT: Wait for settings to load BEFORE adding auto-save listeners
    // This prevents the checkbox changes from triggering saves during form population
    await loadSettings();

    document.getElementById('testTelegram').addEventListener('click', testTelegram);
    document.getElementById('saveTelegram').addEventListener('click', saveSettings);
    document.getElementById('findOwnerChatId').addEventListener('click', findOwnerChatId);
    document.getElementById('addUserBtn').addEventListener('click', addUserRow);
    document.getElementById('botLinkUrl').addEventListener('click', copyBotLink);

    // Update bot link when token changes
    document.getElementById('botToken').addEventListener('blur', function () {
        const token = this.value.trim();
        if (token && token.includes(':')) {
            fetchBotUsername(token);
        }
    });

    // Toggle periodic interval visibility AND save (mutually exclusive with notifyEveryDistance)
    document.getElementById('periodicNotify').addEventListener('change', function () {
        document.getElementById('periodicIntervalGroup').style.display = this.checked ? 'block' : 'none';
        // Mutually exclusive: disable the other option
        if (this.checked) {
            const distanceToggle = document.getElementById('notifyEveryDistance');
            if (distanceToggle.checked) {
                distanceToggle.checked = false;
                document.getElementById('notifyEveryDistanceGroup').style.display = 'none';
            }
        }
        saveSettings();
    });

    // Toggle distance notification visibility AND save (mutually exclusive with periodicNotify)
    document.getElementById('notifyEveryDistance').addEventListener('change', function () {
        document.getElementById('notifyEveryDistanceGroup').style.display = this.checked ? 'block' : 'none';
        // Mutually exclusive: disable the other option
        if (this.checked) {
            const periodicToggle = document.getElementById('periodicNotify');
            if (periodicToggle.checked) {
                periodicToggle.checked = false;
                document.getElementById('periodicIntervalGroup').style.display = 'none';
            }
        }
        saveSettings();
    });

    // Auto-save on ALL checkbox changes (except the ones above which already call saveSettings)
    document.querySelectorAll('input[type="checkbox"]').forEach(checkbox => {
        // Skip periodicNotify and notifyEveryDistance as they have custom handlers above
        if (checkbox.id !== 'periodicNotify' && checkbox.id !== 'notifyEveryDistance' && checkbox.id !== 'enableDebugLog') {
            checkbox.addEventListener('change', saveSettings);
        }
    });

    // Save on input changes
    document.getElementById('nearbyDistance').addEventListener('change', saveSettings);
    document.getElementById('periodicInterval').addEventListener('change', saveSettings);
    document.getElementById('notifyEveryMeters').addEventListener('change', saveSettings);
    document.getElementById('ownerChatId').addEventListener('change', saveSettings);
    document.getElementById('ownerName').addEventListener('change', saveSettings);
    document.getElementById('botToken').addEventListener('change', saveSettings);

    // Debug section handlers
    document.getElementById('enableDebugLog').addEventListener('change', toggleDebugLog);
    document.getElementById('showDebugLog').addEventListener('click', showDebugLog);
    document.getElementById('clearDebugLog').addEventListener('click', clearDebugLog);

    loadDebugLogState();
});

const DEBUG_LOG_KEY = 'debugLog';
const DEBUG_LOG_ENABLED_KEY = 'debugLogEnabled';

async function loadDebugLogState() {
    const data = await chrome.storage.local.get(DEBUG_LOG_ENABLED_KEY);
    document.getElementById('enableDebugLog').checked = data[DEBUG_LOG_ENABLED_KEY] || false;
}

async function toggleDebugLog() {
    const enabled = document.getElementById('enableDebugLog').checked;
    await chrome.storage.local.set({ [DEBUG_LOG_ENABLED_KEY]: enabled });
    chrome.runtime.sendMessage({ action: 'debugLogSettingChanged', enabled });
}

async function showDebugLog() {
    const container = document.getElementById('debugLogContainer');
    const content = document.getElementById('debugLogContent');

    if (container.style.display === 'none') {
        container.style.display = 'block';
    } else {
        container.style.display = 'none';
        return;
    }

    const data = await chrome.storage.local.get(DEBUG_LOG_KEY);
    const logs = data[DEBUG_LOG_KEY] || [];

    if (logs.length === 0) {
        content.innerHTML = '<span style="color: #999;">Nessun log registrato.</span>';
    } else {
        content.innerHTML = logs.map(log => {
            const time = new Date(log.time).toLocaleTimeString('it-IT');
            const color = log.type === 'error' ? '#d32f2f' : (log.type === 'warn' ? '#ef6c00' : '#2e7d32');
            return `<div style="padding: 2px 0; border-bottom: 1px solid #eee;"><span style="color: #888;">[${time}]</span> <span style="color: ${color}; font-weight: 500;">${log.event}</span></div>`;
        }).join('');
        content.scrollTop = content.scrollHeight;
    }
}

async function clearDebugLog() {
    await chrome.storage.local.set({ [DEBUG_LOG_KEY]: [] });
    document.getElementById('debugLogContent').innerHTML = '<span style="color: #666;">Log cancellato.</span>';
}
