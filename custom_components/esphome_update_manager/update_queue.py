"""Queue manager for sequential ESPHome OTA updates."""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.components.update import DOMAIN as UPDATE_DOMAIN

from .const import (
    DOMAIN,
    DEFAULT_UPDATE_TIMEOUT,
    DEFAULT_DELAY_BETWEEN,
    STATUS_QUEUED,
    STATUS_RUNNING,
    STATUS_SUCCESS,
    STATUS_FAILED,
    STATUS_SKIPPED,
    STATUS_CANCELLED,
)

_LOGGER = logging.getLogger(__name__)

# How long to wait for initial progress after triggering install
INITIAL_PROGRESS_TIMEOUT = 60  # 1 minute

# How long entity can stay unavailable during update before we give up
# Normal OTA reboot takes ~30s, give generous margin
MAX_UNAVAILABLE_DURATION = 120  # 2 minutes

# Queue phases
PHASE_IDLE = "idle"
PHASE_STOPPING_ADDON = "stopping_addon"
PHASE_UPDATING = "updating"
PHASE_STARTING_ADDON = "starting_addon"


class DeviceUpdateResult:
    def __init__(
        self,
        entity_id: str,
        from_version: str | None = None,
        to_version: str | None = None,
        is_force_install: bool = False,
        device_id: str | None = None,
        name: str | None = None,
        requeue: bool = False,
        mode: str | None = None,
        signature: dict | None = None,
    ) -> None:
        self.entity_id = entity_id
        self.name = name
        self.status: str = STATUS_QUEUED
        self.started_at: datetime | None = None
        self.finished_at: datetime | None = None
        self.error: str | None = None
        self.from_version: str | None = from_version
        self.to_version: str | None = to_version
        self.is_force_install: bool = is_force_install
        self.device_id: str | None = device_id
        self.requeue = requeue
        self.mode = mode
        self.signature = signature


class UpdateQueue:
    """Manages sequential OTA updates for ESPHome devices."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._queue: list[DeviceUpdateResult] = []
        self._running = False
        self._cancelled = False
        self._accepting = False
        self._current_index = 0
        self._task: asyncio.Task | None = None
        self._stop_addon_slug: str | None = None
        self._addon_was_running = False
        self._phase: str = PHASE_IDLE
        self._addon_name: str | None = None

    @property
    def is_running(self) -> bool:
        return self._running

    @property
    def phase(self) -> str:
        return self._phase

    @property
    def addon_name(self) -> str | None:
        return self._addon_name

    @property
    def operation(self) -> str:
        return getattr(self, "_operation", "force_install")

    @property
    def results(self) -> list[dict[str, Any]]:
        return [
            {
                "entity_id": r.entity_id,
                "name": r.name if hasattr(r, 'name') and r.name else r.entity_id,
                "status": r.status,
                "started_at": r.started_at.isoformat() if r.started_at else None,
                "finished_at": r.finished_at.isoformat() if r.finished_at else None,
                "error": r.error,
                "from_version": r.from_version,
                "to_version": r.to_version,
                "is_force_install": r.is_force_install,
                "device_id": r.device_id,
                "mode": r.mode,
            }
            for r in self._queue
        ]

    @property
    def summary(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for r in self._queue:
            counts[r.status] = counts.get(r.status, 0) + 1
        return counts

    def start(
        self,
        entity_ids: list[str],
        stop_addon_slug: str | None = None,
        version_info: dict | None = None,
        force_install_devices: list[dict] | None = None,
        operation: str = "force_install",
    ) -> None:
        """Start the update queue.
        
        Args:
            entity_ids: List of entity_ids for normal updates, OR device names for force install.
            stop_addon_slug: Optional add-on to stop during updates.
            version_info: Optional version info per entity_id.
            force_install_devices: If set, list of dicts with device info for force install.
                Each dict: {"entity_id": str, "device_id": str, "name": str}
            operation: One of "force_install" (default, compile+upload), "clean",
                "compile" (only), or "upload" (only). Applies to force_install_devices only.
        """
        if self._running:
            raise RuntimeError("Update queue is already running")

        if version_info is None:
            version_info = {}

        _LOGGER.debug("Starting %s queue with entities: %s", operation, entity_ids)
        self._queue = self._build_items(entity_ids, version_info, force_install_devices)
        self._running = True
        self._accepting = True
        self._cancelled = False
        self._current_index = 0
        self._stop_addon_slug = stop_addon_slug
        self._addon_was_running = False
        self._phase = PHASE_IDLE
        self._addon_name = None
        self._operation = operation
        self._task = self.hass.async_create_background_task(
            self._run(), "esphome_update_manager_queue"
        )

    def _build_items(
        self,
        entity_ids: list[str],
        version_info: dict | None,
        force_install_devices: list[dict] | None,
    ) -> list[DeviceUpdateResult]:
        """Create queue items for normal updates or force installs."""
        if force_install_devices is not None:
            return [
                DeviceUpdateResult(
                    entity_id=d["entity_id"],
                    is_force_install=True,
                    device_id=d.get("device_id"),
                    name=d.get("name"),
                    from_version=d.get("from_version"),
                    to_version=d.get("to_version"),
                    requeue=d.get("requeue", False),
                    mode=d.get("mode"),
                    signature=d.get("signature"),
                )
                for d in force_install_devices
            ]
        version_info = version_info or {}
        return [
            DeviceUpdateResult(
                eid,
                from_version=version_info.get(eid, {}).get("from"),
                to_version=version_info.get(eid, {}).get("to"),
                is_force_install=False,
                name=version_info.get(eid, {}).get("name"),
                device_id=version_info.get(eid, {}).get("device_id"),
            )
            for eid in entity_ids
        ]

    @property
    def accepts_additions(self) -> bool:
        """Return True if devices can be added to the running queue."""
        return (
            self._running
            and self._accepting
            and not self._cancelled
            and self.operation == "force_install"
        )

    def handled(self, device_id: str | None) -> bool:
        """Return True if this run already has the device (skipped ones may return)."""
        return bool(device_id) and any(
            r.device_id == device_id and r.status != STATUS_SKIPPED
            and r.mode != "compile"
            for r in self._queue
        )

    def append(
        self,
        entity_ids: list[str],
        version_info: dict | None = None,
        force_install_devices: list[dict] | None = None,
    ) -> None:
        """Add devices to the end of a running update queue."""
        if not self._accepting or self._cancelled:
            raise RuntimeError("Update queue is finishing, try again in a moment")
        if self.operation != "force_install":
            raise RuntimeError(f"Cannot add updates while a {self.operation} task is running")

        # A pre-compile and an install for the same device may both be queued
        active = {
            (r.device_id or r.entity_id, r.mode == "compile")
            for r in self._queue
            if r.status in (STATUS_QUEUED, STATUS_RUNNING)
        }
        for item in self._build_items(entity_ids, version_info, force_install_devices):
            key = (item.device_id or item.entity_id, item.mode == "compile")
            if key in active:
                continue
            active.add(key)
            self._queue.append(item)
            _LOGGER.debug("Added %s to the running queue", item.entity_id)

        self.hass.bus.async_fire(
            "esphome_update_manager_progress",
            {"results": self.results, "summary": self.summary, "operation": self.operation},
        )

    def cancel(self) -> None:
        _LOGGER.debug("Cancel requested - setting _cancelled = True (was: %s)", self._cancelled)
        self._cancelled = True
        if self._task and not self._task.done():
            _LOGGER.debug("Cancelling asyncio task")
            self._task.cancel()

    def clear(self) -> None:
        """Clear results. Only allowed when not running."""
        if self._running:
            raise RuntimeError("Cannot clear while updates are running")
        self._queue.clear()

    def _fire_phase_changed(self) -> None:
        self.hass.bus.async_fire(
            "esphome_update_manager_phase_changed",
            {"phase": self._phase, "addon_name": self._addon_name},
        )

    async def _stop_addon(self) -> None:
        if not self._stop_addon_slug:
            return
        from . import async_get_addon_info, async_stop_addon
        info = await async_get_addon_info(self.hass, self._stop_addon_slug)
        if info and info.get("state") == "started":
            self._addon_was_running = True
            self._addon_name = info.get("name", self._stop_addon_slug)
            self._phase = PHASE_STOPPING_ADDON
            self._fire_phase_changed()
            _LOGGER.info("Stopping add-on %s before updates", self._addon_name)
            success = await async_stop_addon(self.hass, self._stop_addon_slug)
            if success:
                _LOGGER.info("Add-on %s stopped successfully", self._addon_name)
                await asyncio.sleep(5)
            else:
                _LOGGER.warning("Failed to stop add-on %s", self._addon_name)
                self._addon_was_running = False

    async def _restart_addon(self) -> None:
        if not self._stop_addon_slug or not self._addon_was_running:
            return
        from . import async_start_addon, async_get_addon_info
        info = await async_get_addon_info(self.hass, self._stop_addon_slug)
        self._addon_name = info.get("name", self._stop_addon_slug) if info else self._stop_addon_slug
        self._phase = PHASE_STARTING_ADDON
        self._fire_phase_changed()
        _LOGGER.info("Restarting add-on %s after updates", self._addon_name)
        success = await async_start_addon(self.hass, self._stop_addon_slug)
        if success:
            for _ in range(30):
                await asyncio.sleep(2)
                info = await async_get_addon_info(self.hass, self._stop_addon_slug)
                if info and info.get("state") == "started":
                    _LOGGER.info("Add-on %s is now running", self._addon_name)
                    break
            else:
                _LOGGER.warning("Add-on %s did not start within timeout", self._addon_name)
        else:
            _LOGGER.warning("Failed to restart add-on %s", self._addon_name)

    async def _run(self) -> None:
        _LOGGER.debug("Update queue _run() started")
        try:
            await self._stop_addon()
            self._phase = PHASE_UPDATING
            self._fire_phase_changed()

            for i, item in enumerate(self._queue):
                self._current_index = i
                _LOGGER.debug(
                    "Processing queue item %d/%d: %s (cancelled=%s, force=%s)",
                    i + 1, len(self._queue), item.entity_id, self._cancelled, item.is_force_install,
                )

                if self._cancelled:
                    _LOGGER.info("Marking %s as cancelled", item.entity_id)
                    item.status = STATUS_CANCELLED
                    continue

                await self._update_single(item)

                _LOGGER.debug(
                    "Finished %s with status: %s", item.entity_id, item.status
                )

                # Per-device cleanup on success — must happen BEFORE the rest of
                # the queue finishes, so the frontend stops showing the install
                # button for this device while other devices are still updating.
                if item.status == STATUS_SUCCESS and item.device_id:
                    data = self.hass.data[DOMAIN]

                    # compile and clean install nothing: keep the project bump
                    # and any pending install for those
                    operation = item.mode or self._operation
                    if operation in ("upload", "force_install"):
                        recent = data.setdefault("recent_successful_updates", {})
                        recent[item.device_id] = datetime.now()
                        data.setdefault("recent_flash", {})[item.device_id] = datetime.now()

                        # Only pop pv_cache if the device is still online. If it
                        # went offline, keep the bump target visible until it
                        # comes back with an updated sw_version
                        from homeassistant.helpers import entity_registry as er
                        from . import _is_device_online
                        ent_reg = er.async_get(self.hass)
                        if _is_device_online(self.hass, ent_reg, item.device_id) is True:
                            pv_cache = data.get("project_version_cache", {})
                            pv_cache.pop(item.device_id, None)

                        pending_project = data.get("pending_project_installs", {})
                        if pending_project:
                            pending_project.pop(item.device_id, None)

                        settings = data.get("settings", {})
                        pending_force = settings.get("pending_force_installs", {})
                        if pending_force.pop(item.device_id, None) is not None:
                            store = data.get("store")
                            if store:
                                self.hass.async_create_task(store.async_save(settings))
                    elif operation == "compile":
                        await self._remember_compiled(item)

                    self.hass.bus.async_fire("esphome_update_manager_devices_updated")
                    
                self.hass.bus.async_fire(
                    "esphome_update_manager_progress",
                    {"results": self.results, "summary": self.summary, "operation": self.operation},
                )

                if i < len(self._queue) - 1 and not self._cancelled:
                    try:
                        await asyncio.wait_for(
                            self._wait_for_cancel(),
                            timeout=DEFAULT_DELAY_BETWEEN,
                        )
                    except asyncio.TimeoutError:
                        pass

        except asyncio.CancelledError:
            _LOGGER.debug("Update queue task was cancelled via CancelledError")
            for item in self._queue:
                if item.status == STATUS_QUEUED:
                    item.status = STATUS_CANCELLED
                elif item.status == STATUS_RUNNING:
                    item.status = STATUS_CANCELLED
                    item.error = "Cancelled by user"
                    item.finished_at = datetime.now()

        finally:
            # The loop is done: items added from here on would never run
            self._accepting = False
            try:
                await self._restart_addon()
            except Exception as err:
                _LOGGER.error("Failed to restart add-on: %s", err)

            self._phase = PHASE_IDLE
            self._fire_phase_changed()
            self._running = False
            _LOGGER.info("Update queue finished. Summary: %s", self.summary)
            self.hass.bus.async_fire(
                "esphome_update_manager_finished",
                {"results": self.results, "summary": self.summary, "operation": self.operation},
            )

            if not self._cancelled:
                from . import _check_and_start_auto_update
                await asyncio.sleep(3)
                await _check_and_start_auto_update(self.hass)

    async def _wait_for_cancel(self) -> None:
        while not self._cancelled:
            await asyncio.sleep(1)

    def _is_external_device(self, entity_id: str) -> bool:
        return entity_id.startswith("external:")

    def _get_external_device_name(self, entity_id: str) -> str:
        return entity_id.replace("external:", "", 1)

    def _is_entity_available(self, entity_id: str) -> bool:
        if self._is_external_device(entity_id):
            return True
        if entity_id.startswith("device:"):
            # No HA update entity - check via status sensor
            from homeassistant.helpers import entity_registry as er
            from homeassistant.helpers import device_registry as dr
            from . import _get_esphome_device_ids, _find_status_entity
            ent_reg = er.async_get(self.hass)
            dev_reg = dr.async_get(self.hass)
            esphome_device_ids = _get_esphome_device_ids(self.hass)
            normalized = entity_id.replace("device:", "", 1)
            for device in dev_reg.devices.values():
                if device.id not in esphome_device_ids:
                    continue
                from . import _normalize_device_name
                name = device.name_by_user or device.name
                if name and _normalize_device_name(name) == normalized:
                    status_entity = _find_status_entity(self.hass, ent_reg, device.id)
                    if status_entity:
                        state = self.hass.states.get(status_entity)
                        return state is not None and state.state == "on"
                    return True  # No status sensor → assume available
            return False
        state = self.hass.states.get(entity_id)
        if state is None:
            return False
        return state.state not in ("unavailable", "unknown")

    async def _update_single(self, item: DeviceUpdateResult) -> None:
        _LOGGER.debug("Starting update for %s (force=%s)", item.entity_id, item.is_force_install)
        item.status = STATUS_RUNNING
        item.started_at = datetime.now()

        try:
            if item.is_force_install:
                await self._force_install_device(item)
                return

            if self._is_external_device(item.entity_id):
                await self._update_external_device(item)
                return

            if item.entity_id.startswith("device:"):
                await self._force_install_device(item)
                return

            if not self._is_entity_available(item.entity_id):
                _LOGGER.info("Device %s unavailable - skipping", item.entity_id)
                item.status = STATUS_SKIPPED
                item.error = "Device unavailable — skipped"
                item.finished_at = datetime.now()
                return

            _LOGGER.debug("Calling update.install for %s", item.entity_id)
            try:
                await self.hass.services.async_call(
                    UPDATE_DOMAIN,
                    "install",
                    {"entity_id": item.entity_id},
                    blocking=True,
                )
            except Exception as install_err:
                error_msg = str(install_err)
                _LOGGER.error("Install failed for %s: %s", item.entity_id, error_msg)
                item.status = STATUS_FAILED
                item.error = (
                    f"Compile failed — {error_msg}"
                    if "Error compiling" in error_msg
                    else f"Install failed — {error_msg}"
                )
                item.finished_at = datetime.now()
                return

            state = self.hass.states.get(item.entity_id)
            if state and state.state == "off":
                item.status = STATUS_SUCCESS
            else:
                success, error_reason = await self._wait_for_completion(item.entity_id)
                if self._cancelled:
                    item.status = STATUS_CANCELLED
                    item.error = "Cancelled by user"
                elif success:
                    item.status = STATUS_SUCCESS
                else:
                    item.status = STATUS_FAILED
                    item.error = error_reason or "Update failed"

        except asyncio.CancelledError:
            item.status = STATUS_CANCELLED
            item.error = "Cancelled by user"
            raise
        except Exception as err:
            _LOGGER.error("Failed to update %s: %s", item.entity_id, err)
            item.status = STATUS_FAILED
            item.error = str(err)
        finally:
            item.finished_at = item.finished_at or datetime.now()
            if item.status in (STATUS_FAILED, STATUS_CANCELLED, STATUS_SKIPPED):
                if not item.is_force_install:
                    item.to_version = item.from_version

    async def _remember_compiled(self, item: DeviceUpdateResult) -> None:
        """Note on a pending install which firmware has been built for it."""
        data = self.hass.data[DOMAIN]
        settings = data.get("settings", {})
        entry = settings.get("pending_force_installs", {}).get(item.device_id)
        if entry is None or not item.signature:
            return

        entry["compiled"] = {
            **item.signature,
            "compiled_at": datetime.now().isoformat(),
        }
        store = data.get("store")
        if store:
            await store.async_save(settings)

    async def _signature_after_compile(
        self,
        coordinator,
        configuration: str,
        item: DeviceUpdateResult,
        before: dict | None,
        config_before: dict | None,
    ) -> dict | None:
        """Return the signature of the firmware that was just built.

        The builder only updates the config hash once a compile has finished,
        so it is read again. If the YAML changed during the build, the old
        signature is kept, which triggers a rebuild later on.
        """
        from . import _get_build_signature

        # Give the builder a moment to store the new hash
        await asyncio.sleep(3)
        try:
            if coordinator is self.hass.data[DOMAIN].get("external_dashboard"):
                await coordinator.async_refresh()
            else:
                manager = self.hass.data.get("esphome_dashboard_manager")
                dashboard = manager.async_get() if manager else None
                if dashboard:
                    await dashboard.async_refresh()
            config_after = await coordinator.async_get_config(configuration)
        except Exception as err:
            _LOGGER.debug("Could not re-read build info for %s: %s", item.name, err)
            return before

        if config_before is None or config_after != config_before:
            return before
        return _get_build_signature(self.hass, item.device_id) or before

    async def _skip_if_offline(self, item: DeviceUpdateResult) -> bool:
        """Mark the item as skipped if the device is offline (e.g. deep sleep)."""
        from homeassistant.helpers import entity_registry as er
        from . import _is_device_online

        if _is_device_online(self.hass, er.async_get(self.hass), item.device_id) is not False:
            return False

        item.status = STATUS_SKIPPED
        item.error = "Device unavailable — skipped"
        item.to_version = item.from_version
        item.finished_at = datetime.now()

        # Keep a scheduled force install for the next time the device wakes up
        if item.requeue:
            data = self.hass.data[DOMAIN]
            settings = data.get("settings", {})
            entry = {
                "name": item.name,
                "queued_at": datetime.now().isoformat(),
            }
            if item.signature:
                entry["compiled"] = {**item.signature}
            settings.setdefault("pending_force_installs", {})[item.device_id] = entry
            store = data.get("store")
            if store:
                await store.async_save(settings)
            self.hass.bus.async_fire("esphome_update_manager_devices_updated")
        return True

    async def _force_install_device(self, item: DeviceUpdateResult) -> None:
        """Force install a device via ESPHome dashboard (compile + OTA upload)."""
        from homeassistant.helpers import device_registry as dr

        local_coordinator = self.hass.data[DOMAIN].get("local_dashboard")
        external_coordinator = self.hass.data[DOMAIN].get("external_dashboard")

        if not (local_coordinator and local_coordinator.available) and \
           not (external_coordinator and external_coordinator.available):
            item.status = STATUS_FAILED
            item.error = "No dashboard available"
            item.finished_at = datetime.now()
            return

        # Resolve device name from device_id
        dev_reg = dr.async_get(self.hass)
        device = dev_reg.async_get(item.device_id) if item.device_id else None

        if not device:
            item.status = STATUS_FAILED
            item.error = "Device not found"
            item.finished_at = datetime.now()
            return

        # A queue item can override the operation of the run
        operation = item.mode or getattr(self, "_operation", "force_install")

        # Compile-only and clean don't need the device to be online
        if operation in ("force_install", "upload"):
            if await self._skip_if_offline(item):
                return

        from . import _get_esphome_node_name
        original_name = _get_esphome_node_name(self.hass, device)
        user_name = device.name_by_user
        display_name = user_name or device.name or item.device_id

        if not original_name:
            item.status = STATUS_FAILED
            item.error = "No device name"
            item.finished_at = datetime.now()
            return

        # Determine coordinator and configuration
        coordinator = None
        configuration = None

        if external_coordinator and external_coordinator.available:
            from . import _match_device_to_external_dashboard, _get_mac_suffix
            mac_suffix = _get_mac_suffix(device)
            external_device = _match_device_to_external_dashboard(
                self.hass,
                user_name or device.name or original_name,
                original_name=original_name,
                mac_suffix=mac_suffix,
            )
            if external_device:
                coordinator = external_coordinator
                configuration = external_device.get("configuration", original_name)
                _LOGGER.debug("%s: Found in external dashboard, config=%s", display_name, configuration)

        if not coordinator and local_coordinator and local_coordinator.available:
            coordinator = local_coordinator
            from . import _get_mac_suffix, _get_local_config_filename
            mac_suffix = _get_mac_suffix(device)
            configuration = _get_local_config_filename(self.hass, original_name, mac_suffix)
            _LOGGER.debug("%s: Using local dashboard, config=%s", display_name, configuration)

        if not coordinator:
            item.status = STATUS_FAILED
            item.error = "No dashboard available"
            item.finished_at = datetime.now()
            return

        if not configuration.endswith(".yaml"):
            configuration = f"{configuration}.yaml"

        # Handle partial operations (clean / compile-only / upload-only)
        if operation in ("clean", "compile", "upload"):
            if self._cancelled:
                item.status = STATUS_CANCELLED
                item.error = "Cancelled by user"
                item.finished_at = datetime.now()
                return

            # Resolve from/to versions for the log (clean doesn't need to_version)
            if operation in ("compile", "upload"):
                from . import (
                    _build_to_version,
                    _get_local_esphome_builder_version,
                    _get_external_dashboard_version,
                )
                if coordinator == external_coordinator:
                    builder_version = (
                        _get_external_dashboard_version(self.hass)
                        or _get_local_esphome_builder_version(self.hass)
                    )
                else:
                    builder_version = (
                        _get_local_esphome_builder_version(self.hass)
                        or _get_external_dashboard_version(self.hass)
                    )

                yaml_project_version = None
                try:
                    config = await coordinator.async_get_config(configuration)
                    if config:
                        yaml_project_version = (
                            config.get("esphome", {})
                            .get("project", {})
                            .get("version")
                        )
                except Exception:
                    pass

                # from_version comes from device.sw_version (already in item.from_version)
                item.to_version = _build_to_version(
                    item.from_version, builder_version, yaml_project_version
                )

            _LOGGER.info(
                "Running %s for %s (config: %s) via %s dashboard",
                operation,
                display_name,
                configuration,
                "external" if coordinator == external_coordinator else "local",
            )

            # Refresh pv_cache before compile so the panel reflects "→ new
            # project" right as the operation starts (matches the full
            # force-install flow). Only relevant for compile — clean
            # doesn't change yaml-vs-device state, upload happens after
            # an earlier compile already set the cache.
            if operation == "compile" and item.device_id:
                from . import _check_project_version_update_by_device
                await _check_project_version_update_by_device(
                    self.hass, item.device_id
                )

            if operation == "compile":
                # Taken before compiling: a YAML edit made during the build
                # then shows up as a different hash later on
                from . import _get_build_signature
                item.signature = _get_build_signature(self.hass, item.device_id)
                config_before = await coordinator.async_get_config(configuration)

            if operation == "clean":
                success = await coordinator.async_clean(configuration)
                error_msg = "Clean failed — check ESPHome dashboard for details"
            elif operation == "compile":
                success = await coordinator.async_compile(configuration)
                error_msg = "Compile failed — check ESPHome dashboard for details"
                if success:
                    item.signature = await self._signature_after_compile(
                        coordinator, configuration, item, item.signature, config_before
                    )
            else:  # upload
                from . import _resolve_ota_port
                ota_port = _resolve_ota_port(self.hass, item.device_id)
                success = await coordinator.async_upload(configuration, ota_port)
                error_msg = "OTA upload failed — check ESPHome dashboard for details"

            if not success and item.mode == "upload":
                # Pre-built firmware could not be uploaded (e.g. build files
                # were cleaned): continue with a full install below
                if await self._skip_if_offline(item):
                    return
                _LOGGER.warning(
                    "Upload of pre-built firmware failed for %s, doing a full install",
                    display_name,
                )
                item.mode = None
            else:
                if not success:
                    item.status = STATUS_FAILED
                    item.error = error_msg
                else:
                    item.status = STATUS_SUCCESS

                item.finished_at = datetime.now()
                _LOGGER.info("%s completed for %s: %s", operation, display_name, item.status)
                return

        # Default: full force install (compile + upload) — existing flow below
        from . import _build_to_version, _get_local_esphome_builder_version, _get_external_dashboard_version
        if coordinator == external_coordinator:
            builder_version = _get_external_dashboard_version(self.hass)
            if not builder_version:
                builder_version = _get_local_esphome_builder_version(self.hass)
        else:
            builder_version = _get_local_esphome_builder_version(self.hass)
            if not builder_version:
                builder_version = _get_external_dashboard_version(self.hass)

        if not builder_version:
            _LOGGER.warning(
                "Could not determine builder ESPHome version for force install of %s — "
                "to_version will be left empty",
                display_name,
            )

        yaml_project_version = None
        config = None
        try:
            config = await coordinator.async_get_config(configuration)
            if config:
                yaml_project_version = config.get("esphome", {}).get("project", {}).get("version")
        except Exception:
            pass

        item.to_version = _build_to_version(item.from_version, builder_version, yaml_project_version)

        _LOGGER.info(
            "Force installing %s (config: %s) via %s dashboard",
            display_name,
            configuration,
            "external" if coordinator == external_coordinator else "local",
        )
        
        # Step 1: Compile
        if self._cancelled:
            item.status = STATUS_CANCELLED
            item.error = "Cancelled by user"
            item.finished_at = datetime.now()
            return

        # Refresh pv_cache BEFORE compile so the panel reflects "→ new
        # project" right as the install starts, matching the update-button
        # flow (which pre-populates pv_cache via ws_start_updates →
        # _get_yaml_project_version). yaml doesn't change during compile,
        # so one fetch up front is enough.
        if item.device_id:
            from . import _check_project_version_update_by_device
            await _check_project_version_update_by_device(
                self.hass, item.device_id
            )

        from . import _get_build_signature
        signature = _get_build_signature(self.hass, item.device_id)

        compile_success = await coordinator.async_compile(configuration)
        if not compile_success:
            item.status = STATUS_FAILED
            item.error = "Compile failed — check ESPHome dashboard for details"
            item.finished_at = datetime.now()
            return

        # Lets a requeued install skip the compile next time
        item.signature = signature
        if item.requeue:
            item.signature = await self._signature_after_compile(
                coordinator, configuration, item, signature, config
            )

        if await self._skip_if_offline(item):
            return
            
        # Step 2: Upload via OTA
        if self._cancelled:
            item.status = STATUS_CANCELLED
            item.error = "Cancelled by user"
            item.finished_at = datetime.now()
            return

        from . import _resolve_ota_port
        ota_port = _resolve_ota_port(self.hass, item.device_id)
        upload_success = await coordinator.async_upload(configuration, ota_port)
        if not upload_success:
            item.status = STATUS_FAILED
            item.error = "OTA upload failed — check ESPHome dashboard for details"
            item.finished_at = datetime.now()
            return

        item.status = STATUS_SUCCESS
        item.finished_at = datetime.now()
        _LOGGER.info("Force install completed for %s", display_name)

    async def _update_external_device(self, item: DeviceUpdateResult) -> None:
        """Update a device via the external ESPHome dashboard."""
        from .dashboard import ExternalDashboardCoordinator

        coordinator: ExternalDashboardCoordinator | None = self.hass.data[DOMAIN].get("external_dashboard")

        if not coordinator:
            item.status = STATUS_FAILED
            item.error = "External dashboard not configured"
            item.finished_at = datetime.now()
            return

        if not coordinator.available:
            item.status = STATUS_FAILED
            item.error = "External dashboard not reachable"
            item.finished_at = datetime.now()
            return

        ha_device_name = self._get_external_device_name(item.entity_id)
        configuration = None

        if item.device_id:
            from homeassistant.helpers import device_registry as dr
            from . import _match_device_to_external_dashboard, _get_mac_suffix
            dev_reg = dr.async_get(self.hass)
            device = dev_reg.async_get(item.device_id)
            if device:
                from . import _get_esphome_node_name
                mac_suffix = _get_mac_suffix(device)
                node_name = _get_esphome_node_name(self.hass, device)
                external_device = _match_device_to_external_dashboard(
                    self.hass,
                    device.name_by_user or device.name,
                    original_name=node_name,
                    mac_suffix=mac_suffix,
                )
                if external_device:
                    configuration = external_device.get("configuration")
                    if configuration and not configuration.endswith(".yaml"):
                        configuration = f"{configuration}.yaml"

        if not configuration:
            item.status = STATUS_FAILED
            item.error = f"Could not find ESPHome configuration for {ha_device_name}"
            item.finished_at = datetime.now()
            return

        if await self._skip_if_offline(item):
            return
            
        _LOGGER.info("Updating external device via dashboard: %s", configuration)

        compile_success = await coordinator.async_compile(configuration)
        if not compile_success:
            item.status = STATUS_FAILED
            item.error = "Compile failed on external dashboard"
            item.finished_at = datetime.now()
            return

        if self._cancelled:
            item.status = STATUS_CANCELLED
            item.error = "Cancelled by user"
            item.finished_at = datetime.now()
            return

        if await self._skip_if_offline(item):
            return
            
        from . import _resolve_ota_port
        ota_port = _resolve_ota_port(self.hass, item.device_id)
        upload_success = await coordinator.async_upload(configuration, ota_port)
        if not upload_success:
            item.status = STATUS_FAILED
            item.error = "OTA upload failed on external dashboard"
            item.finished_at = datetime.now()
            return

        if self._cancelled:
            item.status = STATUS_CANCELLED
            item.error = "Cancelled by user"
            item.finished_at = datetime.now()
            return

        await asyncio.sleep(10)
        try:
            await coordinator.async_request_refresh()
        except Exception:
            pass

        item.status = STATUS_SUCCESS
        item.finished_at = datetime.now()
        _LOGGER.info("External device %s updated successfully", configuration)

    async def _wait_for_start(
        self, entity_id: str, timeout: int = INITIAL_PROGRESS_TIMEOUT
    ) -> bool:
        end_time = asyncio.get_event_loop().time() + timeout
        await asyncio.sleep(3)
        while asyncio.get_event_loop().time() < end_time:
            if self._cancelled:
                return False
            state = self.hass.states.get(entity_id)
            if state is None or state.state == "unavailable":
                return False
            in_progress = state.attributes.get("in_progress", False)
            if in_progress:
                return True
            if state.state == "off":
                return True
            await asyncio.sleep(3)
        return False

    async def _wait_for_completion(
        self, entity_id: str, timeout: int = DEFAULT_UPDATE_TIMEOUT
    ) -> tuple[bool, str | None]:
        _LOGGER.debug("_wait_for_completion started for %s (timeout=%ds)", entity_id, timeout)
        end_time = asyncio.get_event_loop().time() + timeout
        unavailable_since: float | None = None
        saw_in_progress = False
        loop_count = 0

        await asyncio.sleep(5)

        while asyncio.get_event_loop().time() < end_time:
            loop_count += 1
            if self._cancelled:
                return False, "Cancelled by user"

            state = self.hass.states.get(entity_id)

            if state is None:
                if unavailable_since is None:
                    unavailable_since = asyncio.get_event_loop().time()
                elif (asyncio.get_event_loop().time() - unavailable_since) > MAX_UNAVAILABLE_DURATION:
                    return False, "Device disappeared and did not come back"
                await asyncio.sleep(10)
                continue

            if state.state == "unavailable":
                if unavailable_since is None:
                    unavailable_since = asyncio.get_event_loop().time()
                elif (asyncio.get_event_loop().time() - unavailable_since) > MAX_UNAVAILABLE_DURATION:
                    return (
                        False,
                        "Device went offline during update and did not recover"
                        if saw_in_progress
                        else "Device became unavailable",
                    )
                await asyncio.sleep(10)
                continue

            if unavailable_since is not None:
                unavailable_since = None

            in_progress = state.attributes.get("in_progress", False)
            if in_progress and not saw_in_progress:
                saw_in_progress = True

            if not in_progress and state.state == "off":
                return True, None

            if not in_progress and state.state == "on":
                if saw_in_progress:
                    await asyncio.sleep(10)
                    continue
                await asyncio.sleep(10)
                continue

            if loop_count % 6 == 0:
                _LOGGER.debug(
                    "Entity %s still waiting: state=%s, in_progress=%s",
                    entity_id, state.state, in_progress,
                )

            await asyncio.sleep(5)

        if saw_in_progress:
            return False, "Update timed out — device may still be updating"
        return False, "Update timed out — no progress detected"

# EOF
