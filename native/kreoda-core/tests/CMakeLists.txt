find_package(GTest CONFIG QUIET)
if(NOT GTest_FOUND)
  return()
endif()

add_executable(kreoda-core-tests
  test_datum.cpp
  test_box.cpp
  test_codegen.cpp
  test_expressions.cpp
  test_framing.cpp
  test_gltf.cpp
  test_instance.cpp
  test_meshcache.cpp
  test_obj.cpp
  test_persistence.cpp
  test_topology.cpp
  test_topology_imports.cpp
  test_graph.cpp
  test_undo.cpp
  test_body.cpp
  test_hole_pattern.cpp
  test_torture_phase10.cpp
  test_session11.cpp
  test_session_geometry.cpp
  test_feature_visibility.cpp
  test_thread.cpp
  test_sketch.cpp
  test_sketch_projection.cpp
  ../src/model/geometry_availability.cpp
  test_projection.cpp
  ../src/features/sketch/projected_geometry.cpp
  test_solids.cpp
  test_shell.cpp
  test_mirror.cpp
  test_body_pattern.cpp
  test_circular_body_pattern.cpp
  test_surface_loft.cpp
  test_surface_modeling.cpp
  test_surface_sew_offset.cpp
  test_surface_sweep.cpp
  test_surface_thicken.cpp
  test_surface_trim_extend.cpp
  test_configurations.cpp
  test_composed_config_projection.cpp
  test_assembly_constraints.cpp
  test_direct_face.cpp
  test_direct_face_history.cpp
  test_advanced_sketch.cpp
  test_step.cpp
  test_stl.cpp
  test_threemf.cpp
  ../src/protocol/framing.cpp
  ../src/protocol/dispatcher.cpp
  ../src/protocol/session_geometry.cpp
  ../src/protocol/mesh_fb.cpp
  ../src/document/document_store.cpp
  ../src/exchange/gltf_exchange.cpp
  ../src/exchange/obj_exchange.cpp
  ../src/exchange/sew.cpp
  ../src/exchange/step_exchange.cpp
  ../src/exchange/stl_exchange.cpp
  ../src/exchange/threemf_exchange.cpp
  ../src/expressions/expressions.cpp
  ../src/model/feature_graph.cpp
  ../src/model/body.cpp
  ../src/model/shapes.cpp
  ../src/model/commit.cpp
  ../src/features/primitives/primitives.cpp
  ../src/features/direct/face_history.cpp
  ../src/features/rebuild.cpp
  ../src/features/datum/datum_commands.cpp
  ../src/features/datum/datum_json.cpp
  ../src/features/datum/datum_store.cpp
  ../src/features/sketch/sketch_store.cpp
  ../src/features/sketch/sketch_face.cpp
  ../src/features/sketch/sketch_json.cpp
  ../src/features/sketch/sketch_commands.cpp
  ../src/features/sketch/sketch_projection.cpp
  ../src/features/extrusion/extrude.cpp
  ../src/features/revolve/revolve.cpp
  ../src/features/booleans/boolean.cpp
  ../src/features/hole/hole.cpp
  ../src/features/assembly/assembly_geometry.cpp
  ../src/features/instance/instance.cpp
  ../src/features/mirror/mirror.cpp
  ../src/features/pattern/body_pattern.cpp
  ../src/features/pattern/circular_body_pattern.cpp
  ../src/features/fillet/fillet.cpp
  ../src/features/shell/shell.cpp
  ../src/features/thread/thread.cpp
  ../src/topology/face_roles.cpp
  ../src/tessellation/box_tessellator.cpp
  ../src/tessellation/mesh.cpp
  ../src/persistence/ocaf_live.cpp
  ../src/persistence/icad_zip.cpp
  ../src/diagnostics/log.cpp
)

if(HAVE_PLANEGCS)
  target_sources(kreoda-core-tests PRIVATE
    test_solver.cpp
    ../src/constraints/planegcs_solver.cpp
  )
  target_link_libraries(kreoda-core-tests PRIVATE planegcs)
  target_compile_definitions(kreoda-core-tests PRIVATE
    KREODA_WITH_PLANEGCS=1)
else()
  target_sources(kreoda-core-tests PRIVATE
    ../src/constraints/solver_stub.cpp
  )
  target_compile_definitions(kreoda-core-tests PRIVATE
    KREODA_WITH_PLANEGCS=0)
endif()

target_include_directories(kreoda-core-tests PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/../src
  ${CMAKE_CURRENT_SOURCE_DIR}/../include
)
target_compile_definitions(kreoda-core-tests PRIVATE
  KREODA_CRASH_TEST_BARRIERS=$<BOOL:${KREODA_CRASH_TEST_BARRIERS}>
  KREODA_WITH_OCCT=$<BOOL:${OpenCASCADE_FOUND}>
  KREODA_WITH_MINIZIP=$<BOOL:${KREODA_HAVE_MINIZIP}>
  KREODA_WITH_FLATBUFFERS=$<BOOL:${flatbuffers_FOUND}>
)
if(flatbuffers_FOUND)
  target_link_libraries(kreoda-core-tests PRIVATE flatbuffers::flatbuffers)
endif()
if(lib3mf_FOUND)
  target_compile_definitions(kreoda-core-tests PRIVATE
    KREODA_WITH_LIB3MF=1)
  target_link_libraries(kreoda-core-tests PRIVATE lib3mf::lib3mf)
else()
  target_compile_definitions(kreoda-core-tests PRIVATE
    KREODA_WITH_LIB3MF=0)
endif()
if(OpenCASCADE_FOUND)
  target_link_libraries(kreoda-core-tests PRIVATE
    TKernel TKMath TKCDF TKLCAF TKCAF TKBin TKBinL TKBinXCAF TKXCAF
    TKBRep TKTopAlgo TKGeomAlgo TKGeomBase TKG3d TKG2d TKPrim TKBO TKOffset
    TKMesh TKShHealing TKXSBase TKFillet TKHLR TKDE TKDESTEP TKDESTL TKDEOBJ
  )
endif()
if(TARGET MINIZIP::minizip-ng)
  target_link_libraries(kreoda-core-tests PRIVATE MINIZIP::minizip-ng)
elseif(TARGET minizip-ng::minizip-ng)
  target_link_libraries(kreoda-core-tests PRIVATE minizip-ng::minizip-ng)
elseif(TARGET unofficial::minizip::minizip)
  target_link_libraries(kreoda-core-tests PRIVATE unofficial::minizip::minizip)
endif()
target_link_libraries(kreoda-core-tests PRIVATE GTest::gtest GTest::gtest_main nlohmann_json::nlohmann_json)
if(TARGET kreoda-protocol-codegen)
  add_dependencies(kreoda-core-tests kreoda-protocol-codegen)
endif()

include(GoogleTest)
gtest_discover_tests(kreoda-core-tests PROPERTIES TIMEOUT 2400)
add_executable(kreoda-crash-barrier-tests test_crash_barrier.cpp)
target_include_directories(kreoda-crash-barrier-tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/../src)
target_compile_definitions(kreoda-crash-barrier-tests PRIVATE KREODA_CRASH_TEST_BARRIERS=1)
add_test(NAME CrashBarrierControl COMMAND kreoda-crash-barrier-tests)
add_executable(kreoda-crash-barrier-disabled-tests test_crash_barrier.cpp)
target_include_directories(kreoda-crash-barrier-disabled-tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/../src)
target_compile_definitions(kreoda-crash-barrier-disabled-tests PRIVATE KREODA_CRASH_TEST_BARRIERS=0)
add_test(NAME CrashBarriersDisabledInProduction COMMAND kreoda-crash-barrier-disabled-tests)

if(HAVE_PLANEGCS)
  add_executable(kreoda-solver-crash-control
    test_solver_crash_barrier.cpp ../src/constraints/planegcs_solver.cpp)
  target_link_libraries(kreoda-solver-crash-control PRIVATE planegcs)
  target_compile_definitions(kreoda-solver-crash-control PRIVATE
    KREODA_CRASH_TEST_BARRIERS=$<BOOL:${KREODA_CRASH_TEST_BARRIERS}>)
  add_test(NAME SolverCrashBarrierControl COMMAND kreoda-solver-crash-control)
endif()
