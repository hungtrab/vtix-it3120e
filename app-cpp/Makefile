CXX := g++
CXXFLAGS := -std=c++20 -O2 -Wall -Wextra -Werror -pthread -Iinclude
LDFLAGS := -pthread -lcrypto

CORE_SRCS := src/crypto_signer.cpp src/seat_grid_pu.cpp src/services.cpp
BUILD_DIR := build

.PHONY: all test bench demo asan clean

all: $(BUILD_DIR)/vtix_tests $(BUILD_DIR)/vtix_load_test $(BUILD_DIR)/vtix_demo

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BUILD_DIR)/vtix_tests: $(CORE_SRCS) tests/vtix_core_test.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) $^ -o $@ $(LDFLAGS)

$(BUILD_DIR)/vtix_load_test: $(CORE_SRCS) src/load_test.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) $^ -o $@ $(LDFLAGS)

$(BUILD_DIR)/vtix_demo: $(CORE_SRCS) src/main_demo.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) $^ -o $@ $(LDFLAGS)

test: $(BUILD_DIR)/vtix_tests
	./$(BUILD_DIR)/vtix_tests

bench: $(BUILD_DIR)/vtix_load_test
	./$(BUILD_DIR)/vtix_load_test --users 2000 --seats 100 --threads 32

demo: $(BUILD_DIR)/vtix_demo
	./$(BUILD_DIR)/vtix_demo

asan: | $(BUILD_DIR)
	$(CXX) -std=c++20 -O1 -g -fsanitize=address,undefined -Wall -Wextra -Werror -pthread -Iinclude \
		$(CORE_SRCS) tests/vtix_core_test.cpp -o $(BUILD_DIR)/vtix_tests_asan $(LDFLAGS)
	./$(BUILD_DIR)/vtix_tests_asan
	$(CXX) -std=c++20 -O1 -g -fsanitize=address,undefined -Wall -Wextra -Werror -pthread -Iinclude \
		$(CORE_SRCS) src/load_test.cpp -o $(BUILD_DIR)/vtix_load_asan $(LDFLAGS)
	./$(BUILD_DIR)/vtix_load_asan --users 500 --seats 100 --threads 16

clean:
	rm -rf $(BUILD_DIR)
