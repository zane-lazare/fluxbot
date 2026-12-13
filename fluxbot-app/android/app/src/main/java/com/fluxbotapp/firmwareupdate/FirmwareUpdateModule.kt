package com.fluxbotapp.firmwareupdate

import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothManager
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableMap
import com.fluxbotapp.keepawake.NativeFirmwareUpdateSpec
import io.runtime.mcumgr.ble.McuMgrBleTransport
import io.runtime.mcumgr.dfu.FirmwareUpgradeCallback
import io.runtime.mcumgr.dfu.FirmwareUpgradeController
import io.runtime.mcumgr.dfu.mcuboot.FirmwareUpgradeManager
import io.runtime.mcumgr.exception.McuMgrException

/**
 * MCUmgr image upgrade over the unit's BLE link, in TEST_ONLY mode: validate,
 * upload, mark the image for a test boot, reset. The unit confirms the new
 * image itself once it has started properly, and MCUboot reverts it if it
 * does not, so no reconnect is needed after the reset.
 *
 * The transport is built from the MAC alone and opens a GATT client with the
 * default 1M PHY. The unit advertises on Coded PHY only, so this relies on the
 * app's own (Coded) connection staying up: Android shares one LE link amongst
 * GATT clients, and the library's client attaches to it.
 */
class FirmwareUpdateModule(reactContext: ReactApplicationContext) :
    NativeFirmwareUpdateSpec(reactContext), ActivityEventListener {

    companion object {
        const val NAME = "FirmwareUpdate"
        private const val PICK_REQUEST = 0x46B0
        private const val MAX_READ_BYTES = 1024 * 1024
    }

    private var pickPromise: Promise? = null
    private var transport: McuMgrBleTransport? = null
    private var manager: FirmwareUpgradeManager? = null

    init {
        reactContext.addActivityEventListener(this)
    }

    // --- File picker ---

    override fun pickFile(promise: Promise) {
        val activity = reactApplicationContext.currentActivity
        if (activity == null) {
            promise.reject("no_activity", "The app is not in the foreground.")
            return
        }
        pickPromise?.resolve(null)
        pickPromise = promise
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        try {
            activity.startActivityForResult(intent, PICK_REQUEST)
        } catch (e: Exception) {
            pickPromise = null
            promise.reject("picker_failed", e.message ?: "Could not open the file picker.")
        }
    }

    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != PICK_REQUEST) return
        val promise = pickPromise ?: return
        pickPromise = null
        val uri = data?.data
        if (resultCode != Activity.RESULT_OK || uri == null) {
            promise.resolve(null)
            return
        }
        try {
            var name = uri.lastPathSegment ?: "firmware"
            var size = -1L
            reactApplicationContext.contentResolver.query(uri, null, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val si = c.getColumnIndex(OpenableColumns.SIZE)
                    if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni)
                    if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
                }
            }
            var base64 = ""
            if (size <= MAX_READ_BYTES) {
                val bytes = readBytes(uri)
                if (bytes != null) {
                    size = bytes.size.toLong()
                    base64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                }
            }
            val map = Arguments.createMap().apply {
                putString("uri", uri.toString())
                putString("name", name)
                putDouble("size", size.toDouble())
                putString("base64", base64)
            }
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("read_failed", e.message ?: "Could not read the file.")
        }
    }

    override fun onNewIntent(intent: Intent) {}

    /** The whole file, or null when it is larger than MAX_READ_BYTES. */
    private fun readBytes(uri: Uri): ByteArray? {
        reactApplicationContext.contentResolver.openInputStream(uri)?.use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
                if (out.size() > MAX_READ_BYTES) return null
            }
            return out.toByteArray()
        }
        throw java.io.IOException("Could not open the file.")
    }

    // --- Upgrade ---

    @SuppressLint("MissingPermission")
    override fun start(mac: String, uri: String, estimatedSwapTimeMs: Double, promise: Promise) {
        if (manager != null) {
            promise.reject("busy", "An update is already running.")
            return
        }
        val bytes = try {
            readBytes(Uri.parse(uri))
        } catch (e: Exception) {
            null
        }
        if (bytes == null) {
            promise.reject("read_failed", "Could not read the firmware file again.")
            return
        }
        val adapter = (reactApplicationContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
        if (adapter == null || !adapter.isEnabled) {
            promise.reject("bluetooth_off", "Bluetooth is off.")
            return
        }
        try {
            val t = McuMgrBleTransport(reactApplicationContext, adapter.getRemoteDevice(mac))
            t.setLoggingEnabled(
                (reactApplicationContext.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
            )
            val m = FirmwareUpgradeManager(t)
            m.setMode(FirmwareUpgradeManager.Mode.TEST_ONLY)
            m.setFirmwareUpgradeCallback(callback)
            transport = t
            manager = m
            val settings = FirmwareUpgradeManager.Settings.Builder()
                .setEstimatedSwapTime(estimatedSwapTimeMs.toInt())
                .build()
            m.start(bytes, settings)
            promise.resolve(null)
        } catch (e: McuMgrException) {
            release()
            promise.reject("start_failed", e.message ?: "The image could not be read.")
        } catch (e: Exception) {
            release()
            promise.reject("start_failed", e.message ?: "The update could not start.")
        }
    }

    override fun cancel() {
        manager?.cancel()
    }

    // Callbacks run on the main thread (the library's default).
    private val callback = object : FirmwareUpgradeCallback<FirmwareUpgradeManager.State> {
        override fun onUpgradeStarted(controller: FirmwareUpgradeController) {}

        override fun onStateChanged(
            prevState: FirmwareUpgradeManager.State,
            newState: FirmwareUpgradeManager.State,
        ) {
            emit("FirmwareUpdateState", Arguments.createMap().apply { putString("state", newState.name) })
        }

        override fun onUploadProgressChanged(bytesSent: Int, imageSize: Int, timestamp: Long) {
            emit("FirmwareUpdateProgress", Arguments.createMap().apply {
                putInt("bytesSent", bytesSent)
                putInt("imageSize", imageSize)
            })
        }

        override fun onUpgradeCompleted() = done("completed", "NONE", "")

        override fun onUpgradeFailed(state: FirmwareUpgradeManager.State, error: McuMgrException) =
            done("failed", state.name, error.message ?: error.javaClass.simpleName)

        override fun onUpgradeCanceled(state: FirmwareUpgradeManager.State) =
            done("cancelled", state.name, "")
    }

    private fun done(result: String, state: String, message: String) {
        release()
        emit("FirmwareUpdateDone", Arguments.createMap().apply {
            putString("result", result)
            putString("state", state)
            putString("message", message)
        })
    }

    // Closes only the library's own GATT client; the app's connection, if
    // still up, keeps the link.
    private fun release() {
        manager?.setFirmwareUpgradeCallback(null)
        manager = null
        transport?.release()
        transport = null
    }

    private fun emit(event: String, params: WritableMap) {
        reactApplicationContext.emitDeviceEvent(event, params)
    }

    override fun addListener(eventName: String) {}

    override fun removeListeners(count: Double) {}

    override fun invalidate() {
        manager?.cancel()
        release()
        reactApplicationContext.removeActivityEventListener(this)
        super.invalidate()
    }
}
