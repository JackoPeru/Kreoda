#include <gtest/gtest.h>

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>

#include "../src/protocol/dispatcher.h"
#include "../src/document/document_store.h"
#include "rpc_text.h"

namespace fs = std::filesystem;

namespace {
std::string Rpc(const std::string& body) {
  return kreoda_test::rpcText(body);
}
bool Ok(const std::string& r) { return r.find("\"status\":\"ok\"") != std::string::npos; }
std::string JsonPath(fs::path path) {
  std::string s = path.string();
  for (char& c : s) if (c == '\\') c = '/';
  return s;
}
uint32_t StlTriangles(const fs::path& path) {
  std::ifstream in(path, std::ios::binary);
  if (!in) return 0;
  char header[80]{};
  in.read(header, sizeof(header));
  uint32_t count = 0;
  in.read(reinterpret_cast<char*>(&count), sizeof(count));
  return count;
}
}  // namespace

// Phase 17: a consumed boolean tool must be hideable and must disappear from
// export without touching the authoritative feature history.
TEST(FeatureVisibility, HideConsumedToolExcludesItFromExport) {
  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v1","documentId":"viz","type":2})")));
  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v2","documentId":"viz","type":3,"featureId":"base","widthMm":60,"heightMm":40,"depthMm":20})")));
  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v3","documentId":"viz","type":3,"featureId":"tool","widthMm":10,"heightMm":10,"depthMm":30})")));
  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v4","documentId":"viz","type":19,"featureId":"cut","op":"cut","targetId":"base","toolId":"tool"})")));

  const fs::path visible = fs::temp_directory_path() / "kreoda-visible.stl";
  const fs::path hidden = fs::temp_directory_path() / "kreoda-hidden.stl";
  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v5","documentId":"viz","type":10,"path":")" + JsonPath(visible) + R"("})")));
  const uint32_t before = StlTriangles(visible);
  ASSERT_GT(before, 0u);

  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v6","documentId":"viz","type":65,"featureId":"tool","visible":false})")));
  ASSERT_TRUE(kreoda::DocumentStore::instance().isFeatureHidden("tool"));
  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v7","documentId":"viz","type":10,"path":")" + JsonPath(hidden) + R"("})")));
  EXPECT_LT(StlTriangles(hidden), before);

  const std::string snap = Rpc(R"({"protocolVersion":1,"requestId":"v8","documentId":"viz","type":26})");
  EXPECT_NE(snap.find("\"featureId\":\"tool\",\"type\":\"Box\""), std::string::npos);
  EXPECT_NE(snap.find("\"hidden\":true"), std::string::npos);

  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v9","documentId":"viz","type":65,"featureId":"tool","visible":true})")));
  EXPECT_FALSE(kreoda::DocumentStore::instance().isFeatureHidden("tool"));
  fs::remove(visible);
  fs::remove(hidden);
}

TEST(FeatureVisibility, RejectsUnknownFeature) {
  ASSERT_TRUE(Ok(Rpc(R"({"protocolVersion":1,"requestId":"v10","documentId":"viz2","type":2})")));
  const std::string r = Rpc(R"({"protocolVersion":1,"requestId":"v11","documentId":"viz2","type":65,"featureId":"nope","visible":false})");
  EXPECT_NE(r.find("\"status\":\"error\""), std::string::npos);
  EXPECT_NE(r.find("NOT_FOUND"), std::string::npos);
}
