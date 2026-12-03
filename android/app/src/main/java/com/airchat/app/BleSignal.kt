package com.airchat.app

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.pm.PackageManager
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.webkit.JavascriptInterface
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Native BLE signaling bridge. Each device is simultaneously a BLE peripheral
 * (advertising + GATT server) and a BLE central (scanning + GATT client), so two
 * devices can exchange short ASCII payloads (WebRTC SDP offers/answers) with no
 * internet and no server.
 */
class BleSignal(
    private val context: Context,
    private val jsCallback: (String) -> Unit
) {

    companion object {
        private const val SERVICE_UUID_STR = "0000ac01-0000-1000-8000-00805f9b34fb"
        private const val WRITE_CHAR_UUID_STR = "0000ac02-0000-1000-8000-00805f9b34fb"
        private const val NOTIFY_CHAR_UUID_STR = "0000ac03-0000-1000-8000-00805f9b34fb"
        private const val CCCD_UUID_STR = "00002902-0000-1000-8000-00805f9b34fb"

        private const val MANUFACTURER_ID = 0xFFFF
        private const val TOKEN_LEN = 12
        private val TOKEN_REGEX = Regex("[0-9a-f]{12}")
    }

    private val serviceUuid: UUID = UUID.fromString(SERVICE_UUID_STR)
    private val writeCharUuid: UUID = UUID.fromString(WRITE_CHAR_UUID_STR)
    private val notifyCharUuid: UUID = UUID.fromString(NOTIFY_CHAR_UUID_STR)
    private val cccdUuid: UUID = UUID.fromString(CCCD_UUID_STR)

    private val mainHandler = Handler(Looper.getMainLooper())
    private val secureRandom = SecureRandom()

    private val bluetoothManager: BluetoothManager? by lazy {
        context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    }
    private val bluetoothAdapter: BluetoothAdapter? by lazy {
        bluetoothManager?.adapter
    }

    private var advertiser: BluetoothLeAdvertiser? = null
    private var scanner: BluetoothLeScanner? = null
    private var gattServer: BluetoothGattServer? = null
    private var serverNotifyChar: BluetoothGattCharacteristic? = null

    // CLIENT role: serverToken -> gatt connection (token learned from the scan).
    private val clientGatts = ConcurrentHashMap<String, BluetoothGatt>()
    // CLIENT role: device address -> server token (to route notifications back).
    private val deviceAddressToServerToken = ConcurrentHashMap<String, String>()
    // SERVER role: clientToken -> device (learned from the client's HELLO write).
    private val serverClients = ConcurrentHashMap<String, BluetoothDevice>()
    // SERVER role: device address -> client token (to clean up on disconnect).
    private val deviceToClientToken = ConcurrentHashMap<String, String>()
    // Devices we have an in-flight connectGatt() for, so we never connect twice.
    private val pendingConnects = ConcurrentHashMap.newKeySet<String>()

    private var myToken: String? = null

    @Volatile
    private var running = false

    // ---------------------------------------------------------------------
    // Javascript interface
    // ---------------------------------------------------------------------

    @JavascriptInterface
    fun start() {
        mainHandler.post { startInternal() }
    }

    @JavascriptInterface
    fun send(deviceId: String, data: String) {
        mainHandler.post { sendInternal(deviceId, data) }
    }

    @JavascriptInterface
    fun stop() {
        mainHandler.post { stopInternal() }
    }

    @JavascriptInterface
    fun myId(): String = getOrCreateToken()

    // ---------------------------------------------------------------------
    // Start / stop
    // ---------------------------------------------------------------------

    @SuppressLint("MissingPermission")
    private fun startInternal() {
        if (running) return
        val adapter = bluetoothAdapter
        if (adapter == null || !adapter.isEnabled) {
            emitStatus("error")
            return
        }
        // API 31+ BLE permissions are runtime-granted by MainActivity; on first
        // launch the JS calls start() before the grant lands, so guard here
        // instead of throwing a SecurityException (which crashes the app).
        if (!hasBlePermissions()) return
        running = true
        startGattServer()
        startAdvertising()
        startScanning()
        emitStatus("started")
        emitStatus("scanning")
    }

    private fun hasBlePermissions(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED &&
                context.checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED &&
                context.checkSelfPermission(Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    @SuppressLint("MissingPermission")
    private fun stopInternal() {
        running = false

        advertiser?.let {
            runCatching { it.stopAdvertising(advertiseCallback) }
        }
        advertiser = null

        scanner?.let {
            runCatching { it.stopScan(scanCallback) }
        }
        scanner = null

        for (gatt in clientGatts.values) {
            runCatching { gatt.disconnect() }
            runCatching { gatt.close() }
        }
        clientGatts.clear()
        deviceAddressToServerToken.clear()
        pendingConnects.clear()
        serverClients.clear()
        deviceToClientToken.clear()

        gattServer?.let {
            runCatching { it.clearServices() }
            runCatching { it.close() }
        }
        gattServer = null
        serverNotifyChar = null
    }

    // ---------------------------------------------------------------------
    // Peripheral role: advertising + GATT server
    // ---------------------------------------------------------------------

    @SuppressLint("MissingPermission")
    private fun startAdvertising() {
        val adapter = bluetoothAdapter ?: return
        advertiser = adapter.bluetoothLeAdvertiser
            ?: run { emitStatus("error"); return }

        val token = getOrCreateToken()
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .build()

        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(ParcelUuid(serviceUuid))
            .addManufacturerData(MANUFACTURER_ID, token.toByteArray(Charsets.US_ASCII))
            .build()

        advertiser?.startAdvertising(settings, data, advertiseCallback)
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartFailure(errorCode: Int) {
            emitStatus("error")
        }
    }

    @SuppressLint("MissingPermission")
    private fun startGattServer() {
        val manager = bluetoothManager ?: return
        gattServer = runCatching { manager.openGattServer(context, gattServerCallback) }
            .getOrNull() ?: run { emitStatus("error"); return }

        val service = BluetoothGattService(serviceUuid, BluetoothGattService.SERVICE_TYPE_PRIMARY)

        val writeChar = BluetoothGattCharacteristic(
            writeCharUuid,
            BluetoothGattCharacteristic.PROPERTY_WRITE,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        )
        val notifyChar = BluetoothGattCharacteristic(
            notifyCharUuid,
            BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_READ
        )
        service.addCharacteristic(writeChar)
        service.addCharacteristic(notifyChar)
        serverNotifyChar = notifyChar

        gattServer?.addService(service)
    }

    private val gattServerCallback = object : BluetoothGattServerCallback() {

        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                val token = deviceToClientToken.remove(device.address)
                if (token != null) {
                    serverClients.remove(token)
                    emitPeerLeft(token)
                }
            }
        }

        @SuppressLint("MissingPermission")
        override fun onCharacteristicWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            characteristic: BluetoothGattCharacteristic,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray
        ) {
            if (characteristic.uuid == writeCharUuid && !preparedWrite) {
                if (isTokenBytes(value)) {
                    // HELLO from the client: map token -> device.
                    val clientToken = value.toString(Charsets.US_ASCII)
                    deviceToClientToken[device.address] = clientToken
                    serverClients[clientToken] = device
                    emitStatus("connected")
                } else {
                    // Payload from the client.
                    val clientToken = deviceToClientToken[device.address]
                    if (clientToken != null) {
                        emitData(clientToken, value.toString(Charsets.UTF_8))
                    }
                }
            }
            if (responseNeeded) {
                gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, null)
            }
        }
    }

    // ---------------------------------------------------------------------
    // Central role: scanning
    // ---------------------------------------------------------------------

    @SuppressLint("MissingPermission")
    private fun startScanning() {
        val adapter = bluetoothAdapter ?: return
        scanner = adapter.bluetoothLeScanner ?: run { emitStatus("error"); return }

        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()

        // Cross-OEM-reliable path: legacy scan (default), no report delay, no batching.
        // onScanResult with the legacy default works on Oppo/ColorOS Android 15.
        scanner?.startScan(null, settings, scanCallback)
    }

    private val scanCallback = object : ScanCallback() {

        @SuppressLint("MissingPermission")
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val record = result.scanRecord ?: return
            val tokenBytes = record.getManufacturerSpecificData(MANUFACTURER_ID) ?: return
            val token = parseToken(tokenBytes) ?: return

            emitPeerFound(token)

            // Already connected (or connecting) to this peer? Skip.
            if (clientGatts.containsKey(token) || serverClients.containsKey(token)) return
            val address = result.device.address
            if (!pendingConnects.add(address)) return

            deviceAddressToServerToken[address] = token
            result.device.connectGatt(context, false, gattCallback)
        }

        override fun onScanFailed(errorCode: Int) {
            emitStatus("error")
        }
    }

    // ---------------------------------------------------------------------
    // Central role: GATT client connection
    // ---------------------------------------------------------------------

    private val gattCallback = object : BluetoothGattCallback() {

        @SuppressLint("MissingPermission")
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                val token = deviceAddressToServerToken[gatt.device.address]
                if (token != null) clientGatts[token] = gatt
                pendingConnects.remove(gatt.device.address)
                gatt.requestMtu(512)
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                val token = deviceAddressToServerToken.remove(gatt.device.address)
                if (token != null) {
                    clientGatts.remove(token)
                    emitPeerLeft(token)
                }
                pendingConnects.remove(gatt.device.address)
                runCatching { gatt.close() }
            }
        }

        @SuppressLint("MissingPermission")
        override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
            gatt.discoverServices()
        }

        @SuppressLint("MissingPermission")
        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) return
            val service = gatt.getService(serviceUuid) ?: return
            val writeChar = service.getCharacteristic(writeCharUuid) ?: return
            val notifyChar = service.getCharacteristic(notifyCharUuid) ?: return

            gatt.setCharacteristicNotification(notifyChar, true)
            val cccd = notifyChar.getDescriptor(cccdUuid)
            if (cccd != null) {
                cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                gatt.writeDescriptor(cccd)
            } else {
                // No CCCD available (shouldn't happen); send HELLO anyway.
                sendHello(gatt, writeChar)
            }
        }

        @SuppressLint("MissingPermission")
        override fun onDescriptorWrite(
            gatt: BluetoothGatt,
            descriptor: BluetoothGattDescriptor,
            status: Int
        ) {
            // Notifications are enabled; now send the HELLO with our own token.
            if (status == BluetoothGatt.GATT_SUCCESS) {
                val service = gatt.getService(serviceUuid) ?: return
                val writeChar = service.getCharacteristic(writeCharUuid) ?: return
                sendHello(gatt, writeChar)
            }
        }

        override fun onCharacteristicChanged(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic
        ) {
            if (characteristic.uuid != notifyCharUuid) return
            val payload = characteristic.value?.toString(Charsets.UTF_8) ?: return
            val serverToken = deviceAddressToServerToken[gatt.device.address] ?: return
            emitData(serverToken, payload)
        }
    }

    @SuppressLint("MissingPermission")
    private fun sendHello(gatt: BluetoothGatt, writeChar: BluetoothGattCharacteristic) {
        val token = getOrCreateToken()
        writeChar.value = token.toByteArray(Charsets.US_ASCII)
        writeChar.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        gatt.writeCharacteristic(writeChar)
    }

    // ---------------------------------------------------------------------
    // Send (route by role)
    // ---------------------------------------------------------------------

    @SuppressLint("MissingPermission")
    private fun sendInternal(deviceId: String, data: String) {
        val bytes = data.toByteArray(Charsets.UTF_8)

        // Am I the client of `deviceId`? Write to the peer's WRITE characteristic.
        val gatt = clientGatts[deviceId]
        if (gatt != null) {
            val writeChar = gatt.getService(serviceUuid)?.getCharacteristic(writeCharUuid)
            if (writeChar != null) {
                writeChar.value = bytes
                writeChar.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                gatt.writeCharacteristic(writeChar)
                return
            }
        }

        // Am I the server of `deviceId`? Push via NOTIFY to that client.
        val device = serverClients[deviceId]
        val notifyChar = serverNotifyChar
        if (device != null && notifyChar != null && gattServer != null) {
            notifyChar.value = bytes
            gattServer?.notifyCharacteristicChanged(device, notifyChar, false)
        }
    }

    // ---------------------------------------------------------------------
    // Token helpers
    // ---------------------------------------------------------------------

    @Synchronized
    private fun getOrCreateToken(): String {
        var token = myToken
        if (token == null) {
            token = generateToken()
            myToken = token
        }
        return token
    }

    private fun generateToken(): String {
        val bytes = ByteArray(TOKEN_LEN / 2)
        secureRandom.nextBytes(bytes)
        val sb = StringBuilder(TOKEN_LEN)
        for (b in bytes) {
            sb.append(String.format("%02x", b.toInt() and 0xFF))
        }
        return sb.toString()
    }

    private fun parseToken(bytes: ByteArray?): String? {
        if (bytes == null || bytes.size != TOKEN_LEN) return null
        val s = bytes.toString(Charsets.US_ASCII)
        return if (TOKEN_REGEX.matches(s)) s else null
    }

    private fun isTokenBytes(bytes: ByteArray): Boolean = parseToken(bytes) != null

    // ---------------------------------------------------------------------
    // JS event dispatch (always on the main thread)
    // ---------------------------------------------------------------------

    private fun emitStatus(status: String) {
        dispatchToJs("window._bleOnStatus('${jsEscape(status)}')")
    }

    private fun emitPeerFound(token: String) {
        dispatchToJs("window._bleOnPeerFound('${jsEscape(token)}')")
    }

    private fun emitPeerLeft(token: String) {
        dispatchToJs("window._bleOnPeerLeft('${jsEscape(token)}')")
    }

    private fun emitData(token: String, data: String) {
        dispatchToJs("window._bleOnData('${jsEscape(token)}', '${jsEscape(data)}')")
    }

    private fun dispatchToJs(js: String) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            jsCallback(js)
        } else {
            mainHandler.post { jsCallback(js) }
        }
    }

    /**
     * Escape [s] for embedding inside a single-quoted JavaScript string literal.
     */
    private fun jsEscape(s: String): String {
        val sb = StringBuilder(s.length)
        for (c in s) {
            when (c) {
                '\\' -> sb.append("\\\\")
                '\'' -> sb.append("\\'")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (c.code < 0x20) {
                        sb.append("\\u").append(String.format("%04x", c.code))
                    } else {
                        sb.append(c)
                    }
                }
            }
        }
        return sb.toString()
    }
}
