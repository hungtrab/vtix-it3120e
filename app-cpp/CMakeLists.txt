cmake_minimum_required(VERSION 3.16)
project(vtix_cpp LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

find_package(Threads REQUIRED)
find_package(OpenSSL REQUIRED)

add_library(vtix_core STATIC
  src/crypto_signer.cpp
  src/seat_grid_pu.cpp
  src/services.cpp
)
target_include_directories(vtix_core PUBLIC include)
target_compile_options(vtix_core PRIVATE -Wall -Wextra -Werror)
target_link_libraries(vtix_core PUBLIC Threads::Threads OpenSSL::Crypto)

add_executable(vtix_tests tests/vtix_core_test.cpp)
target_link_libraries(vtix_tests PRIVATE vtix_core)

add_executable(vtix_load_test src/load_test.cpp)
target_link_libraries(vtix_load_test PRIVATE vtix_core)

add_executable(vtix_demo src/main_demo.cpp)
target_link_libraries(vtix_demo PRIVATE vtix_core)
