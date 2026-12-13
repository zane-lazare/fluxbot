# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in /usr/local/Cellar/android-sdk/24.3.3/tools/proguard/proguard-android.txt
# You can edit the include path and order by changing the proguardFiles
# directive in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Add any project specific keep options here:

# React Native and most native modules ship their own consumer rules (@DoNotStrip,
# @ReactModule, @ReactMethod). These two are kept whole as a precaution: op-sqlite holds
# all stored data and installs through JNI, and ble-manager is the only BLE path.
-keep class com.op.sqlite.** { *; }
-keep class it.innove.** { *; }
