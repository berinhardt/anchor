#include "fake_doctest.h"

int mono_b_value();

int main(int argc, char** argv) {
  return anchor_fixture::run(argc, argv, {
    {"Mono.One", [](const anchor_fixture::Args&) {
      return mono_b_value() == 5;
    }},
    {"Mono.Two", [](const anchor_fixture::Args&) {
      return mono_b_value() + 1 == 6;
    }},
  });
}
