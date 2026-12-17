#pragma once

#include <cstdlib>
#include <fstream>
#include <functional>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

namespace anchor_fixture {

using Args = std::vector<std::string>;
using CaseFn = std::function<bool(const Args&)>;

inline int run(int argc, char** argv, const std::map<std::string, CaseFn>& cases) {
  std::string wanted;
  Args args;
  for (int i = 1; i < argc; i += 1) {
    std::string arg = argv[i];
    args.push_back(arg);
    if (arg.rfind("--case=", 0) == 0) wanted = arg.substr(7);
  }
  if (wanted.empty()) {
    std::cerr << "missing --case argument\n";
    return 2;
  }
  const auto found = cases.find(wanted);
  if (found == cases.end()) {
    std::cerr << "unknown case: " << wanted << "\n";
    return 2;
  }
  if (!found->second(args)) {
    std::cerr << "FAILED case: " << wanted << "\n";
    return 1;
  }
  std::cout << "PASS " << wanted << "\n";
  return 0;
}

inline bool file_equals(const std::string& path, const std::string& expected) {
  std::ifstream input(path, std::ios::binary);
  if (!input) return false;
  std::ostringstream content;
  content << input.rdbuf();
  return content.str() == expected;
}

inline bool env_equals(const char* name, const char* expected) {
  const char* value = std::getenv(name);
  return value != nullptr && std::string(value) == expected;
}

}  // namespace anchor_fixture
