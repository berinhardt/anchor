#include "fake_doctest.h"
#include "fixture_lib.h"
#include "shared_feature.h"

int main(int argc, char** argv) {
  return anchor_fixture::run(argc, argv, {
    {"TestA.Case1", [](const anchor_fixture::Args&) {
      return shared_feature_value() == 1 && fixture_lib_value() == 10;
    }},
    {"TestA.Case2", [](const anchor_fixture::Args&) {
      return shared_feature_value() == 1;
    }},
    {"WorkDir.Check", [](const anchor_fixture::Args&) {
      return anchor_fixture::file_equals("cwd_marker.txt", "workdir-ok\n");
    }},
    {"ArgPath.Check", [](const anchor_fixture::Args& args) {
      for (const auto& arg : args) {
        if (arg.rfind("--case=", 0) == 0) continue;
        return arg.find("data/arg_value.txt") != std::string::npos &&
               anchor_fixture::file_equals(arg, "arg-ok\n");
      }
      return false;
    }},
  });
}
