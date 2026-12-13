# The Payra winch (libFusionHexaWinch.so, fusion_hexa::TensionWinch) for Gazebo Harmonic.
# Built and installed by tools/sim/build_winch.sh.
cmake_minimum_required(VERSION 3.16)
project(payra_winch CXX)

find_package(gz-plugin2 REQUIRED COMPONENTS register)
find_package(gz-sim8 REQUIRED)

add_library(FusionHexaWinch SHARED TensionWinch.cc)
set_target_properties(FusionHexaWinch PROPERTIES CXX_STANDARD 17 CXX_STANDARD_REQUIRED ON)
target_link_libraries(FusionHexaWinch PRIVATE gz-plugin2::register gz-sim8::gz-sim8)
