# Blood native view JNI hooks
-keep class org.bloodlang.ui.BloodView {
    native <methods>;
}
-keep class org.bloodlang.ui.BloodEditor { *; }
-keep class org.bloodlang.ui.BloodAccessibility { *; }
