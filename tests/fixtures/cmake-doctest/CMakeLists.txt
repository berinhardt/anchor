cmake_minimum_required(VERSION 3.27)
project(anchor_doctest_fixture CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

include(CTest)
enable_testing()

if(NOT DEFINED ANCHOR_CMAKE_DIR)
  message(FATAL_ERROR "ANCHOR_CMAKE_DIR must point at Anchor's cmake/ directory")
endif()
include("${ANCHOR_CMAKE_DIR}/AnchorManifest.cmake")

add_library(fixture_lib STATIC lib/fixture_lib.cpp)
target_include_directories(fixture_lib PUBLIC include lib)

add_executable(test_a tests/TestA.cpp)
target_include_directories(test_a PRIVATE "${CMAKE_SOURCE_DIR}" tests include lib)
target_link_libraries(test_a PRIVATE fixture_lib)

add_executable(test_b tests/TestB.cpp)
target_include_directories(test_b PRIVATE "${CMAKE_SOURCE_DIR}" tests "${CMAKE_BINARY_DIR}/generated")

file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/generated")
add_custom_command(
  OUTPUT "${CMAKE_BINARY_DIR}/generated/generated_version.h"
  COMMAND "${CMAKE_COMMAND}" -E copy
          "${CMAKE_SOURCE_DIR}/generated/generated_version.h.in"
          "${CMAKE_BINARY_DIR}/generated/generated_version.h"
  DEPENDS "${CMAKE_SOURCE_DIR}/generated/generated_version.h.in"
  VERBATIM
)
add_custom_target(generate_version_header DEPENDS "${CMAKE_BINARY_DIR}/generated/generated_version.h")
add_dependencies(test_b generate_version_header)

add_executable(test_c tests/TestC.cpp)
target_include_directories(test_c PRIVATE "${CMAKE_SOURCE_DIR}" tests include lib)
target_link_libraries(test_c PRIVATE fixture_lib)

add_executable(test_mono tests/mono_a.cpp tests/mono_b.cpp)
target_include_directories(test_mono PRIVATE "${CMAKE_SOURCE_DIR}" tests)

add_test(NAME TestA.Case1 COMMAND test_a --case=TestA.Case1)
add_test(NAME TestA.Case2 COMMAND test_a --case=TestA.Case2)
add_test(NAME TestA.WorkDir COMMAND test_a --case=WorkDir.Check)
set_tests_properties(TestA.WorkDir PROPERTIES
  WORKING_DIRECTORY "${CMAKE_BINARY_DIR}/workdir"
)
file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/workdir")
file(WRITE "${CMAKE_BINARY_DIR}/workdir/cwd_marker.txt" "workdir-ok\n")

add_test(NAME TestA.ArgPath COMMAND test_a --case=ArgPath.Check "${CMAKE_SOURCE_DIR}/data/arg_value.txt")

add_test(NAME TestB.Case1 COMMAND test_b --case=TestB.Case1)
add_test(NAME TestB.Case2 COMMAND test_b --case=TestB.Case2)
add_test(NAME TestB.Env COMMAND test_b --case=Env.Check)
set_tests_properties(TestB.Env PROPERTIES
  ENVIRONMENT "ANCHOR_ENV_ONE=hello world;ANCHOR_ENV_TWO=second value"
)

add_test(NAME TestC.Case1 COMMAND test_c --case=TestC.Case1)
add_test(NAME TestC.Case2 COMMAND test_c --case=TestC.Case2)

add_test(NAME Mono.One COMMAND test_mono --case=Mono.One)
add_test(NAME Mono.Two COMMAND test_mono --case=Mono.Two)

add_test(NAME Launcher.Check COMMAND /usr/bin/env LAUNCHED_VALUE=yes "$<TARGET_FILE:test_b>" --case=Launch.Check)
add_test(NAME ArgTarget.Check COMMAND /bin/true "$<TARGET_FILE:test_b>")

add_test(NAME External.Case COMMAND "${CMAKE_SOURCE_DIR}/prebuilt/fake_doctest.sh")

add_test(NAME Disabled.Case COMMAND test_a --case=TestA.Case1)
set_tests_properties(Disabled.Case PROPERTIES DISABLED TRUE)

anchor_add_manifest(NAME anchor_manifest)
