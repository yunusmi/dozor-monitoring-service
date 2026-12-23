package dev.dozor.auth

import android.content.Context
import com.google.mlkit.common.MlKitException
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning

/**
 * The Google code scanner (Q-126: `play-services-code-scanner`). Google Play services draws the camera screen in its own process
 * and hands back only the decoded value, so the app holds no camera permission (the manifest removes one a library could merge in).
 * This shell only starts it and passes the raw value on; [PairingPayload] decides everything. Nothing is logged: the value is a credential.
 */
internal object QrScanner {
    fun start(context: Context, onScanned: (String?) -> Unit, onUnavailable: () -> Unit) {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        val task = try {
            GmsBarcodeScanning.getClient(context, options).startScan()
        } catch (e: RuntimeException) {
            // The client cannot be built on this device (no Google Play services): reported on screen, never thrown at the user.
            onUnavailable()
            return
        }
        task.addOnSuccessListener { barcode -> onScanned(barcode.rawValue) }
            .addOnFailureListener { e ->
                // Closing the scanner is not a failure: the person stays on the sign-in screen with nothing shown.
                if (!(e is MlKitException && e.errorCode == MlKitException.CODE_SCANNER_CANCELLED)) onUnavailable()
            }
    }
}
