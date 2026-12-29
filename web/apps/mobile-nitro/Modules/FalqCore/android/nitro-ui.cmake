# Links Blood's pure-Blood `libfalq_core.so` into Nitro's autolinked `FalqCore` & `NitroUIRuntime`.
set(FALQ_CORE_MAIN "${CMAKE_CURRENT_LIST_DIR}/src/main")

if(NOT TARGET falq_core)
  add_library(falq_core SHARED IMPORTED GLOBAL)
  set_target_properties(falq_core PROPERTIES
    IMPORTED_LOCATION "${FALQ_CORE_MAIN}/jniLibs/${ANDROID_ABI}/libfalq_core.so"
  )
endif()

target_sources(FalqCore PRIVATE "${FALQ_CORE_MAIN}/cpp/FalqCoreJni.cpp")
target_include_directories(FalqCore PRIVATE "${FALQ_CORE_MAIN}/cpp")
target_link_libraries(FalqCore falq_core log)

target_sources(NitroUIRuntime PRIVATE "${FALQ_CORE_MAIN}/cpp/FalqCoreJni.cpp")
target_include_directories(NitroUIRuntime PRIVATE "${FALQ_CORE_MAIN}/cpp")
target_link_libraries(NitroUIRuntime PRIVATE falq_core log)
