import {
  LitElement,
  html,
  css,
} from "./lit/lit-core.min.js";

const ENABLING_TIMEOUT_MS = 90000;
const UPDATING_TIMEOUT_MS = 1200000;

class ESPHomeUpdatePanel extends LitElement {
  static get properties() {
    return {
      hass: { type: Object },
      narrow: { type: Boolean },
      devices: { type: Array },
      selected: { type: Object },
      results: { type: Array },
      running: { type: Boolean },
      _pendingEnables: { type: Object },
      _updatingIds: { type: Object },
      _localResults: { type: Array },
      _addonInfo: { type: Object },
      _stopAddonDuringUpdate: { type: Boolean },
      _autoUpdateEnabled: { type: Boolean },
      _showLogPopup: { type: Boolean },
      _logContent: { type: String },
      _logTitle: { type: String },
      _cancelling: { type: Boolean },
      _tooltipName: { type: String },
      _tooltipX: { type: Number },
      _tooltipY: { type: Number },
      _showMenu: { type: Boolean },
      _logBackups: { type: Array },
      _isMixedSetup: { type: Boolean },
      _dashboardAvailable: { type: Boolean },
      _phase: { type: String },
      _addonName: { type: String },
      _forceInstallMode: { type: Boolean },
      _isForceInstallRun: { type: Boolean },
      _forceInstallingIds: { type: Object },
      _updateMode: { type: Boolean },
      _excludeMode: { type: Boolean },
      _excludedIds: { type: Object },
      _autoUpdateScope: { type: String },
      cardMode: { type: Boolean },
      cardConfig: { type: Object },
      _operation: { type: String },
      _showResultsPopup: { type: Boolean },
    };
  }

  constructor() {
    super();
    this.devices = [];
    this.narrow = false;
    this.selected = new Set();
    this.results = [];
    this.running = false;
    this._pendingEnables = new Map();
    this._updatingIds = new Map();
    this._localResults = [];
    this._expiredEnables = new Set();
    this._enablingPollTimer = null;
    this._pollInterval = null;
    this._refreshDebounce = null;
    this._prevHassStates = null;
    this._addonInfo = null;
    this._addonPollTimer = null;
    this._backgroundCheckTimer = null;
    this._stopAddonDuringUpdate = true;
    this._autoUpdateEnabled = false;
    this._showLogPopup = false;
    this._logContent = null;
    this._logTitle = "Update Log";
    this._cancelling = false;
    this._tooltipName = null;
    this._tooltipX = 0;
    this._tooltipY = 0;
    this._showMenu = false;
    this._refreshingPV = false;
    this._logBackups = [];
    this._isMixedSetup = false;
    this._dashboardAvailable = null;
    this._dashboardSubscription = null;
    this._loadPendingFromStorage();
    this._phase = "idle";
    this._addonName = null;
    this._forceInstallMode = false;
    this._isForceInstallRun = false;
    this._forceInstallingIds = new Map();
    this._updateMode = false;
    this._excludeMode = false;
    this._excludedIds = new Set();
    this._autoUpdateScope = localStorage.getItem('esphome_auto_update_scope') || 'firmware';
    this.cardMode = false;
    this.cardConfig = {};
    this._operation = "force_install";
    this._resultsOperation = "force_install";
    this._showResultsPopup = false;
  }

  connectedCallback() {
    super.connectedCallback();
    this.constructor.connectedCount = (this.constructor.connectedCount || 0) + 1;
    this._loadDevices();
    this._loadAddonInfo();
    this._loadAutoUpdateSettings();
    this._addonPollTimer = setInterval(() => this._loadAddonInfo(), 30000);
    this._pollStatus().then(() => {
      if (this.running) {
        this._restoreUpdatingState();
        this._startStatusPolling();
      }
    });

    this._scrollHandler = () => {
      if (this._tooltipName) {
        if (this._tooltipJustOpened) {
          this._tooltipJustOpened = false;
        } else {
          this._tooltipName = null;
          this.requestUpdate();
        }
      }
    };
    this._resizeHandler = () => this._fitDeviceSummary();
    window.addEventListener('resize', this._resizeHandler);
    window.addEventListener('scroll', this._scrollHandler, true);
    window.addEventListener('touchmove', this._scrollHandler, { capture: true, passive: true });
    window.addEventListener('wheel', this._scrollHandler, { capture: true, passive: true });

    this._documentClickHandler = (e) => {
      if (this._showMenu) {
        const menu = this.shadowRoot?.querySelector('.header-menu');
        const menuBtn = this.shadowRoot?.querySelector('.btn-log-mode');
        if (menu && !menu.contains(e.composedPath()[0]) &&
            menuBtn && !menuBtn.contains(e.composedPath()[0])) {
          this._showMenu = false;
          this.requestUpdate();
        }
      }
      if (this._tooltipName) {
        this._tooltipName = null;
        this.requestUpdate();
      }
    };
    document.addEventListener('click', this._documentClickHandler);

    this._startBackgroundStatusCheck();
    this._subscribeToDashboardStatus();
    this._subscribeToDevicesUpdated();
    this._checkUrlForLogParam();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.constructor.connectedCount -= 1;
    this._stopEnablingPoll();
    for (const [, info] of this._pendingEnables) {
      if (info.timeoutId) clearTimeout(info.timeoutId);
    }
    this._pendingEnables.clear();
    for (const [, info] of this._updatingIds) {
      if (info.timeoutId) clearTimeout(info.timeoutId);
    }
    this._updatingIds.clear();
    if (this._pollInterval) {
      clearInterval(this._pollInterval);
      this._pollInterval = null;
    }
    if (this._refreshDebounce) {
      clearTimeout(this._refreshDebounce);
      this._refreshDebounce = null;
    }
    if (this._addonPollTimer) {
      clearInterval(this._addonPollTimer);
      this._addonPollTimer = null;
    }
    if (this._backgroundCheckTimer) {
      clearInterval(this._backgroundCheckTimer);
      this._backgroundCheckTimer = null;
    }
    if (this._scrollHandler) {
      window.removeEventListener('scroll', this._scrollHandler, true);
      window.removeEventListener('touchmove', this._scrollHandler, true);
      window.removeEventListener('wheel', this._scrollHandler, true);
    }
    if (this._documentClickHandler) {
      document.removeEventListener('click', this._documentClickHandler);
    }
    if (this._dashboardSubscription) {
      this._dashboardSubscription();
      this._dashboardSubscription = null;
    }
    if (this._devicesUpdatedSubscription) {
      this._devicesUpdatedSubscription();
      this._devicesUpdatedSubscription = null;
    }
    if (this._resizeHandler) {
      window.removeEventListener('resize', this._resizeHandler);
    }
  }

  async _subscribeToDashboardStatus() {
    try {
      this._dashboardSubscription = await this.hass.connection.subscribeMessage(
        (event) => {
          const wasAvailable = this._dashboardAvailable;
          this._dashboardAvailable = event.available;
          if (wasAvailable !== null && wasAvailable !== event.available) {
            this._loadDevices();
          }
        },
        { type: "esphome_update_manager/subscribe_dashboard_status" }
      );
    } catch (e) {
      console.error("Failed to subscribe to dashboard status:", e);
    }
  }

  async _subscribeToDevicesUpdated() {
    try {
      this._devicesUpdatedSubscription = await this.hass.connection.subscribeMessage(
        async () => {
          await this._pollStatus();
          await this._loadDevices();
        },
        { type: "esphome_update_manager/subscribe_devices_updated" }
      );
    } catch (e) {
      console.error("Failed to subscribe to devices updated:", e);
    }
  }

  _checkUrlForLogParam() {
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get("show_log") === "1") {
      this._openLogPopup();
      window.history.replaceState({}, "", window.location.pathname);
    }
  }

  updated(changedProps) {
    this._fitDeviceSummary();
    this._updateLightAttr();
    if (changedProps.has("cardMode")) {
      if (this.cardMode) {
        this.setAttribute('cardmode', '');
      } else {
        this.removeAttribute('cardmode');
      }
    }
    if (!changedProps.has("hass") || !this.hass) return;
    const prev = this._prevHassStates;
    const curr = this.hass.states;
    if (prev && curr !== prev) {
      if (this._hasRelevantChange(prev, curr)) {
        this._scheduleRefresh();
      }
    }
    this._prevHassStates = curr;
  }

  _updateLightAttr() {
    const raw = getComputedStyle(this).getPropertyValue('--primary-background-color').trim();
    if (raw !== this._lightRaw) {
      this._lightRaw = raw;
      this._isLight = raw ? this._isLightColor(raw) : this.hass?.themes?.darkMode === false;
    }
    this.toggleAttribute('light', !!this._isLight);
  }

  _isLightColor(value) {
    if (!this._colorCtx) this._colorCtx = document.createElement('canvas').getContext('2d');
    const ctx = this._colorCtx;
    ctx.fillStyle = '#000';
    ctx.fillStyle = value;
    const norm = ctx.fillStyle;
    let r, g, b;
    if (norm.startsWith('#')) {
      r = parseInt(norm.slice(1, 3), 16);
      g = parseInt(norm.slice(3, 5), 16);
      b = parseInt(norm.slice(5, 7), 16);
    } else {
      const m = norm.match(/[\d.]+/g) || [0, 0, 0];
      [r, g, b] = [+m[0], +m[1], +m[2]];
    }
    return 0.299 * r + 0.587 * g + 0.114 * b > 128;
  }

  _hasRelevantChange(prev, curr) {
    for (const d of this.devices) {
      if (d.entity_id && prev[d.entity_id] !== curr[d.entity_id]) return true;
    }
    for (const key in curr) {
      if (key.startsWith("binary_sensor.") && key.endsWith("_status") && prev[key] !== curr[key]) {
        return true;
      }
    }
    return false;
  }

  _scheduleRefresh() {
    if (this._refreshDebounce) clearTimeout(this._refreshDebounce);
    this._refreshDebounce = setTimeout(() => {
      this._refreshDebounce = null;
      this._loadDevices();
      this._loadAddonInfo();
      setTimeout(() => this._loadDevices(), 30000);
    }, 2000);
  }

  _toggleSidebar() {
    this.dispatchEvent(new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true }));
  }

  async _toggleMenu() {
    if (!this._showMenu) {
      await this._loadLogBackups();
    }
    this._showMenu = !this._showMenu;
    this.requestUpdate();
  }

  async _loadLogBackups() {
    try {
      const res = await this.hass.callWS({ type: "esphome_update_manager/list_log_backups" });
      this._logBackups = res.backups || [];
    } catch (e) {
      this._logBackups = [];
    }
  }

  async _openLogPopup() {
    try {
      const res = await this.hass.callWS({ type: "esphome_update_manager/get_update_log" });
      this._logContent = res.exists ? res.content : "No update log available yet.";
      this._logTitle = res.exists ? "📋 Latest Update Log" : "📋 Update Log";
      this._showLogPopup = true;
    } catch (e) {
      this._logContent = "Failed to load update log.";
      this._logTitle = "📋 Update Log";
      this._showLogPopup = true;
    }
    this._showMenu = false;
  }

  async _openBackupLog(filename, displayName) {
    try {
      const res = await this.hass.callWS({
        type: "esphome_update_manager/get_log_backup",
        filename,
      });
      this._logContent = res.content;
      this._logTitle = `📋 Log: ${displayName}`;
      this._showLogPopup = true;
    } catch (e) {
      this._logContent = "Failed to load backup log.";
      this._logTitle = "📋 Backup Log";
      this._showLogPopup = true;
    }
    this._showMenu = false;
  }

  _closeLogPopup() {
    this._showLogPopup = false;
    this._logContent = null;
  }

  get _allResults() {
    return [...this.results, ...this._localResults];
  }

  _addLocalResult(entityId, status, error) {
    const device = this.devices.find((d) => d.entity_id === entityId);
    const name = device?.name || entityId;
    this._localResults = [
      ...this._localResults,
      {
        entity_id: name,
        status,
        error,
        started_at: null,
        finished_at: new Date().toISOString(),
      },
    ];
    this.requestUpdate();
  }

  _loadPendingFromStorage() {
    try {
      const stored = localStorage.getItem('esphome_pending_enables');
      if (stored) {
        const data = JSON.parse(stored);
        const now = Date.now();
        for (const [entityId, info] of Object.entries(data)) {
          const elapsed = now - info.startedAt;
          const remaining = ENABLING_TIMEOUT_MS - elapsed;
          if (remaining > 0) {
            const timeoutId = setTimeout(() => this._expireEnabling(entityId), remaining);
            this._pendingEnables.set(entityId, { startedAt: info.startedAt, timeoutId });
          } else {
            this._expiredEnables.add(entityId);
          }
        }
      }
      const storedExpired = localStorage.getItem('esphome_expired_enables');
      if (storedExpired) {
        JSON.parse(storedExpired).forEach(entityId => this._expiredEnables.add(entityId));
      }
    } catch (e) {
      console.error("Failed to load pending enables from storage", e);
    }
  }

  _savePendingToStorage() {
    try {
      const data = {};
      for (const [entityId, info] of this._pendingEnables) {
        data[entityId] = { startedAt: info.startedAt };
      }
      localStorage.setItem('esphome_pending_enables', JSON.stringify(data));
      localStorage.setItem('esphome_expired_enables', JSON.stringify([...this._expiredEnables]));
    } catch (e) {
      console.error("Failed to save pending enables to storage", e);
    }
  }

  _restoreUpdatingState() {
    if (!this.results || this.results.length === 0) return;

    // Reconstruct the force-install intent flag after a reload/resume so the
    // status bar shows the correct text. A run counts as a force install when
    // every still-active (running/queued) item is a force install. Using the
    // active items (not results.some) avoids a stale earlier regular-update
    // result flipping the text incorrectly.
    const active = this.results.filter(
      (r) => r.status === "running" || r.status === "queued"
    );
    if (active.length > 0 && active.every((r) => r.is_force_install)) {
      this._isForceInstallRun = true;
    }

    this._updatingIds = new Map(this._updatingIds);
    
    const merged = this._mergedDevices();
    const deviceIdToEntityId = new Map(
      merged.filter(d => d.device_id).map(d => [d.device_id, d.entity_id])
    );

    for (const r of this.results) {
      if (r.status === "running" || r.status === "queued") {
        if (!r.is_force_install) {
          if (!this._updatingIds.has(r.entity_id)) {
            if (r.status === "running") {
              const timeoutId = setTimeout(() => this._expireUpdating(r.entity_id), UPDATING_TIMEOUT_MS);
              this._updatingIds.set(r.entity_id, { startedAt: Date.now(), timeoutId, isRunning: true });
            } else {
              this._updatingIds.set(r.entity_id, { startedAt: null, timeoutId: null, isRunning: false });
            }
          }
        } else {
          const realEntityId = deviceIdToEntityId.get(r.device_id);
          if (realEntityId && !this._forceInstallingIds.has(realEntityId)) {
            this._forceInstallingIds.set(realEntityId, { startedAt: null, timeoutId: null, isRunning: false });
          }
        }
      }
    }
    this.requestUpdate();
  }

  _isEnablingPending(entityId) {
    return this._pendingEnables.has(entityId);
  }

  _expireEnabling(entityId) {
    const info = this._pendingEnables.get(entityId);
    if (info?.timeoutId) clearTimeout(info.timeoutId);
    this._pendingEnables.delete(entityId);
    this._pendingEnables = new Map(this._pendingEnables);
    this._expiredEnables.add(entityId);
    this._savePendingToStorage();
    this._loadDevices();
    this.requestUpdate();
  }

  _isUpdatingPending(entityId) {
    return this._updatingIds.has(entityId);
  }

  _expireUpdating(entityId) {
    const info = this._updatingIds.get(entityId);
    if (info?.timeoutId) clearTimeout(info.timeoutId);
    this._updatingIds.delete(entityId);
    this._updatingIds = new Map(this._updatingIds);
    this._addLocalResult(entityId, "failed", "Update timed out — device may be unresponsive");
    this._loadDevices();
  }

  _clearAllUpdatingTimers() {
    for (const [, info] of this._updatingIds) {
      if (info.timeoutId) clearTimeout(info.timeoutId);
    }
    this._updatingIds.clear();
    this._updatingIds = new Map(this._updatingIds);
  }

  _mergedDevices() {
    const toRemove = [];
    const result = this.devices.map((d) => {
      const isPending = this._isEnablingPending(d.entity_id);
      const hasExpired = this._expiredEnables.has(d.entity_id);
      if (isPending) {
        if (!d.firmware_disabled && !d.enabling && !d.firmware_unavailable) {
          toRemove.push(d.entity_id);
          return d;
        }
        return { ...d, firmware_disabled: false, enabling: true };
      }
      if (hasExpired && d.enabling) {
        return { ...d, enabling: false, firmware_unavailable: true };
      }
      return d;
    });

    if (toRemove.length > 0) {
      toRemove.forEach(entityId => {
        const info = this._pendingEnables.get(entityId);
        if (info?.timeoutId) clearTimeout(info.timeoutId);
        this._pendingEnables.delete(entityId);
        this._expiredEnables.delete(entityId);
      });
      this._pendingEnables = new Map(this._pendingEnables);
      this._savePendingToStorage();
    }
    return result;
  }

  async _loadDevices() {
    try {
      const res = await this.hass.callWS({ type: "esphome_update_manager/devices" });
      this.devices = [...(res.devices || [])];
      this._isMixedSetup = res.is_mixed_setup || false;
      const merged = this._mergedDevices();
      const hasEnabling = merged.some((d) => d.enabling) || this._pendingEnables.size > 0;
      if (hasEnabling && !this._enablingPollTimer) this._startEnablingPoll();
      else if (!hasEnabling && this._enablingPollTimer) this._stopEnablingPoll();
      this.requestUpdate();
    } catch (e) {
      console.error("Failed to load devices", e);
    }
  }

  async _loadAddonInfo() {
    try {
      const res = await this.hass.callWS({ type: "esphome_update_manager/addon_info" });
      this._addonInfo = res;
    } catch (e) {
      this._addonInfo = null;
    }
  }

  async _loadAutoUpdateSettings() {
    try {
      const res = await this.hass.callWS({ type: "esphome_update_manager/get_auto_update_settings" });
      this._autoUpdateEnabled = res.auto_update_enabled || false;
      this._stopAddonDuringUpdate = res.stop_addon_during_update !== false;
      this._autoUpdateScope = res.auto_update_scope || 'firmware';
      // Keep localStorage in sync for instant UI on reload
      localStorage.setItem('esphome_auto_update_scope', this._autoUpdateScope);
      this.requestUpdate();
    } catch (e) {
      console.error("Failed to load auto-update settings", e);
    }
  }

  async _saveAutoUpdateSettings() {
    try {
      await this.hass.callWS({
        type: "esphome_update_manager/set_auto_update_settings",
        auto_update_enabled: this._autoUpdateEnabled,
        stop_addon_during_update: this._stopAddonDuringUpdate,
        auto_update_scope: this._autoUpdateScope,
      });
      if (this._autoUpdateEnabled) {
        setTimeout(async () => {
          await this._pollStatus();
          if (this.running) {
            this._restoreUpdatingState();
            this._startStatusPolling();
          }
          await this._loadDevices();
          this.requestUpdate();
        }, 2000);
      }
    } catch (e) {
      console.error("Failed to save auto-update settings", e);
    }
  }

  _startEnablingPoll() {
    this._enablingPollTimer = setInterval(() => this._loadDevices(), 5000);
  }

  _stopEnablingPoll() {
    if (this._enablingPollTimer) {
      clearInterval(this._enablingPollTimer);
      this._enablingPollTimer = null;
    }
  }

  _startBackgroundStatusCheck() {
    if (this._backgroundCheckTimer) return;
    this._backgroundCheckTimer = setInterval(async () => {
      this._checkUrlForLogParam();
      try {
        const res = await this.hass.callWS({ type: "esphome_update_manager/status" });
        if (res.running && !this.running) {
          this.running = true;
          this.results = res.results || [];
          this._phase = res.phase || "idle";
          this._operation = res.operation || "force_install";
          this._resultsOperation = res.operation || "force_install";
          this._addonName = res.addon_name || null;
          this._restoreUpdatingState();
          this._startStatusPolling();
          this._loadDevices();
          this.requestUpdate();
        } else if (!res.running && this.running) {
          this.running = false;
          this.results = res.results || [];
          this._resultsOperation = res.operation || "force_install";
          this._clearAllUpdatingTimers();
          this._forceInstallingIds = new Map();
          this._cancelling = false;
          this._phase = "idle";
          this._operation = "force_install";
          this._isForceInstallRun = false;
          this.selected.clear();
          await this._loadDevices();
          await this._loadAddonInfo();
          this.requestUpdate();
        }
      } catch (e) {
      }
    }, 5000);
  }
  async _pollStatus() {
    try {
      const res = await this.hass.callWS({ type: "esphome_update_manager/status" });
      this.running = res.running;
      this.results = res.results || [];
      this._phase = res.phase || "idle";
      this._operation = res.operation || "force_install";
      this._resultsOperation = res.operation || "force_install";
      this._addonName = res.addon_name || null;
      // Pick up devices that were added to the queue while it was running
      if (this.running) this._restoreUpdatingState();

      if (this._updatingIds.size > 0) {
        const activeIds = new Set(
          this.results
            .filter((r) => r.status === "running" || r.status === "queued")
            .map((r) => r.entity_id)
        );
        for (const [entityId, info] of this._updatingIds) {
          if (!activeIds.has(entityId)) {
            if (info.timeoutId) clearTimeout(info.timeoutId);
            this._updatingIds.delete(entityId);
          } else {
            const isRunning = this.results.some(
              (r) => r.entity_id === entityId && r.status === "running"
            );
            if (isRunning && !info.isRunning) {
              if (info.timeoutId) clearTimeout(info.timeoutId);
              const timeoutId = setTimeout(() => this._expireUpdating(entityId), UPDATING_TIMEOUT_MS);
              this._updatingIds.set(entityId, { startedAt: Date.now(), timeoutId, isRunning: true });
            }
          }
        }
        this._updatingIds = new Map(this._updatingIds);
      }

      if (this._forceInstallingIds.size > 0) {
        const activeDeviceIds = new Set(
          this.results
            .filter((r) => r.status === "running" || r.status === "queued")
            .map((r) => r.device_id)
        );
        const merged = this._mergedDevices();
        for (const [entityId] of this._forceInstallingIds) {
          const device = merged.find(d => d.entity_id === entityId);
          if (!device || !activeDeviceIds.has(device.device_id)) {
            this._forceInstallingIds.delete(entityId);
          }
        }
        this._forceInstallingIds = new Map(this._forceInstallingIds);
      }

      if (!this.running && this._pollInterval) {
        clearInterval(this._pollInterval);
        this._pollInterval = null;
        this._clearAllUpdatingTimers();
        this._cancelling = false;
        this._phase = "idle";
        this._operation = "force_install";
        this._addonName = null;
        this._isForceInstallRun = false;
        this.selected.clear();
        this._forceInstallingIds = new Map();
        await this._loadDevices();
        await this._loadAddonInfo();
        this.requestUpdate();
      }
    } catch (e) {
      console.error("_pollStatus error:", e);
    }
  }
  
  // ── Actions ─────────────────────────────────────────────────────

  _toggleSelect(entityId) {
    if (this.selected.has(entityId)) this.selected.delete(entityId);
    else this.selected.add(entityId);
    this.requestUpdate();
  }

  _selectAll() {
    const merged = this._mergedDevices();
    let selectable;
    if (this._forceInstallMode) {
      selectable = merged.filter((d) => this._canForceSelect(d));
    } else if (this._excludeMode) {
      selectable = merged.filter((d) => this._canExcludeSelect(d));
    } else {
      selectable = merged.filter((d) => this._canSelect(d));
    }
    if (selectable.length > 0 && this.selected.size === selectable.length) {
      this.selected.clear();
    } else {
      this.selected.clear();
      selectable.forEach((d) => this.selected.add(d.entity_id));
    }
    this.requestUpdate();
  }

  async _enableEntity(entityId) {
    this._expiredEnables.delete(entityId);
    this._savePendingToStorage();
    const timeoutId = setTimeout(() => this._expireEnabling(entityId), ENABLING_TIMEOUT_MS);
    this._pendingEnables = new Map(this._pendingEnables);
    this._pendingEnables.set(entityId, { startedAt: Date.now(), timeoutId });
    this._savePendingToStorage();
    this.requestUpdate();
    if (!this._enablingPollTimer) this._startEnablingPoll();
    try {
      await this.hass.callWS({ type: "esphome_update_manager/enable_entity", entity_id: entityId });
    } catch (e) {
      const info = this._pendingEnables.get(entityId);
      if (info?.timeoutId) clearTimeout(info.timeoutId);
      this._pendingEnables.delete(entityId);
      this._pendingEnables = new Map(this._pendingEnables);
      this._savePendingToStorage();
      this._addLocalResult(entityId, "failed", "Enable failed: " + e.message);
      this.requestUpdate();
    }
  }

  _getStopAddonSlug() {
    if (this._stopAddonDuringUpdate && this._addonInfo?.installed && this._addonInfo?.running) {
      return "a0d7b954_vscode";
    }
    return null;
  }

  async _updateSingle(entityId) {
    try {
      const device = this.devices.find(d => d.entity_id === entityId);
      const versionInfo = {};
      if (device) {
        versionInfo[entityId] = {
          from: device.current_version || "unknown",
          to: null,
          name: device.name || entityId,
          device_id: device.device_id || null,
        };
      }
      // A queued device gets its timeout only once it actually starts
      const queued = this.running;
      const timeoutId = queued ? null : setTimeout(() => this._expireUpdating(entityId), UPDATING_TIMEOUT_MS);
      this._updatingIds = new Map(this._updatingIds);
      this._updatingIds.set(entityId, { startedAt: queued ? null : Date.now(), timeoutId, isRunning: false });
      this._operation = "force_install";
      this.requestUpdate();
      await this.hass.callWS({
        type: "esphome_update_manager/start",
        entity_ids: [entityId],
        stop_addon_slug: this._getStopAddonSlug(),
        version_info: versionInfo,
      });
      this.running = true;
      this._startStatusPolling();
    } catch (e) {
      const info = this._updatingIds.get(entityId);
      if (info?.timeoutId) clearTimeout(info.timeoutId);
      this._updatingIds.delete(entityId);
      this._updatingIds = new Map(this._updatingIds);
      this._addLocalResult(entityId, "failed", "Update failed: " + String(e?.message || e));
      this.requestUpdate();
    }
  }

  async _installSingleProjectBump(d) {
    if (!d || !d.device_id) return;
    const forceInstallDevices = [{
      entity_id: `force:${d.name}`,
      device_id: d.device_id,
      name: d.name,
      from_version: d.sw_version_raw || d.current_version || null,
      to_version: null,
    }];
    this._forceInstallingIds = new Map(this._forceInstallingIds);
    this._forceInstallingIds.set(d.entity_id, { startedAt: null, timeoutId: null, isRunning: false });
    // A project-bump install runs through the force-install flow, so mark intent
    // before the await for correct status text and no flicker.
    const wasRunning = this.running;
    if (!wasRunning) this._isForceInstallRun = true;
    this._operation = "force_install";
    this.requestUpdate();
    try {
      await this.hass.callWS({
        type: "esphome_update_manager/start",
        entity_ids: forceInstallDevices.map(x => x.entity_id),
        force_install_devices: forceInstallDevices,
        stop_addon_slug: this._getStopAddonSlug(),
      });
      this.running = true;
      this._startStatusPolling();
    } catch (e) {
      // Roll back so a failed start doesn't leave the flag/bar stuck.
      if (!wasRunning) this._isForceInstallRun = false;
      this._forceInstallingIds.delete(d.entity_id);
      this._forceInstallingIds = new Map(this._forceInstallingIds);
      throw e;
    }
  }

  async _startBatchUpdate() {
    const merged = this._mergedDevices();
    // Pending devices that were unchecked leave the list
    const removed = merged.filter(
      (d) => this._prefilled.has(d.entity_id) && !this.selected.has(d.entity_id)
    );
    // Those still checked are on the list already
    const kept = merged.filter(
      (d) => d.pending_force_install && this.selected.has(d.entity_id)
    );
    kept.forEach((d) => this.selected.delete(d.entity_id));
    for (const d of removed) await this._removePendingForceInstall(d.device_id);
    // Build firmware that is still missing, e.g. after a cancel
    if (kept.length || removed.length) this._refreshProjectVersions();

    if (this.selected.size === 0) {
      this._updateMode = false;
      this.requestUpdate();
      return;
    }
    // Offline devices are added to the pending list, after the online ones
    const offline = this._mergedDevices().filter(
      (d) => this.selected.has(d.entity_id) && d.online === false && d.device_id
    );
    offline.forEach((d) => this.selected.delete(d.entity_id));
    const ids = [...this.selected];
    if (ids.length === 0) {
      this._updateMode = false;
      this.requestUpdate();
      await this._addPendingUpdates(offline);
      return;
    }
    try {
      const versionInfo = {};
      ids.forEach(id => {
        const device = this.devices.find(d => d.entity_id === id);
        if (device) {
          versionInfo[id] = {
            from: device.current_version || "unknown",
            to: null,
            name: device.name || id,
            device_id: device.device_id || null,
          };
        }
      });
      this._updatingIds = new Map(this._updatingIds);
      ids.forEach((id) => {
        this._updatingIds.set(id, { startedAt: null, timeoutId: null, isRunning: false });
      });
      this._operation = "force_install";
      this.requestUpdate();
      await this.hass.callWS({
        type: "esphome_update_manager/start",
        entity_ids: ids,
        stop_addon_slug: this._getStopAddonSlug(),
        version_info: versionInfo,
      });
      this.running = true;
      this._startStatusPolling();
      this._updateMode = false;
    } catch (e) {
      ids.forEach((id) => {
        this._updatingIds.delete(id);
        this._addLocalResult(id, "failed", "Batch update failed: " + String(e?.message || e));
      });
      this._updatingIds = new Map(this._updatingIds);
      this.requestUpdate();
    }
    await this._addPendingUpdates(offline);
  }

  async _addPendingUpdates(devices) {
    if (devices.length === 0) return;
    try {
      await this.hass.callWS({
        type: "esphome_update_manager/add_pending_force_install",
        device_ids: devices.map((d) => d.device_id),
      });
      await this._loadDevices();
    } catch (e) {
      devices.forEach((d) => {
        this._addLocalResult(d.entity_id, "failed", "Adding to pending failed: " + String(e?.message || e));
      });
    }
  }

  async _cancelUpdates() {
    this._cancelling = true;
    this.requestUpdate();
    try {
      await this.hass.callWS({ type: "esphome_update_manager/cancel" });
    } catch (e) {
      console.error("Cancel failed:", e);
    }
  }

  async _clearResults() {
    try {
      await this.hass.callWS({ type: "esphome_update_manager/clear_results" });
      this.results = [];
      this._localResults = [];
      this.requestUpdate();
    } catch (e) {
      alert("Failed to clear results: " + e.message);
    }
  }

  async _refreshProjectVersions() {
    if (this._refreshingPV) return;
    this._refreshingPV = true;
    this.requestUpdate();
    try {
      await this.hass.callWS({ type: "esphome_update_manager/refresh_project_versions" });
      setTimeout(() => {
        this._loadDevices();
        this._refreshingPV = false;
        this.requestUpdate();
      }, 2000);
    } catch (e) {
      this._refreshingPV = false;
      this.requestUpdate();
      alert("Refresh failed: " + (e?.message || e));
    }
  }

  _startStatusPolling() {
    if (this._pollInterval) return;
    this._pollInterval = setInterval(async () => {
      await this._pollStatus();
      if (!this.running) {
        clearInterval(this._pollInterval);
        this._pollInterval = null;
        this._clearAllUpdatingTimers();
        this._forceInstallingIds = new Map();
        this._cancelling = false;
        this.selected.clear();
        await this._loadDevices();
        await this._loadAddonInfo();
        this.requestUpdate();
      }
    }, 3000);
  }

  // ── Force Install ───────────────────────────────────────────────

  _enterForceInstallMode() {
    this._forceInstallMode = true;
    this._updateMode = false;
    this._excludeMode = false;
    // Pre-fill selection with currently pending devices
    this.selected = new Set(
      this._mergedDevices()
        .filter(d => d.pending_force_install)
        .map(d => d.entity_id)
    );
    this.requestUpdate();
  }

  _exitForceInstallMode() {
    this._forceInstallMode = false;
    this.selected.clear();
    this.requestUpdate();
  }

  _enterUpdateMode() {
    this._updateMode = true;
    this._forceInstallMode = false;
    this._excludeMode = false;
    // Pre-fill selection with pending devices that have an update
    this.selected = new Set(
      this._mergedDevices()
        .filter((d) => d.pending_force_install && this._canSelect(d))
        .map((d) => d.entity_id)
    );
    this._prefilled = new Set(this.selected);
    this.requestUpdate();
  }

  _exitUpdateMode() {
    this._updateMode = false;
    this.selected.clear();
    this.requestUpdate();
  }

  async _enterExcludeMode() {
    this._excludeMode = true;
    this._updateMode = false;
    this._forceInstallMode = false;
    // Pre-fill selection with currently excluded devices
    this.selected = new Set(
      this._mergedDevices()
        .filter(d => d.excluded)
        .map(d => d.entity_id)
    );
    this.requestUpdate();
  }

  _exitExcludeMode() {
    this._excludeMode = false;
    this.selected.clear();
    this.requestUpdate();
  }

  async _confirmExclude() {
    const merged = this._mergedDevices();
    const deviceIds = merged
      .filter(d => this.selected.has(d.entity_id) && d.device_id)
      .map(d => d.device_id);

    try {
      await this.hass.callWS({
        type: "esphome_update_manager/set_excluded_devices",
        device_ids: deviceIds,
      });
      this._excludeMode = false;
      this.selected.clear();
      await this._loadDevices();
      this.requestUpdate();
    } catch (e) {
      console.error("Failed to save excluded devices:", e);
    }
  }

  async _startForceInstall() {
    const merged = this._mergedDevices();
    const selectedDevices = merged.filter(d => this.selected.has(d.entity_id));
    const selectedDeviceIds = new Set(selectedDevices.map(d => d.device_id).filter(Boolean));

    // Step 1: remove pending devices that were unchecked
    const toRemove = merged.filter(
      d => d.pending_force_install && d.device_id && !selectedDeviceIds.has(d.device_id)
    );
    for (const d of toRemove) {
      try {
        await this.hass.callWS({
          type: "esphome_update_manager/remove_pending_force_install",
          device_id: d.device_id,
        });
      } catch (e) {
        console.error("Failed to remove pending force install:", e);
      }
    }

    // Build firmware that is still missing, e.g. after a cancel
    this._refreshProjectVersions();

    // Step 2: only act on newly selected (not yet pending) devices
    const newSelections = selectedDevices.filter(d => !d.pending_force_install && d.device_id);

    if (newSelections.length === 0) {
      // Only removals (or nothing) — just exit mode
      this._forceInstallMode = false;
      this.selected.clear();
      await this._loadDevices();
      this.requestUpdate();
      return;
    }

    const onlineSelected = newSelections.filter(d => d.online === true);
    const offlineSelected = newSelections.filter(d => d.online !== true);

    // Save offline ones as pending
    if (offlineSelected.length > 0) {
      try {
        await this.hass.callWS({
          type: "esphome_update_manager/add_pending_force_install",
          device_ids: offlineSelected.map(d => d.device_id),
        });
      } catch (e) {
        console.error("Failed to add pending force install:", e);
      }
    }

    // No new online → exit mode and refresh
    if (onlineSelected.length === 0) {
      this._forceInstallMode = false;
      this.selected.clear();
      await this._loadDevices();
      this.requestUpdate();
      return;
    }

    const forceInstallDevices = onlineSelected.map(d => ({
      entity_id: `force:${d.name}`,
      device_id: d.device_id,
      name: d.name,
      from_version: d.sw_version_raw || d.current_version || null,
      to_version: null,
    }));

    onlineSelected.forEach((d) => {
      this._forceInstallingIds.set(d.entity_id, { startedAt: null, timeoutId: null, isRunning: false });
    });
    this.requestUpdate();

    // Set the intent flag BEFORE the await so the status bar shows
    // "Compiling and uploading yaml…" immediately, with no "Updating…" flicker
    // during the WS round-trip / first status poll.
    this._isForceInstallRun = true;
    this._operation = "force_install";
    try {
      await this.hass.callWS({
        type: "esphome_update_manager/start",
        entity_ids: forceInstallDevices.map(d => d.entity_id),
        force_install_devices: forceInstallDevices,
        stop_addon_slug: this._getStopAddonSlug(),
      });
      this.running = true;
      this._forceInstallMode = false;
      this.selected.clear();
      this._startStatusPolling();
      this.requestUpdate();
    } catch (e) {
      console.error("Force install failed:", e);
      // Roll back the intent flag so a failed start doesn't leave the bar stuck.
      this._isForceInstallRun = false;
      this._localResults = [
        ...this._localResults,
        {
          entity_id: "Force Install",
          status: "failed",
          error: e.message || "Unknown error",
          started_at: null,
          finished_at: new Date().toISOString(),
          is_force_install: true,
        },
      ];
      this.requestUpdate();
    }
  }

  // ── Rendering helpers ───────────────────────────────────────────

  _statusIcon(status) {
    const map = {
      queued: ["mdi:clock-outline", "#9aa0a6"],
      running: ["mdi:loading", "#4db5ff"],
      success: ["mdi:check-circle-outline", "#3ecf6e"],
      failed: ["mdi:alert-circle-outline", "#ff6b60"],
      cancelled: ["mdi:cancel", "#ffb020"],
      skipped: ["mdi:skip-next-circle-outline", "#d08ae8"],
    };
    const [icon, color] = map[status] || ["mdi:help-circle-outline", "#9aa0a6"];
    return html`<ha-icon class="${status === 'running' ? 'spin-icon' : ''}" icon="${icon}"
      style="color: ${color}; --mdc-icon-size: 20px; display: inline-flex;"></ha-icon>`;
  }

  _onlineIcon(online) {
    const [color, icon, label] =
      online === true ? ["#3ecf6e", "mdi:check-network-outline", "Online"]
      : online === false ? ["#ff6b60", "mdi:network-off-outline", "Offline"]
      : ["#ffb020", "mdi:help-network-outline", "Unknown"];
    return html`<ha-icon icon="${icon}" title="${label}"
      style="color: ${color}; --mdc-icon-size: 16px; display: inline-flex; vertical-align: middle;"></ha-icon>`;
  }

  _getStatusText() {
    switch (this._phase) {
      case "stopping_addon": return `Stopping ${this._addonName || "add-on"}…`;
      case "starting_addon": return `Starting ${this._addonName || "add-on"}…`;
    }

    if (this._cancelling) return "Cancelling…";

    // Per-device details are shown on the row buttons and under TASKS
    return "Running…";
  }

  _resultStatusLabel(r) {
    const op = this.running ? this._operation : this._resultsOperation;
    let kind;
    switch (r.mode || op) {
      case "clean":   kind = "clean"; break;
      case "compile": kind = "compile"; break;
      case "upload":  kind = "upload"; break;
      default:        kind = r.is_force_install ? "force install" : "update";
    }
    return `${kind} · ${r.status}`;
  }

  _getAddonStatusDisplay() {
    if (this.running && this._stopAddonDuringUpdate) {
      if (this._phase === "stopping_addon") return { text: "● Stopping", cls: "addon-stopping" };
      if (this._phase === "starting_addon") return { text: "● Starting", cls: "addon-starting" };
      if (this._phase === "updating" && this._addonName) return { text: "● Stopped", cls: "addon-stopped" };
    }
    if (this._addonInfo?.running) return { text: "● Running", cls: "addon-running" };
    return { text: "● Stopped", cls: "addon-stopped" };
  }

  _getDeviceButton(d) {
    const isForceInstalling = this._forceInstallingIds.has(d.entity_id);
    if (isForceInstalling) {
      // Operation-specific button label when device is being processed
      const task = (this.results || []).find((r) =>
        r.device_id && r.device_id === d.device_id && (r.status === "running" || r.status === "queued"));
      const op = task?.mode || this._operation;
      let label = "Installing…";
      if (op === "clean") label = "Cleaning…";
      else if (op === "compile") label = "Compiling…";
      else if (op === "upload") label = "Uploading…";
      return { label, cls: "btn-updating", disabled: true, action: null, spinner: true };
    }
    // No adding during clean/compile/upload, cancelling or the add-on restart
    const busy = this.running && (
      this._operation !== "force_install" || this._cancelling || this._phase === "starting_addon"
    );
    if (d.pending_force_install) return {
      label: "Pending", cls: "btn-offline", disabled: true, action: null, spinner: false,
      title: d.firmware_ready
        ? "Firmware is built — it will be uploaded when the device comes online."
        : "Will be compiled and installed when the device comes online.",
    };
    const isUpdating = this._isUpdatingPending(d.entity_id) || d.in_progress;
    if (isUpdating) return { label: "Updating…", cls: "btn-updating", disabled: true, action: null, spinner: true };
    if (d.online === false) return { label: "Offline", cls: "btn-offline", disabled: true, action: null, spinner: false };
    if (d.enabling) return { label: "Enabling…", cls: "btn-enabling", disabled: true, action: null, spinner: true };
    if (d.firmware_disabled) return { label: "Enable", cls: "btn-enable", disabled: false, action: "enable", spinner: false };
    if (d.firmware_unavailable) return { label: "Unavailable", cls: "btn-unavailable", disabled: true, action: null, spinner: false };
    if (d.project_bump_pending && d.excluded) return { label: "Excluded", cls: "btn-excluded", disabled: true, action: null, spinner: false };
    if (d.project_bump_pending) return { label: "Install", cls: "btn-update", disabled: busy, action: "install", spinner: false };
    if (d.update_available && d.excluded) return { label: "Excluded", cls: "btn-excluded", disabled: true, action: null, spinner: false };
    if (d.update_available) return { label: "Update", cls: "btn-update", disabled: busy, action: "update", spinner: false };
    if (d.skipped) return { label: "Skipped", cls: "btn-skipped", disabled: true, action: null, spinner: false };
    if (d.yaml_modified && d.excluded) return { label: "Excluded", cls: "btn-excluded", disabled: true, action: null, spinner: false };
    if (d.yaml_modified) return { label: "Modified", cls: "btn-modified", disabled: busy, action: "install", spinner: false, title: "YAML changed — click to install." };
    return { label: "Up to date", cls: "btn-uptodate", disabled: true, action: null, spinner: false };
  }

  _handleButtonClick(d) {
    const btn = this._getDeviceButton(d);
    if (btn.action === "enable") {
      this._enableEntity(d.entity_id).catch(e => {
        this._addLocalResult(d.entity_id, "failed", "Enable failed to start: " + String(e?.message || e));
      });
    } else if (btn.action === "update") {
      this._updateSingle(d.entity_id).catch(e => {
        this._addLocalResult(d.entity_id, "failed", "Update failed to start: " + String(e?.message || e));
      });
    } else if (btn.action === "install") {
      this._installSingleProjectBump(d).catch(e => {
        this._addLocalResult(d.entity_id, "failed", "Install failed to start: " + String(e?.message || e));
      });
    }
  }

  _handleCheckboxChange(d) {
    this._toggleSelect(d.entity_id);
  }

  async _removePendingForceInstall(deviceId) {
    if (!deviceId) return;
    try {
      await this.hass.callWS({
        type: "esphome_update_manager/remove_pending_force_install",
        device_id: deviceId,
      });
    } catch (e) {
      console.error("Failed to remove pending force install:", e);
    }
  }

  _canSelect(d) {
    // Offline devices can be selected too: they are queued as pending
    if (d.online === false) {
      return d.update_available && !d.excluded && d.device_id && d.entity_id;
    }
    return (
      d.update_available &&
      !d.excluded &&
      !d.firmware_disabled &&
      !d.firmware_unavailable &&
      !d.enabling &&
      !this._isUpdatingPending(d.entity_id) &&
      !d.in_progress &&
      d.entity_id
    );
  }

  _canForceSelect(d) {
    return (
      !d.enabling &&
      !this._isUpdatingPending(d.entity_id) &&
      !d.in_progress &&
      d.entity_id
    );
  }

  _canExcludeSelect(d) {
    return d.device_id && d.entity_id;
  }

  _fitDeviceSummary() {
    const el = this.shadowRoot?.querySelector('.device-summary');
    if (!el) return;

    requestAnimationFrame(() => {
      el.style.fontSize = '';
      const cs = getComputedStyle(el);
      const padLeft = parseFloat(cs.paddingLeft) || 0;
      const padRight = parseFloat(cs.paddingRight) || 0;
      const availWidth = el.getBoundingClientRect().width - padLeft - padRight;
      if (availWidth <= 0) return;

      const measure = document.createElement('span');
      measure.style.cssText = 'visibility:hidden; position:absolute; white-space:nowrap; font: inherit;';
      measure.textContent = el.textContent.trim();
      el.appendChild(measure);
      const textWidth = measure.getBoundingClientRect().width;
      el.removeChild(measure);
      if (textWidth <= 0) return;

      const baseSize = parseFloat(cs.fontSize);
      const isCompact = !!el.closest('.content.compact');
      const minSize = 9;
      const maxSize = isCompact ? 12 : 12;

      const ratio = availWidth / textWidth;
      let newSize = baseSize * ratio * 0.99;
      newSize = Math.max(minSize, Math.min(maxSize, newSize));
      el.style.fontSize = newSize.toFixed(1) + 'px';
    });
  }

  _showNameTooltip(e, name) {
    const el = e.target;
    if (el.scrollWidth > el.clientWidth) {
      this._tooltipName = name;
      this._tooltipX = e.clientX;
      this._tooltipY = e.clientY;
      this.requestUpdate();
    }
  }

  // ── Styles ──────────────────────────────────────────────────────

  static get styles() {
    return css`
      :host {
        display: block;
        padding: 0;
        font-family: var(--paper-font-body1_-_font-family, "Roboto", sans-serif);
      }
      :host([cardmode]) .addon-option {
        padding: 5px 24px;
      }
      :host(:not([cardmode])) {
        height: 100vh;
        overflow-y: auto;
        -webkit-overflow-scrolling: touch;
      }
      .app-toolbar {
        display: flex;
        align-items: center;
        height: 56px;
        padding: 0 16px;
        background: var(--app-header-background-color, var(--primary-color, #03a9f4));
        opacity: 1;
        color: var(--app-header-text-color, #fff);
        font-size: 20px;
        font-weight: 400;
      }
      .app-toolbar .title {
        margin-left: 16px;
        flex: 1;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sidebar-toggle {
        background: none;
        border: none;
        cursor: pointer;
        padding: 8px;
        margin: 0;
        color: inherit;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 50%;
      }
      .sidebar-toggle:hover { background: rgba(255,255,255,0.1); }
      .sidebar-toggle svg { width: 24px; height: 24px; fill: currentColor; }
      .header-wrapper {
        position: sticky;
        top: 0;
        z-index: 50;
        background: var(--primary-background-color, #fff);
      }
      h1 {
        margin: 0 0 8px;
        padding: 8px 16px;
        background: color-mix(in srgb, var(--secondary-background-color, #e0e0e0) 80%, var(--primary-background-color, #fff));
        color: color-mix(in srgb, var(--primary-text-color) 80%, transparent);
        display: flex;
        align-items: center;
      }
      .header-spacer { flex: 1; }
      .content {
        padding: 0 16px 16px;
        max-width: 1600px;
        margin: 0 auto;
        overscroll-behavior: auto;
      }
      .header-menu-container { position: relative; }
      .menu-btn {
        background: none;
        border: none;
        font-size: 24px;
        cursor: pointer;
        width: 32px;
        height: 32px;
        padding: 20px;
        border-radius: 50%;
        color: var(--primary-text-color);
        opacity: 0.6;
        display: flex;
        align-items: center;
        justify-content: center;
        line-height: 1;
      }
      .menu-btn:hover { background: rgba(0,0,0,0.2); }
      .header-menu {
        position: absolute;
        top: 100%;
        right: 0;
        background: var(--card-background-color, #fff);
        border-radius: 0;
        box-shadow: 0 4px 12px rgba(0,0,0,0.3);
        min-width: 200px;
        z-index: 100;
      }
      .menu-item {
        display: block;
        width: 100%;
        padding: 12px 16px;
        border: none;
        background: none;
        text-align: left;
        cursor: pointer;
        font-size: 14px;
        color: var(--primary-text-color);
        border-bottom: 1px solid var(--divider-color, #e0e0e0);
        border-radius: 0;
      }
      .menu-item:last-child { border-bottom: none; }
      .menu-item:hover { background: rgba(128,128,128,0.2); }
      .menu-item.current-log { font-size: 16px; }
      .menu-section-title {
        padding: 8px 16px 4px;
        font-size: 14px;
        text-transform: uppercase;
        color: var(--secondary-text-color, #666);
        letter-spacing: 0.5px;
      }
      .menu-divider { height: 1px; background: var(--divider-color, #e0e0e0); margin: 4px 0; }
      .no-backups {
        padding: 12px 16px;
        color: var(--secondary-text-color, #666);
        font-style: italic;
        font-size: 14px;
      }
      .name.failed { color: #f44336; }
      .toolbar { 
        display: flex; align-items: center; gap: 8px;
        margin: 8px 0; padding: 6px 12px 6px 20px;
        background: #222; border-radius: 8px;
        position: relative;
      }
      .auto-update-select {
        -webkit-appearance: none;
        appearance: none;
        background: #2a2a2a;
        color: #ccc;
        border: 1px solid #2a2a2a;
        border-radius: 4px;
        padding: 0 4px;
        height: 24px;
        margin: -9px -6px;
        line-height: 24px;
        font-size: 1em;
        font-family: inherit;
        cursor: pointer;
        flex-shrink: 0;
      }
      .auto-update-select:hover:not(:disabled) { color: #fff; }
      .auto-update-select:focus,
      .auto-update-select:focus-visible {
        outline: none;
        border-color: #2a2a2a;
      }
      .refresh-btn {
        background: transparent;
        border: none;
        border-radius: 50%;
        width: 20px;
        height: 20px;
        padding: 0;
        margin: -9px 0;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: #ccc;
        transition: background 0.2s, color 0.2s;
        flex-shrink: 0;
      }
      .refresh-btn:disabled { cursor: wait; opacity: 0.7; }
      .refresh-btn svg { width: 18px; height: 18px; display: block; }
      .refresh-btn.spinning svg { animation: spin 1s linear infinite; }
      .refresh-btn:hover:not(:disabled) { color: #fff; }
      .toolbar-info { flex: 1; color: #ccc; font-size: 0.9em; }
      .toolbar.header-menu { font-size: 14px; }
      .device-list {
        margin: 0;
        border-bottom: 1.5px solid #888; /* fallback */
        border-bottom: 1.5px solid color-mix(in srgb, var(--secondary-text-color) 80%, transparent);
      }
      .excluded-mark {
        color: var(--secondary-text-color);
        font-size: 15px;
        line-height: 1;
        user-select: none;
        display: inline-block;
        transform: translateY(-1px);
      }
      .device-row {
        display: flex; align-items: center; gap: 12px;
        padding: 8px 20px 8px 19px; 
        border-bottom: 1px solid #888; /* fallback */
        border-bottom: 1px solid color-mix(in srgb, var(--secondary-text-color) 40%, transparent);
        background: rgba(128,128,128,0.1);
      }
      .device-list-header {
        border-bottom: 1.5px solid #888; /* fallback */
        border-bottom: 1.5px solid color-mix(in srgb, var(--secondary-text-color) 80%, transparent);
        font-size: 1em;
        text-transform: uppercase;
        letter-spacing: 0.5px;
      }
      .device-list-header .header-label { font-weight: 700; color: var(--primary-text-color); }
      .btn-placeholder {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 110px;
        padding: 6px 16px;
      }
      .online-status { flex: 0 0 20px; text-align: center; font-size: 0.75em; }
      .version {
        color: #666;
        font-size: 0.85em;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 2ch;
        flex-shrink: 2;
      }
      .version .arrow { color: #4caf50; font-weight: bold; }
      .checkbox-col { flex: 0 0 24px; display: flex; align-items: center; justify-content: center; }
      .checkbox-col input[type="checkbox"],
      .btn-select-all input[type="checkbox"],
      .addon-option input[type="checkbox"] {
        margin: 0;
        width: 14px;
        height: 14px;
        accent-color: #1976d2;
      }
      .checkbox-col input:disabled { opacity: 0; }
      button {
        padding: 6px 16px; border: none; border-radius: 16px;
        cursor: pointer; font-size: 0.85em; font-weight: 500;
        white-space: nowrap;
        display: inline-flex; align-items: center; gap: 6px;
        min-height: 32px;
        box-sizing: border-box;
      }
      button:disabled { cursor: default; }
      .btn-update:disabled,
      .btn-modified:disabled { opacity: 0.45; }
      .device-row > button {
        min-width: 110px;
        justify-content: center;
        border-radius: 10px;
        font-family: inherit;
        font-weight: 600;
        transition: filter 0.15s;
      }
      .device-row > button:hover:not(:disabled) { filter: brightness(1.3); }

      .btn-uptodate { background: #16301f; color: #3ecf6e; }
      .btn-update,
      .btn-updating { background: #14283d; color: #4db5ff; }
      .btn-enable,
      .btn-enabling { background: #3a2a10; color: #ffb020; }
      .btn-unavailable { background: #1c2a38; color: #7fb8e6; }
      .btn-modified { background: #35300c; color: #ffd60a; }
      .btn-offline { background: #2b2b2b; color: #a0a0a0; }
      .btn-skipped,
      .btn-excluded { background: #2e1a38; color: #d08ae8; }

      .btn-uptodate::before,
      .btn-update::before,
      .btn-modified::before {
        content: "";
        width: 14px;
        height: 14px;
        background: currentColor;
        -webkit-mask: var(--btn-icon) center / contain no-repeat;
        mask: var(--btn-icon) center / contain no-repeat;
      }
      .btn-uptodate {
        --btn-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z'/%3E%3C/svg%3E");
      }
      .btn-update {
        --btn-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M4 12l1.4 1.4L11 7.8V20h2V7.8l5.6 5.6L20 12l-8-8z'/%3E%3C/svg%3E");
      }
      .btn-modified {
        --btn-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M3 17.25V21h3.75L17.81 9.94l-3.75-3.75zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75z'/%3E%3C/svg%3E");
      }
      .btn-select-all {
        flex: 0 0 24px;
        width: 24px;
        background: transparent;
        padding: 0;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        margin-left: -1px;
      }
      .btn-select-all input[type="checkbox"] {
        margin: 0;
        cursor: pointer;
        width: 14px;
        height: 14px;
      }
      .btn-batch-update,
      .btn-force-install,
      .btn-cancel,
      .btn-cancel-mode { line-height: 1; }
      .btn-select-all input[type="checkbox"]:disabled { opacity: 0.25; }

      .toolbar > button {
        border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
        border-radius: 10px;
        font-family: inherit;
        font-weight: 600;
        transition: filter 0.15s;
      }
      .toolbar > button:hover:not(:disabled) { filter: brightness(1.3); }

      .btn-mode-toggle {
        min-width: 48px;
        padding: 6px 10px;
        letter-spacing: 0.5px;
        justify-content: center;
      }
      .btn-batch-update,
      .btn-force-install,
      .btn-exclude-confirm { min-width: 175px; justify-content: center; }

      .btn-upd, .btn-batch-update { background: #14283d; color: #4db5ff; }
      .btn-frc, .btn-force-install { background: #16301f; color: #3ecf6e; }
      .btn-exc, .btn-exclude-confirm { background: #2e1a38; color: #d08ae8; }
      .btn-log-mode { background: #0f2e2b; color: #3cc9b8; }
      .btn-cancel { background: #3a1a1a; color: #ff6b60; padding-top: 6px; padding-bottom: 5px; }
      .btn-cancel-mode { background: #333; color: #ddd; min-width: 45px; justify-content: center; font-size: 0.9em; }
      .btn-icon-only { padding: 6px 10px; }
      .toolbar > button:disabled { background: #2b2b2b; color: #777; }
      .btn-cancel:disabled { cursor: not-allowed; }
      .spinner {
        display: inline-block;
        width: 12px; height: 12px;
        border: 2px solid currentColor;
        border-top-color: transparent;
        border-radius: 50%;
        animation: spin 0.8s linear infinite;
      }
      @keyframes spin { to { transform: rotate(360deg); } }
      .addon-option {
        display: flex; align-items: center; gap: 8px;
        margin: 8px 0; padding: 8px 24px;
        background: #2a2a2a; border-radius: 8px;
        font-size: 0.9em; color: #ccc;
        min-width: 0;
        flex-wrap: nowrap;
      }
      .addon-option .addon-name { 
        color: #ff9800;
        font-weight: 500; 
        flex-shrink: 1;
        min-width: 6ch;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        
      }
      .addon-option .addon-status { 
        margin-left: auto;
        font-size: 0.85em;
        flex-shrink: 0;
        white-space: nowrap;
      }
      .addon-option > span:not(.addon-status) {
        flex: 0 1 auto;
        min-width: 6ch;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        transform: translateY(0.5px);
      }
      .addon-option input[type="checkbox"] {
        margin: 0;
        width: 14px;
        height: 14px;
        flex-shrink: 0;
      }
      .addon-running { color: #4caf50; }
      .addon-stopped { color: #f44336; }
      .addon-stopping { color: #ff9800; }
      .addon-starting { color: #ff9800; }
      .results { margin-top: 24px; }
      .results-header { display: flex; align-items: center; gap: 12px; }
      .results-header h3 { margin: 0; flex: 1; }
      .btn-clear {
        background: none; color: #f44336; border: 1px solid #888;
        border-radius: 16px; padding: 4px 12px; font-size: 0.8em;
      }
      .btn-clear:hover { background: #ccc; color: #333; }
      .btn-log {
        background: #666; color: white;
        border-radius: 16px; padding: 4px 12px; font-size: 0.8em;
      }
      .btn-log:hover { background: #555; }
      .result-row {
        display: flex; align-items: center; gap: 8px;
        padding: 4px 0;
      }
      .device-summary {
        color: #777;
        font-size: 0.8em;
        margin: 4px 0 8px;
        padding: 0 4px;
        white-space: nowrap;
        overflow: hidden;
        height: 18px;
        line-height: 1;
        display: flex;
        align-items: center;
        text-overflow: ellipsis;
      }
      .log-overlay {
        position: fixed; top: 0; left: 0; right: 0; bottom: 0;
        background: rgba(0,0,0,0.7);
        display: flex; align-items: center; justify-content: center;
        z-index: 1000;
      }
      .log-popup {
        background: var(--card-background-color, #1c1c1c);
        border-radius: 12px;
        width: 90%; max-width: 700px; max-height: 80vh;
        display: flex; flex-direction: column;
        box-shadow: 0 4px 20px rgba(0,0,0,0.5);
      }
      .log-popup-header {
        display: flex; align-items: center; justify-content: space-between;
        padding: 16px 20px;
        border-bottom: 1px solid #444;
      }
      .log-popup-header h2 { margin: 0; font-size: 1.2em; }
      .log-popup-close {
        background: none; border: none; color: #999;
        font-size: 1.5em; cursor: pointer; padding: 0; line-height: 1;
      }
      .log-popup-close:hover { color: #f44336; }
      .log-popup-content { flex: 1; overflow: auto; padding: 16px 20px; }
      .log-popup-content pre {
        margin: 0; white-space: pre-wrap; word-wrap: break-word;
        font-family: monospace; font-size: 0.85em; line-height: 1.5;
        color: var(--primary-text-color, #111);
      }
      .name-tooltip {
        position: fixed;
        border: 1px solid color-mix(in srgb, var(--primary-text-color, #eee) 20%, transparent);
        background: var(--secondary-background-color, #333);
        color: var(--primary-text-color, #eee);
        padding: 8px 12px;
        border-radius: 8px;
        font-size: 0.9em;
        z-index: 1000;
        max-width: 80vw;
        word-wrap: break-word;
        box-shadow: 0 2px 10px rgba(0,0,0,0.3);
        transform: translate(-50%, -100%) translateY(-10px);
        cursor: pointer;
      }
      .name {
        flex: 1;
        font-weight: 500;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 5ch;
      }
      .card-title {
        font-size: 1.2em;
        font-weight: 500;
        padding: 12px 4px 4px;
        color: var(--primary-text-color);
      }
      .content.compact .device-row {
        padding: 6px 12px 6px 11px;
        gap: 8px;
      }
      .content.compact .addon-option {
        padding: 4px 16px;
        font-size: 0.8em;
      }
      .content.compact .toolbar {
        padding: 4px 12px;
        margin: 4px 0;
      }
      .content.compact .excluded-mark {
        font-size: 13px;
        transform: translateY(-1px);
      }
      .content.compact button {
        padding: 4px 12px;
        font-size: 0.8em;
        min-height: 28px;
      }
      .content.compact .name {
        font-size: 0.9em;
      }
      .content.compact .version {
        font-size: 0.75em;
      }
      .content.compact .refresh-btn {
        width: 24px;
        height: 24px;
        min-height: 24px;
        padding: 0;
      }
      .content.compact .refresh-btn svg { width: 16px; height: 16px; }
      .content.compact .device-summary { 
        font-size: 0.8em;
        height: 16px;
        line-height: 1;
        padding: 3px 4px 0;
        margin: 4px 0 8px;
        white-space: nowrap;
        overflow: hidden;
        display: flex;
        align-items: center;
        text-overflow: ellipsis;
      }
      .content.compact .result-row {
        font-size: 0.85em;
      }
      .content.compact .card-title {
        font-size: 1em;
        padding: 8px 4px 2px;
      }
      .content.compact .btn-batch-update,
      .content.compact .btn-force-install,
      .content.compact .btn-exclude-confirm { min-width: 155px; justify-content: center; }
      .content.compact .btn-mode-toggle { min-width: 44px; padding: 4px 8px; }
      .content.compact .btn-cancel-mode { min-width: 35px; padding: 4px 8px; }
      .content.compact .checkbox-col input[type="checkbox"],
      .content.compact .btn-select-all input[type="checkbox"],
      .content.compact .addon-option input[type="checkbox"] {
        width: 13.5px;
        height: 13.5px;
      }
      @media (pointer: coarse) {
        :host([cardmode]) .auto-update-select { transform: translateY(-0.5px); }
        :host([cardmode]) .content.compact .auto-update-select { 
          transform: translateY(-1px); 
          height: 20px;
          line-height: 20px;
        }
        button.btn-cancel-mode { font-size: 1.3em; font-weight: 700; }
        .content.compact button.btn-cancel-mode { font-size: 1.2em; font-weight: 700; }
        .excluded-mark { font-size: 25px; }
        .content.compact .excluded-mark { font-size: 23px; }
      }
      @media (max-width: 600px) and (pointer: coarse) {
        .checkbox-col input[type="checkbox"],
        .addon-option input[type="checkbox"] {
          width: 14px;
          height: 14px;
          min-width: 14px;
          min-height: 14px;
        }
        .btn-select-all input[type="checkbox"] {
          width: 14.5px;
          height: 14.5px;
          min-width: 14.5px;
          min-height: 14.5px;
        }
        .content.compact .device-row { padding-left: 9px; padding-right: 10px; }
        .content.compact .toolbar { padding-left: 10px; }
        .content.compact .addon-option { padding-left: 14px; padding-right: 14px; }
        .content.compact .btn-cancel-mode { font-size: 1em; }
        button.btn-cancel-mode { font-size: 1.3em; font-weight: 700; }
        .content.compact button.btn-cancel-mode { font-size: 1.2em; font-weight: 700; }
        .excluded-mark { font-size: 25px; }
        .content.compact .excluded-mark { font-size: 23px; }
        .content { padding-left: 0; padding-right: 0; }
        .device-row { padding-left: 9px; padding-right: 10px; }
        .toolbar { margin-left: 0; padding-left: 10px; }
        .addon-option { padding-left: 14px; padding-right: 14px; }
        :host([cardmode]) .addon-option { padding: 5px 14px; }
        .result-row { padding-left: 10px; padding-right: 10px; }
        .name { cursor: pointer; }
      }

      /* Top bars */
      :host {
        --eum-bar-bg: color-mix(in srgb, var(--primary-background-color, #111) 12%, #1a1a1a);
        --eum-bar-border: color-mix(in srgb, var(--primary-background-color, #111) 12%, #2c2c2c);
      }
      .addon-option,
      .toolbar,
      .toolbar.force-mode {
        background: var(--eum-bar-bg);
        border: 1px solid var(--eum-bar-border);
        border-radius: 6px;
      }
      .auto-update-select,
      .auto-update-select:focus,
      .auto-update-select:focus-visible {
        background: var(--eum-bar-bg);
        border-color: var(--eum-bar-bg);
      }

      /* Running / Disabled badges */
      .addon-option .addon-status {
        padding: 4px 10px;
        margin-top: -3px;
        margin-bottom: -3px;
        border-radius: 8px;
        font-weight: 600;
        min-width: 85px;
        box-sizing: border-box;
        text-align: center;
      }
      .addon-running { background: #16301f; color: #3ecf6e; }
      .addon-stopped { background: #3a1a1a; color: #ff6b60; }
      .addon-stopping,
      .addon-starting { background: #3a2a10; color: #ffb020; }

      /* Column headers */
      .device-row.device-list-header {
        padding-top: 14px;
        padding-bottom: 14px;
      }
      .content .device-list-header .header-label {
        font-size: 14px;
        font-weight: 600;
        letter-spacing: 1px;
        color: color-mix(in srgb, var(--primary-text-color) 80%, transparent);
      }
      .device-list-header .btn-placeholder {
        box-sizing: border-box;
        width: 110px;
        min-width: 110px;
        padding: 0;
        justify-content: center;
      }
        
      /* Softer lines, green accents */
      .device-row { border-bottom: 1px solid color-mix(in srgb, var(--secondary-text-color) 20%, transparent); }
      .device-list-header,
      .device-list { border-bottom: 1px solid color-mix(in srgb, var(--secondary-text-color) 35%, transparent); }
      .version .arrow { color: #3ecf6e; }
      .checkbox-col input[type="checkbox"],
      .btn-select-all input[type="checkbox"],
      .addon-option input[type="checkbox"] { accent-color: #4198da; }
      .device-list .name:not(.failed) { color: color-mix(in srgb, var(--primary-text-color) 80%, transparent); }

      /* Results popup */
      .btn-results {
        margin-left: auto;
        margin-right: 12px;
        background: #2b2b2b;
        color: #cfd3d8;
        gap: 6px;
      }
      .btn-results ha-icon { --mdc-icon-size: 16px; display: inline-flex; }
      .btn-results.active { background: #14283d; color: #4db5ff; }
      .btn-results.active ha-icon { animation: pulse 1.4s ease-in-out infinite; }
      .btn-results.ok { background: #10301f; color: #3ecf6e; }
      .btn-results.nok { background: #3a1a1a; color: #ff6b60; }
      @keyframes pulse { 50% { opacity: 0.35; } }
      .spin-icon { animation: spin 1s linear infinite; }
      .results-row {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 0;
        border-bottom: 1px solid color-mix(in srgb, var(--secondary-text-color) 20%, transparent);
      }
      .results-row:last-child { border-bottom: none; }
      .r-main { flex: 1; min-width: 0; }
      .r-name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .r-error { color: #ff6b60; font-size: 0.85em; margin-top: 2px; }
      .r-status { font-size: 0.85em; color: var(--secondary-text-color); white-space: nowrap; }
      .r-empty { color: var(--secondary-text-color); padding: 8px 0; }
      .results-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        padding: 12px 20px;
        border-top: 1px solid #444;
      }
      /* Popups */
      .log-overlay { background: rgba(0, 0, 0, 0.65); }
      .log-popup {
        background: var(--eum-bar-bg);
        border: 1px solid var(--eum-bar-border);
        border-radius: 10px;
        color: #ddd;
      }
      .log-popup-header {
        padding: 14px 20px;
        border-bottom: 1px solid var(--eum-bar-border);
      }
      .log-popup-header h2 {
        font-size: 14px;
        font-weight: 600;
        letter-spacing: 1px;
        text-transform: uppercase;
        color: #ddd;
      }
      .log-popup-close {
        width: 28px;
        height: 28px;
        min-height: 0;
        padding: 0;
        justify-content: center;
        border-radius: 50%;
        font-size: 16px;
        color: #9aa0a6;
      }
      .log-popup-close:hover { background: rgba(255, 255, 255, 0.1); color: #ff6b60; }
      .log-popup-content pre {
        background: rgba(0, 0, 0, 0.25);
        border: 1px solid var(--eum-bar-border);
        border-radius: 6px;
        padding: 12px;
        color: #ccc;
        font-size: 0.8em;
      }
      .results-row { border-bottom-color: rgba(255, 255, 255, 0.08); }
      .r-name { color: #ddd; }
      .r-status { color: #9aa0a6; }
      .r-empty { color: #9aa0a6; }
      .results-actions { border-top: 1px solid var(--eum-bar-border); }
      .results-actions button {
        border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
        border-radius: 10px;
        padding: 6px 14px;
        font-size: 0.85em;
        font-weight: 600;
        font-family: inherit;
        transition: filter 0.15s;
      }
      .results-actions button:hover { filter: brightness(1.3); }
      .results-actions .btn-log { background: #0f2e2b; color: #3cc9b8; }
      .results-actions .btn-clear { background: #3a1a1a; color: #ff6b60; }
      .log-popup-header h2 { display: flex; align-items: center; gap: 8px; }
      .log-popup-header h2 ha-icon { --mdc-icon-size: 18px; color: #3cc9b8; }
      .log-popup-content pre ha-icon {
        --mdc-icon-size: 1.1em;
        width: 2ch;
        height: 1em;
        vertical-align: middle;
        position: relative;
        top: -0.15em;
      }
      /* Menu */
      .header-menu {
        background: var(--eum-bar-bg);
        border: 1px solid var(--eum-bar-border);
        border-radius: 10px;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
        min-width: 220px;
        padding: 4px;
        color: #ddd;
      }
      .menu-item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 12px;
        border: none;
        border-radius: 6px;
        font-size: 14px;
        font-weight: 500;
        color: #ddd;
      }
      .menu-item.current-log { font-size: 14px; }
      .menu-item:hover { background: rgba(255, 255, 255, 0.08); }
      .menu-item ha-icon { --mdc-icon-size: 18px; flex-shrink: 0; }
      .menu-section-title {
        padding: 8px 12px 4px;
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 1px;
        color: #9aa0a6;
      }
      .menu-divider { background: var(--eum-bar-border); margin: 4px 6px; }
      .no-backups { padding: 8px 12px; font-size: 13px; color: #9aa0a6; }
      .results-actions button ha-icon { --mdc-icon-size: 16px; display: inline-flex; }
      
      /* Light mode: softer device buttons */
      :host([light]) .device-row > button { border: 1px solid color-mix(in srgb, currentColor 25%, transparent); }
      :host([light]) .btn-uptodate { background: #dff3e6; color: #1b7a40; }
      :host([light]) .btn-update,
      :host([light]) .btn-updating { background: #dcebfa; color: #1565a8; }
      :host([light]) .btn-enable,
      :host([light]) .btn-enabling { background: #fdefd5; color: #9a6200; }
      :host([light]) .btn-unavailable { background: #e0ecf6; color: #3a6f98; }
      :host([light]) .btn-modified { background: #fbf3c4; color: #7a6400; }
      :host([light]) .btn-offline { background: #e8e8e8; color: #6b6b6b; }
      :host([light]) .btn-skipped,
      :host([light]) .btn-excluded { background: #f1e3f6; color: #8a3fa8; }
      
      /* Log menu under the LOG button */
      .log-menu-wrap { position: relative; display: inline-flex; }
      .log-menu-wrap > button {
        border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
        border-radius: 10px;
        font-family: inherit;
        font-weight: 600;
        transition: filter 0.15s;
      }
      .log-menu-wrap > button:hover:not(:disabled) { filter: brightness(1.3); }
      .log-menu-wrap .header-menu {
        margin-top: 6px;
        right: auto;
        left: 0;
      }
      @media (max-width: 600px) {
        .log-menu-wrap .header-menu {
          left: 50%;
          transform: translateX(-50%);
        }
      }
      @media (max-width: 600px) {
        h1 { font-size: 20px; padding: 6px 12px; }
        h1 img { height: 32px !important; margin-right: 10px !important; }
      }
      .addon-option input[type="checkbox"]:disabled { opacity: 0.25; }
      .btn-cancel,
      .btn-batch-update,
      .btn-force-install,
      .btn-exclude-confirm {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .btn-cancel ha-icon,
      .btn-batch-update ha-icon,
      .btn-force-install ha-icon,
      .btn-exclude-confirm ha-icon {
        --mdc-icon-size: 16px;
        display: inline-flex;
      }
      @media (max-width: 600px) and (pointer: coarse) {
        .btn-results { margin-right: 2px; }
      }
    `;
  }

  // ── Main render ─────────────────────────────────────────────────

render() {
    const merged = this._mergedDevices();
    const allResults = this._allResults;
    const selectableCount = merged.filter((d) => this._canSelect(d)).length;
    const updatableCount = merged.filter((d) => this._canSelect(d) && !d.pending_force_install).length;
    const forceSelectableCount = merged.filter((d) => this._canForceSelect(d)).length;
    const onlineCount = merged.filter((d) => d.online === true).length;
    const offlineCount = merged.filter((d) => d.online === false).length;
    const unknownCount = merged.filter((d) => d.online === null).length;
    const showAddonOption = this._addonInfo?.installed;
    const showToolbar = true;

    const cfg = this.cardConfig || {};
    const hideResults = cfg.hide_results || false;
    const hideAddonOption = cfg.hide_addon_option || false;
    const hideAutoUpdate = cfg.hide_auto_update || false;
    const compact = cfg.compact || false;
    const cardTitle = cfg.title || null;

    return html`
      ${this._tooltipName ? html`
        <div class="name-tooltip"
          style="top: ${this._tooltipY}px; left: ${this._tooltipX}px"
          @click=${() => { this._tooltipName = null; this.requestUpdate(); }}>
          ${this._tooltipName}
        </div>
      ` : ""}

      ${this._showLogPopup ? this._renderLogPopup() : ""}
      ${this._showResultsPopup ? this._renderResultsPopup(allResults) : ""}
      ${this.cardMode && !cfg.show_header ? "" : html`
        <div class="header-wrapper">
          ${(this.narrow || this.hass?.dockedSidebar === "always_hidden") ? html`
            <div class="app-toolbar">
              <button class="sidebar-toggle" @click=${this._toggleSidebar} title="Open sidebar">
                <svg viewBox="0 0 24 24">
                  <path d="M3,6H21V8H3V6M3,11H21V13H3V11M3,16H21V18H3V16Z" />
                </svg>
              </button>
              <span class="title">ESPHome Update Manager</span>
            </div>
          ` : ""}

          <h1>
            <img src="/esphome_update_manager_static/brand/icon.png"
                style="height: 40px; vertical-align: middle; margin-right: 12px;">
            ESPHome Update Manager
          </h1>
        </div>
      `}

      <div class="content ${compact ? 'compact' : ''}">

        ${this.cardMode && cardTitle ? html`
          <div class="card-title">${cardTitle}</div>
        ` : ""}

        ${showAddonOption && !hideAddonOption ? html`
          <div class="addon-option">
            <input type="checkbox"
              .checked=${this._stopAddonDuringUpdate}
              ?disabled=${this.running}
              @change=${(e) => {
                this._stopAddonDuringUpdate = e.target.checked;
                this._saveAutoUpdateSettings();
              }} />
            <span>Stop <span class="addon-name">${this._addonInfo.name}</span> during updates</span>
            <span class="addon-status ${this._getAddonStatusDisplay().cls}">${this._getAddonStatusDisplay().text}</span>
          </div>
        ` : ""}

        ${!hideAutoUpdate ? html`
          <div class="addon-option">
            <input type="checkbox"
              .checked=${this._autoUpdateEnabled}
              @change=${(e) => {
                this._autoUpdateEnabled = e.target.checked;
                this._saveAutoUpdateSettings();
              }} />
            <span>Auto install trigger:</span>
            <select class="auto-update-select"
              .value=${this._autoUpdateScope}
              @change=${(e) => {
                this._autoUpdateScope = e.target.value;
                localStorage.setItem('esphome_auto_update_scope', e.target.value);
                this._saveAutoUpdateSettings();
                this.requestUpdate();
              }}>
              <option value="firmware">Firmware only</option>
              <option value="project">Project only</option>
              <option value="both">Firmware + Project</option>
            </select>
            <button
              class="refresh-btn ${this._refreshingPV ? 'spinning' : ''}"
              title="Check for YAML and project version changes"
              ?disabled=${this._refreshingPV}
              @click=${this._refreshProjectVersions}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 11a8 8 0 0 1 14.3-3.9M19 3v4.5h-4.5M20 13a8 8 0 0 1-14.3 3.9M5 21v-4.5h4.5"/>
              </svg>
            </button>
            ${this._autoUpdateEnabled
              ? html`<span class="addon-status addon-running">● Enabled</span>`
              : html`<span class="addon-status addon-stopped">● Disabled</span>`
            }
          </div>
        ` : ""}
        
        ${showToolbar ? html`
          <div class="toolbar ${this._forceInstallMode ? 'force-mode' : ''}">

            ${this.running ? html`
              <label class="btn-select-all" style="pointer-events: none;">
                <input type="checkbox" disabled .checked=${false}>
              </label>
              <button class="btn-cancel"
                ?disabled=${this._cancelling}
                @click=${() => this._cancelUpdates().catch(e => {
                  this._addLocalResult("Cancel", "failed", "Cancel failed: " + String(e?.message || e));
                })}>
                ${this._cancelling ? html`<span class="spinner"></span>` : ""}
                ${this._cancelling ? "Cancelling…" : html`<ha-icon icon="mdi:stop"></ha-icon> Cancel`}
              </button>
              <span class="toolbar-info">${this._getStatusText()}</span>

            ` : this._updateMode ? html`
              <label class="btn-select-all"
                style="${selectableCount === 0 ? 'pointer-events: none;' : ''}">
                <input type="checkbox"
                  .checked=${this.selected.size === selectableCount && selectableCount > 0}
                  .indeterminate=${this.selected.size > 0 && this.selected.size < selectableCount}
                  ?disabled=${selectableCount === 0}
                  @change=${this._selectAll}>
              </label>
              <button class="btn-batch-update"
                @click=${() => this._startBatchUpdate().catch(e => {
                  this._addLocalResult("Batch update", "failed", "Batch update failed: " + String(e?.message || e));
                })}>
                <ha-icon icon="mdi:play"></ha-icon> Firmware Update (${this.selected.size})
              </button>
              <button class="btn-cancel-mode btn-icon-only"
                @click=${this._exitUpdateMode}
                title="Cancel update mode">✕</button>

            ` : this._forceInstallMode ? html`
              <label class="btn-select-all"
                style="${forceSelectableCount === 0 ? 'pointer-events: none;' : ''}">
                <input type="checkbox"
                  .checked=${this.selected.size === forceSelectableCount && forceSelectableCount > 0}
                  .indeterminate=${this.selected.size > 0 && this.selected.size < forceSelectableCount}
                  ?disabled=${forceSelectableCount === 0}
                  @change=${this._selectAll}>
              </label>
              <button class="btn-force-install"
                @click=${this._startForceInstall}>
                <ha-icon icon="mdi:play"></ha-icon> Force Install (${this.selected.size})
              </button>
              <button class="btn-cancel-mode btn-icon-only"
                @click=${this._exitForceInstallMode}
                title="Cancel force install mode">✕</button>

            ` : this._excludeMode ? html`
              <label class="btn-select-all">
                <input type="checkbox"
                  .checked=${this.selected.size === merged.filter(d => this._canExcludeSelect(d)).length && merged.filter(d => this._canExcludeSelect(d)).length > 0}
                  .indeterminate=${this.selected.size > 0 && this.selected.size < merged.filter(d => this._canExcludeSelect(d)).length}
                  @change=${this._selectAll}>
              </label>
              <button class="btn-exclude-confirm"
                @click=${this._confirmExclude}>
                <ha-icon icon="mdi:play"></ha-icon> Save Excluded (${this.selected.size})
              </button>
              <button class="btn-cancel-mode btn-icon-only"
                @click=${this._exitExcludeMode}
                title="Cancel exclude mode">✕</button>

            ` : html`
              <label class="btn-select-all" style="pointer-events: none;">
                <input type="checkbox" disabled .checked=${false}>
              </label>
              <button class="btn-mode-toggle btn-upd"
                ?disabled=${selectableCount === 0}
                title="Firmware Update"
                @click=${this._enterUpdateMode}>UPD</button>
              <button class="btn-mode-toggle btn-frc"
                title="Force Install"
                @click=${this._enterForceInstallMode}>FRC</button>
              <button class="btn-mode-toggle btn-exc"
                title="Exclude devices from auto install"
                @click=${this._enterExcludeMode}>EXC</button>
              <div class="log-menu-wrap">
                <button class="btn-mode-toggle btn-log-mode"
                  title="Logs"
                  @click=${this._toggleMenu}>LOG</button>
                ${this._showMenu ? this._renderMenu() : ""}
              </div>
            `}

            ${!hideResults && (this.running || allResults.length > 0) ? html`
              <button class="btn-mode-toggle btn-results ${this.running ? 'active' : allResults.every((r) => r.status === "success") ? 'ok' : 'nok'}"
                title="${this.running ? 'Show progress' : 'Show results'}"
                @click=${() => { this._showResultsPopup = true; }}>
                <ha-icon icon="mdi:format-list-bulleted"></ha-icon>
                TASKS
              </button>
            ` : ""}
          </div>
        ` : ""}

          <div class="device-summary">
            ${this._excludeMode
              ? `Select devices to exclude from update — ${this.selected.size} device${this.selected.size !== 1 ? "s" : ""} selected`
              : this._forceInstallMode
              ? `Select devices to force install — ${this.selected.size} device${this.selected.size !== 1 ? "s" : ""} selected`
              : this._updateMode
              ? `Select devices to update — ${this.selected.size} device${this.selected.size !== 1 ? "s" : ""} selected`
              : (() => {
                  const excludedCount = merged.filter((d) => d.excluded).length;
                  const pendingCount = merged.filter((d) => d.pending_force_install).length;
                  const updatableStr = updatableCount > 0
                    ? ` — ${updatableCount} device${updatableCount !== 1 ? "s" : ""} can be updated`
                    : " — No updates available";
                  return `${merged.length} devices — ${onlineCount} online, ${offlineCount} offline${unknownCount > 0 ? `, ${unknownCount} unknown` : ""}, ${pendingCount} pending, ${excludedCount} excluded${updatableStr}`;
                })()
            }
          </div>

        <div class="device-row device-list-header">
          <span class="checkbox-col"></span>
          <span class="online-status"></span>
          <span class="name header-label">DEVICES</span>
          <span class="version header-label">FIRMWARE</span>
          <span class="header-label btn-placeholder">STATUS</span>
        </div>

        <div class="device-list">
          ${merged.map((d) => this._renderDevice(d))}
        </div>

      </div>
    `;
  }

  _renderMenu() {
    return html`
      <div class="header-menu">
        <button class="menu-item current-log" @click=${this._openLogPopup}>
          <ha-icon icon="mdi:clipboard-text-outline" style="color: #3cc9b8;"></ha-icon>
          Latest Log
        </button>
        ${this._logBackups.length > 0 ? html`
          <div class="menu-divider"></div>
          <div class="menu-section-title">Previous Logs</div>
          ${this._logBackups.map(backup => html`
            <button class="menu-item"
              @click=${() => this._openBackupLog(backup.filename, backup.display_name)}>
              <ha-icon icon="mdi:file-document-outline" style="color: #9aa0a6;"></ha-icon>
              ${backup.display_name}
            </button>
          `)}
        ` : html`
          <div class="menu-divider"></div>
          <div class="no-backups">No previous logs available</div>
        `}
      </div>
    `;
  }

  _renderDevice(d) {
    const btn = this._getDeviceButton(d);
    const inMode = this._forceInstallMode || this._updateMode || this._excludeMode;
    let canSelect;
    if (this._excludeMode) canSelect = this._canExcludeSelect(d);
    else if (this._forceInstallMode) canSelect = this._canForceSelect(d);
    else canSelect = this._canSelect(d);
    const showCheckbox = inMode && canSelect;
    const isChecked = this.selected.has(d.entity_id);
    const isOffline = d.online === false;
    const displayName = (this._isMixedSetup && d.is_external)
      ? `${d.name} (ext)`
      : d.name;

    return html`
      <div class="device-row ${isOffline ? "offline" : ""}">
        <span class="checkbox-col">
          ${showCheckbox ? html`
            <input type="checkbox"
              .checked=${isChecked}
              ?disabled=${this.running}
              @change=${() => this._handleCheckboxChange(d)} />
          ` : d.excluded && !inMode ? html`
            <span class="excluded-mark" title="Excluded from auto install">⊘</span>
          ` : html`
            <input type="checkbox" disabled .checked=${false} />
          `}
        </span>
        <span class="online-status">${this._onlineIcon(d.online)}</span>
        <span class="name ${d.failed ? 'failed' : ''}"
          @click=${(e) => { e.stopPropagation(); this._showNameTooltip(e, d.name); }}>
          ${displayName}
        </span>
        <span class="version"
          @click=${(e) => {
            e.stopPropagation();
            const showArrow = d.latest_version && d.latest_version !== d.current_version;
            const fullText = showArrow
              ? `${d.current_version || "?"} → ${d.latest_version}`
              : (d.current_version || "?");
            this._showNameTooltip(e, fullText);
          }}>
          ${d.current_version || "?"}${d.latest_version && d.latest_version !== d.current_version
            ? html` <span class="arrow">→</span> ${d.latest_version}`
            : ""}
        </span>
        <button class="${btn.cls}"
          title="${btn.title || ''}"
          ?disabled=${btn.disabled}
          @click=${() => this._handleButtonClick(d)}>
          ${btn.spinner ? html`<span class="spinner"></span>` : ""}
          ${btn.label}
        </button>
      </div>
    `;
  }

  _renderResultsPopup(allResults) {
    const close = () => { this._showResultsPopup = false; };
    return html`
      <div class="log-overlay" @click=${(e) => {
        if (e.target.classList.contains("log-overlay")) close();
      }}>
        <div class="log-popup">
          <div class="log-popup-header">
            <h2>${this.running ? "Task progress" : "Task results"}</h2>
            <button class="log-popup-close" @click=${close}>✕</button>
          </div>
          <div class="log-popup-content">
            ${allResults.length === 0 ? html`<div class="r-empty">No results yet.</div>` : html`
              ${allResults.map((r) => html`
                <div class="results-row">
                  ${this._statusIcon(r.status)}
                  <div class="r-main">
                    <div class="r-name">${r.name || r.entity_id}</div>
                    ${r.error ? html`<div class="r-error">${r.error}</div>` : ""}
                  </div>
                  <span class="r-status">${this._resultStatusLabel(r)}</span>
                </div>
              `)}
            `}
          </div>
          ${!this.running && allResults.length > 0 ? html`
            <div class="results-actions">
              <button class="btn-log" @click=${() => { close(); this._openLogPopup(); }}>
                <ha-icon icon="mdi:clipboard-text-outline"></ha-icon>
                View Log
              </button>
              <button class="btn-clear" @click=${async () => { await this._clearResults(); close(); }}>
                <ha-icon icon="mdi:delete-outline"></ha-icon>
                Clear
              </button>
            </div>
          ` : ""}
        </div>
      </div>
    `;
  }

  _logIconFor(token) {
    if (token === "\u2705") return ["mdi:check-circle-outline", "#3ecf6e"];
    if (token === "\u274C") return ["mdi:alert-circle-outline", "#ff6b60"];
    if (token.startsWith("\u23ED")) return ["mdi:skip-next-circle-outline", "#d08ae8"];
    if (token === "\u26D4" || token === "\u{1F6AB}") return ["mdi:cancel", "#ffb020"];
    return null;
  }

  _renderLogContent(text) {
    const parts = String(text).split(/(\u2705|\u274C|\u23ED\uFE0F?|\u26D4|\u{1F6AB})/u);
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const icon = this._logIconFor(parts[i]);
      if (icon) {
        out.push(html`<ha-icon icon="${icon[0]}" style="color: ${icon[1]};"></ha-icon>`);
        if (i + 1 < parts.length) parts[i + 1] = parts[i + 1].replace(/^ +/, " ");
      } else {
        out.push(parts[i]);
      }
    }
    return out;
  }

  _renderLogPopup() {
    return html`
      <div class="log-overlay" @click=${(e) => {
        if (e.target.classList.contains("log-overlay")) this._closeLogPopup();
      }}>
        <div class="log-popup">
          <div class="log-popup-header">
            <h2>
              <ha-icon icon="mdi:clipboard-text-outline"></ha-icon>
              ${String(this._logTitle).replace(/^\s*\u{1F4CB}\s*/u, "")}
            </h2>
            <button class="log-popup-close" @click=${this._closeLogPopup}>✕</button>
          </div>
          <div class="log-popup-content">
            <pre>${this._renderLogContent(this._logContent || "Loading...")}</pre>
          </div>
        </div>
      </div>
    `;
  }
}

if (!customElements.get("esphome-update-panel")) {
  customElements.define("esphome-update-panel", ESPHomeUpdatePanel);
}

(function() {
  const scripts = document.querySelectorAll('script[src*="esphome-update-panel"]');
  let version = "unknown";
  for (const script of scripts) {
    const match = script.src.match(/[?&]v=([^&]+)/);
    if (match) { version = match[1]; break; }
  }
  console.info(
    `%c  ESPHOME-UPDATE-MANAGER  %c  v${version}  `,
    "color: #fff; background: #039be5; font-weight: bold; padding: 2px 0;",
    "color: #039be5; background: #fff; font-weight: bold; padding: 2px 0;"
  );
})();

// Older Home Assistant versions remove a custom panel after 5 minutes in a
// hidden tab and do not rebuild it, leaving a blank screen. Reload only in that
// case: on our own page, when the panel did not come back.
(function() {
  let hiddenSince = null;
  const SUSPEND_THRESHOLD = 300000; // 5 minutes, same as Home Assistant

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenSince = Date.now();
      return;
    }
    if (hiddenSince === null || Date.now() - hiddenSince < SUSPEND_THRESHOLD) return;

    // Give Home Assistant a moment to restore the panel
    setTimeout(() => {
      const onPanelPage = window.location.pathname.startsWith("/esphome-update-manager");
      const panel = customElements.get("esphome-update-panel");
      if (onPanelPage && !panel.connectedCount) {
        location.reload();
      }
    }, 1000);
  });
})();

class ESPHomeUpdateCard extends HTMLElement {
  setConfig(config) {
    this._config = config;
  }

  set hass(hass) {
    if (!this._panel) {
      this._panel = document.createElement("esphome-update-panel");
      this._panel.cardMode = true;
      this._panel.setAttribute('cardmode', '');
      this._panel.cardConfig = this._config;
      this.appendChild(this._panel);

      this.style.display = "block";
      if (this._config.max_width) this.style.maxWidth = this._config.max_width;
      if (this._config.max_height) {
        this.style.maxHeight = this._config.max_height;
        this.style.overflow = "auto";
      }

      const align = this._config.align || "left";
      if (align === "center") this.style.margin = "0 auto";
      else if (align === "right") this.style.marginLeft = "auto";
    }
    this._panel.hass = hass;
  }

  getCardSize() {
    return 6;
  }
}

if (!customElements.get("esphome-update-card")) {
  customElements.define("esphome-update-card", ESPHomeUpdateCard);
}
