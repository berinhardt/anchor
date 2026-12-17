#include "fake_doctest.h"
#include "fixture_lib.h"
#include "shared_feature.h"

int main(int argc, char** argv) {
  return anchor_fixture::run(argc, argv, {
    {"TestC.Case1", [](const anchor_fixture::Args&) {
      return shared_feature_value() == 1 && fixture_lib_value() == 10;
    }},
    {"TestC.Case2", [](const anchor_fixture::Args&) {
      return shared_feature_value() == 1;
    }},
  });
}
