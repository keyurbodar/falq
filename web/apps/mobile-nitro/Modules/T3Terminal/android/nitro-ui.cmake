# Backed by Blood's pure-Blood `pkg/vt` inside `libfalq_core.so` (replaces libghostty-vt.so).
set(FALQ_CORE_DIR "${CMAKE_CURRENT_LIST_DIR}/../../FalqCore/android/src/main")

if(NOT TARGET falq_core)
  add_library(falq_core SHARED IMPORTED GLOBAL)
  set_target_properties(falq_core PROPERTIES
    IMPORTED_LOCATION "${FALQ_CORE_DIR}/jniLibs/${ANDROID_ABI}/libfalq_core.so"
  )
endif()

target_link_libraries(T3Terminal falq_core log)
target_sources(NitroUIRuntime PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/T3TerminalJni.cpp")
target_link_libraries(NitroUIRuntime PRIVATE falq_core log)
