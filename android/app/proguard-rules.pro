# kotlinx.serialization 只用 JsonElement 树，不用反射序列化；无需额外 keep。
-dontwarn org.slf4j.**
# 性能门槛第 1 轮（首屏 PSS）：允许 R8 合并包、放宽访问修饰，压小 dex，冷启动时映射的代码页更少
-repackageclasses
-allowaccessmodification
