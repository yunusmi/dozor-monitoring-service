# kotlinx.serialization: keep the generated serializers of the API models.
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** { *** Companion; }
-keepclasseswithmembers class kotlinx.serialization.json.** { kotlinx.serialization.KSerializer serializer(...); }
-keep,includedescriptorclasses class dev.dozor.**$$serializer { *; }
-keepclassmembers class dev.dozor.** { *** Companion; }
-keepclasseswithmembers class dev.dozor.** { kotlinx.serialization.KSerializer serializer(...); }

# Tink uses protobuf-lite reflection on its key classes.
-keepclassmembers class * extends com.google.crypto.tink.shaded.protobuf.GeneratedMessageLite { <fields>; }

# OkHttp optional TLS providers.
-dontwarn org.bouncycastle.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**

# Optional annotation-only dependencies of Tink and others.
-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**
