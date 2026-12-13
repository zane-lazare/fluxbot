package com.fluxbotapp.keepawake

import android.view.WindowManager
import com.facebook.react.bridge.ReactApplicationContext

class KeepAwakeModule(reactContext: ReactApplicationContext) :
    NativeKeepAwakeSpec(reactContext) {

    companion object {
        const val NAME = "KeepAwake"
    }

    override fun activate() {
        reactApplicationContext.currentActivity?.runOnUiThread {
            reactApplicationContext.currentActivity?.window?.addFlags(
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            )
        }
    }

    override fun deactivate() {
        reactApplicationContext.currentActivity?.runOnUiThread {
            reactApplicationContext.currentActivity?.window?.clearFlags(
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            )
        }
    }
}
