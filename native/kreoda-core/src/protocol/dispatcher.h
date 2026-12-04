#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace kreoda {

// Typed top-level JSON reads. Missing, malformed or wrong scalar types
// return the fallback in these public inspection helpers. Dispatch uses a
// parsed DOM and reports wrong parameter types before invoking the kernel.
std::string json_string_field(const std::string& json, const char* key,
                              const std::string& fallback = "");
// Strict variant honoring backslash escapes inside quoted strings.
std::string json_string_field_strict(const std::string& json, const char* key,
                              const std::string& fallback = "");
bool json_has_key(const std::string& json, const char* key);
bool json_double_strict(const std::string& json, const char* key, double* out);
int json_int_field(const std::string& json, const char* key, int fallback = 0);
double json_double_field(const std::string& json, const char* key,
                         double fallback = 0.0);

// Builds a ResponseEnvelope-equivalent JSON string (protocolVersion = 1),
// returned as UTF-8 bytes (framing is byte-oriented; JSON responses stay
// byte-identical so every existing consumer keeps working).
std::vector<uint8_t> make_response(const std::string& requestId,
                                   const std::string& status,
                                   const std::string& bodyJson);

// Escaped error envelope for failures caught outside the dispatcher.
std::vector<uint8_t> make_error_response(const std::string& requestId,
                                         const std::string& code,
                                         const std::string& message);

std::vector<uint8_t> handle_command(const std::string& requestJson);

// Command ids (§65 + Phase-1 extension + Phase-4 sketches + Phase-5 solids;
// mirrored in cad_protocol.fbs and @kreoda/protocol — keep in sync).
enum CommandId {
  kGetCoreInfo = 1,
  kCreateDocument = 2,
  kCreateBox = 3,
  kCreateCylinder = 4,
  kCreateSphere = 5,
  kSetFeatureParameter = 6,
  kDeleteFeature = 7,
  kUndo = 8,
  kRedo = 9,
  kSaveDocument = 10,
  kOpenDocument = 11,
  kRequestMesh = 12,
  kCreateSketch = 13,
  kUpdateSketch = 14,
  kCreateExtrude = 15,
  kCreateRevolve = 16,
  kRequestSketch = 17,
  kPreviewSketch = 18,
  kCreateBoolean = 19,
  kCreateHole = 20,
  kCreateFillet = 21,
  kCreateChamfer = 22,
  kRequestFaceInfo = 23,
  kCreateInstance = 24,
  kCreateHolePattern = 25,
  kRequestSnapshot = 26,
  kBeginTransaction = 27,
  kCommitTransaction = 28,
  kRollbackTransaction = 29,
  kRequestSessionQuery = 30,
  kCreateDatumPlane = 31,
  kCreateDatumAxis = 32,
  kCreateDatumPoint = 33,
  kUpdateDatum = 34,
  kRequestDatum = 35,
  kSetSketchProjection = 36,
  kRemoveSketchProjection = 37,
  kRequestSketchProjection = 38,
  kCreateSurfaceLoftSewnSolid = 39,
  kDefineConfiguration = 40,
  kActivateConfiguration = 41,
  kQueryConfigurations = 42,
  kCreateOutwardFacePush = 43,
  kSetBodyVisibility = 44,
  kCreateInwardFacePocket = 45,
  kCreateSurfaceFaceThicken = 46,
  kDefineAssemblyConstraint = 47,
  kCreateSurfaceExtrude = 48,
  kCreateSurfaceRevolve = 49,
  kCreateSurfaceLoft = 50,
  kCreateSurfaceSew = 51,
  kCreateSurfaceOffset = 52,
  kCreateSurfaceSweep = 53,
  kCreateSurfaceThicken = 54,
  kCreateSurfaceTrim = 55,
  kCreateSurfaceExtend = 56,
  kCreateMoveFace = 57,
  kCreateOffsetFace = 58,
  kCreateDeleteFace = 59,
  kCreateReplaceFace = 60,
  kCreateShell = 61,
  kCreateMirror = 62,
  kCreateBodyPattern = 63,
  kCreateCircularBodyPattern = 64,
  kSetFeatureVisibility = 65,
  kCreateThread = 66
};

}  // namespace kreoda
