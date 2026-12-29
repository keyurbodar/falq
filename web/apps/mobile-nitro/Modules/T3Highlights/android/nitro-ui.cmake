# Links Blood's pure-Blood `libfalq_core.so` (`pkg/syntax`) into `T3Highlights`.
set(FALQ_CORE_DIR "${CMAKE_CURRENT_LIST_DIR}/../../FalqCore/android/src/main")

if(NOT TARGET falq_core)
  add_library(falq_core SHARED IMPORTED GLOBAL)
  set_target_properties(falq_core PROPERTIES
    IMPORTED_LOCATION "${FALQ_CORE_DIR}/jniLibs/${ANDROID_ABI}/libfalq_core.so"
  )
endif()

target_include_directories(T3Highlights PRIVATE "${FALQ_CORE_DIR}/cpp")
target_link_libraries(T3Highlights falq_core)
