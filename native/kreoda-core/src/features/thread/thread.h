#pragma once

#include <string>

#if KREODA_WITH_OCCT
#include <TopoDS_Wire.hxx>
#include <gp_Pnt.hxx>
#include <gp_Vec.hxx>
#endif

namespace kreoda {

// Builds a swept helical B-Rep thread and fuses it with the target. The spine
// is a smooth BSpline helix; the profile is a truncated 60-degree V with ISO
// metric flats. The resulting B-Rep is a real solid, not a stack of boxes.
bool CreateThreadFeature(const std::string& featureId, const std::string& targetId,
                         double majorDiameterMm, double pitchMm, double lengthMm,
                         bool internal, double centerXMm, double centerYMm,
                         std::string* error);

bool RebuildThreadFromStore(const std::string& featureId, std::string* error);

#if KREODA_WITH_OCCT
// Exposed for the flank-angle regression test: the profile is placed at the
// helix start, in the plane normal to the spine tangent.
TopoDS_Wire BuildThreadProfileWire(const gp_Pnt& start, const gp_Vec& radial,
                                   const gp_Vec& tangent, double baseRadius,
                                   double apexRadius, double pitch, bool inward);
#endif

}  // namespace kreoda
