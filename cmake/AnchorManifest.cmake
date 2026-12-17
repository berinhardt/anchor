# Anchor CMake manifest helper.
#
# One bulk call after all add_test/CTest registrations are declared:
#
#   include("${CMAKE_SOURCE_DIR}/cmake/AnchorManifest.cmake")
#   anchor_add_manifest(NAME <target> [OUTPUT <path>])
#
# It defines an explicit post-build target that runs Anchor's extractor over
# the existing CTest registrations, CMake File API codemodel-v2, and compiler
# depfiles. The target does not build test prerequisites itself; invoke it
# after the test targets are built. It fails loudly when extraction inputs are
# missing or unsupported.

include_guard(GLOBAL)

if(CMAKE_VERSION VERSION_LESS 3.27)
  message(FATAL_ERROR
    "Anchor manifest helper requires CMake >= 3.27 (found ${CMAKE_VERSION}).")
endif()

get_filename_component(ANCHOR_MANIFEST_EXTRACTOR
  "${CMAKE_CURRENT_LIST_DIR}/anchor-manifest.mjs" ABSOLUTE)

if(NOT EXISTS "${ANCHOR_MANIFEST_EXTRACTOR}")
  message(FATAL_ERROR
    "Anchor manifest extractor is missing: ${ANCHOR_MANIFEST_EXTRACTOR}")
endif()

if(NOT ANCHOR_NODE_EXECUTABLE)
  find_program(ANCHOR_NODE_EXECUTABLE NAMES node)
endif()
if(NOT ANCHOR_NODE_EXECUTABLE)
  message(FATAL_ERROR
    "Anchor manifest helper requires Node.js (node) on PATH.")
endif()

function(anchor_add_manifest)
  cmake_parse_arguments(ARG "" "NAME;OUTPUT" "" ${ARGN})
  if(ARG_UNPARSED_ARGUMENTS)
    message(FATAL_ERROR
      "anchor_add_manifest: unexpected arguments: ${ARG_UNPARSED_ARGUMENTS}")
  endif()
  if(NOT ARG_NAME)
    message(FATAL_ERROR
      "anchor_add_manifest requires NAME <target>.")
  endif()
  if(ARG_OUTPUT)
    set(_anchor_manifest_output "${ARG_OUTPUT}")
  else()
    set(_anchor_manifest_output "${CMAKE_SOURCE_DIR}/tests.anchor")
  endif()
  get_filename_component(_anchor_manifest_path "${_anchor_manifest_output}"
    ABSOLUTE BASE_DIR "${CMAKE_SOURCE_DIR}")

  # CMAKE_EXPORT_COMPILE_COMMANDS must be enabled before targets are created;
  # enabling it here would not reliably include existing targets' compile
  # commands. Refuse to enable it retroactively.
  if(NOT CMAKE_EXPORT_COMPILE_COMMANDS)
    message(FATAL_ERROR
      "anchor_add_manifest requires CMAKE_EXPORT_COMPILE_COMMANDS=ON to be "
      "set as a configure-time precondition before targets are created "
      "(for example, set(CMAKE_EXPORT_COMPILE_COMMANDS ON) near the top of "
      "CMakeLists.txt). The extractor needs the generated "
      "compile_commands.json.")
  endif()

  # Request codemodel-v2 for the post-build extractor.
  cmake_file_api(
    QUERY
    API_VERSION 1
    CODEMODEL 2
  )

  add_custom_target(${ARG_NAME}
    COMMAND "${ANCHOR_NODE_EXECUTABLE}" "${ANCHOR_MANIFEST_EXTRACTOR}"
            "--build-dir=${CMAKE_BINARY_DIR}"
            "--source-dir=${CMAKE_SOURCE_DIR}"
            "--manifest=${_anchor_manifest_path}"
            "--config=$<CONFIG>"
    VERBATIM
    COMMENT "Generating Anchor manifest ${_anchor_manifest_path}"
    USES_TERMINAL
  )
endfunction()
