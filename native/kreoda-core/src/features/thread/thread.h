#pragma once

#include <string>

namespace kreoda {

// Builds a swept helical B-Rep thread and fuses it with the target. The helix
// is a polyline spine and the profile is a sharp 60-degree triangular wire;
// the resulting B-Rep is a real solid, not a stack of boxes. ISO crest/root
// truncation and tolerance classes are not modeled.
bool CreateThreadFeature(const std::string& featureId, const std::string& targetId,
                         double majorDiameterMm, double pitchMm, double lengthMm,
                         bool internal, double centerXMm, double centerYMm,
                         std::string* error);

bool RebuildThreadFromStore(const std::string& featureId, std::string* error);

}  // namespace kreoda
