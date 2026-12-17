#include "fake_doctest.h"
#include "generated_version.h"

int main(int argc, char** argv) {
  return anchor_fixture::run(argc, argv, {
    {"TestB.Case1", [](const anchor_fixture::Args&) {
      return FIXTURE_GENERATED_VALUE == 7;
    }},
    {"TestB.Case2", [](const anchor_fixture::Args&) {
      return FIXTURE_GENERATED_VALUE == 7;
    }},
    {"Env.Check", [](const anchor_fixture::Args&) {
      return anchor_fixture::env_equals("ANCHOR_ENV_ONE", "hello world") &&
             anchor_fixture::env_equals("ANCHOR_ENV_TWO", "second value");
    }},
    {"Launch.Check", [](const anchor_fixture::Args&) {
      return anchor_fixture::env_equals("LAUNCHED_VALUE", "yes");
    }},
  });
}
